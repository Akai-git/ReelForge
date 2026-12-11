#!/usr/bin/env bash
# 1688-claw 构建脚本（内嵌源码用）
#
# 为什么不用 pnpm：本机 pnpm 9/10 在 macOS + Node 22 上装依赖稳定报
# ERR_PNPM_EIO（换 store、换 hoisted、清缓存都无效），而 npm 能正常装。
# 所以这里优先 pnpm，失败自动降级 npm，两条路都能产出 dist/。
#
# 为什么临时改写 package.json：上游用 pnpm workspace 的 `workspace:*` 协议，
# npm 不认识。安装前改成本地相对路径，装完立刻还原——node_modules 里已经是
# symlink 到源码目录，还原不影响运行，也不会把仓库改脏。
#
# 配置：不写任何配置文件。运行期只认两个东西——
#   BB1688_HOME（不设则 ~/.1688）和 --profile <name>
# 登录态由 CLI 自己写进 $BB1688_HOME/profiles/<name>/state.json，仓库里没有凭据。

set -uo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
cd "$ROOT"

log() { printf '[1688-claw] %s\n' "$*"; }
warn() { printf '[1688-claw] 警告：%s\n' "$*" >&2; }

# ---------- 1. Node 版本 ----------
NODE_BIN="${NODE_BIN:-node}"
if ! command -v "$NODE_BIN" >/dev/null 2>&1; then
  warn "找不到 node，请先安装 Node.js 20+（当前 PATH 无 node）"
  exit 1
fi
NODE_MAJOR="$("$NODE_BIN" -p 'process.versions.node.split(".")[0]')"
if [ "$NODE_MAJOR" -lt 20 ]; then
  warn "Node 版本过低：$("$NODE_BIN" -v)，需要 >= 20"
  exit 1
fi
log "Node $("$NODE_BIN" -v)"

# ---------- 2. 依赖安装 ----------
restore_pkg() {
  for f in apps/cli/package.json packages/adapters-1688/package.json; do
    [ -f "$f.orig" ] && mv -f "$f.orig" "$f"
  done
}
trap restore_pkg EXIT

rewrite_workspace_deps() {
  "$NODE_BIN" - <<'NODE'
const fs = require('fs');
const map = [
  ['packages/adapters-1688/package.json', '@standalone-1688/contracts', 'file:../../packages/contracts'],
  ['apps/cli/package.json', '@standalone-1688/adapters-1688', 'file:../../packages/adapters-1688'],
];
for (const [p, dep, spec] of map) {
  if (!fs.existsSync(p)) continue;
  if (!fs.existsSync(p + '.orig')) fs.copyFileSync(p, p + '.orig');
  const j = JSON.parse(fs.readFileSync(p, 'utf8'));
  if (j.dependencies && j.dependencies[dep]) {
    j.dependencies[dep] = spec;
    fs.writeFileSync(p, JSON.stringify(j, null, 2) + '\n');
  }
}
NODE
}

npm_install() {
  log "降级到 npm 安装（pnpm 在本机可能报 EIO）"
  rewrite_workspace_deps
  npm install --no-audit --no-fund --loglevel=error
  ( cd packages/contracts && npm install --no-audit --no-fund --loglevel=error )
  ( cd packages/adapters-1688 && npm install --no-audit --no-fund --loglevel=error )
  ( cd apps/cli && npm install --no-audit --no-fund --loglevel=error )
}

build_npm() {
  ./node_modules/.bin/tsc -p packages/contracts/tsconfig.json || return 1
  ./node_modules/.bin/tsc -p packages/adapters-1688/tsconfig.json || return 1
  ./node_modules/.bin/tsc -p apps/cli/tsconfig.json || return 1
}

INSTALL_OK=1
if command -v pnpm >/dev/null 2>&1; then
  log "使用 pnpm 安装"
  if pnpm install >/dev/null 2>&1 && pnpm build >/dev/null 2>&1; then
    log "pnpm 构建完成"
  else
    warn "pnpm 安装/构建失败，降级 npm"
    INSTALL_OK=0
  fi
else
  INSTALL_OK=0
fi

if [ "$INSTALL_OK" -eq 0 ]; then
  if npm_install && build_npm; then
    log "npm 构建完成"
  else
    warn "依赖安装失败。可手工排查：cd $ROOT && npm install"
    exit 1
  fi
fi

restore_pkg
trap - EXIT

if [ ! -f apps/cli/dist/cli.js ]; then
  warn "构建产物缺失：apps/cli/dist/cli.js"
  exit 1
fi
log "CLI 就绪：$ROOT/apps/cli/dist/cli.js"

# ---------- 3. Chromium（按 playwright 自身期望的版本判断，不看目录名） ----------
EXPECTED_EXE="$("$NODE_BIN" -e "
try { const { chromium } = require('playwright'); process.stdout.write(chromium.executablePath() || '') } catch { process.stdout.write('') }
" 2>/dev/null || true)"

if [ -n "$EXPECTED_EXE" ] && [ -f "$EXPECTED_EXE" ]; then
  log "Chromium 就绪：$EXPECTED_EXE"
else
  log "Chromium 缺失或版本不匹配${EXPECTED_EXE:+（期望 $EXPECTED_EXE）}，开始安装"
  PLAYWRIGHT_DOWNLOAD_HOST="${PLAYWRIGHT_DOWNLOAD_HOST:-https://npmmirror.com/mirrors/playwright}" \
    npx playwright install chromium || warn "Chromium 下载失败；有本机 Google Chrome 时仍可运行，否则请手工执行 npx playwright install chromium"
fi

# ---------- 4. 诊断 ----------
log "运行 doctor："
BB1688_HOME="${BB1688_HOME:-$HOME/.1688}" "$NODE_BIN" apps/cli/dist/cli.js doctor --no-launch || true
