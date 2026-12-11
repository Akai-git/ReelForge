#!/usr/bin/env bash
# rea-video 安装脚本
#
# 组织方式：源码放在项目内，由后端 spawn 调用。
# 可以重复执行：已装好的部分会跳过，只补缺的那一块。
#
#   bash backend/services/rea-video/install.sh
#
# 前置：python3.10+、ffmpeg、curl
# 本机开发如果只想看代码不跑拆解，可以不执行本脚本——缺依赖时接口会给出明确提示。

set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
VENV="$HERE/.venv"
REPO="${REA_REPO:-https://github.com/JuneYaooo/rea-video.git}"
# ocr 读字幕/花字，asr 做本地语音识别；只要拆镜可以设成空
EXTRAS="${REA_EXTRAS:-ocr,asr}"
# 与 start.sh 共用同一个解释器（PYTHON_CMD），避免依赖装到 3.12 而调用方用 3.11
PY="${REA_VIDEO_PYTHON:-python3}"
PIP_MIRROR="${PIP_MIRROR:-https://pypi.tuna.tsinghua.edu.cn/simple}"
PIP_MIRROR_FALLBACK="${PIP_MIRROR_FALLBACK:-https://mirrors.aliyun.com/pypi/simple}"

# 模型缓存目录：后端 spawn 时也读这个变量，两边必须是同一个路径
MODELS_DIR="${REA_VIDEO_MODELS:-$HERE/.models}"
MODEL_MIRROR="${REA_MODEL_MIRROR:-${GIT_PROXY:-https://ghfast.top/}}"

# 需要预取的模型：确定性 URL + 固定文件名，落在 $MODELS_DIR
MODEL_NAMES=(
  face_detection_yunet_2023mar.onnx
  silero_vad.onnx
  UVR-MDX-NET-Inst_HQ_3.onnx
  bandit-v2-multi.onnx
)
MODEL_URLS=(
  "https://github.com/opencv/opencv_zoo/raw/f12e12798e8314f7c074a6656816c048dcc95b7a/models/face_detection_yunet/face_detection_yunet_2023mar.onnx"
  "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/silero_vad.onnx"
  "https://github.com/TRvlvr/model_repo/releases/download/all_public_uvr_models/UVR-MDX-NET-Inst_HQ_3.onnx"
  "https://github.com/xuankhanh/MediaDownloader/releases/download/separator-models-v1/bandit-v2-multi.onnx"
)
MODEL_SIZES=("约 230 KB" "约 1 MB" "约 67 MB" "约 149 MB")

info() { printf '\033[36m[rea-video]\033[0m %s\n' "$1"; }
warn() { printf '\033[33m[rea-video]\033[0m %s\n' "$1" >&2; }
fail() { printf '\033[31m[rea-video]\033[0m %s\n' "$1" >&2; exit 1; }

# 依赖是否已装好：pip 只装一次，之后重跑脚本不再走网络。
# 注意不能只看文件在不在：.venv 里每个入口脚本的 shebang、以及 pyvenv.cfg，
# 都写死了创建时的绝对路径。项目目录一搬家、或从另一台机器同步过来（本地与
# 服务器共用目录时很常见），文件还在、权限还是 755，但一执行就 "bad interpreter"。
# 旧写法在这种情况下会判定为「已安装」直接跳过，故障要到用户点拆解时才炸。
# 所以这里真跑一次：解释器能起来 + 包能导入。
deps_ready() {
  [ -x "$VENV/bin/rea-video" ] || return 1
  [ -x "$VENV/bin/python" ] || return 1
  "$VENV/bin/python" -c 'import rea_video' >/dev/null 2>&1 || return 1
  return 0
}

# 模型是否已齐：被 start.sh 每次启动调用时用它判断要不要补下载
models_ready() {
  [ "${REA_PREFETCH_MODELS:-1}" = "0" ] && return 0
  local name
  for name in "${MODEL_NAMES[@]}"; do
    [ -s "$MODELS_DIR/$name" ] || return 1
  done
  return 0
}

# 快路径：依赖和模型都齐了才退出。
# 之前这里只看可执行文件，导致「模型下到一半 Ctrl+C」之后重跑会被判定为已装、
# 再也不补模型，现象是部署完第一次拆解还在默默下 200MB+。
if deps_ready && models_ready && [ "${REA_VIDEO_FORCE_REINSTALL:-0}" != "1" ]; then
  info "已安装且模型齐备（${VENV}），跳过"
  exit 0
fi

# --- 前置检查 ---------------------------------------------------------------
command -v "$PY" >/dev/null 2>&1 || fail "找不到 ${PY}，请先安装 Python 3.10+"
command -v ffmpeg >/dev/null 2>&1 || fail "找不到 ffmpeg，rea-video 必须依赖它：apt install ffmpeg"

PY_VER="$("$PY" -c 'import sys; print("%d.%d" % sys.version_info[:2])')"
PY_MAJOR="${PY_VER%%.*}"
PY_MINOR="${PY_VER##*.}"
# rea-video 要求 Python >= 3.10
if [ "$PY_MAJOR" -lt 3 ] || { [ "$PY_MAJOR" -eq 3 ] && [ "$PY_MINOR" -lt 10 ]; }; then
  fail "Python 版本过低（当前 ${PY_VER}），需要 3.10 及以上"
fi
info "Python $PY_VER / $(ffmpeg -version | head -1 | cut -d' ' -f1-3)"

# --- 源码 -------------------------------------------------------------------
# 上游源码已内嵌在本目录（随本仓库分发），正常情况不需要联网拉取。
# 只有源码缺失（例如只 checkout 了本项目的一部分）才回落去 GitHub 兜底，
# 走 GIT_PROXY 前缀（默认 ghfast.top），与 start.sh 的 git_clone_mirror 保持一致。
if [ -f "$HERE/pyproject.toml" ] && [ -d "$HERE/rea_video" ]; then
  info "源码已内嵌，跳过下载"
else
  command -v git >/dev/null 2>&1 || fail "源码缺失且找不到 git，无法拉取 rea-video 源码"
  info "本地源码缺失，回落到上游拉取（走 GIT_PROXY 加速）..."
  GIT_PROXY="${GIT_PROXY:-https://ghfast.top/}"
  TMP="$(mktemp -d)"
  trap 'rm -rf "$TMP"' EXIT
  # 先走国内代理前缀，失败再直连；两者都不通时给出明确的手工指令
  if ! git clone --depth 1 "${GIT_PROXY}${REPO}" "$TMP/rea-video" 2>/dev/null; then
    warn "代理克隆失败，尝试直连 GitHub..."
    git clone --depth 1 "$REPO" "$TMP/rea-video" \
      || fail "拉取失败。可手工下载后解压到本目录：${GIT_PROXY}${REPO}"
  fi
  # docs/cases 里是示例视频，占仓库体积的绝大部分，运行时用不到
  rm -rf "$TMP/rea-video/docs/cases" "$TMP/rea-video/.git"
  cp -R "$TMP/rea-video/." "$HERE/"
  info "源码已就位"
fi

# --- 虚拟环境与依赖 ---------------------------------------------------------
# 只在依赖缺失时执行：模型没下完而重跑时，不应该再走一遍 pip
if deps_ready; then
  info "Python 依赖已安装，跳过 pip（重建：REA_VIDEO_FORCE_REINSTALL=1）"
else
  # 用 venv 隔离，避免污染系统 Python；后端通过 .venv/bin/rea-video 调用
  if [ ! -x "$VENV/bin/python" ]; then
    # 目录存在但解释器不可用 = 从别的路径/机器带过来的残骸，直接重建。
    # 确认它确实是个 venv（有 pyvenv.cfg）才删，避免误删同名目录。
    if [ -f "$VENV/pyvenv.cfg" ]; then
      warn "检测到不可用的 .venv（由其他路径/机器创建，解释器已不存在）"
      grep -m1 '^command' "$VENV/pyvenv.cfg" 2>/dev/null | sed 's/^/    /' >&2 || true
      warn "将删除并重建（模型在 ${MODELS_DIR}，不受影响）"
      [ -n "$VENV" ] && [ -d "$VENV" ] && rm -rf "$VENV"
    fi
    info "创建虚拟环境 $VENV"
    "$PY" -m venv "$VENV"
  fi

  info "安装依赖（首次较慢，约 3-5 分钟）..."
  "$VENV/bin/pip" install --upgrade pip setuptools wheel --quiet \
    --index-url "$PIP_MIRROR" 2>/dev/null \
    || "$VENV/bin/pip" install --upgrade pip setuptools wheel --quiet
  if [ -n "$EXTRAS" ]; then
    "$VENV/bin/pip" install "$HERE[$EXTRAS]" --index-url "$PIP_MIRROR" \
      || "$VENV/bin/pip" install "$HERE[$EXTRAS]" --index-url "$PIP_MIRROR_FALLBACK" \
      || "$VENV/bin/pip" install "$HERE[$EXTRAS]"
  else
    "$VENV/bin/pip" install "$HERE" --index-url "$PIP_MIRROR" \
      || "$VENV/bin/pip" install "$HERE" --index-url "$PIP_MIRROR_FALLBACK" \
      || "$VENV/bin/pip" install "$HERE"
  fi

  # rapidocr 会带进带 GUI 的 opencv，和 headless 抢同一个 cv2 目录，
  # 不重装会在 import cv2 时报 shared library 缺失
  info "修正 opencv（headless 版本）..."
  "$VENV/bin/pip" install --quiet --force-reinstall "opencv-python-headless>=4.8,<5" \
    --index-url "$PIP_MIRROR" 2>/dev/null \
    || "$VENV/bin/pip" install --quiet --force-reinstall "opencv-python-headless>=4.8,<5"
fi

# --- 模型预取 ---------------------------------------------------------------
# rea-video 运行时从 github.com 下载模型；国内直连经常卡在几十 KB/s 甚至超时，
# 而这一步发生在「用户点了拆解」之后，失败体感很差。这里在安装阶段就先拉一遍，
# 走 GIT_PROXY 前缀（默认 ghfast.top），成功后运行时直接命中缓存。
# 只预取确定性 URL 的四个文件；ASR / 说话人分离的 tar 包按需下载，不在这一步。
# 关掉：REA_PREFETCH_MODELS=0
prefetch_model() {
  local name="$1" url="$2" size="$3"
  local dest="$MODELS_DIR/$name"
  if [ -s "$dest" ]; then
    info "  $name 已存在（${size}），跳过"
    return 0
  fi
  mkdir -p "$MODELS_DIR"
  info "  下载 ${name}（${size}）..."
  # 代理前缀 → 直连，两级回退；失败只警告，因为运行时会自己再试一次
  if curl -fL --connect-timeout 15 --max-time 900 --retry 2 \
      -o "$dest.part" "${MODEL_MIRROR}${url}" 2>/dev/null \
    || curl -fL --connect-timeout 15 --max-time 900 --retry 2 \
      -o "$dest.part" "$url" 2>/dev/null; then
    mv "$dest.part" "$dest"
    info "  $name 就绪"
  else
    rm -f "$dest.part"
    warn "  $name 下载失败，运行时将重试（可手工放到 ${dest}）"
  fi
}

if [ "${REA_PREFETCH_MODELS:-1}" = "0" ]; then
  info "REA_PREFETCH_MODELS=0，跳过模型预取"
elif ! command -v curl >/dev/null 2>&1; then
  warn "找不到 curl，跳过模型预取（首次拆解时自行下载）"
else
  info "预取运行模型到 $MODELS_DIR"
  for i in "${!MODEL_NAMES[@]}"; do
    prefetch_model "${MODEL_NAMES[$i]}" "${MODEL_URLS[$i]}" "${MODEL_SIZES[$i]}"
  done
fi

# --- 验证 -------------------------------------------------------------------
if [ ! -x "$VENV/bin/rea-video" ]; then
  fail "安装完成但找不到 $VENV/bin/rea-video，请检查 pip install 输出"
fi

info "安装完成。自检："
"$VENV/bin/rea-video" --help >/dev/null && info "  rea-video 可执行 ✓"
"$VENV/bin/python" -c 'import cv2, numpy, onnxruntime' && info "  Python 依赖可导入 ✓"
if models_ready; then
  info "  运行模型齐备 ✓（${MODELS_DIR}）"
else
  warn "  模型未齐备：首次拆解会边跑边下（慢，但不影响可用性）"
fi

cat <<EOF

下一步：
  1. 配置视觉模型（可选但强烈建议，否则拿不到每镜画面描述）
       export REA_VLM_BASE_URL=https://你的模型网关/v1
       export REA_VLM_API_KEY=sk-xxx
       export REA_VLM_MODEL=支持看图的模型名
     在 backend/api/.env 里配置这些变量，后端启动时会透传给 rea-video。
  2. 模型缓存目录：$MODELS_DIR
     后端默认使用这个目录（REA_VIDEO_MODELS），重建 .venv 不会丢模型。
     ASR（约 160 MB）与说话人分离（约 35 MB）的模型在首次拆解时按需下载。

如果 ffmpeg 不在 PATH，或想指定别的解释器：
  REA_VIDEO_BIN=/path/to/rea-video
  REA_VIDEO_PYTHON=/path/to/python3

只补下载模型（依赖已装好时很快）：
  REA_PREFETCH_MODELS=1 bash backend/services/rea-video/install.sh
EOF
