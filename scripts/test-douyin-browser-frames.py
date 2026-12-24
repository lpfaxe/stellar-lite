import asyncio, base64, importlib.util, io, pathlib, subprocess, tempfile
from playwright.async_api import async_playwright
from PIL import Image

root = pathlib.Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location('douyin_browser_worker', root / 'scripts' / 'douyin' / 'browser_worker.py')
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)

assert m.sample_times(0, 8) == []
assert m.sample_times(1801, 8) == []
assert m.canonical_id('https://www.douyin.com/video/123456789012345678') == '123456789012345678'
assert m.canonical_id('https://douyin.com.evil/video/123456789012345678') is None
assert m.canonical_id('https://user:pass@www.douyin.com/video/123456789012345678') is None
assert m.is_blocked_host('127.0.0.1') is True
assert m.is_blocked_host('192.168.1.5') is True
assert m.is_blocked_host('localhost') is True
assert m.is_blocked_host('www.douyin.com') is False

black_buf = io.BytesIO()
Image.new('RGB', (160, 240), (0, 0, 0)).save(black_buf, 'JPEG')
assert m.is_blank_frame(black_buf.getvalue()) is True
color_buf = io.BytesIO()
img_color = Image.new('RGB', (160, 240), (20, 140, 220))
img_color.paste((240, 200, 30), (20, 20, 120, 180))
img_color.save(color_buf, 'JPEG')
assert m.is_blank_frame(color_buf.getvalue()) is False

# Partial contact sheet labels exact frame count
partial_sheets = m.contact_sheets([(0.1, color_buf.getvalue()), (2.3, color_buf.getvalue())])
assert len(partial_sheets) == 1
assert '2 frames' in partial_sheets[0]['label']
assert Image.open(io.BytesIO(base64.b64decode(partial_sheets[0]['base64']))).size == (544, 724)


async def test_no_url_guessing():
    class FakeLocator:
        async def evaluate_all(self, _expr):
            return []

        async def inner_text(self, timeout=1800):
            return '普通空页面'

    class FakePage:
        url = 'https://www.douyin.com/video/123456789012345678'

        def locator(self, _sel):
            return FakeLocator()

        async def goto(self, *_a, **_kw):
            pass

        async def wait_for_timeout(self, _ms):
            pass

        class mouse:
            @staticmethod
            async def wheel(_x, _y):
                pass

    res = await m.list_cards(FakePage(), 'feed', '', 8)
    assert res == {'ok': False, 'code': 'no_items'}, res
    sres = await m.list_cards(FakePage(), 'search', '测试', 8)
    assert sres == {'ok': False, 'code': 'search_unavailable'}, sres
    qres = await m.list_cards(FakePage(), 'search', '   ', 8)
    assert qres == {'ok': False, 'code': 'invalid_query'}, qres


async def test_guarded_ui(browser):
    # Loopback-only fixture: exercise actual DOM and the real request + response-header guard without reaching Douyin.
    from http.server import BaseHTTPRequestHandler,ThreadingHTTPServer
    import threading
    hits=[]
    class Server(BaseHTTPRequestHandler):
        def log_message(self,*args): pass
        def do_GET(self):
            hits.append(self.path)
            if self.path=='/redirect':
                self.send_response(302); self.send_header('Location','/forbidden'); self.end_headers(); return
            mime='video/mp4' if self.path.startswith('/wrong.js') else 'text/html; charset=utf-8'
            # Deliberately mismatched MIME but no actual media of any sort in the fixture.
            body=b'window.badExecuted=true' if self.path.startswith('/wrong.js') else b'<a href="https://www.douyin.com/video/123456789012345678">visible fixture</a><script src="/wrong.js"></script>'
            if self.path=='/fixture-json': mime='application/json';body=b'{"hello":"card"}'
            if self.path=='/fixture-wrong-json': mime='video/mp4';body=b'not media'
            self.send_response(200);self.send_header('Content-Type',mime);self.send_header('Content-Length',str(len(body)));self.end_headers()
            try: self.wfile.write(body)
            except (ConnectionError,OSError): pass
    server=ThreadingHTTPServer(('127.0.0.1',0),Server)
    thread=threading.Thread(target=server.serve_forever,daemon=True);thread.start()
    url='http://127.0.0.1:'+str(server.server_port)+'/'
    prior=(m.BASE,m.allowed_ui_request,m.is_douyin_page)
    ctx=await browser.new_context(service_workers='block',offline=True)
    try:
        m.BASE=url
        def fixture_allowed(kind,u,method,mode,accept=''):
            if not u.startswith(url): return False
            if u==url+'redirect' and kind=='document': return True
            return prior[1](kind,'https://www.douyin.com/'+u[len(url):],method,mode,accept)
        m.allowed_ui_request=fixture_allowed
        m.is_douyin_page=lambda u:u.startswith(url)
        page=await ctx.new_page();await m.guard_routes(ctx,'feed',page);await ctx.set_offline(False)
        feed=await m.list_cards(page,'feed','',1)
        assert feed['ok'] and feed['items'][0]['title']=='visible fixture',feed
        assert await page.evaluate('()=>window.badExecuted!==true')
        assert await page.evaluate("()=>fetch('/opaque').then(()=>false).catch(()=>true)")
        assert await page.evaluate("()=>fetch('/fixture-json',{headers:{Accept:'application/json'}}).then(r=>r.json()).then(j=>j.hello==='card').catch(()=>false)")
        assert await page.evaluate("()=>fetch('/fixture-wrong-json',{headers:{Accept:'application/json'}}).then(()=>false).catch(()=>true)")
        search=await m.list_cards(page,'search','abc',1)
        assert search['ok'] and search['items'][0]['id']=='123456789012345678',search
        try: await page.goto(url+'redirect',timeout=3000)
        except Exception: pass
        assert '/opaque' not in hits and '/forbidden' not in hits and '/wrong.js' in hits,hits
    finally:
        m.BASE,m.allowed_ui_request,m.is_douyin_page=prior
        await ctx.close();server.shutdown();server.server_close();thread.join(2)


async def test():
    # No browser launch, navigation, or network for arbitrary online IDs.
    class NeverPage:
        def __getattr__(self, key):
            raise AssertionError('unexpected online access: '+key)
    assert (await m.watch(NeverPage(), '123456789012345678', 8)) == m.fail('visual_source_required')
    for kind,url in [('media',m.BASE+'x'),('fetch',m.BASE+'opaque'),('xhr',m.BASE+'asset'),('script',m.BASE+'audio.mp4'),('document','https://other.example/video'),('image','https://x.douyinvod.com/x')]:
        assert not m.allowed_ui_request(kind,url,'GET','feed'),(kind,url)
    assert m.allowed_ui_request('document',m.BASE,'GET','feed')
    await test_no_url_guessing()
    with tempfile.TemporaryDirectory(prefix='sl-douyin-frame-fixture-') as td:
        f1 = pathlib.Path(td) / 'silent1.webm'
        f2 = pathlib.Path(td) / 'silent2.webm'
        fdummy = pathlib.Path(td) / 'dummy.webm'
        subprocess.run(
            ['ffmpeg', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=160x240:rate=10', '-t', '5', '-c:v', 'libvpx', '-pix_fmt', 'yuv420p', '-an', str(f1)],
            check=True,
            capture_output=True,
        )
        subprocess.run(
            ['ffmpeg', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=blue:size=160x240:rate=10', '-t', '8', '-c:v', 'libvpx', '-pix_fmt', 'yuv420p', '-an', str(f2)],
            check=True,
            capture_output=True,
        )
        subprocess.run(
            ['ffmpeg', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=64x64:rate=10', '-t', '2', '-c:v', 'libvpx', '-pix_fmt', 'yuv420p', '-an', str(fdummy)],
            check=True,
            capture_output=True,
        )
        src1 = 'data:video/webm;base64,' + base64.b64encode(f1.read_bytes()).decode('ascii')
        src2 = 'data:video/webm;base64,' + base64.b64encode(f2.read_bytes()).decode('ascii')
        src_dummy = 'data:video/webm;base64,' + base64.b64encode(fdummy.read_bytes()).decode('ascii')

        async with async_playwright() as p:
            b = await p.chromium.launch(
                executable_path=str(m.EDGE),
                headless=True,
                args=['--mute-audio', '--disable-background-networking', '--no-first-run'],
            )
            try:
                await test_guarded_ui(b)
                # 1. Existing full 8/8 timeline assertion via backward-compatible capture_frames
                page = await b.new_page(viewport={'width': 640, 'height': 480})
                await page.set_content('<video muted preload="auto" width="160" height="240" src="' + src1 + '"></video>')
                await page.wait_for_function('()=>{const v=document.querySelector("video");return Number.isFinite(v.duration)&&v.readyState>=2}', timeout=15000)
                loc = page.locator('video')
                d = await loc.evaluate('v=>v.duration')
                ts, frames = await m.capture_frames(page, loc, d, 8)
                assert len(ts) == 8, (ts, d)
                assert ts[0] < 0.5 and ts[-1] >= d - 0.5, (ts, d)
                assert len(frames) == 2, len(frames)
                for frame in frames:
                    im = Image.open(io.BytesIO(base64.b64decode(frame['base64'])))
                    assert im.size == (544, 724)

                # 2. Primary video locking: smaller dummy video first in DOM must NOT hijack capture
                await page.set_content(
                    '<video id="small" muted preload="auto" width="64" height="64" src="' + src_dummy + '"></video>'
                    '<video id="main" muted preload="auto" width="160" height="240" src="' + src1 + '"></video>'
                )
                await page.wait_for_function('()=>Array.from(document.querySelectorAll("video")).every(v=>Number.isFinite(v.duration)&&v.readyState>=2)', timeout=15000)
                handle, meta, sel_err = await m.select_primary_video(page, timeout_s=5.0)
                assert handle is not None and sel_err is None, sel_err
                try:
                    assert abs(meta['duration'] - d) < 0.2, meta
                    detail = await m.capture_frames_detailed(page, handle, meta['duration'], 8)
                    assert detail['complete'] is True, detail
                    assert detail['switched'] is False and detail['skippedTargets'] == [], detail
                    assert len(detail['timestamps']) == 8, detail
                    assert all(abs(a-b)<0.08 for a,b in zip(detail['timestamps'],m.sample_times(d,8))), detail['timestamps']
                    assert [t for sh in detail['frames'] for t in sh['timestamps']] == detail['timestamps']
                    assert all(sh['count'] == len(sh['timestamps']) for sh in detail['frames'])
                finally:
                    await handle.dispose()

                # 3. Mid-sampling video switch must stop, discard switched frame, and report partial coverage
                await page.set_content('<video muted preload="auto" width="160" height="240" src="' + src1 + '"></video>')
                await page.wait_for_function('()=>{const v=document.querySelector("video");return Number.isFinite(v.duration)&&v.readyState>=2}', timeout=15000)
                handle2, meta2, _ = await m.select_primary_video(page, timeout_s=5.0)
                assert handle2 is not None
                try:
                    class SwitchingHandle:
                        def __init__(self, inner, on_switch):
                            self._inner = inner
                            self._on_switch = on_switch
                            self._calls = 0

                        def evaluate(self, *sa, **skw):
                            return self._inner.evaluate(*sa, **skw)

                        async def screenshot(self, *sa, **skw):
                            self._calls += 1
                            data = await self._inner.screenshot(*sa, **skw)
                            if self._calls == 2:
                                await self._on_switch()
                            return data

                    proxy_handle = SwitchingHandle(
                        handle2,
                        lambda: page.evaluate('(s)=>{const v=document.querySelector("video");v.src=s;}', src2),
                    )
                    sw = await m.capture_frames_detailed(page, proxy_handle, meta2['duration'], 8)
                    assert sw['switched'] is True, sw
                    assert sw['complete'] is False, sw
                    assert sw['partialReason'] == 'video_switched', sw
                    assert len(sw['timestamps']) == 1, sw
                finally:
                    await handle2.dispose()

                # 4. Empty/no-source video element must not produce frames
                await page.set_content('<video muted width="160" height="240"></video>')
                h_none, _, err_none = await m.select_primary_video(page, timeout_s=1.0)
                assert h_none is None and err_none == 'video_unavailable'

                print('Synthetic silent videos: 8/8 timeline, 2 contact sheets, element lock, mid-switch partial detection, blank/no-source/no-url-guess, guarded DOM feed/search, blocked media MIME/redirect/XHR PASS')
            finally:
                await b.close()


asyncio.run(test())
