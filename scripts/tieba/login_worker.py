#!/usr/bin/env python3
"""贴吧扫码登录一次性 worker：官方登录页二维码 → 等待扫码 → 临时会话文件。stdout 只输出协议 JSON 事件。"""
from __future__ import annotations

import asyncio
import json
import os
import shutil
import sys
import time
from pathlib import Path

# 把原始 stdout 只留给 Node 协议；任何第三方库写到 sys.stdout 的内容改去 stderr。
try:
    _proto_fd = os.dup(1)
    PROTOCOL = os.fdopen(_proto_fd, "w", encoding="utf-8", buffering=1)
    os.dup2(2, 1)
    sys.stdout = sys.stderr
except Exception:
    PROTOCOL = sys.stdout


LOGIN_URL = "https://passport.baidu.com/v2/?login&tpl=tb"
COOKIE_URLS = ["https://tieba.baidu.com/", "https://passport.baidu.com/"]
BROWSER_CANDIDATES = [
    r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
    r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
    r"C:\Program Files\Google\Chrome\Application\chrome.exe",
    r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
]


def emit(event: str, **fields) -> None:
    obj = {"event": event}
    obj.update(fields)
    PROTOCOL.write(json.dumps(obj, ensure_ascii=False, separators=(",", ":")) + "\n")
    PROTOCOL.flush()


def resolve_browser() -> str | None:
    configured = os.environ.get("TIEBA_BROWSER_PATH", "").strip()
    candidates = [configured] + BROWSER_CANDIDATES
    for name in ("msedge", "microsoft-edge", "chrome", "google-chrome"):
        found = shutil.which(name)
        if found:
            candidates.append(found)
    for item in candidates:
        if item and Path(item).is_file():
            return item
    return None


def remaining_timeout(deadline: float, cap_ms: int = 45000) -> int:
    remaining_ms = int((deadline - time.monotonic()) * 1000)
    return max(1000, min(cap_ms, remaining_ms))


async def write_qr(page, qr_locator, attempt_dir: Path, qr_path: Path) -> None:
    from PIL import Image, ImageOps
    raw = attempt_dir / "qr.raw.png"
    try:
        await qr_locator.screenshot(path=str(raw))
        img = Image.open(raw).convert("RGB")
        lo, hi = img.convert("L").getextrema()
        if min(img.size) < 80 or hi - lo < 100:
            raise ValueError("empty qr")
        img = img.resize((img.width * 4, img.height * 4), Image.Resampling.NEAREST)
        img = ImageOps.expand(img, border=36, fill="white")
        img.save(qr_path)
    finally:
        try:
            raw.unlink(missing_ok=True)
        except Exception:
            pass


async def run() -> None:
    try:
        import PIL.Image, PIL.ImageOps
        from playwright.async_api import async_playwright
    except ImportError:
        emit("error", code="login_dependencies_missing", message="贴吧登录环境缺少 Playwright 或 Pillow，请检查该实例的 Python 环境。")
        return
    dir_value = os.environ.get("TIEBA_LOGIN_DIR", "").strip()
    if not dir_value:
        emit("error", code="login_worker_error", message="登录临时目录未配置。")
        return
    attempt_dir = Path(dir_value).resolve()
    try:
        attempt_dir.mkdir(parents=True, exist_ok=True)
    except Exception:
        emit("error", code="login_worker_error", message="无法创建登录临时目录。")
        return
    # Chromium 的 crashpad 需要可写 HOME；systemd 的 ProtectHome=yes 会让默认家目录不可读。
    # 只把本登录子进程的 HOME 指到贴吧状态目录内的专用可写目录。
    try:
        browser_home = attempt_dir.parent.parent / "browser-home"
        browser_home.mkdir(parents=True, exist_ok=True)
        os.environ["HOME"] = str(browser_home)
    except Exception:
        pass
    # Each instance can mount a common browser installation without sharing session data.
    installed = attempt_dir.parent.parent / "ms-playwright"
    if installed.is_dir():
        os.environ.setdefault("PLAYWRIGHT_BROWSERS_PATH", str(installed))
    qr_path = attempt_dir / "qr.png"
    session_new = attempt_dir / "session.new.json"
    try:
        timeout_ms = int(os.environ.get("TIEBA_LOGIN_TIMEOUT_MS", "300000"))
    except Exception:
        timeout_ms = 300000
    timeout_ms = max(50, min(300000, timeout_ms))
    deadline = time.monotonic() + timeout_ms / 1000.0
    browser = None
    context = None
    try:
        async with async_playwright() as p:
            executable = resolve_browser()
            if not executable and installed.is_dir() and Path(p.chromium.executable_path).is_file():
                executable = p.chromium.executable_path
            try:
                if executable:
                    browser = await p.chromium.launch(executable_path=executable, headless=True, args=["--disable-features=msEdgeSidebarV2"])
                else:
                    browser = await p.chromium.launch(headless=True)
            except Exception as exc:
                emit("error", code="login_browser_unavailable", message="无法启动扫码登录浏览器（" + type(exc).__name__ + "）。")
                return
            context = await browser.new_context(locale="zh-CN", viewport={"width": 1100, "height": 760}, device_scale_factor=1)
            page = await context.new_page()
            await page.goto(LOGIN_URL, wait_until="domcontentloaded", timeout=remaining_timeout(deadline, 45000))
            qr = page.locator("img.tang-pass-qrcode-img:visible").first
            await qr.wait_for(state="visible", timeout=remaining_timeout(deadline, 20000))
            await page.wait_for_function(
                """() => Array.from(document.querySelectorAll('img.tang-pass-qrcode-img'))
                    .some(img => img.complete && img.naturalWidth >= 80 && img.getBoundingClientRect().width >= 80)""",
                timeout=remaining_timeout(deadline, 15000))
            await write_qr(page, qr, attempt_dir, qr_path)
            if time.monotonic() >= deadline:
                emit("timeout")
                return
            emit("qr_ready")
            while time.monotonic() < deadline:
                try:
                    cookies = await context.cookies(COOKIE_URLS)
                except Exception:
                    cookies = []
                by_name = {}
                for c in cookies:
                    by_name.setdefault(c.get("name"), []).append(c.get("value", ""))
                bd = next((v for v in by_name.get("BDUSS", []) if v), "")
                bf = next((v for v in by_name.get("BDUSS_BFESS", []) if v), "")
                if len(bd) == 192 or len(bf) == 192:
                    # 等登录跳转稳定，再重新取一次 BDUSS/STOKEN（只保留最少字段）。
                    pause = min(1800, max(0, int((deadline - time.monotonic()) * 1000)))
                    if pause > 0:
                        await page.wait_for_timeout(pause)
                    cookies = await context.cookies(COOKIE_URLS)
                    bd = next((c.get("value", "") for c in cookies if c.get("name") == "BDUSS"), "")
                    st = next((c.get("value", "") for c in cookies if c.get("name") == "STOKEN"), "")
                    if len(bd) == 192:
                        payload = {"BDUSS": bd, "STOKEN": st if isinstance(st, str) else "", "savedAt": int(time.time())}
                        part = attempt_dir / "session.new.json.part"
                        part.write_text(json.dumps(payload, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
                        try:
                            os.chmod(part, 0o600)
                        except OSError:
                            pass
                        os.replace(part, session_new)
                        emit("scanned")
                        return
                wait_ms = int(min(1000, max(0, (deadline - time.monotonic()) * 1000)))
                if wait_ms <= 0:
                    break
                await page.wait_for_timeout(wait_ms)
            emit("timeout")
    except asyncio.TimeoutError:
        emit("timeout")
    except Exception as exc:
        emit("error", code="login_worker_error", message="扫码登录页面或二维码处理失败（" + type(exc).__name__ + "）。")
    finally:
        if context is not None:
            try:
                await context.clear_cookies()
            except Exception:
                pass
            try:
                await context.close()
            except Exception:
                pass
        if browser is not None:
            try:
                await browser.close()
            except Exception:
                pass
        for leftover in (qr_path, attempt_dir / "qr.raw.png"):
            try:
                leftover.unlink(missing_ok=True)
            except Exception:
                pass


def main() -> int:
    try:
        asyncio.run(run())
    except Exception as exc:
        try:
            emit("error", code="login_worker_error", message="扫码登录 worker 异常（" + type(exc).__name__ + "）。")
        except Exception:
            pass
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
