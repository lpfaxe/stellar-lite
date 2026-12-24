#!/usr/bin/env python3
"""Real-browser verification for the console notes organizer and activity dashboard.

Run with the bundled Playwright venv (installed Edge, no downloads, no network):
  data\state\tieba\venv\Scripts\python.exe scripts\test-console-real-ui.py

The helper server runs the real console/routes on a random loopback port with a
fresh temp home, synthetic passphrase and synthetic notes. /api/status and
/api/life are fulfilled in-browser for the activity dashboard; all notes APIs go
to the real temp server. Never reads or writes a production profile.
"""
from __future__ import annotations
import json, os, shutil, subprocess, sys, threading, time, traceback
from datetime import datetime, date, timedelta
from pathlib import Path
sys.stdout.reconfigure(encoding="utf-8", errors="replace")
sys.stderr.reconfigure(encoding="utf-8", errors="replace")
from urllib.parse import urlparse
from playwright.sync_api import sync_playwright

HERE = Path(__file__).resolve().parent
ROOT = Path(os.environ.get("STELLAR_LITE_ROOT") or HERE.parent).resolve()
ART = Path(os.environ.get("UI_REAL_ARTIFACTS") or ROOT / "data" / "backups" / "code-backup-20261218-2305-review-fixes" / "ui-real-verify").resolve()
ART.mkdir(parents=True, exist_ok=True)
EDGE = Path(os.environ.get("UI_REAL_EDGE") or r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe")
SERVER = Path(os.environ.get("UI_REAL_SERVER") or HERE / "test-console-real-ui-server.mjs")
if not SERVER.exists():
    SERVER = HERE / "server-prototype.mjs"

checks = []
details = {}

def check(cond, label, detail=None):
    if not cond:
        raise AssertionError(label + ((" :: " + str(detail)) if detail is not None else ""))
    checks.append({"check": label, "ok": True})
    print("[PASS] " + label)

def now_ms():
    return int(time.time() * 1000)

def synthetic_status(port):
    n = now_ms()
    return {
        "ok": True,
        "instance": {"id": "cetus", "characterId": "cetus", "selfName": "Cetus", "accent": "#3694e0", "port": port, "qqUinMasked": "synthetic"},
        "model": {"model": "Synthetic offline fixture", "apiKeySet": False},
        "qq": {"enabled": False}, "bili": {"enabled": False}, "town": {"enabled": False},
        "inbox": {"needsReview": 0, "pending": 0},
        "costTodayCny": 0.1824, "totalCostCny": 0.1824, "limitedCostCny": 0.0624, "dailyLimitCny": 1.0, "ownerChatCostCny": 0.12,
        "autonomy": {
            "state": "resting", "stateLabel": "主动休息", "stateDetail": "合成离线仪表盘验证；没有连接任何真实通道。",
            "headline": "合成活动概览：只展示临时测试数据。", "stopped": False,
            "journal": {"today": {"progress": 1}, "recent": [{"outcome": "progress", "title": "合成核验进展", "reason": "仅用于界面验证的临时记录。", "at": n - 300000}]},
            "activity": {
                "actualExecutions": 3, "effectiveAttempts": 2, "effectiveTurns": 1, "effectiveTurnRate": 0.3333,
                "costPerEffectiveProgress": 0.0123, "progressTurns": 1, "budgetSkips": 1, "quietSkips": 2,
                "noNewResultTurns": 1, "duplicateTopics": 1, "failedRetries": 1, "reusableEvidence": 4,
                "laterCited": 2, "successfulCorrections": 1, "costCny": 0.0123, "modelCalls": 7, "windowDays": 7,
                "trend": [
                    {"day": "2026-12-16", "actualExecutions": 1, "effectiveTurns": 1, "noNewResultTurns": 0, "costCny": 0.005},
                    {"day": "2026-12-17", "actualExecutions": 2, "effectiveTurns": 0, "noNewResultTurns": 1, "costCny": 0.0073},
                ],
                "records": [
                    {"id": "fixture-turn-001", "title": "核对临时收件箱的合成摘要", "question": "两份合成日期为何不一致？",
                     "basis": {"summary": "来自合成收件箱的测试样例，未读取真实资料。"},
                     "previousProgress": {"at": n - 3600000, "text": "上次确认了时间线字段。"},
                     "fragmentsRecorded": True, "fragments": [{"label": "合成片段A", "ref": "fixture://segment/alpha"}],
                     "newEvidence": [{"ref": "fixture://receipt/001", "note": {"title": "合成回执一号"}}],
                     "updatedNotes": [{"title": "合成笔记：验证记录", "id": "fixture-note-001", "afterHash": "abcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890"}],
                     "outcomeLabel": "取得进展", "outcome": "progress", "costCny": 0.0073, "modelCalls": 4, "durationMs": 1234,
                     "nextOrStop": "下一步：核对合成回执二号。", "at": n - 600000},
                    {"id": "fixture-turn-002", "title": "暂停并记录无新增结果", "question": "是否还有新资料？",
                     "basis": {"summary": "窗口内只剩旧摘要，没有新来源。"}, "fragmentsRecorded": False, "newEvidence": [], "updatedNotes": [],
                     "outcomeLabel": "无新增结果", "outcome": "none", "costCny": 0.005, "modelCalls": 3, "durationMs": 900,
                     "nextOrStop": "停止原因：没有新资料，留待下次。", "at": n - 1800000},
                ],
            },
            "resources": {"available": True, "lastBackupAt": n - 7200000, "recoverableBatches": 5, "drive": "D",
                          "freeBytes": 123456789012, "totalBytes": 499999999999, "sevenDayGrowthBytes": 104857600,
                          "sevenDayGrowthKnown": True, "retentionCandidateBatches": 3, "keep": 2,
                          "planningHint": {"label": "合成资源提示：仅用于界面验证，绝不执行删除。"}},
        },
    }

class FixtureServer:
    def __init__(self, mode):
        self.mode = mode
        self.lines = []
        self.stderr = []
        env = os.environ.copy()
        env.update({"STELLAR_LITE_ROOT": str(ROOT), "UI_REAL_MODE": mode})
        self.proc = subprocess.Popen([os.environ.get("NODE_EXE", "node"), str(SERVER)], cwd=str(ROOT), env=env,
                                     stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, encoding="utf-8", errors="replace")
        threading.Thread(target=self._drain, args=(self.proc.stderr, self.stderr), daemon=True).start()
        deadline = time.time() + 20
        ready = None
        while time.time() < deadline:
            line = self.proc.stdout.readline()
            if not line:
                break
            self.lines.append(line.rstrip())
            if line.startswith("UI_REAL_SERVER_READY "):
                ready = json.loads(line[len("UI_REAL_SERVER_READY "):])
                break
        if not ready:
            raise RuntimeError("fixture server did not become ready; stderr=" + "\n".join(self.stderr[-20:]))
        self.info = ready
        self.url = ready["url"]
        self.fixture = ready["fixture"]
    @staticmethod
    def _drain(stream, out):
        try:
            for line in stream:
                out.append(line.rstrip())
        except Exception:
            pass
    def password(self):
        return Path(self.info["passwordFile"]).read_text(encoding="utf-8").strip()
    def stop(self):
        try:
            if self.proc.poll() is None and self.proc.stdin:
                self.proc.stdin.write("stop\n"); self.proc.stdin.flush()
        except Exception:
            pass
        try:
            self.proc.wait(timeout=5)
        except Exception:
            try: self.proc.terminate(); self.proc.wait(timeout=3)
            except Exception: self.proc.kill()
        try:
            if self.proc.stdin: self.proc.stdin.close()
            if self.proc.stdout: self.proc.stdout.close()
        except Exception:
            pass
        shutil.rmtree(self.info.get("tmpDir", ""), ignore_errors=True)

def api(page, path):
    return page.evaluate("async p => { const r = await fetch(p, {cache:'no-store', headers:{accept:'application/json'}}); const j = await r.json(); return {status:r.status, body:j}; }", path)

def wait_notes_list(page, count, timeout=12000):
    page.wait_for_function("n => document.querySelectorAll('#notesList .js-note-open').length === n", arg=count, timeout=timeout)

def collect_page_errors(page, errors, console_errors):
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.on("console", lambda m: console_errors.append(m.text) if m.type == "error" and not m.text.startswith("Failed to load resource: the server responded with a status of") else None)

def attach_notes_network(page, bucket):
    def on_request(req):
        u = urlparse(req.url)
        if u.path.startswith("/api/notes/"):
            data = None
            if req.method == "POST":
                try: data = req.post_data_json
                except Exception: data = req.post_data
            bucket["requests"].append({"method": req.method, "path": u.path, "query": u.query, "body": data})
    def on_response(resp):
        u = urlparse(resp.url)
        if u.path.startswith("/api/notes/"):
            bucket["responses"].append((u.path, resp))
    page.on("request", on_request)
    page.on("response", on_response)
    return bucket

def decoded(bucket, path=None, method=None):
    out = []
    for p, resp in bucket["responses"]:
        if path and p != path: continue
        try: body = resp.json()
        except Exception as e: body = {"__decode_error__": str(e)}
        out.append({"path": p, "status": resp.status, "body": body, "url": resp.url})
    return out

def synthetic_spend(days, mode):
    end = date(2026, 12, 24)
    start = end - timedelta(days=days - 1)
    # Anonymized, deterministic integer micro-CNY ledger cells; no real IDs.
    samples = [(6,"聊天与回复",100000,20),(6,"网页检索",37220,8),
               (5,"聊天与回复",84360,14),(3,"可视化制图",150000,13),
               (3,"记忆处理",95890,17),(2,"聊天与回复",0,2),
               (1,"视频抽帧与看帧",100000,12),(1,"历史未细分",32410,6),
               (0,"聊天与回复",140000,26),(0,"网页检索",42400,9)]
    if mode == "empty": samples = []
    if mode == "one": samples = [(0,"聊天与回复",182400,35)]
    cells = []
    for offset, activity, amount, calls in samples:
        day = end - timedelta(days=offset)
        if day < start: continue
        cells.append(dict(day=day.isoformat(),activity=activity,channel="合成会话",peer="匿名夹具",amount=amount,calls=calls,
                          hit=calls*4800,miss=calls*350,out=calls*90,hitFee=amount//4,missFee=amount//2,outFee=amount-amount//4-amount//2))
    return {"ok":True,"from":start.isoformat(),"to":end.isoformat(),"unknown":0,"recovered":0,"cells":cells}

def synthetic_route_factory(base, port, seen):
    def handler(route, request):
        url = request.url
        if not (url.startswith(base + "/") or url == base or url.startswith("data:") or url.startswith("blob:")):
            seen["external"].append(url)
            return route.abort()
        path = urlparse(url).path
        if path == "/api/spend":
            seen["stubbed"].append(path)
            mode=seen.get("spend_mode","multi")
            if mode == "error":
                return route.fulfill(status=503, content_type="application/json; charset=utf-8", body='{"ok":false,"message":"synthetic unavailable"}')
            from urllib.parse import parse_qs
            days=int(parse_qs(urlparse(url).query).get("days", ["7"])[0])
            return route.fulfill(status=200, content_type="application/json; charset=utf-8", body=json.dumps(synthetic_spend(days, mode),ensure_ascii=False))
        # The notes-only temporary server purposely has no usage/trace ledger.
        # Supply the same synthetic cost contract that the real page consumes.
        if path == "/api/cost":
            seen["stubbed"].append(path)
            cost = {**{k:v for k,v in synthetic_status(port).items() if k.endswith("Cny")},
                    "ok":True,"cacheHitRate":4800/5150,"buckets":{"cacheHit":168000,"cacheMiss":12250},
                    "turns":35,"ratio":0.0624,"peak":False}
            return route.fulfill(status=200,content_type="application/json; charset=utf-8",body=json.dumps(cost,ensure_ascii=False))
        if path == "/api/studio":
            seen["stubbed"].append(path)
            return route.fulfill(status=200,content_type="application/json; charset=utf-8",body=json.dumps({"ok":True,"stats":{"count":0,"groups":[],"tools":[]}}))
        if path == "/api/status":
            seen["stubbed"].append(path)
            return route.fulfill(status=200, content_type="application/json; charset=utf-8", body=json.dumps(synthetic_status(port), ensure_ascii=False))
        if path == "/api/life/actions":
            seen["stubbed"].append(path)
            state = seen.setdefault("life_action_state", {"enabled": False, "mode": "off", "publicTopics":[]})
            if request.method == "POST":
                body = request.post_data_json
                seen.setdefault("life_action_posts", []).append(body)
                if body == {"action":"enableControlled","confirm":True}:
                    state.update({"enabled":True,"mode":"active"})
                elif body == {"action":"disable","confirm":True}:
                    state.update({"enabled":False,"mode":"off"})
                elif body == {"action":"setTopics","topics":["化学实验","Python 3"],"confirm":True}:
                    state["publicTopics"] = body["topics"]
                else:
                    return route.fulfill(status=409, content_type="application/json", body='{"ok":false}')
                return route.fulfill(status=200, content_type="application/json", body='{"ok":true}')
            fixture = {"ok":True, **state, "publishEnabled":False, "nextAt":now_ms()+3600000,
                       "counts":{"observed":1,"drafts":1,"contactConfirmed":1,"contactUnknown":1,"contactFailed":0,"positive":0,"negative":0,"replies":0},
                       "observations":[{"title":"合成公开视频标题","url":"https://www.bilibili.com/video/BVsynthetic","kind":"bili","watched":False,"at":now_ms()}],
                       "drafts":[{"id":"fixture-draft","text":"合成草稿 <不执行 HTML>","status":"pending","at":now_ms()}],
                       "notifications":[{"id":"fixture-confirmed","status":"confirmed","at":now_ms()},{"id":"fixture-unknown","status":"unknown","at":now_ms()}]}
            return route.fulfill(status=200,content_type="application/json; charset=utf-8",body=json.dumps(fixture,ensure_ascii=False))
        if path == "/api/autonomy/summary" and seen.get("verify_life_actions"):
            seen["stubbed"].append(path)
            return route.fulfill(status=200,content_type="application/json",body='{"ok":true,"state":"resting","stateLabel":"fixture"}')
        if path == "/api/brain/mind" and seen.get("verify_life_actions"):
            seen["stubbed"].append(path)
            return route.fulfill(status=200,content_type="application/json",body='{"ok":true}')
        if path == "/api/life":
            seen["stubbed"].append(path)
            return route.fulfill(status=200, content_type="application/json; charset=utf-8", body=json.dumps({"ok": True, "exploration": {"available": False}, "interests": [], "seedStatus": {"options": []}, "enabled":True, "watches":[], "care":[], "changes":[], "activity":[], "digest":{"enabled":False,"time":"08:00","day":"","status":""}}, ensure_ascii=False))
        if path == "/api/instances":
            seen["stubbed"].append(path)
            inst = {"id": "cetus", "name": "Cetus", "characterId": "cetus", "selfName": "Cetus", "accent": "#3694e0", "port": port, "qqUinMasked": "synthetic"}
            return route.fulfill(status=200, content_type="application/json; charset=utf-8", body=json.dumps({"ok": True, "current": inst, "instances": [{**inst, "isCurrent": True}], "isolation": {"ok": True}}, ensure_ascii=False))
        seen["real"].append(path)
        return route.continue_()
    return handler

def login(page, base, password):
    page.goto(base + "/", wait_until="domcontentloaded")
    page.locator("#loginForm").wait_for(state="visible", timeout=12000)
    page.fill("#code", password)
    page.click("#submitBtn")
    page.locator("[data-home-view]").wait_for(state="visible", timeout=20000)
    page.wait_for_function("() => !document.querySelector('[data-home-view] .home-v2-loading')")
    check(page.url.split("#")[0].rstrip("/") == base.rstrip("/") and page.url.endswith("#/overview"), "real login form submitted and landed on console home", {"actual": page.url, "expected": base})

def open_notes_via_ui(page):
    page.locator(".sidebar .js-dev-toggle").click()
    page.wait_for_function("() => document.body.classList.contains('dev-mode')")
    page.locator('#mainNav [data-nav-group="memory"]').click()
    page.locator("#pageHost [data-open-panel='notes']").wait_for(state="visible", timeout=10000)
    with page.expect_response(lambda r: urlparse(r.url).path == "/api/notes/stats" and r.request.method == "GET") as stats_info:
        page.locator("#pageHost [data-open-panel='notes']").click()
    page.locator("#notesList .js-note-open").first.wait_for(state="visible", timeout=12000)
    check(stats_info.value.status == 200, "developer toggle + memory hub tab clicked; real notes page loaded")
    check(page.locator("#pageTitle").inner_text() == "记忆", "notes page is the active hub page", page.locator("#pageTitle").inner_text())

def verify_home(page, seen, artifact_prefix, result):
    fold=page.locator("[data-report-fold]")
    fold.wait_for(state="visible", timeout=15000)
    check(not fold.evaluate("el=>el.open") and not page.locator(".aq-board").is_visible(), "activity report is collapsed by default, not removed")
    fold.locator(":scope > summary").click()
    page.locator("[data-home-view] .aq-board").wait_for(state="visible", timeout=15000)
    board = page.locator(".aq-board")
    text = board.inner_text()
    check("自主活动质量" in text and "最近活动记录（点开可追踪证据链）" in text, "home shows activity dashboard card")
    stats = page.locator(".aq-stat").evaluate_all("els => els.map(e => ({label:e.querySelector('span')?.textContent, value:e.querySelector('b')?.textContent, hint:e.getAttribute('title')}))")
    by = {x["label"]: x["value"] for x in stats}
    expected = {"实际执行": "3", "有效尝试": "2", "有效结果": "1", "有效结果率": "33.3%", "每次有效进展费用": "¥0.0123 / 次", "预算跳过": "1", "安静时段跳过": "2", "无新增结果": "1", "重复选题": "1", "失败后重试": "1", "可复用证据": "4", "后续被引用": "2", "成功纠错": "1"}
    check(by == expected, "activity metric cards render synthetic counts/rate/cost labels", {"actual": by, "expected": expected})
    trend_rows = page.locator(".aq-trend tbody tr").all_inner_texts()
    check(len(trend_rows) == 2 and "2026-12-16" in trend_rows[0] and "¥0.0073" in trend_rows[1], "activity trend table renders daily rows", trend_rows)
    records = page.locator(".aq-record")
    check(records.count() == 2, "two synthetic activity records rendered as <details>")
    first = records.nth(0); second = records.nth(1)
    check(first.get_attribute("data-activity-record") == "fixture-turn-001" and first.evaluate("el => el.open") is False, "activity record is initially collapsed")
    first.locator("summary").click()
    check(first.evaluate("el => el.open") is True and second.evaluate("el => el.open") is False, "real click on first activity summary expands only its <details>")
    trace = first.locator(".aq-trace")
    check(trace.is_visible() and trace.locator("li").count() == 8, "expanded trace has 8 visible items")
    tr = trace.inner_text()
    for needle in ["起点 · 卡片/问题：核对临时收件箱的合成摘要", "两份合成日期为何不一致？", "来自合成收件箱的测试样例，未读取真实资料。", "上次确认了时间线字段。", "fixture://segment/alpha", "fixture://receipt/001", "合成回执一号", "合成笔记：验证记录", "fixture-note-001", "abcdef123456", "下一步：核对合成回执二号。", "实际花费：¥0.0073", "4 次模型请求", "1234 ms"]:
        check(needle in tr, "trace detail visible: " + needle[:50])
    page.screenshot(path=str(ART / (artifact_prefix + "activity-expanded.png")), full_page=True)
    second.locator("summary").click()
    check(second.evaluate("el => el.open") is True and trace.is_visible(), "clicking second activity summary opens its own trace")
    tr2 = second.locator(".aq-trace").inner_text()
    check("停止原因：没有新资料，留待下次。" in tr2 and "暂停并记录无新增结果" in tr2, "second activity trace shows its distinct stop reason")
    first.locator("summary").click()
    check(first.evaluate("el => el.open") is False, "clicking an expanded summary collapses it")
    res = page.locator("[data-resource-board]")
    rt = res.inner_text()
    for needle in ["最近备份：", "可恢复批次：5", "盘余量：", "近 7 天增长：100.0 MB", "只读候选：3", "保留每角色最新 2 批", "只提示，绝不自动删除", "合成资源提示：仅用于界面验证，绝不执行删除。"]:
        check(needle in rt, "resource summary visible: " + needle)
    fold.locator(":scope > summary").click()
    check(not fold.evaluate("el=>el.open") and records.count()==2,"outer report closes without deleting the two records")
    result["home"] = {"stats": stats, "trendRows": trend_rows, "resourceText": rt, "firstTrace": tr, "secondTrace": tr2, "stubbed": sorted(set(seen["stubbed"])), "externalAborted": seen["external"]}

def verify_dashboard(page, server, seen, result):
    # Render and operate on the actual bundled console through real headless Edge.
    def ready():
        page.wait_for_function("() => document.querySelector('[data-spend-visual]')?.getAttribute('aria-busy')==='false'")
    def check_total(value):
        ready()
        page.locator("[data-period-total]").wait_for(state="visible")
        check(page.locator("[data-period-total]").inner_text()==value,"exact period total "+value)
    def no_overflow(label):
        check(page.evaluate("document.documentElement.scrollWidth <= document.documentElement.clientWidth+2"),label)
    def refresh(mode):
        seen["spend_mode"]=mode
        with page.expect_response(lambda r:urlparse(r.url).path=="/api/spend"):
            page.locator("[data-spend-card] [data-reload]").click()
        ready()
    def screenshot(name):
        page.evaluate("window.scrollTo(0,0)")
        page.wait_for_timeout(120)
        page.screenshot(path=str(ART/name),full_page=True,animations="disabled")
    def theme(which):
        if page.locator("html").get_attribute("data-theme")!=which: page.locator("#themeToggle").click()
        page.wait_for_function("(t)=>document.documentElement.dataset.theme===t",arg=which)
    check_total("¥0.782280")
    check(page.locator("[data-trend-day]").count()==7,"seven-day chart visible at first load")
    check(page.locator('[data-kind="missing"]').count()==1 and page.locator('[data-kind="zero"]').count()==1,"known zero and missing day use distinct markers")
    check(page.locator("[data-report-fold]").evaluate("el=>el.open") is False and page.locator("[data-motivation-fold]").evaluate("el=>el.open") is False,"long activity and motivation reports start collapsed")
    check(page.locator("[data-purpose]").count()==5,"top four actual uses plus remainder group")
    check("¥0.000000" in page.locator('[data-kind="zero"]').get_attribute("aria-label"),"zero chart label exposes exact recorded cost")
    page.locator('[data-kind="zero"]').click()
    check("¥0.000000" in page.locator("[data-day-readout]").inner_text(),"click zero day shows explicit zero")
    page.locator('[data-kind="missing"]').focus()
    check("无记录" in page.locator("[data-day-readout]").inner_text(),"keyboard focus explains missing record")
    page.locator("[data-trend-day]").last.click()
    theme("dark")
    no_overflow("desktop dark no horizontal page overflow")
    screenshot("dashboard-desktop-dark.png")
    theme("light")
    no_overflow("desktop light no horizontal page overflow")
    screenshot("dashboard-desktop-light.png")
    page.set_viewport_size(dict(width=390,height=844))
    no_overflow("390px light viewport no page overflow")
    check(page.locator("[data-trend-day]").last.is_visible(),"last day chart control visible at 390px")
    screenshot("dashboard-mobile-light.png")
    page.set_viewport_size(dict(width=1440,height=1100));theme("dark")
    page.set_viewport_size(dict(width=390,height=844))
    no_overflow("390px dark viewport no page overflow")
    screenshot("dashboard-mobile-dark.png")
    page.locator("[data-spend-card]").evaluate("el=>el.scrollIntoView({block:'start'})")
    page.wait_for_timeout(350)
    page.screenshot(path=str(ART/"dashboard-mobile-chart.png"),animations="disabled")
    page.set_viewport_size(dict(width=1440,height=1100))
    det=page.locator(".spend-details")
    det.locator(":scope > summary").click()
    page.locator("[data-dim]").select_option("day")
    page.locator(".spend-details input").fill("2026-12-24")
    check("¥0.182400" in page.locator(".bill-total").inner_text(),"filter exact day retains ledger details")
    check(page.locator("[data-period-total]").inner_text()=="¥0.782280","details filter does not silently change whole chart period total")
    page.locator(".bill-item").first.locator("summary").click()
    refresh("multi")
    check(det.evaluate("el=>el.open") and page.locator(".bill-item").first.evaluate("el=>el.open"),"refresh retains open bill detail groups")
    det.locator(":scope > summary").click()
    refresh("empty")
    check(page.locator("[data-period-total]").inner_text()=="—" and page.locator('[data-kind="missing"]').count()==7,"empty response has unknown total and seven missing-day markers, no fake zeros")
    screenshot("dashboard-empty.png")
    refresh("one")
    check_total("¥0.182400")
    check(page.locator('[data-kind="missing"]').count()==6,"one recorded day is not repeated across other six")
    screenshot("dashboard-single-day.png")
    page.locator("[data-period]").select_option("1");ready()
    check(page.locator("[data-trend-day]").count()==1,"today period remains available")
    page.locator("[data-period]").select_option("30");ready()
    check(page.locator("[data-trend-day]").count()==30,"30-day period remains available")
    no_overflow("30-day plot scrolls locally without page overflow")
    page.locator("[data-period]").select_option("7");ready()
    refresh("error")
    check(page.locator(".spend-error").is_visible() and page.locator("[data-period-total]").count()==0,"request failure does not masquerade as zero or stale total")
    screenshot("dashboard-error.png")
    refresh("multi");check_total("¥0.782280")
    page.locator('#mainNav [data-nav-group="admin"]').click()
    page.locator('#pageHost [data-open-panel="run-cost"]').click()
    page.locator(".run-cost-view [data-spend-card]").wait_for(state="visible",timeout=15000)
    check_total("¥0.782280")
    check(page.locator("text=今天的真实调用账本").is_visible(),"management page retains today's exact metrics alongside the shared chart")
    screenshot("dashboard-management.png")
    page.locator('#mainNav [data-nav-group="home"]').click()
    page.locator("[data-home-view] [data-spend-card]").wait_for(state="visible",timeout=15000)
    check_total("¥0.782280")
    check(page.locator("[data-report-fold]").evaluate("el=>el.open") is False,"navigation/refresh restores tidy default homepage")
    result["dashboardScreenshots"]=[str(ART/n) for n in ["dashboard-desktop-dark.png","dashboard-desktop-light.png","dashboard-mobile-dark.png","dashboard-mobile-light.png","dashboard-mobile-chart.png","dashboard-empty.png","dashboard-single-day.png","dashboard-error.png","dashboard-management.png"]]

def review_group(page, bucket, gid, record):
    with page.expect_response(lambda r: urlparse(r.url).path == "/api/notes/organize/review" and r.request.method == "GET") as ri:
        page.locator('#notesOrgReview, #notesOrganizer').first.evaluate("el => el.scrollIntoView({block:'center'})")
        page.locator(f'.js-notes-review[data-group-id="{gid}"]').click()
    review_resp = ri.value
    review = review_resp.json()
    check(review_resp.status == 200 and review.get("ok") is True, "clicked candidate review button; real review API ok")
    g = next((x for x in review.get("groups", []) if x.get("id") == gid), None)
    check(g is not None and g.get("proposed") and isinstance(g.get("sources"), list), "review response carries proposed body and sources")
    page.locator(f'#notesOrgReview .js-notes-apply[data-group-id="{gid}"]').wait_for(state="visible", timeout=8000)
    review_text = page.locator("#notesOrgReview").inner_text()
    check("合并预览：" + g["title"] in review_text and "保留的来源原稿" in review_text and "拟合并正文" in review_text and "差异（标题变化：" in review_text, "review panel shows title, sources heading, proposed heading and diff heading")
    check(g["proposed"]["text"] in review_text, "proposed merged text is visible in review panel")
    diff = g.get("diff") or {}
    record["diff"] = {"addedLines": diff.get("addedLines", []), "removedLines": diff.get("removedLines", []), "titleChanged": diff.get("titleChanged")}
    check(len(diff.get("addedLines", [])) >= 1, "stale-similar fixture produces non-empty added diff", record["diff"])
    for line in diff.get("addedLines", []):
        check(("+ " + line) in review_text, "+ added diff line visible: " + line)
    if diff.get("removedLines"):
        for line in diff["removedLines"]: check(("- " + line) in review_text, "- removed diff line visible: " + line)
    else:
        check("（无移除行）" in review_text, "empty removed side is explicitly labelled in diff")
    src_details = page.locator("#notesOrgReview > .list-item > details")
    check(src_details.count() == len(g["sources"]) >= 1, "review renders a <details> for every retained source")
    source_evidence = []
    for i, src in enumerate(g["sources"]):
        det = src_details.nth(i)
        summary = det.locator("summary")
        st = summary.inner_text()
        check(src["id"] in st and src["title"] in st, "source summary names id/title: " + src["id"])
        refs = src.get("sourceRefs") or []
        if refs: check("保留来源：" + "、".join(refs) in st, "source summary shows retained refs: " + src["id"])
        before_open = det.evaluate("el => el.open")
        summary.click()
        after_open = det.evaluate("el => el.open")
        check(before_open is False and after_open is True, "real click expands source details: " + src["id"])
        check(det.locator("pre").inner_text() == src["body"], "expanded source body matches review payload: " + src["id"])
        source_evidence.append({"id": src["id"], "title": src["title"], "refs": refs, "body": src["body"]})
    record["reviewText"] = review_text
    record["sources"] = source_evidence
    return g

def verify_life_actions(page, seen):
    seen["verify_life_actions"] = True
    page.locator('#mainNav [data-nav-group="autonomy"]').click()
    panel=page.locator('#lifeActionsCard')
    panel.wait_for(state="visible",timeout=12000)
    check(page.locator('#pageTitle').inner_text()=="自主生活", "real sidebar autonomy entry loads life actions")
    check(panel.locator('[data-loop-status]').inner_text()=="已停用", "life action controlled off initially")
    panel.locator("#lifePublicTopics").fill("化学实验\nPython 3")
    panel.locator('[data-life-action="setTopics"]').click()
    page.locator('.js-dlg-cancel').click()
    check(not seen.get("life_action_posts"), "cancel public topics makes no write")
    panel.locator('[data-life-action="setTopics"]').click()
    page.locator('.js-dlg-ok').click()
    page.wait_for_function("() => document.querySelector('#lifePublicTopics')?.value.includes('Python 3')")
    page.wait_for_timeout(300)
    check(seen.get("life_action_posts")==[{"action":"setTopics","topics":["化学实验","Python 3"],"confirm":True}], "public topics explicit confirm sends only public topic patch")
    seen["life_action_posts"].clear()

    panel.locator('[data-life-action="enableControlled"]').click()
    page.locator('.js-dlg-cancel').click()
    check(not seen.get("life_action_posts"), "cancel controlled enable makes no write")
    panel.locator('[data-life-action="enableControlled"]').click()
    page.locator('.js-dlg-ok').click()
    panel.locator('[data-loop-status]').filter(has_text="受控启用").wait_for(state="visible",timeout=8000)
    check(seen["life_action_posts"]==[{"action":"enableControlled","confirm":True}], "confirmed controlled enable posts only exact fixture action")
    check(panel.locator('[data-life-action="publishDraft"]').count()==0 and "保持关闭" in panel.inner_text(), "draft retains text and no publish control without permission")
    check("合成草稿 <不执行 HTML>" in panel.inner_text(), "draft HTML-like text rendered literally")
    panel.locator('summary').filter(has_text="公开观察").click()
    check("合成公开视频标题" in panel.inner_text() and "未观看" in panel.inner_text(), "actual metadata explicitly unviewed")
    panel.locator('summary').filter(has_text="联系回执").click()
    check("回执未知" in panel.inner_text() and panel.locator('[data-life-action="feedback"][data-id="fixture-unknown"]').count()==0, "unknown delivery cannot receive feedback")
    check(panel.locator('[data-life-action="feedback"][data-id="fixture-confirmed"]').count()==2, "confirmed delivery feedback is bound to its ID")
    page.screenshot(path=str(ART/"life-actions-controlled.png"),full_page=True)
    page.set_viewport_size({"width":390,"height":844})
    check(page.evaluate("() => document.documentElement.scrollWidth <= innerWidth + 1"), "life action real mobile has no horizontal overflow")
    page.screenshot(path=str(ART/"life-actions-mobile.png"),full_page=True)
    page.set_viewport_size({"width":1440,"height":1100})
    panel.locator('[data-life-action="disable"]').click()
    page.locator('.js-dlg-ok').click()
    panel.locator('[data-loop-status]').filter(has_text="已停用").wait_for(state="visible",timeout=8000)
    check(seen["life_action_posts"]==[{"action":"enableControlled","confirm":True},{"action":"disable","confirm":True}], "controlled disable posts confirmed action only and no publication")
    check("合成草稿" in panel.inner_text(), "disable preserves draft")
    check(panel.locator("#lifePublicTopics").input_value()=="化学实验\nPython 3", "controlled enable and disable preserve saved public topics")
    seen["verify_life_actions"] = False

def verify_notes_enabled(browser, server, result):
    page_errors, console_errors, dialogs = [], [], []
    bucket = {"requests": [], "responses": []}
    seen = {"stubbed": [], "real": [], "external": []}
    context = browser.new_context(viewport={"width": 1440, "height": 1100}, locale="zh-CN")
    context.route("**/*", synthetic_route_factory(server.url, int(server.url.rsplit(":", 1)[1]), seen))
    page = context.new_page()
    collect_page_errors(page, page_errors, console_errors)
    page.on("dialog", lambda d: (dialogs.append({"type": d.type, "message": d.message}), d.accept()))
    attach_notes_network(page, bucket)
    try:
        login(page, server.url, server.password())
        verify_dashboard(page, server, seen, result)
        verify_home(page, seen, "", result)
        verify_life_actions(page, seen)
        open_notes_via_ui(page)
        wait_notes_list(page, 4)
        check(page.locator("#notesOrganizer").is_visible(), "enabled organizer panel is visible on notes page")
        org_text = page.locator("#notesOrganizer").inner_text()
        check("笔记整理（预览后确认）" in org_text and "写入开关已开启（仍需逐次确认）" in org_text, "organizer appears only when enabled and shows enabled status", org_text[:260])
        check("逻辑笔记 4 条" in org_text and "可整理重复簇 1" in org_text and "归档原稿 0" in org_text, "organizer status reports four logical notes, one exact cluster, zero archived drafts", org_text[:300])
        # Old notes browsing still works alongside the new panel.
        page.locator("#notesList .js-note-open").filter(has_text="合成咖啡偏好").first.click()
        page.wait_for_function("() => document.querySelector('#noteDetailTitle')?.textContent === '合成咖啡偏好'")
        check("Cetus 的咖啡偏好记录" in page.locator("#noteDetailBody").inner_text(), "old note list click still loads note detail")
        before = api(page, "/api/notes?limit=200")["body"]
        original_ids = [n["id"] for n in before["notes"]]
        check(set(original_ids) == set(server.fixture["originalIds"]) and len(original_ids) == 4, "real NotesStore serves four synthetic fixture notes through authenticated browser")
        with page.expect_response(lambda r: urlparse(r.url).path == "/api/notes/organize/plan" and r.request.method == "POST") as pi:
            page.click("#notesOrgPlan")
        plan_resp = pi.value; plan = plan_resp.json()
        check(plan_resp.status == 200 and plan.get("ok") is True and len(plan.get("groups", [])) == 2, "clicked plan button; real organizer returns two candidates", plan.get("groups"))
        page.wait_for_selector("#notesOrgPlanList .list-item", timeout=8000)
        plan_text = page.locator("#notesOrgPlanList").inner_text()
        kinds = {g["kind"]: g for g in plan["groups"]}
        check("exact-duplicate" in kinds and "stale-similar" in kinds, "plan contains exact-duplicate and stale-similar candidates")
        for g in plan["groups"]:
            check(len(g.get("reasons", [])) >= 2, "candidate includes server-produced reasons: " + g["kind"])
            for reason in g["reasons"]:
                check(reason in plan_text, "candidate reason visible in plan list: " + reason)
            for sid in g["sourceIds"]: check(sid in plan_text, "candidate source id visible in plan list: " + sid)
        status_text = page.locator("#notesOrgStatus").inner_text()
        check("周预案仅预览：还没有改写任何笔记" in status_text and "未安排后台自动运行" in status_text, "plan status explains preview-only, no notes rewritten, no background run")
        stale_g = kinds["stale-similar"]; gid = stale_g["id"]
        g = review_group(page, bucket, gid, result)
        check(any("咖啡" in s["title"] for s in g["sources"]) and len(g["sources"]) == 2, "review exposes both synthetic source drafts with refs")
        page.screenshot(path=str(ART / "notes-review-diff.png"), full_page=True)
        # Click apply: preview request first, then native confirmation, then confirm request with binding.
        before_dialogs = len(dialogs); before_arch = len(decoded(bucket, "/api/notes/organize/archive"))
        page.locator("#notesOrgReview .js-notes-apply").click()
        wait_notes_list(page, 3)
        page.wait_for_function("() => (document.querySelector('#notesOrgArchive')?.innerText || '').includes('合并已提交')")
        reqs = bucket["requests"]
        apply_reqs = [r for r in reqs if r["path"] == "/api/notes/organize/apply" and r["method"] == "POST"]
        check(len(apply_reqs) == 2, "clicking apply sent exactly preview + confirm requests", apply_reqs)
        apply_resps = decoded(bucket, "/api/notes/organize/apply")
        check(len(apply_resps) == 2 and apply_resps[0]["status"] == 200 and apply_resps[1]["status"] == 200, "apply preview and confirm responses both 200", [(x["status"], x["body"].get("ok")) for x in apply_resps])
        preview, confirmed = apply_resps[0]["body"], apply_resps[1]["body"]
        check(preview.get("ok") is True and preview.get("planVersion") and preview.get("selectionVersion"), "apply preview returned planVersion and selectionVersion binding tokens")
        check(apply_reqs[0]["body"] == {"planId": plan["planId"], "groupIds": [gid]}, "preview request binds planId + selected groupIds", apply_reqs[0]["body"])
        check(apply_reqs[1]["body"] == {"planId": plan["planId"], "groupIds": [gid], "confirm": True, "planVersion": preview["planVersion"], "selectionVersion": preview["selectionVersion"]}, "confirm request carries exact preview versions and confirm:true", apply_reqs[1]["body"])
        check(confirmed.get("ok") is True and len(confirmed.get("applied", [])) == 1, "confirm response reports one applied group", confirmed)
        check(len(dialogs) == before_dialogs + 1 and dialogs[-1]["type"] == "confirm" and "确认应用这一组" in dialogs[-1]["message"], "native confirm dialog appeared before write and was accepted", dialogs[-1:])
        toast = page.locator("#toast")
        check("已合并 1 组" in toast.inner_text() and toast.is_visible(), "success toast visible after merged apply", toast.inner_text())
        after = api(page, "/api/notes?limit=200")["body"]; after_ids = [n["id"] for n in after["notes"]]
        arch = api(page, "/api/notes/organize/archive")["body"]; items = arch.get("items", [])
        check(len(after_ids) == 3 and len(items) == 1 and items[0].get("status") == "committed", "real backend now has 3 active notes and one committed archive")
        item = items[0]; archive_id = item["id"]; new_id = item["newId"]
        check(set(item.get("sourceIds", [])) == set(stale_g["sourceIds"]) and new_id in after_ids and not (set(stale_g["sourceIds"]) & set(after_ids)), "merged note replaced only the selected group's two originals")
        dom_ids = page.locator("#notesList .js-note-open").evaluate_all("els => els.map(e => e.dataset.id)")
        check(set(dom_ids) == set(after_ids) and len(dom_ids) == 3, "notes list DOM refreshed after apply to backend active ids", dom_ids)
        arch_text = page.locator("#notesOrgArchive").inner_text()
        check(archive_id in arch_text and new_id in arch_text and "合并已提交，可预览撤销" in arch_text and "→ 新笔记：" in arch_text, "archive UI lists committed batch with old ids and merged new id")
        merged = api(page, "/api/notes/detail?id=" + new_id)["body"]
        check(merged.get("ok") is True and merged.get("body") == g["proposed"]["text"], "actual merged note body equals reviewed proposed text")
        page.screenshot(path=str(ART / "notes-after-apply.png"), full_page=True)
        # Optional archive detail click: view original sources and merged text.
        with page.expect_response(lambda r: urlparse(r.url).path == "/api/notes/organize/archive" and "archiveId=" in r.url) as avi:
            page.locator(f'.js-notes-archive-view[data-archive-id="{archive_id}"]').click()
        av = avi.value.json()
        check(avi.value.status == 200 and av.get("ok") and av.get("archive", {}).get("id") == archive_id, "clicking archive view fetched real archive detail")
        page.wait_for_function("() => document.querySelectorAll('#notesOrgArchive details').length >= 1")
        det = page.locator("#notesOrgArchive details").last
        det.locator("summary").click()
        check(det.evaluate("el => el.open") is True, "clicking appended archive summary expands original drafts and merged result")
        det_text = det.inner_text()
        aobj = av["archive"]
        check("合并结果" in det_text and aobj["merged"]["body"] in det_text, "expanded archive view shows merged result")
        for src in aobj.get("sources", []): check(src["body"] in det_text and src["entry"]["id"] in det_text, "expanded archive view shows original draft " + src["entry"]["id"])
        # Restore flow (preview -> confirm dialog -> confirm with restoreVersion).
        before_dialogs = len(dialogs)
        page.locator(f'.js-notes-restore[data-archive-id="{archive_id}"]').click()
        wait_notes_list(page, 4)
        page.wait_for_function("() => (document.querySelector('#notesOrgArchive')?.innerText || '').includes('已撤销（归档保留）')")
        restore_reqs = [r for r in bucket["requests"] if r["path"] == "/api/notes/organize/restore" and r["method"] == "POST"]
        check(len(restore_reqs) == 2, "clicking restore sent exactly preview + confirm requests", restore_reqs)
        restore_resps = decoded(bucket, "/api/notes/organize/restore")
        check(len(restore_resps) == 2 and restore_resps[0]["status"] == 200 and restore_resps[1]["status"] == 200, "restore preview and confirm responses both 200", [(x["status"], x["body"].get("ok")) for x in restore_resps])
        rprev, rdone = restore_resps[0]["body"], restore_resps[1]["body"]
        check(rprev.get("ok") is True and rprev.get("restoreVersion") and set(rprev.get("sourceIds", [])) == set(stale_g["sourceIds"]), "restore preview identifies original source ids and a restoreVersion")
        check(restore_reqs[0]["body"] == {"archiveId": archive_id}, "restore preview request binds archiveId only", restore_reqs[0]["body"])
        check(restore_reqs[1]["body"] == {"archiveId": archive_id, "confirm": True, "restoreVersion": rprev["restoreVersion"]}, "restore confirm uses exact preview restoreVersion and confirm:true", restore_reqs[1]["body"])
        check(rdone.get("ok") is True and set(rdone.get("restoredIds", [])) == set(stale_g["sourceIds"]), "restore confirm reports both originals restored", rdone)
        check(len(dialogs) == before_dialogs + 1 and "确认撤销这份合并" in dialogs[-1]["message"], "native confirm dialog appeared before undo and was accepted", dialogs[-1:])
        toast2 = page.locator("#toast")
        check("已撤销并恢复原稿：2 条" in toast2.inner_text(), "undo success toast visible with restored count", toast2.inner_text())
        final = api(page, "/api/notes?limit=200")["body"]; final_ids = [n["id"] for n in final["notes"]]
        arch2 = api(page, "/api/notes/organize/archive")["body"]; items2 = arch2.get("items", [])
        check(set(final_ids) == set(original_ids) and len(final_ids) == 4, "after undo active notes are exactly the original four", final_ids)
        check(len(items2) == 1 and items2[0]["status"] == "restored" and set(items2[0].get("sourceIds", [])) == set(stale_g["sourceIds"]), "undo keeps archive entry as restored and does not delete it")
        check(new_id not in final_ids and not (set(stale_g["sourceIds"]) & set(after_ids)), "merged note removed and original source ids active again")
        dom_ids2 = page.locator("#notesList .js-note-open").evaluate_all("els => els.map(e => e.dataset.id)")
        check(set(dom_ids2) == set(original_ids) and len(dom_ids2) == 4, "notes list DOM refreshed after undo to original ids")
        arch_text2 = page.locator("#notesOrgArchive").inner_text()
        check("已撤销（归档保留）" in arch_text2 and archive_id in arch_text2 and page.locator(".js-notes-restore").count() == 0, "archive UI shows restored state and removes restore button")
        page.screenshot(path=str(ART / "notes-after-restore.png"), full_page=True)
        all_resps = decoded(bucket)
        result["notesEnabled"] = {"planId": plan["planId"], "selectedGroupId": gid, "archiveId": archive_id, "newId": new_id, "diff": result.get("diff") or {}, "sources": result.get("sources") or [], "requests": bucket["requests"], "responseStatuses": [{"path": x["path"], "status": x["status"], "ok": x["body"].get("ok") if isinstance(x["body"], dict) else None} for x in all_resps], "dialogs": dialogs}
        check(not page_errors, "no uncaught page errors during enabled notes + home flow", page_errors)
        check(not console_errors, "no console errors during enabled notes + home flow", console_errors)
        result["browser"] = {"version": browser.version, "userAgent": page.evaluate("navigator.userAgent"), "viewport": {"width": 1440, "height": 1100}}
        result["network"] = {"stubbed": sorted(set(seen["stubbed"])), "externalAborted": seen["external"], "realApiPaths": sorted(set(p for p in seen["real"] if p.startswith("/api/"))), "pageErrors": page_errors, "consoleErrors": console_errors}
    finally:
        context.close()

def verify_preview_only(browser, server, result):
    page_errors, console_errors, dialogs = [], [], []
    bucket = {"requests": [], "responses": []}
    seen = {"stubbed": [], "real": [], "external": []}
    context = browser.new_context(viewport={"width": 1440, "height": 1100}, locale="zh-CN")
    context.route("**/*", synthetic_route_factory(server.url, int(server.url.rsplit(":", 1)[1]), seen))
    page = context.new_page(); collect_page_errors(page, page_errors, console_errors)
    page.on("dialog", lambda d: (dialogs.append({"type": d.type, "message": d.message}), d.accept()))
    attach_notes_network(page, bucket)
    try:
        login(page, server.url, server.password()); open_notes_via_ui(page); wait_notes_list(page, 4)
        page.locator("#notesOrganizer").wait_for(state="visible")
        check("写入开关关闭（只能预览）" in page.locator("#notesOrganizer").inner_text(), "preview-only config visible in organizer status")
        with page.expect_response(lambda r: urlparse(r.url).path == "/api/notes/organize/plan" and r.request.method == "POST") as pi: page.click("#notesOrgPlan")
        plan = pi.value.json(); check(plan.get("ok") is True and len(plan.get("groups", [])) == 2, "preview-only plan generated two candidates")
        page.wait_for_selector("#notesOrgPlanList .list-item")
        g = next((x for x in plan["groups"] if x["kind"] == "stale-similar"), plan["groups"][0]); gid = g["id"]
        review_group(page, bucket, gid, {})
        before = len(dialogs)
        page.locator("#notesOrgReview .js-notes-apply").click()
        page.wait_for_function("() => (document.querySelector('#notesOrgStatus')?.innerText || '').includes('确认绑定')", timeout=8000)
        reqs = [r for r in bucket["requests"] if r["path"] == "/api/notes/organize/apply" and r["method"] == "POST"]
        resps = decoded(bucket, "/api/notes/organize/apply")
        check(len(reqs) == 1 and len(resps) == 1 and resps[0]["status"] == 200 and resps[0]["body"].get("ok") is True, "preview-only apply click performed only the non-confirming preview request", reqs)
        check(reqs[0]["body"] == {"planId": plan["planId"], "groupIds": [gid]} and not reqs[0]["body"].get("confirm"), "preview-only request has no confirm flag")
        check(len(dialogs) == before, "preview-only apply did not open a write confirmation dialog")
        st = page.locator("#notesOrgStatus").inner_text(); check("只读预览" in st and "确认绑定" in st, "preview-only status shows read-only preview and binding", st[:220])
        toast = page.locator("#toast").inner_text(); check("写入开关关闭：只能查看预览。" in toast, "preview-only toast explains write switch is off", toast)
        after = api(page, "/api/notes?limit=200")["body"]; arch = api(page, "/api/notes/organize/archive")["body"]
        check(set(n["id"] for n in after["notes"]) == set(server.fixture["originalIds"]) and len(after["notes"]) == 4, "preview-only left all four notes unchanged")
        check(len(arch.get("items", [])) == 0, "preview-only created no archive")
        check("plan" in " ".join(r["path"] for r in bucket["requests"]) and len(reqs) == 1, "preview-only requests confirm no hidden confirm POST")
        page.screenshot(path=str(ART / "notes-preview-only.png"), full_page=True)
        check(not page_errors and not console_errors, "no page/console errors in preview-only flow", {"pageErrors": page_errors, "consoleErrors": console_errors})
        result["notesPreviewOnly"] = {"requests": bucket["requests"], "statusText": st, "toast": toast}
    finally:
        context.close()

def verify_disabled(browser, server, result):
    page_errors, console_errors = [], []
    bucket = {"requests": [], "responses": []}
    seen = {"stubbed": [], "real": [], "external": []}
    context = browser.new_context(viewport={"width": 1440, "height": 1100}, locale="zh-CN")
    context.route("**/*", synthetic_route_factory(server.url, int(server.url.rsplit(":", 1)[1]), seen))
    page = context.new_page(); collect_page_errors(page, page_errors, console_errors); attach_notes_network(page, bucket)
    try:
        login(page, server.url, server.password()); open_notes_via_ui(page); wait_notes_list(page, 4)
        check(page.locator("#notesOrganizer").count() == 0 and page.locator("#notesOrgPlan").count() == 0 and page.locator("#notesOrgStatus").count() == 0, "default/disabled config renders no organizer panel or controls")
        status = api(page, "/api/notes/organize/status")["body"]
        check(status.get("enabled") is False and status.get("applyEnabled") is False, "real status API confirms organizer disabled with omitted default config", {k: status.get(k) for k in ("enabled", "applyEnabled")})
        check("笔记整理（预览后确认）" not in page.locator("#pageHost").inner_text(), "notes page has no organizer heading when disabled")
        target_id = server.fixture["originalIds"][1]
        page.locator(f'#notesList .js-note-open[data-id="{target_id}"]').click()
        page.wait_for_function("id => document.querySelector('#noteDetailTitle')?.textContent === '合成咖啡偏好'", arg=target_id)
        body = page.locator("#noteDetailBody").inner_text()
        check("周末会换成低因美式。" in body and target_id in page.locator("#noteDetailMeta").inner_text(), "old note click still displays original stored body and metadata")
        page.fill("#notesQuery", "合成整理记录")
        with page.expect_response(lambda r: urlparse(r.url).path == "/api/notes" and "query=" in r.url) as qi:
            page.click("#notesSearch")
        rows = qi.value.json().get("notes", [])
        check(qi.value.status == 200 and len(rows) == 2 and all("合成整理记录" in n["title"] for n in rows), "old search filter still returns two matching notes")
        page.wait_for_function("() => document.querySelectorAll('#notesList .js-note-open').length === 2")
        check(page.locator("#notesList .js-note-open").count() == 2 and page.locator("#notesOrganizer").count() == 0, "old filter result DOM stays visible with no organizer panel")
        page.screenshot(path=str(ART / "notes-disabled.png"), full_page=True)
        check(not page_errors and not console_errors, "no page/console errors in default/disabled flow", {"pageErrors": page_errors, "consoleErrors": console_errors})
        result["notesDisabled"] = {"requests": bucket["requests"], "status": {"enabled": status.get("enabled"), "applyEnabled": status.get("applyEnabled")}}
    finally:
        context.close()

def main():
    started = datetime.now().astimezone().isoformat()
    result = {"startedAt": started, "browser": None, "modes": {}}
    with sync_playwright() as p:
        browser = p.chromium.launch(executable_path=str(EDGE), headless=True, args=["--no-first-run", "--disable-background-networking"])
        try:
            for mode, fn in (("enabled", verify_notes_enabled), ("preview-only", verify_preview_only), ("disabled", verify_disabled)):
                print("=== MODE", mode, "===")
                srv = FixtureServer(mode)
                result["modes"][mode] = {"fixture": srv.fixture, "url": srv.url}
                try:
                    fn(browser, srv, result)
                    result["modes"][mode]["ok"] = True
                except Exception as e:
                    print("[FAIL]", mode, repr(e))
                    traceback.print_exc()
                    try:
                        for pg in browser.contexts:
                            for page in pg.pages:
                                page.screenshot(path=str(ART / ("FAIL-" + mode + ".png")), full_page=True)
                    except Exception: pass
                    result.setdefault("failures", []).append({"mode": mode, "error": repr(e), "trace": traceback.format_exc()})
                    result["modes"][mode]["ok"] = False
                finally:
                    srv.stop()
        finally:
            browser.close()
    result["finishedAt"] = datetime.now().astimezone().isoformat()
    result["checks"] = checks
    result["ok"] = len(result.get("failures", [])) == 0
    (ART / "evidence.json").write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
    print("RESULT", "PASS" if result["ok"] else "FAIL", "checks=", len(checks), "artifacts=", ART)
    print("EVIDENCE", ART / "evidence.json")
    if not result["ok"]:
        for f in result.get("failures", []): print("FAILURE:", f["mode"], f["error"])
        sys.exit(1)

if __name__ == "__main__":
    main()
