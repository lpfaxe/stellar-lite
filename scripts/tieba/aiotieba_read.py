#!/usr/bin/env python3
"""Stellar Lite 贴吧固定 RPC 桥接：stdin 一个 RPC，stdout 一行 JSON。只读动作之外仅允许窄口径 sign_forum 每日签到。"""
from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import sys
import time

import aiotieba

# aiotieba 默认会把日志打到 stdout；这里必须全部静音，stdout 只留给 JSON 响应。
_quiet = logging.getLogger("stellar.tieba.readonly")
_quiet.setLevel(logging.CRITICAL + 1)
_quiet.propagate = False
_quiet.addHandler(logging.NullHandler())
try:
    aiotieba.logging.set_logger(_quiet)
except Exception:
    pass

RPC_TIMEOUT_SECONDS = 20.0
LONG_TOKEN_RE = re.compile(r"[A-Za-z0-9_+/=-]{30,}")
COOKIE_PAIR_RE = re.compile(r"(?i)\b(BDUSS|STOKEN|BDUSS_BFESS|Cookie|Authorization|SESSDATA|bili_jct)\s*[=:]\s*[^\s;]+")


class ReadFailure(Exception):
    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = str(code or "upstream_error")[:80]
        self.message = str(message or "贴吧只读请求失败")[:300]


def now_ms() -> int:
    return int(time.time() * 1000)


def sanitize(value) -> str:
    text = LONG_TOKEN_RE.sub("[长串已隐藏]", str(value or ""))
    text = COOKIE_PAIR_RE.sub("[凭证已隐藏]", text)
    text = re.sub(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]", "", text)
    text = re.sub(r"\s+", " ", text).strip()
    return text[:200]


def clean_text(value, limit: int = 5000) -> str:
    s = str(value or "").replace("\x00", "")
    return s[:limit]


def display_name(user) -> str:
    if user is None:
        return ""
    for attr in ("show_name", "nick_name_new", "user_name"):
        try:
            value = getattr(user, attr, "")
        except Exception:
            value = ""
        if isinstance(value, str) and value.strip():
            return value.strip()[:120]
    return ""


def classify_error_code(*parts) -> str:
    text = " ".join(str(x or "") for x in parts)
    low = text.lower()
    if any(k in low for k in ("频繁", "限流", "too many", "rate limit", "操作过快", "稍后再试")):
        return "rate_limited"
    if any(k in low for k in ("安全验证", "验证码", "captcha", "风控", "访问受限", "forbidden", "403")):
        return "security_verification"
    if any(k in low for k in ("未登录", "请先登录", "登录失效", "登录过期", "not login", "not_login", "session expired", "invalid session")):
        return "session_expired"
    if any(k in low for k in ("timeout", "timed out", "超时")):
        return "timeout"
    if any(k in low for k in ("不存在", "已删除", "已被删", "404", "not found")):
        return "thread_unavailable"
    return "upstream_error"


def failure_from_exception(exc: BaseException) -> ReadFailure:
    name = type(exc).__name__
    raw_code = getattr(exc, "code", "") or ""
    raw_msg = getattr(exc, "msg", "") or ""
    if not raw_msg:
        raw_msg = str(exc)
    code = classify_error_code(name, raw_code, raw_msg)
    fixed = {
        "rate_limited": "贴吧接口限流或请求过于频繁，请稍后再试；未自动重试。",
        "security_verification": "贴吧要求安全验证，已停止读取；请稍后再试或在浏览器中处理验证。",
        "session_expired": "贴吧登录态已失效，请重新扫码登录。",
        "timeout": "贴吧只读请求超时，未自动重试。",
        "thread_unavailable": "主题帖不可用（可能已删除或无法访问）。",
    }
    if code in fixed:
        return ReadFailure(code, fixed[code])
    detail = sanitize(raw_msg)
    if detail:
        return ReadFailure("upstream_error", "贴吧上游接口失败：" + detail)
    return ReadFailure("upstream_error", "贴吧上游接口失败（" + name + "）。")


def raise_for_err(res) -> None:
    err = getattr(res, "err", None)
    if err is not None:
        raise failure_from_exception(err)


def sign_failure_from_exception(exc: BaseException) -> ReadFailure:
    raw_code = str(getattr(exc, "code", "") or "")
    raw_msg = str(getattr(exc, "msg", "") or "") or str(exc)
    base = failure_from_exception(exc)
    if base.code != "upstream_error":
        return base
    detail = sanitize((("错误码 " + raw_code + "：") if raw_code else "") + raw_msg)
    if detail:
        return ReadFailure("sign_failed", "贴吧签到失败：" + detail)
    return ReadFailure("sign_failed", "贴吧签到失败（" + type(exc).__name__ + "）。")


def load_session() -> tuple[str, str]:
    session_path = os.environ.get("TIEBA_SESSION_FILE", "")
    if not session_path or not os.path.exists(session_path):
        raise ReadFailure("login_required", "贴吧尚未登录，请先在控制台扫码登录。")
    try:
        with open(session_path, "r", encoding="utf-8") as f:
            session = json.load(f)
    except FileNotFoundError:
        raise ReadFailure("login_required", "贴吧尚未登录，请先在控制台扫码登录。")
    except Exception:
        raise ReadFailure("session_invalid", "贴吧登录会话文件无效，请重新扫码登录。")
    if not isinstance(session, dict):
        raise ReadFailure("session_invalid", "贴吧登录会话文件无效，请重新扫码登录。")
    bduss = session.get("BDUSS")
    stoken = session.get("STOKEN", "")
    if not isinstance(bduss, str) or not bduss.strip():
        raise ReadFailure("session_invalid", "贴吧登录会话文件无效，请重新扫码登录。")
    if not isinstance(stoken, str):
        stoken = ""
    return bduss.strip(), stoken


async def get_posts(client, req: dict) -> dict:
    tid_s = str(req.get("tid", "")).strip()
    if not re.fullmatch(r"\d{1,20}", tid_s):
        raise ReadFailure("invalid_rpc", "主题帖 ID 必须是数字。")
    try:
        pn = int(req.get("pn", 1))
    except Exception:
        raise ReadFailure("invalid_rpc", "页码无效。")
    if pn < 1 or pn > 10000:
        raise ReadFailure("invalid_rpc", "页码超出允许范围。")
    res = await asyncio.wait_for(
        client.get_posts(int(tid_s), pn=pn, rn=5, with_comments=True, comment_rn=3),
        timeout=RPC_TIMEOUT_SECONDS,
    )
    raise_for_err(res)
    thread = getattr(res, "thread", None)
    forum = getattr(res, "forum", None)
    page = getattr(res, "page", None)
    posts_out = []
    raw_posts = list(res)[:5]
    for p in raw_posts:
        comments_raw = list(getattr(p, "comments", None) or [])
        comments_out = []
        for c in comments_raw[:3]:
            comments_out.append({
                "author": display_name(getattr(c, "user", None)),
                "isAuthor": bool(getattr(c, "is_thread_author", False)),
                "text": clean_text(getattr(getattr(c, "contents", None), "text", "")),
            })
        posts_out.append({
            "floor": int(getattr(p, "floor", 0) or 0),
            "postId": str(getattr(p, "pid", "") or ""),
            "author": display_name(getattr(p, "user", None)),
            "isAuthor": bool(getattr(p, "is_thread_author", False)),
            "agree": int(getattr(p, "agree", 0) or 0),
            "replyNum": int(getattr(p, "reply_num", 0) or 0),
            "text": clean_text(getattr(getattr(p, "contents", None), "text", "")),
            "commentsReturned": len(comments_raw),
            "comments": comments_out,
        })
    has_more = bool(getattr(res, "has_more", False) or getattr(page, "has_more", False))
    current = int(getattr(page, "current_page", 0) or pn)
    return {
        "ok": True,
        "thread": {
            "threadId": str(getattr(thread, "tid", 0) or tid_s),
            "title": str(getattr(thread, "title", "") or ""),
            "forum": str(getattr(forum, "fname", "") or getattr(thread, "fname", "") or ""),
            "fid": str(getattr(thread, "fid", 0) or getattr(forum, "fid", 0) or ""),
            "replyNum": int(getattr(thread, "reply_num", 0) or 0),
        },
        "page": {"current": current, "hasMore": has_more},
        "hasMore": has_more,
        "posts": posts_out,
    }


async def search_global(client, req: dict) -> dict:
    query = str(req.get("query", "")).strip()
    if not query:
        raise ReadFailure("invalid_rpc", "搜索查询词不能为空。")
    if len(query) > 100:
        raise ReadFailure("invalid_rpc", "搜索查询词过长。")
    res = await asyncio.wait_for(
        client.search_global(query, pn=1, rn=5),
        timeout=RPC_TIMEOUT_SECONDS,
    )
    raise_for_err(res)
    results = []
    for item in list(res)[:5]:
        tid = int(getattr(item, "tid", 0) or 0)
        if tid <= 0:
            continue
        summary = re.sub(r"\s+", " ", str(getattr(item, "content", "") or "")).strip()[:200]
        title = re.sub(r"\s+", " ", str(getattr(item, "title", "") or "")).strip()[:200]
        results.append({
            "threadId": str(tid),
            "title": title,
            "author": display_name(getattr(item, "user", None)),
            "summary": summary,
            "url": "https://tieba.baidu.com/p/" + str(tid),
        })
    return {
        "ok": True,
        "results": results,
        "hasMore": bool(getattr(res, "has_more", False)),
        "currentPage": int(getattr(res, "current_page", 0) or 1),
    }


async def get_forum(client, req: dict) -> dict:
    fid_s = str(req.get("fid", "")).strip()
    fname = str(req.get("fname", "")).strip()
    if fid_s:
        if not re.fullmatch(r"\d{1,20}", fid_s):
            raise ReadFailure("invalid_rpc", "贴吧 fid 必须是数字。")
        target = int(fid_s)
    else:
        if not fname or len(fname) > 80 or re.search(r"[\x00-\x1f\x7f]", fname):
            raise ReadFailure("invalid_rpc", "贴吧名无效。")
        target = fname
    res = await asyncio.wait_for(client.get_forum(target), timeout=RPC_TIMEOUT_SECONDS)
    raise_for_err(res)
    fid = int(getattr(res, "fid", 0) or 0)
    name = str(getattr(res, "fname", "") or "")
    if fid <= 0 or not name:
        raise ReadFailure("upstream_error", "未能确认贴吧信息。")
    return {
        "ok": True,
        "forum": {
            "fid": str(fid), "fname": name,
            "threadNum": int(getattr(res, "thread_num", 0) or 0),
            "postNum": int(getattr(res, "post_num", 0) or 0),
            "memberNum": int(getattr(res, "member_num", 0) or 0),
        },
    }


async def get_threads(client, req: dict) -> dict:
    fid_s = str(req.get("fid", "")).strip()
    if not re.fullmatch(r"\d{1,20}", fid_s):
        raise ReadFailure("invalid_rpc", "贴吧 fid 必须是数字。")
    try:
        pn = int(req.get("pn", 1))
    except Exception:
        raise ReadFailure("invalid_rpc", "页码无效。")
    if pn < 1 or pn > 10000:
        raise ReadFailure("invalid_rpc", "页码超出允许范围。")
    res = await asyncio.wait_for(client.get_threads(int(fid_s), pn=pn, rn=5), timeout=RPC_TIMEOUT_SECONDS)
    raise_for_err(res)
    forum = getattr(res, "forum", None)
    page = getattr(res, "page", None)
    fid = str(getattr(forum, "fid", 0) or getattr(res, "fid", 0) or fid_s)
    fname = str(getattr(forum, "fname", "") or "")
    if not fname:
        raise ReadFailure("upstream_error", "未取得贴吧列表信息。")
    threads = []
    for t in list(res)[:5]:
        tid = int(getattr(t, "tid", 0) or 0)
        if tid <= 0:
            continue
        title = re.sub(r"\s+", " ", str(getattr(t, "title", "") or "")).strip()[:200]
        summary = re.sub(r"\s+", " ", str(getattr(t, "text", "") or "")).strip()[:200]
        last_s = int(getattr(t, "last_time", 0) or 0)
        threads.append({
            "threadId": str(tid), "title": title,
            "author": display_name(getattr(t, "user", None)),
            "replyNum": int(getattr(t, "reply_num", 0) or 0),
            "lastTime": last_s * 1000 if last_s > 0 else 0,
            "summary": summary,
            "url": "https://tieba.baidu.com/p/" + str(tid),
        })
    has_more = bool(getattr(res, "has_more", False) or getattr(page, "has_more", False))
    current = int(getattr(page, "current_page", 0) or pn)
    return {"ok": True, "forum": {"fid": fid, "fname": fname}, "page": {"current": current, "hasMore": has_more}, "hasMore": has_more, "threads": threads}


async def get_self_follow_forums(client) -> dict:
    res = await asyncio.wait_for(client.get_self_follow_forums(), timeout=RPC_TIMEOUT_SECONDS)
    raise_for_err(res)
    forums = []
    for f in list(res)[:2000]:
        fid = int(getattr(f, "fid", 0) or 0)
        if fid <= 0:
            continue
        forums.append({"fid": str(fid), "fname": str(getattr(f, "fname", "") or ""), "isSigned": bool(getattr(f, "is_signed", False))})
    return {"ok": True, "forums": forums}


async def sign_forum(client, req: dict) -> dict:
    fid_s = str(req.get("fid", "")).strip()
    fname = str(req.get("fname", "")).strip()
    if not re.fullmatch(r"\d{1,20}", fid_s):
        raise ReadFailure("invalid_rpc", "贴吧 fid 必须是数字。")
    if not fname or len(fname) > 80 or re.search(r"[\x00-\x1f\x7f]", fname):
        raise ReadFailure("invalid_rpc", "贴吧名无效。")
    try:
        res = await asyncio.wait_for(client.sign_forum(fname), timeout=RPC_TIMEOUT_SECONDS)
    except asyncio.TimeoutError:
        raise ReadFailure("timeout", "贴吧签到请求超时，结果未知；当天不再自动重试。")
    except Exception as exc:
        raise sign_failure_from_exception(exc)
    err = getattr(res, "err", None)
    if err is not None:
        raise sign_failure_from_exception(err)
    return {"ok": True, "state": "success"}


async def get_self_info(client) -> dict:
    res = await asyncio.wait_for(client.get_self_info(), timeout=RPC_TIMEOUT_SECONDS)
    if getattr(res, "err", None) is not None:
        raise_for_err(res)
    uid = int(getattr(res, "user_id", 0) or 0)
    if uid <= 0:
        raise ReadFailure("session_expired", "贴吧登录态无效或已过期，请重新扫码登录。")
    user_name = str(getattr(res, "user_name", "") or "")
    show_name = display_name(res)
    return {
        "ok": True,
        "user": {"userId": str(uid), "userName": user_name, "showName": show_name},
    }


async def run() -> dict:
    raw = sys.stdin.read(65536)
    try:
        req = json.loads(raw) if raw.strip() else {}
    except Exception:
        raise ReadFailure("invalid_rpc", "贴吧只读桥接请求不是有效 JSON。")
    if not isinstance(req, dict):
        raise ReadFailure("invalid_rpc", "贴吧只读桥接请求必须是 JSON 对象。")
    action = str(req.get("action", ""))
    allowed = ("get_posts", "search_global", "get_self_info", "get_forum", "get_threads", "get_self_follow_forums", "sign_forum")
    if action not in allowed:
        raise ReadFailure("invalid_rpc", "不允许的贴吧 RPC 动作。")
    bduss, stoken = load_session()
    async with aiotieba.Client(BDUSS=bduss, STOKEN=stoken) as client:
        if action == "get_posts":
            return await get_posts(client, req)
        if action == "search_global":
            return await search_global(client, req)
        if action == "get_forum":
            return await get_forum(client, req)
        if action == "get_threads":
            return await get_threads(client, req)
        if action == "get_self_follow_forums":
            return await get_self_follow_forums(client)
        if action == "sign_forum":
            return await sign_forum(client, req)
        return await get_self_info(client)


def main() -> int:
    try:
        result = asyncio.run(run())
    except ReadFailure as e:
        result = {"ok": False, "code": e.code, "message": e.message}
    except asyncio.TimeoutError:
        result = {"ok": False, "code": "timeout", "message": "贴吧只读请求超时，未自动重试。"}
    except Exception as e:
        failure = failure_from_exception(e)
        result = {"ok": False, "code": failure.code, "message": failure.message}
    sys.stdout.write(json.dumps(result, ensure_ascii=False, separators=(",", ":")) + "\n")
    sys.stdout.flush()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
