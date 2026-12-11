from pathlib import Path
import os
import shutil

BASE_DIR = Path(__file__).resolve().parent
LOCAL_CHROME_HEADLESS = True
DEBUG_MODE = False
XHS_SERVER = ""
YT_PROXY = ""
BROWSER_LAUNCH_ARGS = []

LOCAL_CHROME_PATH = os.environ.get("LOCAL_CHROME_PATH", "").strip()


def _detect_chrome() -> str:
    candidates = [
        "/usr/bin/google-chrome",
        "/usr/bin/google-chrome-stable",
        "/opt/google/chrome/chrome",
        "/usr/bin/chromium",
        "/usr/bin/chromium-browser",
        "/snap/bin/chromium",
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        "/Applications/Chromium.app/Contents/MacOS/Chromium",
        "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
        "C:/Program Files/Google/Chrome/Application/chrome.exe",
        "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
    ]
    roots = [
        os.environ.get("PLAYWRIGHT_BROWSERS_PATH", ""),
        str(Path.home() / ".cache" / "ms-playwright"),
        "/root/.cache/ms-playwright",
    ]
    for root in roots:
        if not root or not Path(root).is_dir():
            continue
        for pattern in (
            "chromium-*/chrome-linux/chrome",
            "chromium-*/chrome-linux64/chrome",
            "chromium-*/chrome-mac*/Chromium.app/Contents/MacOS/Chromium",
            "chromium-*/chrome-win/chrome.exe",
            "chromium_headless_shell-*/chrome-linux/headless_shell",
        ):
            candidates.extend(str(p) for p in sorted(Path(root).glob(pattern), reverse=True))
    for candidate in candidates:
        if shutil.which(candidate) or Path(candidate).exists():
            return candidate
    return ""


if not LOCAL_CHROME_PATH:
    LOCAL_CHROME_PATH = _detect_chrome()
