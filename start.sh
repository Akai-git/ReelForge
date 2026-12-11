#!/usr/bin/env bash
# 一键启动（新服务器开箱即用：自动检查并安装 Node / Python 3.12+ / ffmpeg / Nginx 等依赖；Python 优先 3.12 供 Voxtral 使用）
#   核心：单一 API 进程(6677) + 前端（nginx 静态托管：客户端 7788 / 管理端 8899；nginx 不可用时回退 vite 开发模式）
#   集成：OpenMediaCrawl 采集内核、social-auto-upload 18+平台发布、Voxtral TTS 配音、rea-video 视频拆解均为 API 内嵌/按需直调，无内部 HTTP 代理端口
#   浏览器内核：patchright/playwright 的 Chromium 自动安装（默认走 npmmirror 国内镜像，可用 PLAYWRIGHT_DOWNLOAD_HOST 覆盖）
#   注意：本脚本使用 Bash 数组等语法，必须用 bash 执行；若被 `sh start.sh` 调用则自动切回 bash
#   服务器路径自检：启动完成后打印本机的 Chrome / 发布 Python / ffmpeg / 浏览器内核目录等绝对路径，
#                    并落盘到 logs/server-paths.txt，供管理员在管理端「平台配置」手填（不会自动写配置）
#   生产 HTTPS（可选）：export NGINX_TLS=1 TLS_CERT=/path/fullchain.pem TLS_KEY=/path/privkey.pem 后再启动。
#     启用后 nginx 在 443（客户端）/ 8443（管理端）提供 TLS + HSTS，80 / 8899 自动跳转 HTTPS；
#     后端 .env 同步设 COOKIE_SECURE=true、PUBLIC_BASE_URL=https://你的域名，CORS_ORIGINS 也改成 https 域名。
#     证书需为本机可读的 PEM 全链与私钥；未配齐时自动降级到明文 HTTP（仅适合本地调试）。
#   用法：./start.sh / ./start.sh --all / ./start.sh --help
# Debian/Ubuntu 上 /bin/sh 是 dash，不认识数组语法（APT_OPTS=() 等），
# 用 sh 调用时会报 `Syntax error: "(" unexpected`，这里自动用 bash 重新执行。
if [ -z "${BASH_VERSION:-}" ]; then
  exec bash "$0" "$@"
fi
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
# 国内镜像源（环境变量可覆盖）：脚本内所有下载默认走国内源
PIP_MIRROR="${PIP_MIRROR:-https://pypi.tuna.tsinghua.edu.cn/simple}"
PIP_MIRROR_FALLBACK="${PIP_MIRROR_FALLBACK:-https://mirrors.aliyun.com/pypi/simple}"
PIP_BOOTSTRAP_URL="${PIP_BOOTSTRAP_URL:-https://mirrors.aliyun.com/pypi/get-pip.py}"
NPM_REGISTRY="${NPM_REGISTRY:-https://registry.npmmirror.com}"
NODE_MIRROR="${NODE_MIRROR:-https://npmmirror.com/mirrors/node}"
NODE_VERSION="${NODE_VERSION:-v22.23.5}"
APT_MIRROR="${APT_MIRROR:-https://mirrors.aliyun.com}"
GIT_PROXY="${GIT_PROXY:-https://ghfast.top/}"
# Playwright / Patchright 浏览器内核下载镜像（npmmirror 同步官方 builds，国内直连）
PLAYWRIGHT_DOWNLOAD_HOST="${PLAYWRIGHT_DOWNLOAD_HOST:-https://cdn.npmmirror.com/binaries/playwright}"
PLAYWRIGHT_DOWNLOAD_CONNECTION_TIMEOUT="${PLAYWRIGHT_DOWNLOAD_CONNECTION_TIMEOUT:-180000}"
export PLAYWRIGHT_DOWNLOAD_HOST PLAYWRIGHT_DOWNLOAD_CONNECTION_TIMEOUT
# FORCE_REINSTALL_DEPS=1：构建前删除 node_modules 全量重装（依赖装歪/缓存中毒时用）
FORCE_REINSTALL_DEPS="${FORCE_REINSTALL_DEPS:-0}"
APT_OPTS=()
APT_SOURCE_FILE=""
LOG_DIR="$ROOT/logs"
mkdir -p "$LOG_DIR"

# 全部模式：始终自动安装缺失依赖；不需要的功能模块失败时只告警不中断
for arg in "$@"; do
  case "$arg" in
    --all) : ;;
    -h|--help)
      # 只打印文件头部的连续注释块，不打印函数内的注释
      awk 'NR==1 { next } /^#/ { sub(/^# ?/, ""); print; next } { exit }' "$0"
      exit 0 ;;
    *)
      echo "未知参数：${arg}（本脚本只有 --all 一键全部启动，直接运行 ./start.sh 即可）"
      exit 1 ;;
  esac
done

PIDS=()

# ============================================================
# 基础输出与权限
# ============================================================
info() { printf '%s\n' "$*"; }
warn() { printf '[警告] %s\n' "$*" >&2; }
die() { printf '[错误] %s\n' "$*" >&2; exit 1; }

# 本脚本默认以 root 执行：需要提权的命令直接运行，不再使用 sudo
[ "$(id -u)" = "0" ] || die "请以 root 用户执行本脚本（先切到 root 再运行 ./start.sh）"
as_root() { "$@"; }

# ============================================================
# 0. 端口 / 残留进程清理（放在最前面，构建之前）
# ============================================================
# 放在这里而不是构建之后，原因：以前端口检查在 npm build 之后，一旦端口被占，
# 用户要白等几分钟构建跑完才看到失败，体感就是「重启又被端口占用结束」。
# 端口清单：6677 API / 7788 客户端 / 8899 管理端。
PORT_LIST="${PORT_LIST:-6677 7788 8899}"
# 非本项目程序占用上述端口时的策略：1=直接结束（默认，单机部署由本脚本独占端口）；0=中止启动
KILL_FOREIGN_PORT="${KILL_FOREIGN_PORT:-1}"

# 端口 → 监听进程 PID：lsof（最小化 Debian 常没装）→ ss → fuser → /proc 兜底。
# 三级工具任一返回空都不算数（容器/权限下 lsof 会静默返回空），最后统一落到 /proc。
port_pids_proc() {
  local port="$1" hex inode fd pid
  hex="$(printf '%04X' "$port" 2>/dev/null)" || return 0
  [ -r /proc/net/tcp ] || return 0
  for inode in $(
    cat /proc/net/tcp /proc/net/tcp6 2>/dev/null |
      awk -v h="$hex" 'NR>1 && $4=="0A" { split($2, a, ":"); if (toupper(a[2]) == h) print $10 }' |
      sort -u || true
  ); do
    [ -n "$inode" ] && [ "$inode" != "0" ] || continue
    for fd in /proc/[0-9]*/fd/*; do
      [ -L "$fd" ] || continue
      if [ "$(readlink "$fd" 2>/dev/null)" = "socket:[$inode]" ]; then
        pid="${fd#/proc/}"
        printf '%s\n' "${pid%%/*}"
      fi
    done
  done | sort -u
}

port_pids() {
  local port="$1" out
  if command -v lsof >/dev/null 2>&1; then
    out="$(lsof -ti tcp:"$port" -sTCP:LISTEN 2>/dev/null || true)"
    if [ -n "$out" ]; then printf '%s\n' "$out"; return 0; fi
  fi
  if command -v ss >/dev/null 2>&1; then
    out="$(ss -ltnp "sport = :$port" 2>/dev/null | grep -o 'pid=[0-9]*' | cut -d= -f2 | sort -u || true)"
    if [ -n "$out" ]; then printf '%s\n' "$out"; return 0; fi
  fi
  if command -v fuser >/dev/null 2>&1; then
    out="$(fuser -n tcp "$port" 2>/dev/null | tr ' ' '\n' | grep -E '^[0-9]+$' | sort -u || true)"
    if [ -n "$out" ]; then printf '%s\n' "$out"; return 0; fi
  fi
  port_pids_proc "$port"
  return 0
}

proc_cmd() {
  local pid="$1"
  if [ -r "/proc/$pid/cmdline" ]; then
    tr '\0' ' ' <"/proc/$pid/cmdline"
  else
    ps -p "$pid" -o command= 2>/dev/null || true
  fi
}

# 是否本项目进程：cmdline 带项目根目录，或特征入口（exec 之后 cmdline 只剩 node dist/server.js）
# 只认「服务类可执行文件」，避免把 tail/vim/code 这类只是打开了项目文件的进程一起杀掉。
is_own_proc() {
  local cmd="$1"
  case "$cmd" in
    *start.sh*|*vim*|*vi\ *|*nano*|*emacs*|*tail\ *|*less*|*grep\ *|*rg\ *|*ps\ *) return 1 ;;
  esac
  case "$cmd" in
    *dist/server.js*|*node_modules/.bin/vite*|*nginx.runtime.conf*) return 0 ;;
  esac
  case "$cmd" in
    *"$ROOT"*)
      case "$cmd" in
        *node*|*nginx*|*vite*|*python*|*uvicorn*) return 0 ;;
      esac
      ;;
  esac
  return 1
}

# 先 SIGTERM，最多等 3 秒，不退就 kill -9。只发 SIGTERM 会把卡住的进程留到下次启动。
kill_pid_hard() {
  local pid="$1" i=0
  kill -0 "$pid" 2>/dev/null || return 0
  kill "$pid" 2>/dev/null || true
  while [ "$i" -lt 10 ] && kill -0 "$pid" 2>/dev/null; do
    sleep 0.3
    i=$((i + 1))
  done
  if kill -0 "$pid" 2>/dev/null; then
    kill -9 "$pid" 2>/dev/null || true
    sleep 0.2
  fi
  return 0
}

free_port() {
  local port="$1" pid cmd left round=0
  # 多轮重试：进程收到 SIGKILL 后内核释放监听还要几十毫秒，
  # 且 nginx 这类会有 master/worker 两个 PID 先后被拉起，单轮扫描容易漏。
  while :; do
    for pid in $(port_pids "$port" | sort -u); do
      if [ -z "$pid" ]; then continue; fi
      if [ "$pid" = "$$" ] || [ "$pid" = "$PPID" ]; then continue; fi
      cmd="$(proc_cmd "$pid")"
      if is_own_proc "$cmd"; then
        warn "端口 $port 被上次残留的服务占用（PID=${pid}），停止后继续"
        warn "  $cmd"
        kill_pid_hard "$pid"
      elif [ "$KILL_FOREIGN_PORT" = "1" ]; then
        warn "端口 $port 被其他程序占用（PID=${pid}），按默认策略直接结束："
        warn "  $cmd"
        kill_pid_hard "$pid"
      else
        echo "端口 $port 被其他程序占用（PID=${pid}）：$cmd"
        echo "  请先停止它（或改用其他端口）后再运行；设 KILL_FOREIGN_PORT=1 可让脚本自动结束它"
        exit 1
      fi
    done
    left="$(port_pids "$port" | sort -u | tr '\n' ' ')"
    [ -n "${left// /}" ] || return 0
    round=$((round + 1))
    if [ "$round" -ge 3 ]; then
      echo "端口 $port 仍被占用（PID=${left}），已重试 $round 次仍未释放"
      echo "  手动处理：kill -9 $left"
      echo "  查看占用：ss -ltnp | grep :$port   或   lsof -i tcp:$port"
      exit 1
    fi
    warn "端口 $port 复查仍被占用（PID=${left}），重试第 $round 次"
    sleep 1
  done
}

# 端口之外的孤儿：上次被 kill -9 / SSH 断开 / tmux 关闭后留下来、已不监听端口仍在跑的进程。
# 不清理它们，下次同样会抢端口（尤其是 vite 换端口后 7788 空出来、老进程还攥着文件锁）。
cleanup_orphans() {
  local line pid cmd
  while IFS= read -r line; do
    pid="${line%% *}"
    cmd="${line#* }"
    if [ -z "$pid" ]; then continue; fi
    if [ "$pid" = "$$" ] || [ "$pid" = "$PPID" ]; then continue; fi
    case "$cmd" in *start.sh*) continue ;; esac
    is_own_proc "$cmd" || continue
    warn "清理上次残留进程（PID=${pid}）：$(printf '%.110s' "$cmd")"
    kill_pid_hard "$pid"
  done <<EOF
$(ps -eo pid=,command= 2>/dev/null || ps -eo pid=,args= 2>/dev/null || true)
EOF
  return 0
}

cleanup_ports_and_orphans() {
  local _port stage="${1:-启动前}"
  cleanup_orphans
  for _port in $PORT_LIST; do
    free_port "$_port"
  done
  info "  [$stage] 端口 $PORT_LIST 已确认空闲"
}

# apt 统一入口：优先使用脚本生成的国内源，不改动系统自带 sources
apt_do() { as_root env DEBIAN_FRONTEND=noninteractive apt-get "${APT_OPTS[@]}" "$@"; }

# ============================================================
# 包管理器检测与安装
# ============================================================
PKG_MGR=""
APT_UPDATED=0
detect_pkg_mgr() {
  if [ -n "$PKG_MGR" ]; then return 0; fi
  local m
  for m in apt-get dnf yum apk brew; do
    if command -v "$m" >/dev/null 2>&1; then PKG_MGR="$m"; return 0; fi
  done
  return 1
}

pkg_install() {
  detect_pkg_mgr || return 1
  case "$PKG_MGR" in
    apt-get)
      # 新机器 apt 索引通常是空的；只在本次运行里更新一次，避免多次安装重复等待
      if [ "$APT_UPDATED" != "1" ]; then
        apt_do update -qq >/dev/null 2>&1 || true
        APT_UPDATED=1
      fi
      apt_do install -y -qq "$@"
      ;;
    dnf) as_root dnf install -y "$@" ;;
    yum) as_root yum install -y "$@" ;;
    apk) as_root apk add --no-cache "$@" ;;
    brew) brew install "$@" ;;
    *) return 1 ;;
  esac
}

# 把系统软件源切到国内镜像：apt 用临时 sources，rpm/apk/pacman 改配置并备份
use_domestic_system_repos() {
  detect_pkg_mgr || return 0
  local os_id="" codename=""
  if [ -f /etc/os-release ]; then
    . /etc/os-release
    os_id="${ID:-}"
    codename="${VERSION_CODENAME:-${UBUNTU_CODENAME:-}}"
  fi
  case "$PKG_MGR" in
    apt-get)
      [ -n "$codename" ] || return 0
      APT_SOURCE_FILE="/tmp/catbus-apt-sources.list"
      case "$os_id" in
        ubuntu)
          cat > "$APT_SOURCE_FILE" <<EOF
deb $APT_MIRROR/ubuntu/ $codename main restricted universe multiverse
deb $APT_MIRROR/ubuntu/ $codename-updates main restricted universe multiverse
deb $APT_MIRROR/ubuntu/ $codename-security main restricted universe multiverse
EOF
          ;;
        debian)
          cat > "$APT_SOURCE_FILE" <<EOF
deb $APT_MIRROR/debian/ $codename main contrib non-free
deb $APT_MIRROR/debian/ $codename-updates main contrib non-free
deb $APT_MIRROR/debian-security/ $codename-security main contrib non-free
EOF
          ;;
        *) return 0 ;;
      esac
      APT_OPTS=(-o "Dir::Etc::sourcelist=$APT_SOURCE_FILE" -o Dir::Etc::sourceparts=- -o APT::Get::List-Cleanup=0)
      info "  系统软件源已切换为国内镜像：$APT_MIRROR"
      ;;
    dnf|yum)
      [ -d /etc/yum.repos.d ] || return 0
      mkdir -p /etc/yum.repos.d/catbus-backup
      local f
      for f in /etc/yum.repos.d/*.repo; do
        [ -f "$f" ] || continue
        [ -f "/etc/yum.repos.d/catbus-backup/$(basename "$f")" ] \
          || cp -p "$f" "/etc/yum.repos.d/catbus-backup/$(basename "$f")" 2>/dev/null || true
        sed -i \
          -e 's|https\?://dl\.rockylinux\.org/pub/rocky/|https://repo.huaweicloud.com/rocky/|g' \
          -e 's|https\?://download\.rockylinux\.org/pub/rocky/|https://repo.huaweicloud.com/rocky/|g' \
          -e 's|https\?://dl\.rockylinux\.org/pub/almalinux/|https://repo.huaweicloud.com/almalinux/|g' \
          -e 's|https\?://repo\.almalinux\.org/|https://repo.huaweicloud.com/almalinux/|g' \
          -E -e 's|^mirrorlist=.*repo=BaseOS.*|baseurl=https://repo.huaweicloud.com/rocky/$releasever/BaseOS/$basearch/os/|' \
          -E -e 's|^mirrorlist=.*repo=AppStream.*|baseurl=https://repo.huaweicloud.com/rocky/$releasever/AppStream/$basearch/os/|' \
          -E -e 's|^mirrorlist=.*repo=CRB.*|baseurl=https://repo.huaweicloud.com/rocky/$releasever/CRB/$basearch/os/|' \
          -E -e 's|^mirrorlist=https://mirrors\.almalinux\.org/mirrorlist/$releasever/baseos.*|baseurl=https://repo.huaweicloud.com/almalinux/$releasever/BaseOS/$basearch/os/|' \
          -E -e 's|^mirrorlist=https://mirrors\.almalinux\.org/mirrorlist/$releasever/appstream.*|baseurl=https://repo.huaweicloud.com/almalinux/$releasever/AppStream/$basearch/os/|' \
          -E -e 's|^mirrorlist=https://mirrors\.almalinux\.org/mirrorlist/$releasever/crb.*|baseurl=https://repo.huaweicloud.com/almalinux/$releasever/CRB/$basearch/os/|' \
          -E -e 's|^mirrorlist=.*centos.*|baseurl=https://mirrors.tuna.tsinghua.edu.cn/centos-stream/$releasever/BaseOS/$basearch/os/|' \
          "$f" 2>/dev/null || true
      done
      for f in /etc/yum.repos.d/epel*.repo; do
        [ -f "$f" ] || continue
        sed -i -E 's|^metalink=.*|baseurl=https://mirrors.tuna.tsinghua.edu.cn/epel/$releasever/Everything/$basearch/|' "$f" 2>/dev/null || true
      done
      for f in /etc/yum.repos.d/fedora*.repo; do
        [ -f "$f" ] || continue
        sed -i -E \
          -e '/^\[fedora\]/,/^\[/ s|^metalink=.*|baseurl=https://mirrors.aliyun.com/fedora/releases/$releasever/Everything/$basearch/os/|' \
          -e '/^\[updates\]/,/^\[/ s|^metalink=.*|baseurl=https://mirrors.aliyun.com/fedora/updates/$releasever/Everything/$basearch/|' \
          -e 's|https\?://download\.fedoraproject\.org/pub/fedora/linux/releases/|https://mirrors.aliyun.com/fedora/releases/|g' \
          -e 's|https\?://download\.fedoraproject\.org/pub/fedora/linux/updates/|https://mirrors.aliyun.com/fedora/updates/|g' \
          "$f" 2>/dev/null || true
      done
      for f in /etc/yum.repos.d/rpmfusion*.repo; do
        [ -f "$f" ] || continue
        sed -i -E \
          -e 's|^metalink=.*repo=free-el[^&]*.*|baseurl=https://mirrors.tuna.tsinghua.edu.cn/rpmfusion/free/el/updates/$releasever/$basearch/|' \
          -e 's|^metalink=.*repo=nonfree-el[^&]*.*|baseurl=https://mirrors.tuna.tsinghua.edu.cn/rpmfusion/nonfree/el/updates/$releasever/$basearch/|' \
          -e 's|https\?://download1\.rpmfusion\.org/free/el|https://mirrors.tuna.tsinghua.edu.cn/rpmfusion/free/el|g' \
          -e 's|https\?://mirrors\.rpmfusion\.org/free/el|https://mirrors.tuna.tsinghua.edu.cn/rpmfusion/free/el|g' \
          -e 's|https\?://download1\.rpmfusion\.org/nonfree/el|https://mirrors.tuna.tsinghua.edu.cn/rpmfusion/nonfree/el|g' \
          -e 's|https\?://mirrors\.rpmfusion\.org/nonfree/el|https://mirrors.tuna.tsinghua.edu.cn/rpmfusion/nonfree/el|g' \
          "$f" 2>/dev/null || true
      done
      info "  系统软件源已切换为国内镜像（备份：/etc/yum.repos.d/catbus-backup）"
      ;;
    apk)
      [ -f /etc/apk/repositories ] || return 0
      cp -p /etc/apk/repositories /etc/apk/repositories.catbus-backup 2>/dev/null || true
      sed -i -E 's|https?://dl-cdn\.alpinelinux\.org/alpine|https://mirrors.aliyun.com/alpine|g' /etc/apk/repositories 2>/dev/null || true
      info "  系统软件源已切换为国内镜像：https://mirrors.aliyun.com/alpine"
      ;;
    pacman)
      [ -f /etc/pacman.d/mirrorlist ] || return 0
      cp -p /etc/pacman.d/mirrorlist /etc/pacman.d/mirrorlist.catbus-backup 2>/dev/null || true
      grep -q 'mirrors.tuna.tsinghua.edu.cn/archlinux' /etc/pacman.d/mirrorlist \
        || sed -i '1i Server = https://mirrors.tuna.tsinghua.edu.cn/archlinux/$repo/os/$arch' /etc/pacman.d/mirrorlist 2>/dev/null || true
      info "  系统软件源已切换为国内镜像：清华 Archlinux"
      ;;
    brew)
      export HOMEBREW_BREW_GIT_REMOTE="${HOMEBREW_BREW_GIT_REMOTE:-https://mirrors.tuna.tsinghua.edu.cn/git/homebrew/brew.git}"
      export HOMEBREW_CORE_GIT_REMOTE="${HOMEBREW_CORE_GIT_REMOTE:-https://mirrors.tuna.tsinghua.edu.cn/git/homebrew/homebrew-core.git}"
      export HOMEBREW_API_DOMAIN="${HOMEBREW_API_DOMAIN:-https://mirrors.tuna.tsinghua.edu.cn/homebrew-bottles/api}"
      info "  Homebrew 已切换到清华镜像"
      ;;
  esac
}

# 从 GitHub 克隆时走国内代理（GIT_PROXY 设为空则直连）
git_clone_mirror() {
  local repo="$1" dest="$2"
  if [ -n "$GIT_PROXY" ]; then
    git clone --depth 1 "${GIT_PROXY}${repo}" "$dest"
  else
    git clone --depth 1 "$repo" "$dest"
  fi
}

# 确保命令存在：缺失时自动装；装不上返回 1 由调用方决定是否致命
ensure_cmd() {
  local cmd="$1"
  shift
  if command -v "$cmd" >/dev/null 2>&1; then return 0; fi
  info "  安装 $cmd ..."
  pkg_install "$@" >/dev/null 2>&1 || true
  command -v "$cmd" >/dev/null 2>&1
}

# ============================================================
# Node.js（项目 + OpenMediaCrawl 都需要 >= 22）
# ============================================================
node_ok() {
  local ver major minor patch
  ver="$(node -v 2>/dev/null || true)"
  ver="${ver#v}"
  [ -n "$ver" ] || return 1
  major="${ver%%.*}"
  minor="$(printf '%s' "$ver" | cut -d. -f2)"; minor="${minor:-0}"
  patch="$(printf '%s' "$ver" | cut -d. -f3 | cut -d- -f1)"; patch="${patch:-0}"
  # OpenMediaCrawl engines: ^22.22.2 || ^24.15.0 || >=26.0.0
  [ "$major" -ge 26 ] 2>/dev/null && return 0
  [ "$major" -eq 24 ] && [ "$minor" -ge 15 ] && return 0
  [ "$major" -eq 22 ] && { [ "$minor" -gt 22 ] || { [ "$minor" -eq 22 ] && [ "$patch" -ge 2 ]; }; } && return 0
  return 1
}

ensure_node() {
  # 支持 NODE_BIN 环境变量指定自定义 Node.js 路径（沙箱/受限环境）
  if [ -n "${NODE_BIN:-}" ] && [ -x "$NODE_BIN" ]; then
    ln -sf "$NODE_BIN" /usr/local/bin/node 2>/dev/null || true
    ln -sf "$(dirname "$NODE_BIN")/npm" /usr/local/bin/npm 2>/dev/null || true
    ln -sf "$(dirname "$NODE_BIN")/npx" /usr/local/bin/npx 2>/dev/null || true
  fi
  if command -v node >/dev/null 2>&1 && node_ok; then
    info "  Node.js $(node -v) 已就绪"
    return 0
  fi
  info "  安装 Node.js ${NODE_VERSION}（国内镜像：${NODE_MIRROR}）..."
  local installed=0 arch="" mirror="" ext="" tarball
  case "$(uname -m)" in
    x86_64|amd64) arch=x64 ;;
    aarch64|arm64) arch=arm64 ;;
    armv7l) arch=armv7l ;;
    ppc64le) arch=ppc64le ;;
    s390x) arch=s390x ;;
  esac
  if [ -n "$arch" ] && command -v curl >/dev/null 2>&1; then
    # 先国内镜像、再官方 CDN；每个源都试 .tar.xz 和 .tar.gz，避免单一路径挂掉就放弃
    for mirror in "$NODE_MIRROR" "https://nodejs.org/dist"; do
      [ "$installed" = "1" ] && break
      for ext in xz gz; do
        tarball="node-$NODE_VERSION-linux-$arch.tar.$ext"
        if curl -fsSL "$mirror/$NODE_VERSION/$tarball" -o "/tmp/$tarball" 2>/dev/null \
          && tar -xf "/tmp/$tarball" -C /usr/local --strip-components=1 2>/dev/null; then
          installed=1
          break
        fi
      done
      rm -f "/tmp/node-$NODE_VERSION-linux-$arch.tar.xz" "/tmp/node-$NODE_VERSION-linux-$arch.tar.gz"
    done
  fi
  if [ "$installed" != "1" ]; then
    warn "  Node 镜像安装失败，改用系统包管理器（系统源已切国内镜像）"
    pkg_install nodejs npm >/dev/null 2>&1 || true
    installed=$(command -v node >/dev/null 2>&1 && echo 1 || echo 0)
  fi
  if [ "$installed" = "1" ] && node_ok; then
    info "  Node.js $(node -v) 安装完成"
    return 0
  fi
  warn "Node.js 22+ 自动安装失败（可能需要 root 权限或网络访问）"
  echo "    手动安装方法："
  echo "    curl -fsSL $NODE_MIRROR/$NODE_VERSION/node-$NODE_VERSION-linux-x64.tar.xz | tar -xJ -C /usr/local --strip-components=1"
  echo "    或：apt-get install -y nodejs npm / dnf install -y nodejs npm（系统源已切国内镜像）"
  return 1
}

ensure_npm() {
  command -v npm >/dev/null 2>&1 && return 0
  info "  安装 npm ..."
  pkg_install npm >/dev/null 2>&1 || true
  if command -v npm >/dev/null 2>&1; then
    info "  npm $(npm -v) 安装完成"
    return 0
  fi
  warn "npm 自动安装失败，请随 Node.js 一起安装"; return 1
}

# ============================================================
# Python 3.12+ / pip（Voxtral 需 3.12+；网页版发布需 3.11+；better-sqlite3 编译也需要）
# 优先选 3.12+：这样 Voxtral 配音开箱可用；只有 3.11 时其余功能可用但 Voxtral 自动跳过
# ============================================================
PYTHON_CMD=""

# 从候选命令里挑版本最高的满足 3.11+ 的解释器。
# 具名解释器（python3.13/3.12/3.11）优先于裸 python3：PATH 里的 python3 可能被工具链
# （如 WorkBuddy、conda、pyenv）劫持到用户级虚拟环境，依赖装进去后换机/换 shell 就丢。
set_python_cmd() {
  local c
  for c in python3.13 python3.12 python3.11 python3; do
    if command -v "$c" >/dev/null 2>&1 \
      && "$c" -c 'import sys; raise SystemExit(0 if sys.version_info >= (3, 11) else 1)' >/dev/null 2>&1; then
      PYTHON_CMD="$c"
      return 0
    fi
  done
  PYTHON_CMD="$(command -v python3 || true)"
}

python311_ok() {
  [ -n "$PYTHON_CMD" ] || set_python_cmd
  [ -n "$PYTHON_CMD" ] && "$PYTHON_CMD" -c 'import sys; raise SystemExit(0 if sys.version_info >= (3, 11) else 1)' >/dev/null 2>&1
}

python312_ok() {
  [ -n "$PYTHON_CMD" ] || set_python_cmd
  [ -n "$PYTHON_CMD" ] && "$PYTHON_CMD" -c 'import sys; raise SystemExit(0 if sys.version_info >= (3, 12) else 1)' >/dev/null 2>&1
}

# 安装策略：优先 3.12（Voxtral 可用），装不上再退 3.11，最后退回系统 python3
python_install_packages() {
  case "$(detect_pkg_mgr && echo "$PKG_MGR")" in
    apt-get)
      # Ubuntu 24.04+/Debian bookworm 自带 3.12；老系统先试 deadsnakes 常见的 3.12 包名
      if pkg_install python3.12 python3.12-venv python3.12-pip >/dev/null 2>&1 && command -v python3.12 >/dev/null 2>&1; then
        return 0
      fi
      pkg_install python3.11 python3.11-venv python3.11-pip >/dev/null 2>&1 || true
      pkg_install python3 python3-pip python3-venv >/dev/null 2>&1 || true
      ;;
    dnf|yum) pkg_install python3.12 python3.12-pip >/dev/null 2>&1 || pkg_install python3 python3-pip >/dev/null 2>&1 || true ;;
    apk) pkg_install python3 py3-pip >/dev/null 2>&1 || true ;;
    brew) pkg_install python@3.12 >/dev/null 2>&1 || true; brew link --overwrite python@3.12 >/dev/null 2>&1 || true ;;
  esac
  return 0
}

ensure_python() {
  set_python_cmd
  if python311_ok; then
    info "  Python $($PYTHON_CMD --version 2>&1 | sed 's/^Python //') 已就绪"
    python312_ok || warn "当前 Python < 3.12，Voxtral 配音将自动跳过并改用外部 OpenAI 兼容 TTS"
    return 0
  fi
  warn "未检测到 Python 3.11+（当前：$(python3 --version 2>&1 | sed 's/^Python //')），尝试安装 ..."
  python_install_packages
  set_python_cmd
  if python311_ok; then
    info "  Python $($PYTHON_CMD --version 2>&1 | sed 's/^Python //') 安装完成"
    python312_ok || warn "安装到 Python 3.11（< 3.12），Voxtral 配音将自动跳过并改用外部 OpenAI 兼容 TTS"
    return 0
  fi
  warn "Python 3.11+ 安装失败（当前：$(python3 --version 2>&1 | sed 's/^Python //')），网页版发布不可用，其余功能不受影响"
  return 1
}

# pip 探测与引导：Debian/Ubuntu 的 PEP 668 环境里，系统 Python 可能不带 pip，
# 且 `python3.13` 这种具名解释器不会自动从 `python3-pip` 拿到 pip。必须按选中的
# 解释器逐个验证，不能只看 `python3 -m pip`。
pip_ok() {
  [ -n "$PYTHON_CMD" ] || set_python_cmd
  [ -n "$PYTHON_CMD" ] && "$PYTHON_CMD" -m pip --version >/dev/null 2>&1
}

ensure_pip() {
  if pip_ok; then
    info "  pip 已就绪（$("$PYTHON_CMD" -m pip --version 2>&1 | awk '{print $1, $2}')）"
    return 0
  fi
  info "  当前 Python 缺少 pip，尝试安装 ..."
  local pyver=""
  pyver="$("$PYTHON_CMD" -c 'import sys; print("%d.%d" % sys.version_info[:2])' 2>/dev/null || true)"
  # 1) 系统包优先：apt/dnf 安装的 pip 与解释器天然匹配，也符合 PEP 668 管理方式
  if [ -n "$pyver" ]; then
    pkg_install "python${pyver}-pip" "python${pyver}-venv" >/dev/null 2>&1 || true
  fi
  pkg_install python3-pip python3-venv >/dev/null 2>&1 || true
  if pip_ok; then
    info "  pip 安装完成（系统包）"
    return 0
  fi
  # 2) ensurepip（部分系统把 ensurepip 拆在 python3-venv 包里，上一步已尝试装）
  if "$PYTHON_CMD" -m ensurepip --upgrade >/dev/null 2>&1 \
    || "$PYTHON_CMD" -m ensurepip >/dev/null 2>&1; then
    if pip_ok; then
      info "  pip 安装完成（ensurepip）"
      return 0
    fi
  fi
  # 3) get-pip.py：必须带 PIP_BREAK_SYSTEM_PACKAGES=1，否则 Debian PEP 668 会拒绝安装
  if command -v curl >/dev/null 2>&1; then
    if curl -fsSL "$PIP_BOOTSTRAP_URL" -o /tmp/get-pip.py 2>/dev/null \
      || curl -fsSL "https://bootstrap.pypa.io/get-pip.py" -o /tmp/get-pip.py 2>/dev/null; then
      if PIP_BREAK_SYSTEM_PACKAGES=1 "$PYTHON_CMD" /tmp/get-pip.py --quiet --index-url "$PIP_MIRROR" >/dev/null 2>&1 \
        || PIP_BREAK_SYSTEM_PACKAGES=1 "$PYTHON_CMD" /tmp/get-pip.py --quiet --index-url "$PIP_MIRROR_FALLBACK" >/dev/null 2>&1; then
        if pip_ok; then
          info "  pip 安装完成（get-pip.py）"
          return 0
        fi
      fi
    fi
  fi
  warn "pip 安装失败：$("$PYTHON_CMD" --version 2>&1) 无可用 pip"
  warn "  手工修复：$PYTHON_CMD -m ensurepip --upgrade"
  warn "  或：curl -fsSL $PIP_BOOTSTRAP_URL -o /tmp/get-pip.py && PIP_BREAK_SYSTEM_PACKAGES=1 $PYTHON_CMD /tmp/get-pip.py"
  return 1
}

pip_install() {
  local pkg="$1"
  local args=(--break-system-packages)
  local pip_log
  # 先确保 pip 可用，避免把 "No module named pip" 当成包本身安装失败；
  # 正常情况 pip 已在主流程引导过，这里只在缺失时才动作，避免重复刷日志。
  if ! pip_ok && ! ensure_pip; then
    warn "    $pkg 安装失败：pip 不可用"
    return 1
  fi
  if pip_log="$("$PYTHON_CMD" -m pip install "${args[@]}" --index-url "$PIP_MIRROR" "$pkg" 2>&1)"; then
    info "    $pkg 安装成功"
    return 0
  fi
  # 主镜像失败，尝试备用国内镜像（不再回退海外 PyPI）
  if pip_log="$("$PYTHON_CMD" -m pip install "${args[@]}" --index-url "$PIP_MIRROR_FALLBACK" "$pkg" 2>&1)"; then
    info "    $pkg 安装成功（备用国内镜像）"
    return 0
  fi
  # 都失败：打印详细错误日志，并返回失败（不能让调用方误报「就绪」）
  warn "    $pkg 安装失败，错误详情："
  echo "$pip_log" | tail -20 | sed 's/^/      /'
  return 1
}

# ============================================================
# 编译工具链 + ffmpeg
# ============================================================
ensure_build_tools() {
  # better-sqlite3 在没有对应预编译包的平台会现场编译
  if [ "$(uname -s)" = "Darwin" ]; then
    command -v cc >/dev/null 2>&1 && { info "  Xcode 命令行工具已就绪"; return 0; }
    xcode-select -p >/dev/null 2>&1 || warn "缺少 Xcode 命令行工具（xcode-select --install），better-sqlite3 可能无法编译"
    return 0
  fi
  if command -v make >/dev/null 2>&1 && { command -v g++ >/dev/null 2>&1 || command -v gcc >/dev/null 2>&1; }; then
    info "  编译工具链已就绪"
    return 0
  fi
  info "  安装编译工具链 ..."
  case "$(detect_pkg_mgr && echo "$PKG_MGR")" in
    apt-get) pkg_install build-essential python3 >/dev/null 2>&1 || true ;;
    dnf|yum) pkg_install gcc gcc-c++ make python3 >/dev/null 2>&1 || true ;;
    apk) pkg_install build-base python3 >/dev/null 2>&1 || true ;;
    *) : ;;
  esac
  if command -v make >/dev/null 2>&1 && { command -v g++ >/dev/null 2>&1 || command -v gcc >/dev/null 2>&1; }; then
    info "  编译工具链安装完成"
  else
    warn "gcc/make 自动安装失败，better-sqlite3 在无预编译包的平台上可能无法编译"
  fi
  return 0
}

ensure_ffmpeg() {
  command -v ffmpeg >/dev/null 2>&1 && { info "  ffmpeg $(ffmpeg -version 2>&1 | head -1 | awk '{print $3}') 已就绪"; return 0; }
  info "  安装 ffmpeg ..."
  # 按系统类型选择安装命令
  if [ -f /etc/os-release ]; then
    . /etc/os-release
    case "$ID" in
      ubuntu|debian)
        apt_do update -qq >/dev/null 2>&1 || true
        apt_do install -y -qq ffmpeg >/dev/null 2>&1 || true
        ;;
      rocky|almalinux|centos|rhel)
        # EL9 需要 EPEL + CRB + RPM Fusion（free/nonfree）源才能装 ffmpeg
        as_root dnf install -y epel-release >/dev/null 2>&1 || true
        for f in /etc/yum.repos.d/epel*.repo; do
          [ -f "$f" ] || continue
          sed -i -E 's|^metalink=.*|baseurl=https://mirrors.tuna.tsinghua.edu.cn/epel/$releasever/Everything/$basearch/|' "$f" 2>/dev/null || true
        done
        as_root dnf config-manager --set-enabled crb >/dev/null 2>&1 || true
        as_root dnf install -y --nogpgcheck \
          https://mirrors.tuna.tsinghua.edu.cn/rpmfusion/free/el/rpmfusion-free-release-9.noarch.rpm \
          https://mirrors.tuna.tsinghua.edu.cn/rpmfusion/nonfree/el/rpmfusion-nonfree-release-9.noarch.rpm >/dev/null 2>&1 || true
        # 新装的 release 包会自带上游 repo 地址，立刻改回清华源
        for f in /etc/yum.repos.d/rpmfusion*.repo; do
          [ -f "$f" ] || continue
          sed -i -E \
            -e 's|^metalink=.*repo=free-el[^&]*.*|baseurl=https://mirrors.tuna.tsinghua.edu.cn/rpmfusion/free/el/updates/$releasever/$basearch/|' \
            -e 's|^metalink=.*repo=nonfree-el[^&]*.*|baseurl=https://mirrors.tuna.tsinghua.edu.cn/rpmfusion/nonfree/el/updates/$releasever/$basearch/|' \
            -e 's|https?://download1\.rpmfusion\.org/free/el|https://mirrors.tuna.tsinghua.edu.cn/rpmfusion/free/el|g' \
            -e 's|https?://mirrors\.rpmfusion\.org/free/el|https://mirrors.tuna.tsinghua.edu.cn/rpmfusion/free/el|g' \
            -e 's|https?://download1\.rpmfusion\.org/nonfree/el|https://mirrors.tuna.tsinghua.edu.cn/rpmfusion/nonfree/el|g' \
            -e 's|https?://mirrors\.rpmfusion\.org/nonfree/el|https://mirrors.tuna.tsinghua.edu.cn/rpmfusion/nonfree/el|g' \
            "$f" 2>/dev/null || true
        done
        as_root dnf install -y ffmpeg ffmpeg-libs >/dev/null 2>&1 || true
        as_root dnf install -y ffmpeg ffmpeg-libs ffmpeg-devel >/dev/null 2>&1 || true
        ;;
      fedora)
        as_root dnf install -y ffmpeg ffmpeg-devel >/dev/null 2>&1 || true
        ;;
      arch|manjaro)
        as_root pacman -Syu --noconfirm ffmpeg >/dev/null 2>&1 || true
        ;;
      alpine)
        as_root apk update >/dev/null 2>&1 || true
        as_root apk add ffmpeg >/dev/null 2>&1 || true
        ;;
      *)
        # 回退到 pkg_install
        pkg_install ffmpeg >/dev/null 2>&1 || true
        ;;
    esac
  else
    pkg_install ffmpeg >/dev/null 2>&1 || true
  fi
  if command -v ffmpeg >/dev/null 2>&1; then
    info "  ffmpeg 安装完成"
    return 0
  fi
  warn "ffmpeg 自动安装失败，视频切片功能将不可用，其余不受影响"
  echo "    手动安装方法："
  case "$PKG_MGR" in
    apt-get) echo "    apt-get update && apt-get install -y ffmpeg" ;;
    dnf)
      echo "    dnf install -y epel-release"
      echo "    dnf config-manager --set-enabled crb"
      echo "    dnf install -y --nogpgcheck https://mirrors.tuna.tsinghua.edu.cn/rpmfusion/free/el/rpmfusion-free-release-9.noarch.rpm https://mirrors.tuna.tsinghua.edu.cn/rpmfusion/nonfree/el/rpmfusion-nonfree-release-9.noarch.rpm"
      echo "    dnf install -y ffmpeg ffmpeg-libs ffmpeg-devel"
      ;;
    yum) echo "    yum install -y ffmpeg" ;;
    apk) echo "    apk add --no-cache ffmpeg" ;;
    brew) echo "    brew install ffmpeg" ;;
    *) echo "    请根据系统包管理器手动安装 ffmpeg" ;;
  esac
  return 1
}

# ============================================================
# Nginx（前端静态托管；装不上时 start.sh 回退 vite 开发模式）
# ============================================================
ensure_nginx() {
  if command -v nginx >/dev/null 2>&1; then
    info "  nginx 已就绪"
    return 0
  fi
  info "  安装 nginx ..."
  pkg_install nginx >/dev/null 2>&1 || true
  if command -v nginx >/dev/null 2>&1; then
    # Debian/Ubuntu 的包安装后会自动拉起一个系统 nginx（默认站点监听 80）。
    # 本脚本用自己渲染的 runtime 配置另起实例，多出来的默认实例既白占 worker，
    # 又平白多开一个对外端口，装完立刻停掉（只停本次安装带起来的，不动用户既有站点）。
    systemctl stop nginx >/dev/null 2>&1 || nginx -s stop >/dev/null 2>&1 || true
    info "  nginx 安装完成（已停掉系统默认实例，改用项目内配置）"
    return 0
  fi
  warn "nginx 自动安装失败，前端将回退 vite 开发模式"; return 1
}

# ============================================================
# 依赖安装与构建
# ============================================================
# npm 安装统一入口：默认走阿里 npmmirror，可用 NPM_REGISTRY 覆盖
npm_do_install() {
  local dir="$1" mode="$2"
  shift 2
  local extra=("$@")
  local args=(--no-audit --no-fund)
  [ -n "$NPM_REGISTRY" ] && args+=(--registry "$NPM_REGISTRY")
  args+=("${extra[@]}")
  ( cd "$dir" && npm "$mode" "${args[@]}" )
}

# 构建工具按平台分发原生二进制（可选依赖）：vite 8+ 用 rolldown，vite 5~7 用 rollup。
# node_modules 从其他平台拷贝过来时（如 mac 与容器共用同一个目录）会缺当前平台的包，
# vite build 直接报 "Cannot find module @rolldown/binding-*" / MODULE_NOT_FOUND。
# 输出当前平台“应存在”的候选包名（linux 的 gnu/musl 都列出，命中任一即可）；
# 对应工具链没装（目录不存在）时不输出，避免对旧版项目误判。
native_pkg_candidates() {
  local nm="$1" os arch
  os="$(uname -s | tr '[:upper:]' '[:lower:]')"
  arch="$(uname -m)"
  case "$arch" in
    x86_64|amd64) arch=x64 ;;
    aarch64|arm64) arch=arm64 ;;
    armv7l) arch=arm ;;
    ppc64le) arch=ppc64 ;;
    s390x) arch=s390x ;;
    *) return 0 ;;
  esac
  if [ -d "$nm/rolldown" ]; then
    case "$os" in
      linux) printf '%s\n' "@rolldown/binding-linux-$arch-gnu" "@rolldown/binding-linux-$arch-musl" ;;
      win32) printf '%s\n' "@rolldown/binding-win32-$arch-msvc" ;;
      *) printf '%s\n' "@rolldown/binding-$os-$arch" ;;
    esac
  fi
  if [ -d "$nm/rollup" ]; then
    case "$os" in
      linux) printf '%s\n' "@rollup/rollup-linux-$arch-gnu" "@rollup/rollup-linux-$arch-musl" ;;
      *) printf '%s\n' "@rollup/rollup-$os-$arch" ;;
    esac
  fi
  return 0
}

# 原生绑定是否齐备。没有构建工具链（依赖还没装）时视为齐备，交给安装分支处理。
native_ok() {
  local nm="$1" pkg any=0 found=0
  while IFS= read -r pkg; do
    [ -n "$pkg" ] || continue
    any=1
    [ -d "$nm/$pkg" ] && found=1
  done <<EOF
$(native_pkg_candidates "$nm")
EOF
  [ "$any" = "0" ] && return 0
  [ "$found" = "1" ]
}

npm_install_dir() {
  local rel="$1"
  local dir="$ROOT/$rel"
  [ -d "$dir" ] || die "目录不存在：$rel"
  local nm="$dir/node_modules"
  # node_modules 已存在且 package.json / package-lock.json 都没变过才跳过；
  # 新增依赖时 lock 文件会先于 node_modules 更新，必须重装，否则新包缺失导致构建失败。
  if [ -d "$nm" ] \
     && [ ! "$dir/package.json" -nt "$nm" ] \
     && [ ! "$dir/package-lock.json" -nt "$nm" ]; then
    native_ok "$nm" && return 0
    # 跨平台共用 node_modules 时只缺当前平台的原生包：单独补装这几个即可。
    # 不能直接 npm ci —— 那会删掉另一个平台刚装好的包，两边每次启动都互相覆盖重装。
    local missing="" pkg
    while IFS= read -r pkg; do
      [ -n "$pkg" ] || continue
      [ -d "$nm/$pkg" ] || missing="$missing $pkg"
    done <<EOF
$(native_pkg_candidates "$nm")
EOF
    if [ -n "${missing// /}" ]; then
      info "  补齐 $rel 的平台原生依赖：$missing"
      # shellcheck disable=SC2086  # 包名不含空格，按空格拆分即可
      npm_do_install "$dir" install --no-save --no-package-lock $missing >/dev/null 2>&1 || true
      native_ok "$nm" && return 0
      warn "  $rel 平台原生依赖补装失败，改为全量重装"
    fi
  fi
  info "  安装 $rel 依赖 ..."
  # FORCE_REINSTALL_DEPS=1：删除 node_modules 全量重装（依赖装歪、缓存中毒时用）
  if [ "${FORCE_REINSTALL_DEPS:-0}" = "1" ] && [ -d "$dir/node_modules" ]; then
    info "    FORCE_REINSTALL_DEPS=1，删除 $rel/node_modules 后重装 ..."
    rm -rf "$dir/node_modules"
  fi
  # 前端使用 --include=optional，确保平台相关的可选依赖（rolldown / rollup 的当前平台绑定）一定装上
  local extra=()
  [ "$rel" = "frontend" ] && extra+=(--include=optional)
  if [ -f "$dir/package-lock.json" ]; then
    npm_do_install "$dir" ci "${extra[@]}" \
      || npm_do_install "$dir" install "${extra[@]}" \
      || die "$rel 依赖安装失败（可检查网络，或设 NPM_REGISTRY 换镜像源）"
  else
    npm_do_install "$dir" install "${extra[@]}" || die "$rel 依赖安装失败（可检查网络，或设 NPM_REGISTRY 换镜像源）"
  fi
}

build_dir() {
  local rel="$1"
  # 产物每次构建前删除：时间戳判断（git checkout / 拷贝可能保留旧 mtime）不可靠，
  # 宁可贵几秒重编，也不让旧产物混入（代码改了却显示老数据）
  info "  清理 $rel 旧构建产物..."
  rm -rf "$ROOT/$rel/dist"
  info "  构建 $rel ..."
  ( cd "$ROOT/$rel" && npm run build ) || die "$rel 构建失败"
}

# ============================================================
# 前端构建（同一份源码按 VITE_APP_MODE 出两个产物目录）
# ============================================================
# 构建前删除旧产物：代码改了但 dist 没重建时，nginx 会继续吐旧文件（"老数据"）。
# vite 产物带内容哈希，删掉重建即可，不影响依赖。
purge_frontend_dist() {
  info "  清理前端旧构建产物（dist / dist-admin）..."
  rm -rf "$ROOT/frontend/dist" "$ROOT/frontend/dist-admin"
}

build_frontend() {
  purge_frontend_dist
  info "  构建前端（客户端 + 管理端）..."
  # 第一次尝试：标准构建
  if ( cd "$ROOT/frontend" && VITE_APP_MODE=client npm run build ) && ( cd "$ROOT/frontend" && VITE_APP_MODE=admin npm run build ); then
    return 0
  fi
  # 回退：修复可选平台依赖后重试
  # npm 的可选依赖（rolldown / rollup 的当前平台绑定）有时没装上，导致 vite build 启动打包器失败
  info "  标准构建失败，尝试修复可选依赖后重试..."
  ( cd "$ROOT/frontend" && npm install --include=optional --no-save --no-audit --no-fund --registry "$NPM_REGISTRY" ) >/dev/null 2>&1 || true
  ( cd "$ROOT/frontend" && VITE_APP_MODE=client npm run build ) || die "前端构建失败"
  ( cd "$ROOT/frontend" && VITE_APP_MODE=admin npm run build ) || die "管理端构建失败"
}

# ============================================================
# 角色参考库子应用（embedded/pose-costume）
# ============================================================
# nginx 的 /pose-costume/ 直接 alias 到 embedded/pose-costume/dist，
# 不再把产物拷进 frontend/dist —— 所以这里必须自己构建：
# 全新克隆时 dist 不存在（已 gitignore），漏了这步整页 404/破图。
build_pose_costume() {
  local dir="$ROOT/embedded/pose-costume"
  if [ ! -f "$dir/package.json" ]; then
    warn "未找到 embedded/pose-costume，角色参考库不可用（其余功能不受影响）"
    return 0
  fi
  npm_install_dir "embedded/pose-costume" || { warn "子应用依赖安装失败，角色参考库可能不可用"; return 1; }
  if [ -f "$dir/dist/index.html" ] \
     && [ -z "$(find "$dir/src" -name '*.ts*' -newer "$dir/dist/index.html" -print -quit 2>/dev/null)" ]; then
    info "  角色参考库子应用已是最新，跳过构建"
    return 0
  fi
  info "  构建角色参考库子应用（embedded/pose-costume）..."
  ( cd "$dir" && npm run build ) || { warn "子应用构建失败，/pose-costume/ 将不可用"; return 1; }
  [ -f "$dir/dist/index.html" ] || { warn "子应用构建后仍缺 dist/index.html"; return 1; }
  return 0
}

# nginx 静态托管：渲染模板为运行时配置并以前台子进程启动（随脚本退出一起停）
start_nginx() {
  local conf="$LOG_DIR/nginx.runtime.conf"
  # worker 用户与项目属主一致，避免家目录权限导致静态文件 404
  # TLS 模式（NGINX_TLS=1 + TLS_CERT/TLS_KEY）：用 HTTPS 模板，开启 HSTS 与 80→443 跳转；
  # 证书路径必须是本机可读的 PEM 全链 / 私钥；未配齐时降级到明文模板并给出警告。
  if [ "${NGINX_TLS:-0}" = "1" ]; then
    if [ -n "${TLS_CERT:-}" ] && [ -n "${TLS_KEY:-}" ] && [ -r "$TLS_CERT" ] && [ -r "$TLS_KEY" ]; then
      sed -e "s|__ROOT__|$ROOT|g" -e "s|__NGINX_USER__|$(id -un)|g" \
        -e "s|__TLS_CERT__|$TLS_CERT|g" -e "s|__TLS_KEY__|$TLS_KEY|g" \
        "$ROOT/frontend/nginx.tls.conf.template" > "$conf" || return 1
      info "  TLS 已启用（HSTS + 443/8443），证书：$TLS_CERT"
    else
      warn "NGINX_TLS=1 但 TLS_CERT/TLS_KEY 未配置或不可读，已降级为明文 HTTP；生产环境请配齐证书"
      sed -e "s|__ROOT__|$ROOT|g" -e "s|__NGINX_USER__|$(id -un)|g" \
        "$ROOT/frontend/nginx.conf.template" > "$conf" || return 1
    fi
  else
    sed -e "s|__ROOT__|$ROOT|g" -e "s|__NGINX_USER__|$(id -un)|g" \
      "$ROOT/frontend/nginx.conf.template" > "$conf" || return 1
  fi
  nginx -t -c "$conf" >/dev/null 2>&1 || return 1
  # daemon off 是必须的：默认 daemon on 时 nginx 会先 fork 一个后台 master 再让前台父进程退出，
  # 于是 $! 拿到的是一个立刻退出的 PID —— 退出时杀不到 nginx，master+worker 继续占着
  # 7788/8899，下次启动就被判定为「端口被上次残留的服务占用」。前台运行后 PID 才是真 master。
  nginx -c "$conf" -g 'daemon off;' >"$LOG_DIR/nginx.log" 2>&1 &
  local pid=$!
  # 启动后必须确认进程还活着：7788/8899 被别的程序占住或配置有误时 nginx 会立刻退出，
  # 以前不检查会照样打印「静态托管已启动」，实际访问到的是别的应用。
  local i=0
  while [ "$i" -lt 10 ]; do
    if ! kill -0 "$pid" 2>/dev/null; then
      warn "nginx 启动即退出（7788/8899 可能被占用），详见 $LOG_DIR/nginx.log"
      return 1
    fi
    sleep 0.2
    i=$((i + 1))
  done
  PIDS+=("$pid")
  printf '  %-12s PID=%-8s log=%s\n' "nginx" "$pid" "$LOG_DIR/nginx.log"
}

# vite 开发模式（nginx 不可用时的回退）
start_vite_frontends() {
  start_service client bash -c "cd '$ROOT/frontend' && VITE_APP_MODE=client exec ./node_modules/.bin/vite"
  start_service admin bash -c "cd '$ROOT/frontend' && VITE_APP_MODE=admin exec ./node_modules/.bin/vite"
}

# ============================================================
# 服务进程管理
# ============================================================
start_service() {
  local name="$1"
  shift
  "$@" >"$LOG_DIR/$name.log" 2>&1 &
  local pid=$!
  PIDS+=("$pid")
  printf '  %-12s PID=%-8s log=%s\n' "$name" "$pid" "$LOG_DIR/$name.log"
}

stop_all() {
  local code=$? pid i alive
  # 清理期间屏蔽再次 Ctrl+C：连按两次会把 trap 打断，子进程就成了下次启动的「残留」
  trap '' INT TERM
  echo ""
  echo "正在停止全部服务..."
  for pid in "${PIDS[@]:-}"; do
    [ -n "$pid" ] && kill "$pid" 2>/dev/null || true
  done
  # 最多等 4 秒优雅退出，之后强杀。以前只发 SIGTERM 就 wait，卡住的进程会一直攥着
  # 6677/7788，下次启动必须先靠端口清理兜底 —— 干净退出一次，下次启动才不会报占用。
  i=0
  while [ "$i" -lt 16 ]; do
    alive=0
    for pid in "${PIDS[@]:-}"; do
      if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then alive=1; fi
    done
    if [ "$alive" = "0" ]; then break; fi
    sleep 0.25
    i=$((i + 1))
  done
  for pid in "${PIDS[@]:-}"; do
    if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
      kill -9 "$pid" 2>/dev/null || true
    fi
  done
  wait 2>/dev/null || true
  # 兜底：python worker / nginx worker / chromium 这类孙进程逃逸时按端口再清一遍。
  # 放在子 shell 里跑，避免 free_port 内部的 exit 影响本次退出码。
  for pid in $PORT_LIST; do
    ( free_port "$pid" ) >/dev/null 2>&1 || true
  done
  return "$code"
}

trap stop_all EXIT
trap 'exit 0' INT TERM

wait_http() {
  local url="$1" label="$2" i code
  # 本机健康检查必须 --noproxy：服务器/容器常带 HTTP_PROXY，curl 会把 127.0.0.1 也交给代理，
  # 拿到的是代理那边某个无关应用的响应（可能 2xx 假成功，也可能直接假失败）。
  # 同时只认 2xx：3xx 说明命中的不是本项目页面（比如别的应用把 / 重定向走）。
  for i in $(seq 1 120); do
    code="$(curl -s -o /dev/null -w '%{http_code}' --noproxy '*' -m 5 "$url" 2>/dev/null || true)"
    case "$code" in
      2??) echo "  $label 已就绪"; return 0 ;;
    esac
    sleep 0.5
  done
  echo "  $label 启动超时（最后状态码：${code:-无响应}），请查看日志目录：$LOG_DIR"
  return 1
}

# ---- Voxtral TTS：本地语音合成引擎（支持中文高质量语音）----
install_voxtral() {
  if ! python311_ok; then
    warn "未检测到 Python 3.11+，跳过 Voxtral（配音功能不可用，其余不受影响）"
    return 0
  fi
  if ! "$PYTHON_CMD" -c 'import sys; sys.exit(0 if sys.version_info >= (3, 12) else 1)' 2>/dev/null; then
    warn "Voxtral 需要 Python 3.12+，当前版本不满足；可改用外部 OpenAI 兼容 TTS 模型"
    return 0
  fi
  info "  安装 Voxtral TTS（PyPI: voxtral-tts，本地语音合成）..."
  pip_install voxtral-tts
  if "$PYTHON_CMD" -c 'import voxtral' 2>/dev/null; then
    info "  Voxtral TTS 就绪：配音时由 API 进程直调 Python worker（无独立端口）"
  else
    warn "voxtral-tts 安装失败或 import 不可用，配音将回退到外部 TTS 模型"
  fi
}

# ---- 视频拆解引擎：rea-video（源码内嵌，后端 spawn 直调）----
# 源码在 backend/services/rea-video/，依赖装进它自己的 .venv，
# 后端用 spawn 调 .venv/bin/rea-video，没有独立进程、没有额外端口。
# 这里只负责「已装则秒过、没装则装一次」，REA_VIDEO_AUTO_INSTALL=0 可整体跳过。
rea_video_ok() {
  [ -x "$ROOT/backend/services/rea-video/.venv/bin/rea-video" ]
}

install_rea_video() {
  local dir="$ROOT/backend/services/rea-video"
  if [ "${REA_VIDEO_AUTO_INSTALL:-1}" = "0" ]; then
    if rea_video_ok; then
      info "  rea-video 已就绪（自动安装已关闭）"
    else
      warn "  REA_VIDEO_AUTO_INSTALL=0，跳过 rea-video；视频拆解接口会返回 503"
    fi
    return 0
  fi
  if rea_video_ok; then
    info "  rea-video 已就绪：${dir}/.venv"
    return 0
  fi
  # rea-video 硬依赖 ffmpeg 抽帧，没有它装了也跑不起来，提前跳过省几分钟
  if ! command -v ffmpeg >/dev/null 2>&1; then
    warn "  ffmpeg 不可用，跳过 rea-video 安装（视频拆解依赖 ffmpeg 抽帧）"
    return 1
  fi
  if [ -n "${PYTHON_CMD:-}" ] \
    && ! "$PYTHON_CMD" -c 'import sys; raise SystemExit(0 if sys.version_info >= (3, 10) else 1)' >/dev/null 2>&1; then
    warn "  当前 Python 低于 3.10，跳过 rea-video（视频拆解不可用，其余不受影响）"
    return 1
  fi
  info "  安装 rea-video（建 .venv + 装依赖 + 预取模型，首次约 3-5 分钟）..."
  # 模型目录必须和后端读的一致：后端从 backend/api/.env 取 REA_VIDEO_MODELS，
  # 默认是 <服务目录>/.models。这里优先用 .env 里的值，否则预取到 A 目录、运行找 B 目录，
  # 等于白下几百 MB（现象是「明明装完了，第一次拆解还在下载」）。
  local env_models=""
  if [ -f "$ROOT/backend/api/.env" ]; then
    env_models="$(sed -n 's/^REA_VIDEO_MODELS=//p' "$ROOT/backend/api/.env" | tail -n 1 | tr -d "\"'")"
  fi
  # 复用 PYTHON_CMD，避免依赖装到 3.12 而 API 子进程用 3.11 找不到包
  if REA_VIDEO_PYTHON="${PYTHON_CMD:-python3}" \
     REA_VIDEO_MODELS="${env_models:-$dir/.models}" \
     PIP_MIRROR="$PIP_MIRROR" PIP_MIRROR_FALLBACK="$PIP_MIRROR_FALLBACK" \
     bash "$dir/install.sh" 2>&1 | sed 's/^/    /'; then
    if rea_video_ok; then
      info "  rea-video 安装完成，视频拆解可用"
      return 0
    fi
    warn "  rea-video 安装脚本执行成功但可执行文件缺失，请手工检查 $dir"
    return 1
  fi
  warn "rea-video 安装失败，视频拆解暂不可用；可手工重试：bash backend/services/rea-video/install.sh"
  return 1
}

# ---- OpenMediaCrawl：内嵌到 API 进程的采集内核（必须 git clone 源码构建 dist）----
ensure_mediacrawl() {
  (
    cd "$ROOT/backend/services" || exit 1
    if ! node_ok; then
      warn "当前 Node 版本不满足 OpenMediaCrawl 要求（需 22.22.2+ / 24.15+ / 26+）"
      return 1
    fi
    if [ ! -d OpenMediaCrawl ]; then
      info "  克隆 OpenMediaCrawl 源码（首次，需联网）..."
      git_clone_mirror https://github.com/Tommyapi/OpenMediaCrawl.git OpenMediaCrawl || exit 1
    fi
    (
      cd OpenMediaCrawl || exit 1
      if [ ! -d node_modules ]; then
        info "  安装 OpenMediaCrawl 依赖（首次，较大较慢）..."
        if [ -n "${NPM_REGISTRY:-}" ]; then
          npm install --no-audit --no-fund --registry "$NPM_REGISTRY" || exit 1
        else
          npm install --no-audit --no-fund || exit 1
        fi
      fi
      # API 进程直接 import dist/cli/dispatch.js，不再需要 .bin/mediacrawl
      # dist 是构建产物且不入库：src 比 dist 新时必须重建，否则会跑旧内核
      local need_build=0
      if [ ! -f dist/cli/dispatch.js ]; then
        need_build=1
      elif [ -n "$(find src -name '*.ts' -newer dist/cli/dispatch.js -print -quit 2>/dev/null)" ]; then
        info "  OpenMediaCrawl 源码有更新，重新构建内核..."
        need_build=1
      fi
      if [ "$need_build" = "1" ]; then
        info "  构建 OpenMediaCrawl 内核..."
        npm run build || exit 1
      fi
      if [ ! -f dist/cli/dispatch.js ]; then
        warn "OpenMediaCrawl 内核构建失败（dist/cli/dispatch.js 不存在）"
        return 1
      fi
    )
  )
}

# ---- 1688-claw：商品采集内核（源码内嵌，API 按需 spawn CLI）----
ensure_1688() {
  local dir="$ROOT/backend/services/1688-claw"
  local entry="$dir/apps/cli/dist/cli.js"
  [ -f "$dir/install.sh" ] || { warn "1688-claw 源码未找到，商品采集不可用"; return 1; }
  if [ -f "$entry" ] && [ -z "$(find "$dir/apps" "$dir/packages" -name '*.ts' -newer "$entry" -print -quit 2>/dev/null)" ]; then
    return 0
  fi
  info "  构建 1688 商品采集内核（首次约 1-3 分钟）..."
  ( cd "$dir" && bash install.sh ) || { warn "1688-claw 构建失败，商品采集暂不可用"; return 1; }
  [ -f "$entry" ]
}

# ---- 浏览器内核：Playwright / Patchright 的 Chromium（走国内镜像，已装则秒过）----
# uploader/** 用 patchright，myUtils/** 用 playwright：两者版本不同时共用内核会报
# 「Executable doesn't exist」，所以两个模块各自校验安装，不能只装一个。
chromium_install_one() {
  local py="$1" mod="$2" log=""
  if ! "$py" -c "import $mod" >/dev/null 2>&1; then
    warn "  $mod 未安装，跳过其 Chromium 下载（该模块相关发布功能不可用）"
    return 1
  fi
  if log="$("$py" -m "$mod" install chromium 2>&1)"; then
    return 0
  fi
  # 镜像未收录该版本时回退官方 CDN（无外网代理通常会再次失败，给出可复制的重试命令）
  if log="$(env -u PLAYWRIGHT_DOWNLOAD_HOST "$py" -m "$mod" install chromium 2>&1)"; then
    return 0
  fi
  warn "  $mod Chromium 下载失败，扫码登录 / 自动发布将无法启动浏览器"
  warn "  手动重试：PLAYWRIGHT_DOWNLOAD_HOST=$PLAYWRIGHT_DOWNLOAD_HOST $py -m $mod install chromium"
  warn "  最近错误：$(printf '%s' "$log" | tail -n 2 | tr '\n' ' ')"
  return 1
}

# 内核能下载不等于能用：缺系统库（libnss3 等）时要到发布那一刻才报错，这里先试启一次。
# Playwright 的 install-deps 只支持 Debian/Ubuntu，CentOS/RHEL 必须手动装运行库，
# 否则内核下载成功但浏览器永远起不来（服务器上的常见坑）。
install_chromium_system_deps() {
  local mod="$1"
  detect_pkg_mgr || return 0
  case "$PKG_MGR" in
    apt-get)
      "$PYTHON_CMD" -m "$mod" install-deps chromium >/dev/null 2>&1 || true
      ;;
    dnf|yum)
      local -a libs=(
        nss nss-util nspr atk at-spi2-atk at-spi2-core cups-libs libdrm
        libxkbcommon libXcomposite libXdamage libXext libXfixes libXrandr
        libXrender libXtst mesa-libgbm alsa-lib pango cairo libX11
        libX11-xcb libxcb libxshmfence expat dbus-libs gtk3
      )
      info "  安装 Chromium 运行库（RHEL 系，共 ${#libs[@]} 个包）..."
      # 先一次性装；dnf 遇到个别不存在的包会整体失败，再逐个补装能装的
      pkg_install "${libs[@]}" >/dev/null 2>&1 || true
      local l
      for l in "${libs[@]}"; do pkg_install "$l" >/dev/null 2>&1 || true; done
      ;;
    *) : ;;
  esac
}

# 试启一次浏览器：Playwright 默认已禁用沙箱，这里再显式带上 --no-sandbox，
# 保证在 root 环境（服务器惯例）下也能起来。
chromium_launch_probe() {
  local py="$1" mod="$2"
  "$py" -c "
import sys
mod = sys.argv[1]
pw = __import__(mod + '.sync_api', fromlist=['sync_playwright'])
p = pw.sync_playwright().start()
try:
    b = p.chromium.launch(headless=True, args=['--no-sandbox', '--disable-dev-shm-usage'])
    b.close()
finally:
    p.stop()
" "$mod" 2>&1
}

chromium_verify() {
  local py="$1" mod="$2" err=""
  if err="$(chromium_launch_probe "$py" "$mod")"; then
    info "  $mod 浏览器自检通过"
    return 0
  fi
  warn "  $mod 浏览器启动失败，尝试补装系统依赖（apt/dnf 已切国内源）..."
  install_chromium_system_deps "$mod"
  if err="$(chromium_launch_probe "$py" "$mod")"; then
    info "  $mod 浏览器自检通过（已补装系统依赖）"
    return 0
  fi
  warn "  $mod 浏览器仍无法启动，扫码登录 / 自动发布会失败"
  warn "  最近错误：$(printf '%s' "$err" | tail -n 3 | tr '\n' ' ')"
  warn "  手动重试（Debian/Ubuntu）：$py -m $mod install-deps chromium"
  warn "  CentOS/RHEL 手动装库：dnf install -y nss atk at-spi2-atk cups-libs libdrm libxkbcommon libXcomposite libXdamage libXrandr mesa-libgbm alsa-lib pango"
  return 1
}

# ---- social-auto-upload：网页版发布（18+ 平台，源码已集成在 backend/services/social-auto-upload）----
install_social_auto_upload() {
  local sau_dir="$ROOT/backend/services/social-auto-upload"
  if [ ! -d "$sau_dir/uploader" ]; then
    warn "social-auto-upload 源码未找到，请确认 backend/services/social-auto-upload/ 存在"
    return 1
  fi
  if ! python311_ok; then
    warn "未检测到 Python 3.11+，跳过 social-auto-upload（网页版发布不可用，其余不受影响）"
    return 0
  fi
  ensure_pip || { warn "pip 不可用，跳过 social-auto-upload 依赖安装"; return 1; }
  local py="$PYTHON_CMD"
  # 上游 uploader/** 的真实 import 集合：loguru 日志、qrcode/segno 二维码、requests 请求、
  # numpy/cv2 图像处理、xhs SDK、tinycss2 小红书样式解析。缺任何一个，扫码/发布都会在
  # import 阶段直接崩，所以按「模块名 -> pip 包名」逐个校验后补齐。
  local -a mods=(loguru qrcode segno requests numpy cv2 tinycss2 xhs patchright playwright)
  local -a pkgs=(loguru qrcode segno requests numpy opencv-python-headless tinycss2 xhs patchright playwright)
  local i missing=()
  for i in "${!mods[@]}"; do
    "$py" -c "import ${mods[$i]}" >/dev/null 2>&1 || missing+=("${pkgs[$i]}")
  done
  if [ ${#missing[@]} -gt 0 ]; then
    info "  安装 social-auto-upload 依赖（${missing[*]}）..."
    "$py" -m pip install --quiet --break-system-packages --index-url "$PIP_MIRROR" "${missing[@]}" \
      || "$py" -m pip install --quiet --break-system-packages --index-url "$PIP_MIRROR_FALLBACK" "${missing[@]}" \
      || warn "部分依赖安装失败（${missing[*]}），网页版发布可能不可用"
  fi
  # 浏览器内核：patchright / playwright 首次使用需要下载 Chromium（已存在则秒过）
  info "  检查 Chromium 浏览器内核（国内镜像：${PLAYWRIGHT_DOWNLOAD_HOST}）..."
  chromium_install_one "$py" patchright || true
  chromium_install_one "$py" playwright || true
  # 自检只跑一次：优先 patchright（发布主链路），缺模块时用 playwright
  local verify_mod="playwright"
  if "$py" -c "import patchright" >/dev/null 2>&1; then verify_mod="patchright"; fi
  chromium_verify "$py" "$verify_mod" || true
  # 安装后复检：pip 返回 0 也可能装到了别的解释器/wheel 不兼容，必须逐项 import 确认。
  # 缺任何一项，上游 uploader/__init__.py 一 import 就崩，扫码/发布全废。
  local -a still=()
  for i in "${!mods[@]}"; do
    "$py" -c "import ${mods[$i]}" >/dev/null 2>&1 || still+=("${mods[$i]}<-${pkgs[$i]}")
  done
  if [ ${#still[@]} -gt 0 ]; then
    warn "  social-auto-upload 依赖自检未通过：${still[*]}"
    warn "  解释器：${py}（$("$py" --version 2>&1)）"
    warn "  请手工安装后重跑：$py -m pip install --break-system-packages $(printf '%s ' "${missing[@]}")"
    return 1
  fi
  info "  依赖自检通过（解释器：${py}）"
  info "  social-auto-upload 发布就绪（18+ 平台）"
}

# ============================================================
# 1. 环境准备（全自动）
# ============================================================
info "检查运行环境..."
use_domestic_system_repos
ensure_cmd curl curl || die "缺少 curl，无法继续（请先安装 curl）"
ensure_cmd git git || warn "缺少 git，采集内核源码将无法下载"

ensure_node || {
  echo ""
  echo "╔══════════════════════════════════════════════════════╗"
  echo "║  Node.js 22+ 安装失败                                ║"
  echo "║                                                      ║"
  echo "║  原因：自动安装失败（可能需要 root 权限或网络访问）    ║"
  echo "║                                                      ║"
  echo "║  请在你的服务器上手动安装：                           ║"
  echo "║  国内镜像：https://npmmirror.com/mirrors/node/       ║"
  echo "║  下载 v22.23.5 二进制包解压到 /usr/local             ║"
  echo "║                                                      ║"
  echo "║  安装完成后重新运行：                                 ║"
  echo "║    cd /root/ai-video-platform && ./start.sh          ║"
  echo "╚══════════════════════════════════════════════════════╝"
  exit 1
}
ensure_npm || die "npm 不可用：请随 Node.js 一起安装"
ensure_build_tools
ensure_ffmpeg || {
  echo ""
  echo "╔══════════════════════════════════════════════════════╗"
  echo "║  ffmpeg 安装失败                                    ║"
  echo "║                                                      ║"
  echo "║  原因：自动安装失败（可能需要 root 权限或网络访问）    ║"
  echo "║                                                      ║"
  echo "║  请在你的服务器上手动安装：                           ║"
  echo "║    dnf install -y ffmpeg ffmpeg-libs                 ║"
  echo "║    dnf install -y ffmpeg-devel                       ║"
  echo "║                                                      ║"
  echo "║  ffmpeg 仅用于「视频切片」功能，其余功能不受影响      ║"
  echo "╚══════════════════════════════════════════════════════╝"
  :
}

ensure_python || {
  echo ""
  echo "╔══════════════════════════════════════════════════════╗"
  echo "║  Python 3.11+ 安装失败                              ║"
  echo "║                                                      ║"
  echo "║  原因：自动安装失败（可能需要 root 权限或网络访问）    ║"
  echo "║                                                      ║"
  echo "║  请在你的服务器上手动安装：                           ║"
  echo "║    dnf install -y python3 python3-pip                ║"
  echo "║                                                      ║"
  echo "║  缺少 Python 影响：Voxtral 配音、网页版发布           ║"
  echo "╚══════════════════════════════════════════════════════╝"
  :
}
# Python 依赖统一前置：避免 Voxtral/网页版发布
# 各自遇到 "No module named pip" 后误报「就绪」。
ensure_pip || warn "pip 不可用：Python 相关增强功能（配音/网页版发布）将跳过，其余功能不受影响"
ensure_nginx || {
  echo ""
  echo "╔══════════════════════════════════════════════════════╗"
  echo "║  nginx 安装失败                                    ║"
  echo "║                                                      ║"
  echo "║  原因：自动安装失败（可能需要 root 权限或网络访问）    ║"
  echo "║                                                      ║"
  echo "║  前端将以 vite 开发模式运行（功能可用，               ║"
  echo "║  但不适合长期公网暴露，请安装 nginx 用于生产）         ║"
  echo "║                                                      ║"
  echo "║  安装命令：dnf install -y nginx                       ║"
  echo "╚══════════════════════════════════════════════════════╝"
  :
}

# ============================================================
# Hypit CLI（AI 视频克隆工具）
# ============================================================
ensure_hypit() {
  if command -v hypit >/dev/null 2>&1; then
    info "  hypit $(hypit --version 2>&1 | head -1 || echo '已安装') 已就绪"
    return 0
  fi
  info "  安装 hypit (AI 视频克隆) ..."
  if ! command -v npm >/dev/null 2>&1; then
    warn "  npm 不可用，跳过 hypit 安装"
    return 1
  fi
  # 官方安装方式是 npm 全局包；npx skills add 只装 Agent Skill 说明，不会生成 hypit 命令，
  # 且会弹出技能/智能体选择提示导致脚本看起来卡死。这里用非交互安装 + 超时兜底。
  # 国内镜像装不上时自动回退 npm 默认源，不把「手动安装」甩给用户。
  local -a registries=()
  [ -n "$NPM_REGISTRY" ] && registries+=("$NPM_REGISTRY")
  registries+=("")
  local reg=""
  for reg in "${registries[@]}"; do
    local npm_args=(install --global @hypit/hypit --no-audit --no-fund)
    [ -n "$reg" ] && npm_args+=(--registry "$reg")
    if command -v timeout >/dev/null 2>&1; then
      CI=1 npm_config_yes=true timeout 300 npm "${npm_args[@]}" >/dev/null 2>&1 || true
    else
      CI=1 npm_config_yes=true npm "${npm_args[@]}" >/dev/null 2>&1 || true
    fi
    command -v hypit >/dev/null 2>&1 && break
  done
  if command -v hypit >/dev/null 2>&1; then
    info "  hypit 安装完成"
    return 0
  fi
  warn "  hypit 安装失败，视频克隆功能不可用"
  echo "    手动安装：npm install --global @hypit/hypit"
  return 1
}
ensure_hypit || {
  echo ""
  echo "╔══════════════════════════════════════════════════════╗"
  echo "║  hypit 安装失败                                    ║"
  echo "║                                                      ║"
  echo "║  原因：自动安装失败（网络或 npm 源不可用）            ║"
  echo "║                                                      ║"
  echo "║  视频克隆功能将不可用，其余不受影响                   ║"
  echo "║                                                      ║"
  echo "║  手动安装：                                           ║"
  echo "║    npm install --global @hypit/hypit                 ║"
  echo "╚══════════════════════════════════════════════════════╝"
  :
}

## 端口/残留进程清理：必须在构建之前跑，否则要等几分钟构建完才报端口占用
cleanup_ports_and_orphans "构建前"

info "检查项目依赖与构建产物..."
npm_install_dir "frontend"
npm_install_dir "backend/api"
# API 构建：每次清 dist 重建（见 build_dir），不依赖时间戳判断，
# 避免 git checkout / 拷贝保留旧 mtime 时跳过构建、跑旧代码。
info "  构建 backend/api ..."
build_dir "backend/api"
FRONTEND_BUILT=0
build_frontend && FRONTEND_BUILT=1 || die "前端构建失败，拒绝启动"
# 子应用产物不在 frontend/dist 里（nginx 直接 alias），失败只降级「角色参考库」这一页
build_pose_costume || warn "角色参考库子应用未就绪"

# ============================================================
# 2. 端口二次确认（首次清理已在脚本开头完成，见第 0 节）
# ============================================================
# 构建可能跑几分钟，期间可能有别的进程占了端口；启动服务前再扫一遍，规则同上。
cleanup_ports_and_orphans "构建后"

# ============================================================
# 3. 集成服务
# ============================================================
# ---- rea-video：视频拆解（复刻链路的第一步：逐镜拆解 + 每镜画面描述）----
echo ""
echo "检查 rea-video（视频拆解）..."
install_rea_video || echo "  rea-video 未就绪，拆解接口会返回 503 并提示安装命令；其余功能不受影响"

# ============================================================
# 4. 集成服务：采集内核（关键词搜爆款）
# ============================================================
echo ""
echo "准备采集内核..."
# OpenMediaCrawl 已内嵌到 API 进程：关键词搜索 / 采集登录都由 API 直接调用，无需常驻服务
if ensure_mediacrawl; then
  echo "  采集内核就绪：关键词搜索由 API 进程直接调用（无需独立服务）"
else
  echo "  采集内核安装/构建失败，关键词搜索暂不可用，其余不受影响"
fi
# 采集登录态按租户隔离：落在 data/tenants/<租户>/catbus-home，后端启动后按当前租户上下文定位，
# 这里仅兜底导出，不再使用历史的全局 services/catbus-home 目录。
export CATBUS_HOME="${CATBUS_HOME:-$ROOT/data/tenants}"
echo "  平台登录：打开「设置 → 采集账号登录」扫码 / 短信 / Cookie 均可（推荐扫码）"
echo "  搜索入口：「爆款视频」页输入关键词，按热度 / 一周内筛选"
echo "  登录态保存在 data/tenants/<租户>/catbus-home，重启服务不丢失"

# ---- 1688 商品采集（1688-claw 源码内嵌，API 按需 spawn CLI）----
echo ""
echo "检查 1688 商品采集内核..."
if ensure_1688; then
  echo "  1688 商品采集就绪：关键词 / 图片 / 商品链接采集"
else
  echo "  1688 商品采集未就绪，商品采集暂不可用；其余功能不受影响"
fi

# ---- 网页版发布（social-auto-upload 源码集成，支持 18+ 平台）----
echo ""
echo "检查网页版发布依赖（social-auto-upload）..."
if install_social_auto_upload; then
  echo "  social-auto-upload 发布就绪：18+ 平台统一扫码登录与发布"
  echo "  国内：抖音/小红书/快手/B站/微博/视频号/百家号/大鱼号/支付宝生活号/虎扑"
  echo "  海外：TikTok/YouTube/Facebook/Facebook Page/Instagram"
  echo "  设置页「网页版发布」面板可选择平台并扫码登录"
else
  echo "  social-auto-upload 依赖安装失败，自动发布功能暂不可用，其余功能不受影响"
fi

# ============================================================
# 5. 启动核心服务
# ============================================================
# 静态托管与开发模式共用同一套默认值：同源 /api 与 /ws（nginx 或 vite 代理均已覆盖），
# 未显式配置时不写死 127.0.0.1，浏览器从当前页面地址推导
export VITE_API_BASE_URL="${VITE_API_BASE_URL:-/api}"
[ -n "${VITE_WS_URL:-}" ] && export VITE_WS_URL
[ -n "${VITE_CLIENT_URL:-}" ] && export VITE_CLIENT_URL

echo ""
echo "启动核心服务..."
# 本地 TTS worker 走同一 Python 解释器；依赖需在 API 启动探测前装好
# PYTHON_CMD 必须导出：API 子进程里的发布 worker 按它选解释器，
# 不导出时会各自回退到 PATH 上的 python3，依赖装到 3.12 而子进程用 3.11 就找不到包。
export PYTHON_CMD
# 发布解释器：管理端写入 backend/api/.env 的 PUBLISH_PYTHON 必须被尊重。
# dotenv 不会覆盖已存在的进程环境变量，所以这里不能无条件 export PYTHON_CMD；
# 只有 shell 环境显式设了、或 .env 里有值时才 export，两者都空则保持未设置，
# 让 browserPublish.ts 自动使用 publish-proxy/.venv/bin/python。
if [ -z "${PUBLISH_PYTHON+x}" ] && [ -f "$ROOT/backend/api/.env" ]; then
  env_publish_python=$(sed -n 's/^PUBLISH_PYTHON=//p' "$ROOT/backend/api/.env" | tail -n 1 | tr -d "\"'")
  [ -n "$env_publish_python" ] && export PUBLISH_PYTHON="$env_publish_python"
fi
# 启动前最后一次确认：中间几段依赖安装耗时可能很长，端口期间被别人重新占上的话，
# 这里立刻清掉，避免 API 一起来就 EADDRINUSE。
cleanup_ports_and_orphans "启动服务前"
start_service api bash -c "cd '$ROOT/backend/api' && exec node dist/server.js"

# 前端：优先 nginx 静态托管；不可用或产物缺失时回退 vite 开发模式
if [ "$FRONTEND_BUILT" = "1" ] && command -v nginx >/dev/null 2>&1; then
  if start_nginx; then
    echo "  前端静态托管：nginx（客户端 7788 / 管理端 8899）"
  else
    echo "  nginx 启动失败（端口被占用或配置无效），回退 vite 开发模式"
    start_vite_frontends
  fi
else
  start_vite_frontends
fi

# ============================================================
# 6. 就绪检查
# ============================================================
# 服务器路径自检：只打印、不写任何配置文件。
# 路径必须取自「运行本脚本的服务器」，不能沿用开发机，所以放在启动完成后输出，
# 由管理员按结果到管理端「平台配置」手填（留空时程序仍会自动探测，填错反而不可用）。
detect_server_chrome() {
  local c
  for c in "${LOCAL_CHROME_PATH:-}" "${CHROME_PATH:-}" \
    /usr/bin/google-chrome /usr/bin/google-chrome-stable /opt/google/chrome/chrome \
    /usr/bin/chromium /usr/bin/chromium-browser /snap/bin/chromium \
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"; do
    if [ -n "$c" ] && [ -x "$c" ]; then printf '%s\n' "$c"; return 0; fi
  done
  for c in google-chrome google-chrome-stable chromium chromium-browser chrome; do
    if command -v "$c" >/dev/null 2>&1; then command -v "$c"; return 0; fi
  done
  # Playwright / Patchright 自带内核（系统没装 Chrome 时的兜底）
  local cache
  for cache in "${PLAYWRIGHT_BROWSERS_PATH:-}" "${HOME:-/root}/.cache/ms-playwright"; do
    [ -n "$cache" ] && [ -d "$cache" ] || continue
    c="$(find "$cache" -maxdepth 3 -type f \( -name chrome -o -name headless_shell \) 2>/dev/null | sort | tail -n 1 || true)"
    if [ -n "$c" ]; then printf '%s\n' "$c"; return 0; fi
  done
  return 0
}

detect_server_python() {
  local c
  for c in "${PUBLISH_PYTHON:-}" \
    "$ROOT/backend/services/publish-proxy/.venv/bin/python3" \
    "$ROOT/backend/services/publish-proxy/.venv/bin/python" \
    "${PYTHON_CMD:-}"; do
    if [ -n "$c" ] && [ -x "$c" ]; then printf '%s\n' "$c"; return 0; fi
  done
  command -v python3 2>/dev/null || true
}

print_server_paths() {
  local chrome python pyver ffmpeg browsers catbus
  chrome="$(detect_server_chrome)"
  python="$(detect_server_python)"
  ffmpeg="$(command -v ffmpeg 2>/dev/null || true)"
  browsers="${PLAYWRIGHT_BROWSERS_PATH:-${HOME:-/root}/.cache/ms-playwright}"
  catbus="$ROOT/data/tenants/*/catbus-home"

  pyver=""
  if [ -n "$python" ]; then pyver="$("$python" -V 2>&1 | head -n 1 || true)"; fi


  echo "------------------------------------------"
  echo " 服务器路径自检（以下均取自本台服务器）"
  echo "------------------------------------------"
  if [ -n "$chrome" ]; then
    echo " Chrome 可执行文件 : $chrome"
  else
    echo " Chrome 可执行文件 : 未找到（请安装 Chrome/Chromium，或确认浏览器内核已下载）"
  fi
  echo "      → 管理端：平台配置 → 自动发布 → Chrome 可执行文件路径"
  echo "        保存后写入：$ROOT/backend/services/publish-proxy/conf.py（下次发布生效）"

  if [ -n "$python" ]; then
    echo " 发布程序 Python   : $python${pyver:+  ($pyver)}"
  else
    echo " 发布程序 Python   : 未找到（请安装 Python 3.11+）"
  fi
  echo "      → 管理端：平台配置 → 自动发布 → 发布程序 Python 路径"
  echo "        保存后写入：$ROOT/backend/api/.env（需重启后端）"

  echo " ffmpeg            : ${ffmpeg:-未找到（视频切片功能不可用）}"
  if [ -d "$browsers" ]; then
    echo " 浏览器内核目录    : $browsers"
  else
    echo " 浏览器内核目录    : ${browsers}（不存在，首次扫码发布时会自动下载）"
  fi

  echo " 采集登录态目录    : $catbus"
  echo ""
  echo " 提示：以上字段留空时程序会自动探测，只有在探测不准时才需要手填；"
  echo "       服务器换了路径后重新运行 ./start.sh 即可拿到最新结果。"
  echo "------------------------------------------"
  echo " 已保存到：$LOG_DIR/server-paths.txt（实时日志会滚屏，可随时回看）"
  echo ""
}

echo ""
echo "等待服务就绪..."
wait_http "http://127.0.0.1:6677/api/auth/setup/status" "API" || exit 1
wait_http "http://127.0.0.1:7788/" "客户端" || exit 1
wait_http "http://127.0.0.1:8899/admin" "管理端" || exit 1

echo ""
echo "=========================================="
echo " 客户端：  http://127.0.0.1:7788/"
echo " 管理端：  http://127.0.0.1:8899/admin"
echo " API：     http://127.0.0.1:6677/api"
echo " 采集内核：OpenMediaCrawl（API 内嵌，无独立端口）"
echo " 配音：   Voxtral（本地语音合成，免 GPU）"
echo " 漫剧生成：ArcReel 风格（带货脚本→卖点提炼→分镜→漫画面板→TTS→FFmpeg）"
echo " 发布：    social-auto-upload 源码集成（本项目开放抖音/小红书/快手/视频号，扫码即可）"
echo " 日志目录：$LOG_DIR"
echo " 按 Ctrl+C 停止全部服务"
echo "=========================================="
echo ""
print_server_paths | tee "$LOG_DIR/server-paths.txt" || true

# 实时输出 API 日志（Ctrl+C 退出时停止全部服务）
echo "===== API 实时日志（按 Ctrl+C 停止全部服务）====="
tail -f "$LOG_DIR/api.log"
