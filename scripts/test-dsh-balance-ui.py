"""Real Edge and real console login/API, with an isolated fixture and synthetic balances only."""
import importlib.util, json, os, tempfile, time
from pathlib import Path
from urllib.parse import urlparse

def run():
    here = Path(__file__).resolve().parent
    with tempfile.TemporaryDirectory(prefix="dsh-balance-ui-") as tmp:
        os.environ.setdefault("UI_REAL_ARTIFACTS",tmp)
        spec = importlib.util.spec_from_file_location("fixture", here / "test-console-real-ui.py")
        f = importlib.util.module_from_spec(spec); spec.loader.exec_module(f)
        server = f.FixtureServer("disabled")
        try:
            with f.sync_playwright() as pw:
                browser = pw.chromium.launch(executable_path=str(f.EDGE),headless=True,
                                             args=["--no-first-run","--disable-background-networking"])
                try:
                    for width in (1440,390):
                        ctx=browser.new_context(viewport={"width":width,"height":920},locale="zh-CN")
                        try:
                            route_path="/api/ops/deepseek-balance"
                            assert ctx.request.get(server.url+route_path).status == 401
                            seen={"stubbed":[],"external":[],"real":[]}
                            base_handler=f.synthetic_route_factory(server.url,int(server.url.rsplit(":",1)[1]),seen)
                            state={"status":"fresh","currency":"CNY","amountText":"4.99999999","low":True,"observedAt":int(time.time()*1000)}
                            def handler(route):
                                url=urlparse(route.request.url)
                                if url.path==route_path and url.netloc==urlparse(server.url).netloc:
                                    return route.fulfill(status=200,content_type="application/json",body=json.dumps(state))
                                return base_handler(route,route.request)
                            ctx.route("**/*",handler)
                            page=ctx.new_page(); f.login(page,server.url,server.password())
                            real=ctx.request.get(server.url+route_path)
                            assert real.status==200 and "no-store" in real.headers["cache-control"] and real.json()["status"]=="unknown"
                            card=page.locator("[data-home-view] [data-spend-card]").first
                            slot=card.locator("[data-dsh-balance]"); amount=slot.locator("[data-amount]"); note=slot.locator("[data-note]")
                            amount.get_by_text("¥4.99999999",exact=True).wait_for()
                            assert "低于 ¥5" in note.inner_text() and "北京时间" in note.inner_text()
                            assert slot.evaluate("(e)=>e.getBoundingClientRect().right<=document.documentElement.clientWidth+1")
                            assert slot.evaluate("(e)=>e.scrollWidth<=e.clientWidth+1")
                            state.update(status="stale",amountText="0.00",low=None)
                            card.locator("[data-reload]").click(); note.get_by_text("上次记录已过期",exact=False).wait_for()
                            assert amount.inner_text()=="¥0.00" and "不触发提醒" in note.inner_text()
                            state.clear(); state["status"]="unknown"
                            card.locator("[data-reload]").click(); note.get_by_text("暂无可核实",exact=False).wait_for()
                            assert amount.inner_text()=="—" and not seen["external"]
                            print(f"[PASS] {width}px real login, API 401/private-no-store, exact/stale/unknown, no overflow or external requests")
                        finally: ctx.close()
                finally: browser.close()
        finally: server.stop()

if __name__=="__main__": run()
