@echo off
setlocal EnableExtensions EnableDelayedExpansion
chcp 65001 >nul
title AI Video Platform - Windows 一键启动
set "ROOT=%~dp0"
cd /d "%ROOT%"
set "NPM_REGISTRY=https://registry.npmmirror.com"

echo ============================================================
echo  AI Video Platform - Windows 一键启动
echo  项目目录：%ROOT%
echo ============================================================
echo.

call :ensure_node
if errorlevel 1 goto :fail
call :refresh_path

call :ensure_ffmpeg
call :ensure_python

echo.
echo [1/4] 安装后端依赖...
call :npm_install "backend\api"
if errorlevel 1 goto :fail

echo [2/4] 安装前端依赖...
call :npm_install "frontend"
if errorlevel 1 goto :fail

echo [3/4] 构建后端...
pushd "%ROOT%backend\api"
call npm run build
if errorlevel 1 (
  popd
  echo [错误] 后端构建失败。
  goto :fail
)
popd

echo [4/4] 构建前端（客户端 + 管理端）...
pushd "%ROOT%frontend"
call npm run build
if errorlevel 1 (
  popd
  echo [错误] 客户端构建失败。
  goto :fail
)
set "VITE_APP_MODE=admin"
call npm run build
set "VITE_APP_MODE="
if errorlevel 1 (
  popd
  echo [错误] 管理端构建失败。
  goto :fail
)
popd

echo.
echo 启动 API（6677）、客户端（7788）、管理端（8899）...
start "AI Video API" /D "%ROOT%backend\api" cmd /k "node dist\server.js"
start "AI Video Client" /D "%ROOT%frontend" cmd /k "npm run dev"
start "AI Video Admin" /D "%ROOT%frontend" cmd /k "set VITE_APP_MODE=admin&& npm run dev"

echo.
echo 等待服务启动...
timeout /t 6 /nobreak >nul
start "" "http://127.0.0.1:7788"
echo.
echo 已启动。关闭三个命令行窗口即可停止服务。
echo 首次使用请按页面提示创建管理员账号。
exit /b 0

:ensure_node
where node >nul 2>&1
if not errorlevel 1 (
  for /f "delims=" %%v in ('node -v') do set "NODE_VERSION=%%v"
  for /f "delims=" %%m in ('powershell -NoProfile -Command "(node -v).TrimStart('v').Split('.')[0]"') do set "NODE_MAJOR=%%m"
  if !NODE_MAJOR! GEQ 20 (
    echo [依赖] Node.js !NODE_VERSION! 已就绪
    exit /b 0
  )
  echo [依赖] Node.js 版本过低：!NODE_VERSION!，需要 20 或更高版本。
)
where winget >nul 2>&1
if errorlevel 1 (
  echo [错误] 未检测到 Node.js，且系统没有 winget。
  echo        请安装 Node.js 22 LTS：https://nodejs.org/zh-cn/download
  exit /b 1
)
echo [依赖] 正在通过 winget 安装 Node.js LTS...
winget install --id OpenJS.NodeJS.LTS -e --source winget --accept-package-agreements --accept-source-agreements
if errorlevel 1 (
  echo [错误] Node.js 安装失败，请手动安装后重试：https://nodejs.org/zh-cn/download
  exit /b 1
)
call :refresh_path
where node >nul 2>&1
if errorlevel 1 (
  echo [错误] Node.js 已安装但当前窗口找不到，请关闭本窗口重新运行。
  exit /b 1
)
exit /b 0

:ensure_ffmpeg
where ffmpeg >nul 2>&1
if not errorlevel 1 (
  echo [依赖] ffmpeg 已就绪
  exit /b 0
)
where winget >nul 2>&1
if errorlevel 1 (
  echo [警告] 未检测到 ffmpeg，视频切片/合成会不可用。
  echo        请安装：https://www.gyan.dev/ffmpeg/builds/
  exit /b 0
)
echo [依赖] 正在通过 winget 安装 ffmpeg...
winget install --id Gyan.FFmpeg -e --source winget --accept-package-agreements --accept-source-agreements
if errorlevel 1 (
  echo [警告] ffmpeg 安装失败，视频切片/合成会不可用；其余功能不受影响。
  exit /b 0
)
call :refresh_path
where ffmpeg >nul 2>&1
if errorlevel 1 (
  echo [警告] ffmpeg 已安装但当前窗口找不到，重启本脚本后生效。
) else (
  echo [依赖] ffmpeg 安装完成
)
exit /b 0

:ensure_python
where py >nul 2>&1
if not errorlevel 1 (
  py -3.12 --version >nul 2>&1
  if not errorlevel 1 (
    echo [依赖] Python 3.12 已就绪
    exit /b 0
  )
  py -3.11 --version >nul 2>&1
  if not errorlevel 1 (
    echo [依赖] Python 3.11 已就绪（Voxtral 需要 3.12，相关功能会自动跳过）
    exit /b 0
  )
)
where python >nul 2>&1
if not errorlevel 1 (
  echo [依赖] Python 已就绪
  exit /b 0
)
where winget >nul 2>&1
if errorlevel 1 (
  echo [警告] 未检测到 Python，发布/配音等扩展功能可能不可用。
  echo        请安装：https://www.python.org/downloads/windows/
  exit /b 0
)
echo [依赖] 正在通过 winget 安装 Python 3.12...
winget install --id Python.Python.3.12 -e --source winget --accept-package-agreements --accept-source-agreements
if errorlevel 1 (
  echo [警告] Python 安装失败，发布/配音等扩展功能可能不可用。
) else (
  call :refresh_path
  echo [依赖] Python 安装完成
)
exit /b 0

:npm_install
if exist "%ROOT%%~1\node_modules" exit /b 0
echo [依赖] 安装 %~1 依赖（首次可能较慢）...
pushd "%ROOT%%~1"
call npm ci --registry=%NPM_REGISTRY%
if errorlevel 1 (
  echo [提示] npm ci 失败，尝试 npm install...
  call npm install --registry=%NPM_REGISTRY%
  if errorlevel 1 (
    popd
    echo [错误] %~1 依赖安装失败。
    echo        若报 better-sqlite3 / node-gyp 错误，请安装 Visual Studio Build Tools 的“使用 C++ 的桌面开发”工作负载。
    exit /b 1
  )
)
popd
exit /b 0

:refresh_path
for /f "usebackq delims=" %%P in (`powershell -NoProfile -Command "[Environment]::GetEnvironmentVariable('Path','Machine') + ';' + [Environment]::GetEnvironmentVariable('Path','User')"`) do set "PATH=%%P"
exit /b 0

:fail
echo.
echo 启动失败，请根据上面的错误信息处理后重试。
pause
exit /b 1
