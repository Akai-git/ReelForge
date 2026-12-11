#!/usr/bin/env python3
"""publish-proxy 的 Python 侧 worker：stdin 一行 JSON -> stdout 一行 JSON 信封。

Node 侧 backend/api/src/services/browserPublish.ts 通过 spawn 本脚本并按 stdin JSON
协议通信，payload 里的 mode 决定动作：

  login-info     返回各平台登录态列表
  login-wait     后台等待扫码，把二维码/终态写入 state 文件
  login-check    校验登录态 cookie 是否有效
  login-import   从采集 catbus-home 的 AuthFile 导入登录态（storage_state）
  login-logout   删除本租户的 cookies 文件
  qrcode         读取 state 里的二维码图片，输出 base64 PNG
  publish        playwright 发布（file/title/desc/tags/schedule/strategy）

所有 cookies/state 都落在 payload.tenantDir 指定的租户目录内（由 Node 注入），
避免多租户共用同一份登录态。
"""
from __future__ import annotations

import argparse
import asyncio
import base64
import importlib
import json
import os
import sys
import time
from datetime import datetime
from pathlib import Path

BASE = Path(__file__).resolve().parent                 # publish-proxy/
SRC = BASE.parent / "social-auto-upload"                # 上游仓库
sys.path.insert(0, str(BASE))                           # 让 `from conf import ...` 命中我们的 conf.py
sys.path.insert(0, str(SRC))

from conf import LOCAL_CHROME_HEADLESS  # noqa: E402

# 平台 -> (模块, setup 函数, cookie 校验函数, 视频类, 策略常量前缀, 上传方法名)
# cookie 校验函数统一为上游各模块的 cookie_auth（早期写成 <platform>_cookie_auth，
# getattr 必然 AttributeError 被吞成「未登录」，导致扫码成功后状态永远不更新）
#
# 不含 TikTok：上游 uploader/tk_uploader/main.py 只能 firefox + page.pause() 人工登录，
# 且 TiktokVideo(title, file_path, tags, publish_date, account_file) 不接受下面 publish()
# 统一传的 publish_strategy/headless，实测必抛 TypeError —— 所以 TikTok 只做采集。
PLATFORMS = {
    "douyin": ("uploader.douyin_uploader.main", "douyin_setup", "cookie_auth", "DouYinVideo", "DOUYIN_PUBLISH_STRATEGY", "douyin_upload_video"),
    "xiaohongshu": ("uploader.xiaohongshu_uploader.main", "xiaohongshu_setup", "cookie_auth", "XiaoHongShuVideo", "XIAOHONGSHU_PUBLISH_STRATEGY", "upload_video_content"),
    "kuaishou": ("uploader.ks_uploader.main", "ks_setup", "cookie_auth", "KSVideo", "KUAISHOU_PUBLISH_STRATEGY", "main"),
}
# 说明：TikTok 与视频号已于 2026-12 下线，不再列入适配表。
# 上游 social-auto-upload 仍内置这两个 uploader（源码不改），只是本项目不再调度它们。
PLATFORM_LABELS = {
    "douyin": "抖音", "xiaohongshu": "小红书", "kuaishou": "快手",
}
LOGIN_METHODS = {p: ["qrcode", "cookie"] for p in PLATFORMS}

# 由 payload.tenantDir 注入；未注入时退回仓库内目录（仅兼容手工命令行调用）
DEFAULT_TENANT_DIR = BASE
COOKIE_DIR: Path = DEFAULT_TENANT_DIR / "cookies"
STATE_DIR: Path = DEFAULT_TENANT_DIR / "state"


def configure_dirs(tenant_dir: str | None) -> None:
    """按租户切换 cookie/state 根目录，并收敛目录权限。"""
    global COOKIE_DIR, STATE_DIR
    root = Path(tenant_dir).resolve() if tenant_dir else DEFAULT_TENANT_DIR
    COOKIE_DIR = root / "cookies"
    STATE_DIR = root / "state"
    COOKIE_DIR.mkdir(parents=True, exist_ok=True)
    STATE_DIR.mkdir(parents=True, exist_ok=True)
    try:
        os.chmod(COOKIE_DIR, 0o700)
        os.chmod(STATE_DIR, 0o700)
    except OSError:
        pass  # Windows 权限模型不同，忽略


def account_file(platform: str) -> Path:
    return COOKIE_DIR / f"{platform}_default.json"


def state_file(platform: str) -> Path:
    return STATE_DIR / f"{platform}.json"


def write_state(platform: str, data: dict) -> None:
    path = state_file(platform)
    path.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
    _harden(path)


def _harden(path: Path) -> None:
    """登录态等同凭据，落盘后强制 0600。"""
    try:
        os.chmod(path, 0o600)
    except OSError:
        pass


def load_module(platform: str):
    module_name, setup_name, _auth_name, _cls_name, _prefix, _method = PLATFORMS[platform]
    module = importlib.import_module(module_name)
    return module, getattr(module, setup_name)


def assert_platform(platform: str) -> str:
    if platform not in PLATFORMS:
        raise ValueError(f"不支持的平台：{platform}")
    return platform


async def login_wait(platform: str, headless: bool) -> None:
    """跑登录：出二维码即写 state（代理轮询取图），登录完成写终态。"""
    assert_platform(platform)
    path = str(account_file(platform))
    # 先落 logging_in：前端按 state 判断进度，任何后续失败也必须留下原因，
    # 否则代理侧只能等到超时（早期 import 失败时 state 从未写入，前端表现为一直 pending）
    write_state(platform, {"status": "logging_in", "platform": platform, "updated_at": datetime.now().isoformat(timespec="seconds")})

    async def on_qrcode(info: dict) -> None:
        # qrcode_callback 触发时立刻把二维码图片路径写进 state，代理即可吐给前端
        write_state(platform, {
            "status": "waiting_scan",
            "platform": platform,
            "image_path": str(info.get("image_path") or ""),
            "updated_at": datetime.now().isoformat(timespec="seconds"),
        })

    try:
        _module, setup = load_module(platform)
        result = await setup(path, handle=True, return_detail=True, headless=headless, qrcode_callback=on_qrcode)
        ok = bool(result.get("success")) if isinstance(result, dict) else bool(result)
        write_state(platform, {
            "status": "success" if ok else "failed",
            "platform": platform,
            "message": "" if ok else str((result or {}).get("message") if isinstance(result, dict) else "登录失败"),
            "updated_at": datetime.now().isoformat(timespec="seconds"),
        })
        if ok:
            _harden(Path(path))
    except ModuleNotFoundError as exc:
        write_state(platform, {
            "status": "failed",
            "platform": platform,
            "message": f"发布依赖缺失：{exc.name}（请运行 ./start.sh 安装 social-auto-upload 依赖）",
            "updated_at": datetime.now().isoformat(timespec="seconds"),
        })
    except OSError as exc:
        # 目录不可写 / 同名文件占位 / 沙箱拦截 mkdir 都会落到这里，给出可操作提示
        write_state(platform, {
            "status": "failed",
            "platform": platform,
            "message": f"{exc}（请检查 backend/services/publish-proxy 目录权限，或删除同名文件后重试）",
            "updated_at": datetime.now().isoformat(timespec="seconds"),
        })
    except Exception as exc:  # noqa: BLE001
        write_state(platform, {
            "status": "failed",
            "platform": platform,
            "message": str(exc)[:200],
            "updated_at": datetime.now().isoformat(timespec="seconds"),
        })


def login_check(platform: str) -> dict:
    """廉价的本地校验：只看 cookie 文件是否落盘且有内容。

    前端 2.5s 轮询一次，若每次都启动 Chromium 会拖垮机器；真实有效性由 publish
    前的 setup(handle=False) 负责，失效时会返回明确的「登录态缺失/已失效」提示。
    """
    assert_platform(platform)
    path = account_file(platform)
    valid = False
    if path.exists() and path.stat().st_size > 0:
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
            valid = bool(data.get("cookies")) or bool(data.get("origins"))
        except Exception:  # noqa: BLE001
            valid = False
    status = "logged_in" if valid else "logged_out"
    state = state_file(platform)
    if not valid and state.exists():
        try:
            current = json.loads(state.read_text(encoding="utf-8")).get("status")
            if current in ("logging_in", "waiting_scan", "failed"):
                status = current
        except Exception:  # noqa: BLE001
            pass
    return {"valid": valid, "logged_in": valid, "status": status, "platform": platform}


# 维持会话的关键 cookie：只看这几个的 expires，别拿统计类 cookie 判断登录是否过期
KEY_COOKIES = {
    "douyin": ("sessionid", "sessionid_ss", "sid_tt"),
    "xiaohongshu": ("web_session", "a1"),
    "kuaishou": ("kuaishou.web.cp.api_st", "kuaishou.web.cp.api_ph", "userId"),
}


def login_verify(platform: str) -> dict:
    """检查发布登录态是否过期：只读 storage_state，不启动浏览器。

    为什么不跑上游的 `cookie_auth`：它要真开一次 Chromium 打开上传页（最长重试 3 次 × 90s），
    用户点一下「检查」等半分钟以上，体验不可接受。这里只看关键 cookie 的 expires：
    能算出来就给准确时间，算不出来（会话级 cookie）就明确说「发布时才能最终校验」——不猜。
    """
    info = login_check(platform)
    if not info.get("valid"):
        return {
            **info,
            "expired": False,
            "expires_at": None,
            "checked": False,
            "hint": "没有本地登录态，请先扫码登录或复用采集登录态",
        }
    try:
        data = json.loads(account_file(platform).read_text(encoding="utf-8"))
    except Exception as exc:  # noqa: BLE001
        return {**info, "expired": False, "expires_at": None, "checked": False, "hint": f"登录态文件解析失败：{str(exc)[:120]}"}

    names = KEY_COOKIES.get(platform, ())
    cookies = [c for c in (data.get("cookies") or []) if c.get("name") in names]
    timed = [
        float(c["expires"])
        for c in cookies
        if isinstance(c.get("expires"), (int, float)) and c["expires"] > 0
    ]
    if not timed:
        return {
            **info,
            "expired": False,
            "expires_at": None,
            "checked": False,
            "hint": "登录态里没有可用的过期时间（会话级 cookie），发布时才会做最终校验",
        }
    earliest = min(timed)
    expires_at = datetime.fromtimestamp(earliest).isoformat(timespec="seconds")
    expired = earliest <= time.time()
    return {
        **info,
        "logged_in": not expired,
        "expired": expired,
        "expires_at": expires_at,
        "checked": True,
        "hint": "登录态已过期，请重新扫码或复用采集登录态" if expired else f"登录态有效，有效期至 {expires_at.replace('T', ' ')}",
    }


def login_info() -> dict:
    """各平台登录态列表：存在且非空的 cookie 文件视为已登录。"""
    platforms = []
    for p in PLATFORMS:
        f = account_file(p)
        logged_in = False
        if f.exists() and f.stat().st_size > 0:
            try:
                data = json.loads(f.read_text(encoding="utf-8"))
                logged_in = bool(data.get("cookies")) or bool(data.get("origins"))
            except Exception:  # noqa: BLE001
                logged_in = False
        platforms.append({
            "id": p,
            "label": PLATFORM_LABELS[p],
            "methods": LOGIN_METHODS[p],
            "logged_in": logged_in,
            "user": None,
        })
    return {"platforms": platforms}


def _normalize_cookie(raw: dict) -> dict | None:
    """把采集侧的 cookie 洗成 Playwright storage_state 能吃的形状。

    采集 AuthFile 里的 cookie 只有 name/value/domain/path/expires，且
    expires 大量是 null；Playwright 的 add_cookies 只认数字（-1 表示会话级），
    直接把 null / 字符串塞进去会抛 "expires: expected number"。
    """
    name = str(raw.get("name") or "").strip()
    if not name:
        return None
    expires = raw.get("expires")
    if expires is None or expires == "":
        expires = -1
    try:
        expires = int(float(expires))
    except (TypeError, ValueError):
        expires = -1
    cookie = {
        "name": name,
        "value": str(raw.get("value") if raw.get("value") is not None else ""),
        "domain": str(raw.get("domain") or ""),
        "path": str(raw.get("path") or "/"),
        "expires": expires,
    }
    if raw.get("httpOnly") is not None:
        cookie["httpOnly"] = bool(raw["httpOnly"])
    if raw.get("secure") is not None:
        cookie["secure"] = bool(raw["secure"])
    # sameSite 只认 Strict/Lax/None，采集侧的其它写法一律丢掉而不是原样透传
    same_site = str(raw.get("sameSite") or "")
    if same_site in ("Strict", "Lax", "None"):
        cookie["sameSite"] = same_site
    return cookie


def _storage_state_from_scopes(data: dict) -> dict:
    """采集 AuthFile schema 1：cookies 按 scope（main / creator / …）分组，不在顶层。

    发布侧要的是 Playwright storage_state，这里按 main 优先的顺序把所有 scope 的
    cookies 合并去重（同 name+domain+path 只留第一份）——抖音的 sid 在 main 里，
    创作者中心用的也是同一批 .douyin.com cookie，creator scope 常常是空的。
    """
    scopes = data.get("scopes") if isinstance(data.get("scopes"), dict) else {}
    cookies: list[dict] = []
    origins: list[dict] = []
    seen: set[tuple[str, str, str]] = set()
    order = (["main"] if "main" in scopes else []) + [k for k in scopes if k != "main"]
    for scope_name in order:
        scope = scopes.get(scope_name) if isinstance(scopes.get(scope_name), dict) else {}
        for raw in scope.get("cookies") or []:
            if not isinstance(raw, dict):
                continue
            cookie = _normalize_cookie(raw)
            if not cookie:
                continue
            key = (cookie["name"], cookie["domain"], cookie["path"])
            if key in seen:
                continue
            seen.add(key)
            cookies.append(cookie)
        for origin in scope.get("origins") or []:
            if isinstance(origin, dict) and origin.get("origin"):
                origins.append(origin)
    return {"cookies": cookies, "origins": origins}


def login_import(platform: str) -> dict:
    """从采集 catbus-home 的当前 AuthFile 导入为发布 storage_state。

    catbus-home 的凭证结构：auth/<platform>/<endpoint>/<account>.json。
    兼容两种落盘形态：
      1) 直接是 Playwright storage_state（顶层 cookies）；
      2) 采集内核 schema 1（cookies 按 scopes 分组，抖音就是这种）。
    小红书平台名映射：xiaohongshu -> xhs。
    """
    assert_platform(platform)
    home = os.environ.get("CATBUS_HOME")
    if not home:
        return {"ok": False, "error": "未设置 CATBUS_HOME，无法导入采集登录态"}
    crawl_platform = "xhs" if platform == "xiaohongshu" else platform
    auth_root = Path(home) / "auth" / crawl_platform
    if not auth_root.exists():
        return {"ok": False, "error": f"采集侧没有 {crawl_platform} 的登录态，请先采集扫码登录"}
    # 找最近的 <account>.json（排除 _current 指针文件）
    candidates = [p for p in auth_root.rglob("*.json") if p.name != "_current.json" and p.is_file()]
    if not candidates:
        return {"ok": False, "error": f"采集侧 {crawl_platform} 没有可用的登录态文件"}
    source = max(candidates, key=lambda p: p.stat().st_mtime)
    try:
        data = json.loads(source.read_text(encoding="utf-8"))
    except Exception as exc:  # noqa: BLE001
        return {"ok": False, "error": f"采集登录态文件解析失败：{str(exc)[:150]}"}
    # 规范化为 storage_state：优先取嵌套的 storage_state，其次顶层 cookies，最后按 scopes 合并
    raw = data.get("storage_state") if isinstance(data.get("storage_state"), dict) else None
    if raw is None and isinstance(data.get("cookies"), list):
        raw = data
    if raw is None:
        raw = _storage_state_from_scopes(data)
    cookies = [c for c in (_normalize_cookie(x) for x in (raw.get("cookies") or []) if isinstance(x, dict)) if c]
    if not cookies:
        return {"ok": False, "error": f"采集登录态里没有可用 cookie（{source.name}），请重新扫码登录后再复用"}
    state = {"cookies": cookies, "origins": raw.get("origins") or []}
    dest = account_file(platform)
    dest.write_text(json.dumps(state, ensure_ascii=False), encoding="utf-8")
    _harden(dest)
    return {
        "ok": True,
        "platform": platform,
        "cookies": len(cookies),
        "source": str(source),
        "message": f"已导入采集登录态（{len(cookies)} 条 cookie）",
    }


def login_logout(platform: str) -> dict:
    assert_platform(platform)
    removed = False
    for path in (account_file(platform), state_file(platform)):
        if path.exists():
            try:
                path.unlink()
                removed = True
            except OSError:
                pass
    return {"ok": True, "platform": platform, "removed": removed}


def qrcode(platform: str) -> dict:
    assert_platform(platform)
    state = state_file(platform)
    if not state.exists():
        return {"error": "二维码还没生成，请先点击「开始扫码登录」"}
    try:
        data = json.loads(state.read_text(encoding="utf-8"))
    except Exception:  # noqa: BLE001
        return {"error": "二维码状态文件损坏"}
    image_path = data.get("image_path") or ""
    if not image_path or not Path(image_path).exists():
        return {"error": "二维码图片尚未生成"}
    try:
        png = Path(image_path).read_bytes()
    except OSError as exc:
        return {"error": f"读取二维码失败：{str(exc)[:120]}"}
    return {"png": base64.b64encode(png).decode("ascii")}


async def publish(platform: str, args: dict) -> dict:
    assert_platform(platform)
    module_name, setup_name, _auth_name, cls_name, prefix, upload_method = PLATFORMS[platform]
    module = importlib.import_module(module_name)
    setup = getattr(module, setup_name)
    video_cls = getattr(module, cls_name)

    path = str(account_file(platform))
    ready = await setup(path, handle=False)
    if not ready:
        return {"ok": False, "error": f"{platform} 的网页版登录态缺失或已失效，请先在设置页扫码登录"}

    # 策略常量：支持定时的平台用 _IMMEDIATE/_SCHEDULED，不支持的仅立即发布
    schedule = str(args.get("schedule") or "")
    if prefix:
        immediate = getattr(module, f"{prefix}_IMMEDIATE")
        scheduled = getattr(module, f"{prefix}_SCHEDULED")
        try:
            publish_date = datetime.strptime(schedule, "%Y-%m-%d %H:%M") if schedule else 0
        except ValueError:
            return {"ok": False, "error": f"定时时间格式错误，应为 YYYY-MM-DD HH:MM，收到：{schedule}"}
        strategy = scheduled if schedule else immediate
    else:
        publish_date = 0
        strategy = "immediate"

    file_path = str(args.get("file") or "")
    if not file_path or not Path(file_path).exists():
        return {"ok": False, "error": "视频文件不存在"}
    tags_raw = args.get("tags") or ""
    tags = tags_raw.split(",") if isinstance(tags_raw, str) else list(tags_raw)
    kwargs = {
        "title": str(args.get("title") or ""),
        "file_path": file_path,
        "tags": [t.strip() for t in tags if str(t).strip()],
        "publish_date": publish_date,
        "account_file": path,
        "publish_strategy": strategy,
        "headless": LOCAL_CHROME_HEADLESS,
        "debug": False,
    }
    if args.get("desc"):
        kwargs["desc"] = str(args["desc"])
    thumbnail = str(args.get("thumbnail") or "")
    if thumbnail and Path(thumbnail).exists():
        if platform == "douyin":
            kwargs["thumbnail_portrait_path"] = thumbnail
        else:
            kwargs["thumbnail_path"] = thumbnail

    title = str(args.get("title") or "")
    write_state(platform, {"status": "uploading", "platform": platform, "title": title})
    try:
        app = video_cls(**kwargs)
        await getattr(app, upload_method)()
    except Exception as exc:  # noqa: BLE001
        write_state(platform, {"status": "failed", "platform": platform, "message": str(exc)[:300]})
        return {"ok": False, "error": str(exc)[:300]}
    write_state(platform, {"status": "published", "platform": platform, "title": title})
    return {"ok": True, "platform": platform, "title": title}


async def dispatch(req: dict) -> dict:
    mode = str(req.get("mode") or "")
    platform = str(req.get("platform") or "")
    if mode == "login-info":
        return login_info()
    if mode == "login-wait":
        await login_wait(assert_platform(platform), bool(req.get("headless", True)))
        return {"ok": True, "platform": platform, "message": "登录流程已结束"}
    if mode == "login-check":
        return login_check(platform)
    if mode == "login-verify":
        return login_verify(platform)
    if mode == "login-import":
        return login_import(platform)
    if mode == "login-logout":
        return login_logout(platform)
    if mode == "qrcode":
        return qrcode(platform)
    if mode == "publish":
        return await publish(platform, req)
    raise ValueError(f"未知的 mode：{mode}")


def main() -> int:
    # 兼容旧命令行调用（不再使用，但保留可手工探测）
    if not sys.stdin.isatty() and not sys.argv[1:]:
        line = sys.stdin.readline()
        if line.strip():
            try:
                req = json.loads(line)
                configure_dirs(req.get("tenantDir"))
                result = asyncio.run(dispatch(req))
                sys.stdout.write(json.dumps(result, ensure_ascii=False) + "\n")
                return 0 if not (isinstance(result, dict) and result.get("error")) else 1
            except Exception as exc:  # noqa: BLE001
                sys.stdout.write(json.dumps({"ok": False, "error": str(exc)[:300]}, ensure_ascii=False) + "\n")
                return 1
        return 1

    # 无 stdin 时走 argparse 兼容入口（仅 login-check 用于手工排查）
    parser = argparse.ArgumentParser()
    parser.add_argument("mode", nargs="?", default="")
    parser.add_argument("platform", nargs="?", default="")
    args = parser.parse_args()
    if args.mode == "login-check" and args.platform:
        configure_dirs(None)
        result = asyncio.run(login_check(args.platform))
        sys.stdout.write(json.dumps(result, ensure_ascii=False) + "\n")
        return 0 if result.get("valid") else 1
    sys.stderr.write("请以 stdin JSON 方式调用（mode 字段必填）\n")
    return 1


if __name__ == "__main__":
    sys.exit(main())
