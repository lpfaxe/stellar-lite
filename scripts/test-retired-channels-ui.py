"""Verify retired channel controls in a real Edge with only synthetic loopback inputs."""
import importlib.util, json, os, tempfile
from pathlib import Path
from urllib.parse import urlparse

def main():
    with tempfile.TemporaryDirectory(prefix="retired-channels-ui-") as tmp:
        os.environ.setdefault("UI_REAL_ARTIFACTS",tmp)
        spec=importlib.util.spec_from_file_location("fixture",Path(__file__).with_name("test-console-real-ui.py"))
        f=importlib.util.module_from_spec(spec);spec.loader.exec_module(f)
        server=f.FixtureServer("disabled")
        try:
            with f.sync_playwright() as pw:
                browser=pw.chromium.launch(executable_path=str(f.EDGE),headless=True,args=["--disable-background-networking","--no-first-run"])
                try:
                    ctx=browser.new_context(viewport={"width":1440,"height":1000},locale="zh-CN")
                    try:
                        seen={"stubbed":[],"external":[],"real":[]}; posts=[]; errors=[]
                        base=f.synthetic_route_factory(server.url,int(server.url.rsplit(":",1)[1]),seen)
                        empty_paths={
                            "/api/qq/summary":{"conversations":[],"contacts":[],"groups":[],"todos":[]},
                            "/api/qq/login/status":{"config":{"snowlumaEnabled":False}},
                            "/api/qq/stickers":{"stickers":[]},
                            "/api/bili/summary":{"status":{"loggedIn":False},"watchHistory":[]},
                            "/api/qzone/summary":{"posts":[]},
                            "/api/media/files":{"files":[]},
                            "/api/rss/summary":{"feeds":[],"items":[]},
                        }
                        def handler(route):
                            req=route.request; u=urlparse(req.url)
                            if u.netloc!=urlparse(server.url).netloc: return base(route,req)
                            if req.method=="GET" and u.path in empty_paths:
                                return route.fulfill(status=200,content_type="application/json",body=json.dumps({"ok":True,**empty_paths[u.path]}))
                            if req.method=="POST" and u.path in ("/api/capabilities","/api/rss/fetch"):
                                posts.append((u.path,req.post_data_json))
                                return route.fulfill(status=200,content_type="application/json",body='{"ok":true,"newCount":0}')
                            return base(route,req)
                        ctx.route("**/*",handler);page=ctx.new_page()
                        page.on("pageerror",lambda e: errors.append(str(e)))
                        f.login(page,server.url,server.password())
                        assert ctx.request.get(server.url+"/api/daily-plan").status==404
                        assert ctx.request.post(server.url+"/api/daily-plan/replan",data={}).status==404
                        caps=ctx.request.get(server.url+"/api/capabilities")
                        assert caps.status==200
                        assert not {"biliNight","biliTriple","biliCommentWatch"}.intersection(caps.json())
                        page.locator(".sidebar .js-dev-toggle").click()
                        page.locator("#mainNav [data-nav-group='admin']").click()
                        page.locator("#pageHost .hub-section").get_by_text("连接与平台",exact=True).click()
                        page.locator("#pageHost .hub-tab").get_by_text("通道与策略",exact=True).click()
                        for width in (1440,390):
                            page.set_viewport_size({"width":width,"height":1000})
                            page.locator("#capSwitchBody").wait_for(state="visible")
                            assert page.locator("#polBiliNight,#polBiliTriple,#polRssAuto,#polRssNotify,[data-key='listenComment']").count()==0
                            assert page.locator("#swBili").count()==1 and page.locator("#swQzone").count()==1
                            assert page.locator("#rssFetchNow").count()==1 and page.locator("#rssAddBtn").count()==1
                            assert page.locator("#pageHost").evaluate("(e)=>e.scrollWidth<=e.clientWidth+2"), "horizontal page overflow"
                            print(f"[PASS] {width}px retired controls absent; Bilibili/Qzone and manual RSS remain")
                        page.locator("#capUnlockBtn").click()
                        with page.expect_response(lambda r:urlparse(r.url).path=="/api/capabilities" and r.request.method=="POST") as posted:
                            page.locator("#saveCaps").click()
                        assert posted.value.status==200
                        assert posts and posts[0][0]=="/api/capabilities"
                        patch=posts[0][1]
                        assert not {"night","triple","commentWatch"}.intersection(patch["bili"])
                        assert "listenComment" not in patch["capabilities"] and "watch" not in patch["qzone"]
                        assert "rss" not in patch
                        assert not seen["external"] and not errors, (len(seen["external"]),errors)
                        print("[PASS] real login; old plan GET/POST 404; real capability API hides settings; save excludes retired fields; no outside requests")
                    finally:ctx.close()
                finally:browser.close()
        finally:server.stop()

if __name__=="__main__":main()
