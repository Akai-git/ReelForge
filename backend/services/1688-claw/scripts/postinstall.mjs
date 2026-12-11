#!/usr/bin/env node
// Best-effort browser setup. A failed download never fails npm installation.
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

if (process.env.CI || process.env.COLLECTION_1688_SKIP_POSTINSTALL) process.exit(0);

function hasSystemChrome() {
  const candidates = {
    darwin: [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Google Chrome Beta.app/Contents/MacOS/Google Chrome Beta',
    ],
    win32: [
      path.join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Google/Chrome/Application/chrome.exe'),
      path.join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'Google/Chrome/Application/chrome.exe'),
      path.join(process.env.LOCALAPPDATA ?? '', 'Google/Chrome/Application/chrome.exe'),
    ],
    linux: ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser'],
  }[process.platform] ?? [];
  return candidates.some((candidate) => candidate && fs.existsSync(candidate));
}

function chromiumCacheDir() {
  if (process.env.PLAYWRIGHT_BROWSERS_PATH) return process.env.PLAYWRIGHT_BROWSERS_PATH;
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library/Caches/ms-playwright');
  if (process.platform === 'win32') return path.join(process.env.LOCALAPPDATA ?? os.homedir(), 'ms-playwright');
  return path.join(os.homedir(), '.cache/ms-playwright');
}

function downloadHost() {
  if (process.env.PLAYWRIGHT_DOWNLOAD_HOST) return process.env.PLAYWRIGHT_DOWNLOAD_HOST;
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone ?? '';
  return /Asia\/(Shanghai|Chongqing|Harbin|Urumqi|Kashgar|Hong_Kong|Macau)/.test(timezone)
    ? 'https://npmmirror.com/mirrors/playwright'
    : '';
}

if (hasSystemChrome()) {
  console.log('1688-claw: 检测到本机 Google Chrome，跳过 Chromium 下载。');
  process.exit(0);
}

/**
 * 是否已有可用的 bundled Chromium。
 *
 * 早期实现是「缓存目录里有 chromium* 目录就跳过」，但这会误判：缓存里常留着
 * 别的 playwright 版本装的 revision，而当前版本要的是另一个（实测缓存有
 * chromium-1148，playwright 1.65 需要 1255），结果跳过下载、运行时 CHROMIUM_MISSING。
 * 这里改成问 playwright 自己要哪个可执行文件；解析不到就当作没有，让下面的
 * install 兜底（重复执行是幂等的，已装会秒退）。
 */
function bundledChromiumReady() {
  try {
    // playwright 是 packages/adapters-1688 的依赖，以它的 package.json 为基准解析
    const req = createRequire(path.join(process.cwd(), 'packages/adapters-1688/package.json'));
    const { chromium } = req('playwright');
    const exe = chromium.executablePath();
    return !!(exe && fs.existsSync(exe));
  } catch {
    return false;
  }
}

if (bundledChromiumReady()) {
  console.log('1688-claw: Playwright Chromium 已就绪，跳过下载。');
  process.exit(0);
}

const host = downloadHost();
console.log(`1688-claw: 正在下载 Playwright Chromium（约 150 MB）${host ? '，使用 npmmirror 镜像。' : '。'}`);
const result = spawnSync(process.platform === 'win32' ? 'npx.cmd' : 'npx', ['playwright', 'install', 'chromium'], {
  stdio: 'inherit',
  env: { ...process.env, ...(host ? { PLAYWRIGHT_DOWNLOAD_HOST: host } : {}) },
});

if (result.status !== 0) {
  console.log('\n1688-claw: Chromium 下载失败，但 npm 安装未中断。');
  console.log('请安装 Google Chrome，或执行：');
  console.log('PLAYWRIGHT_DOWNLOAD_HOST=https://npmmirror.com/mirrors/playwright npx playwright install chromium');
}
