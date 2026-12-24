"""Vela's dedicated owner-authorized Douyin browser. Normal visible UI only.
Manual login, no cookie extraction, CAPTCHA bypass, hidden APIs or audio capture.
"""
import argparse, asyncio, base64, io, ipaddress, json, math, pathlib, re, sys, time
from urllib.parse import quote, urlparse
from PIL import Image, ImageDraw, ImageStat
from playwright.async_api import async_playwright, TimeoutError as PWTimeout

BASE = 'https://www.douyin.com/'
VIDEO_ID = re.compile(r'^\d{6,25}$')
EDGE = pathlib.Path(r'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe')
CHALLENGE = re.compile(r'验证码|安全验证|访问异常|请完成验证|拖动滑块|captcha|verify you are human|security verification', re.I)
LOGIN = re.compile(r'请先登录|登录后观看|登录后查看|登录后继续|扫码登录', re.I)
AUDIO_URL = re.compile(r'(?:\.mp3|\.m4a|\.aac|\.wav|\.flac|\.ogg|\.opus|\.wma|/audio/|[?&](?:mime_type|media_type)=audio)(?:$|[/?&#_-])', re.I)
MARKER_NAME = 'douyin-browser-ready.json'
PROFILE_NAME = 'douyin-browser-profile'
DEFAULT_BROWSE_TIMEOUT_SEC = 75
DEFAULT_WATCH_TIMEOUT_SEC = 135
CLOSE_TIMEOUT_SEC = 12.0


def fail(code):
    return {'ok': False, 'code': code}


def sample_times(duration, count=8):
    if not math.isfinite(duration) or duration <= 0 or duration > 1800:
        return []
    n = max(2, min(12, int(count)))
    end = max(0.0, duration - min(0.2, duration / 10.0))
    return [end * i / (n - 1) for i in range(n)]


def canonical_id(href):
    try:
        u = urlparse(str(href or ''))
        if u.scheme != 'https' or u.hostname != 'www.douyin.com' or u.username or u.password or u.port:
            return None
        m = re.fullmatch(r'/video/(\d{6,25})/?', u.path)
        return m.group(1) if m else None
    except Exception:
        return None


def is_douyin_page(href):
    try:
        u = urlparse(str(href or ''))
        return u.scheme == 'https' and u.hostname == 'www.douyin.com' and not u.username and not u.password and not u.port
    except Exception:
        return False


def is_blocked_host(host):
    h = str(host or '').strip().lower().strip('[]').rstrip('.')
    if not h:
        return True
    if h == 'localhost' or h.endswith(('.localhost', '.local', '.internal', '.lan', '.home.arpa')):
        return True
    try:
        ip = ipaddress.ip_address(h)
        return not ip.is_global
    except ValueError:
        return False


def is_blank_frame(data):
    """Reject undecodable or completely flat unrendered dead-black video surfaces."""
    try:
        img = Image.open(io.BytesIO(data)).convert('RGB')
        stat = ImageStat.Stat(img)
        return max(stat.stddev) < 1.5 and max(stat.mean) < 8.0
    except Exception:
        return True


def contact_sheets(frames):
    outputs = []
    for start in range(0, len(frames), 4):
        part = frames[start:start + 4]
        tile_w, tile_h = 272, 362
        board = Image.new('RGB', (2 * tile_w, 2 * tile_h), '#171b24')
        draw = ImageDraw.Draw(board)
        for i in range(4):
            vx = (i % 2) * tile_w
            vy = (i // 2) * tile_h
            if i >= len(part):
                draw.text((vx + 8, vy + tile_h - 19), 'no frame', fill='#64748b')
                continue
            timestamp, data = part[i]
            img = Image.open(io.BytesIO(data)).convert('RGB')
            img.thumbnail((tile_w - 12, tile_h - 29))
            board.paste(img, (vx + (tile_w - img.width) // 2, vy + 6))
            draw.text((vx + 8, vy + tile_h - 19), f'{timestamp:.2f}s', fill='white')
        buf = io.BytesIO()
        board.save(buf, 'JPEG', quality=77, optimize=True)
        suffix = f' ({len(part)} frames)' if len(part) < 4 else ''
        outputs.append({
            'mime': 'image/jpeg', 'count': len(part), 'timestamps': [round(t, 3) for t, _ in part],
            'base64': base64.b64encode(buf.getvalue()).decode('ascii'),
            'label': f'Timeline {part[0][0]:.2f}-{part[-1][0]:.2f}s{suffix}',
        })
    return outputs


def remaining_sec(deadline):
    if deadline is None:
        return 30.0
    return deadline - time.monotonic()


def atomic_write_marker(marker_path, payload):
    tmp = marker_path.with_name(marker_path.name + '.tmp')
    tmp.write_text(json.dumps(payload, ensure_ascii=False), encoding='utf-8')
    tmp.replace(marker_path)


def marker_is_prepared(marker_path):
    try:
        if marker_path.is_symlink() or not marker_path.is_file():
            return False
        if marker_path.stat().st_size <= 0 or marker_path.stat().st_size > 4096:
            return False
        data = json.loads(marker_path.read_text(encoding='utf-8'))
        return isinstance(data, dict) and data.get('prepared') is True
    except Exception:
        return False


async def challenge(page):
    try:
        txt = (await page.locator('body').inner_text(timeout=1800))[:6000]
        return bool(CHALLENGE.search(txt) or LOGIN.search(txt))
    except Exception:
        return False


def allowed_ui_request(kind, url, method, mode, accept=""):
    """Deny unknown bytes before dispatch, including XHR/fetch media, VOD hosts and range streams."""
    try:
        u = urlparse(url)
        host = u.hostname or ''
        if u.scheme != 'https' or u.username or u.password or u.port or is_blocked_host(host):
            return False
        if mode not in ('feed', 'search', 'login') or method not in ('GET','POST'):
            return False
        if re.search(r'(?:\.(?:mp[34]|m[4akv]|mov|webm|m3u8|mpd|m4s|ts|aac|ogg|opus|wav|flac)(?:[/?&#]|$)|/(?:video|audio|play|vod|stream)/|(?:mime_type|media_type)=(?:audio|video))', url, re.I):
            return False
        first = host == 'www.douyin.com'
        auth = mode == 'login' and (first or host == 'sso.douyin.com' or host == 'passport.douyin.com')
        static = first or host.endswith(('.douyinstatic.com','.douyincdn.com','.bytecdn.cn','.bytedance.com','.byted-static.com','.bytescm.com','.bytegoofy.com','.byteimg.com'))
        if kind == 'document':
            return method == 'GET' and ((first and (u.path in ('/','') or u.path.startswith('/search/'))) or (auth and re.match(r'^/(?:passport|login)(?:/|$)',u.path) is not None))
        if kind in ('script','stylesheet','font'):
            ext = {'script':r'\.(?:m?js)$','stylesheet':r'\.css$','font':r'\.woff2?$'}[kind]
            return static and method == 'GET' and re.search(ext,u.path,re.I) is not None
        # Let the real UI request first-party JSON normally. Never invent an endpoint, inspect its payload,
        # extract media URLs, or send a model-generated API request. Opaque fetches remain blocked.
        if first and kind in ('xhr','fetch') and method == 'GET' and 'application/json' in str(accept).lower():
            return True
        # Only ordinary client-initiated auth requests in the manually controlled login window.
        if auth and kind in ('xhr','fetch','image') and re.fullmatch(r'/passport/(?:web|sso)/(?:get_qrcode|check_qrconnect|check_login|send_code|sms_login|login|account/info)/?',u.path):
            return True
        return False
    except (ValueError, TypeError):
        return False


async def guard_routes(ctx, mode, page):
    # Every context request must originate from this page, including popups/worker requests.
    # CDP below stops redirects and checks MIME *before* consuming the body; never use route.fetch().
    allowed_page = set()
    async def guard(route):
        req = route.request
        try:
            if (req.frame.page is page and page in allowed_page and not req.headers.get('range')
                    and not req.redirected_from and allowed_ui_request(req.resource_type,req.url,req.method,mode,req.headers.get('accept',''))):
                return await route.continue_()
        except Exception:
            pass
        await route.abort()
    await ctx.route('**/*',guard)
    await ctx.route_web_socket('**/*',lambda ws: ws.close())
    cdp = await ctx.new_cdp_session(page)
    expected = {'document': {'text/html','application/xhtml+xml'}, 'script':{'application/javascript','text/javascript','application/x-javascript'}, 'stylesheet':{'text/css'}, 'font':{'font/woff','font/woff2','application/font-woff'}, 'xhr':{'application/json','text/json'}, 'fetch':{'application/json','text/json'}, 'image':{'image/png','image/jpeg'}}
    async def headers(evt):
        rid=evt['requestId']
        try:
            kind=evt.get('resourceType','').lower()
            req=evt.get('request',{})
            ct=next((h['value'].split(';',1)[0].strip().lower() for h in evt.get('responseHeaders',[]) if h['name'].lower()=='content-type'),'')
            accept=next((str(v) for k,v in req.get('headers',{}).items() if k.lower()=='accept'),'')
            if (200<=evt.get('responseStatusCode',0)<300 and allowed_ui_request(kind,req.get('url',''),req.get('method',''),mode,accept) and ct in expected.get(kind,set())):
                await cdp.send('Fetch.continueResponse',{'requestId':rid})
            else:
                await cdp.send('Fetch.failRequest',{'requestId':rid,'errorReason':'BlockedByClient'})
        except Exception:
            try: await cdp.send('Fetch.failRequest',{'requestId':rid,'errorReason':'BlockedByClient'})
            except Exception: pass
    cdp.on('Fetch.requestPaused',headers)
    await cdp.send('Fetch.enable',{'patterns':[{'urlPattern':'*','requestStage':'Response'}]})
    await ctx.add_init_script("""document.addEventListener('play',e=>{if(e.target instanceof HTMLMediaElement){e.target.muted=true;e.target.pause();}},true);""")
    allowed_page.add(page)
    return cdp


async def list_cards(page, mode, query, limit, deadline=None):
    clean_query = str(query or '').strip()
    if mode == 'search' and not clean_query:
        return fail('invalid_query')
    target = BASE if mode == 'feed' else BASE + 'search/' + quote(clean_query, safe='') + '?type=video'
    goto_ms = int(max(5.0, min(30.0, remaining_sec(deadline) - 2.0)) * 1000)
    await page.goto(target, wait_until='domcontentloaded', timeout=goto_ms)
    await page.wait_for_timeout(2000)
    found = {}
    for attempt in range(3):
        if remaining_sec(deadline) <= 3.0:
            break
        if await challenge(page):
            return fail('login_or_challenge')
        if not is_douyin_page(page.url):
            return fail('search_unavailable' if mode == 'search' else 'no_items')
        rows = await page.locator('a[href*="/video/"]').evaluate_all(
            """els=>els.filter(e=>{
                const r=e.getBoundingClientRect();
                const cs=getComputedStyle(e);
                return r.width>0&&r.height>0&&r.bottom>0&&r.top<innerHeight&&r.right>0&&r.left<innerWidth
                    &&cs.visibility!=='hidden'&&cs.display!=='none'&&parseFloat(cs.opacity||'1')>0.05;
            }).slice(0,60).map(e=>({
                url:e.href,
                title:(e.innerText||e.getAttribute('title')||e.getAttribute('aria-label')||'').trim().slice(0,160)
            }))"""
        )
        # Never infer/guess the current page URL as a feed/search card; use visible DOM links only.
        for row in rows:
            vid = canonical_id(row.get('url', ''))
            if vid and vid not in found:
                found[vid] = {'id': vid, 'title': row.get('title', '')}
            if len(found) >= limit:
                break
        if len(found) >= limit:
            break
        if attempt < 2 and remaining_sec(deadline) > 5.0:
            await page.mouse.wheel(0, 800)
            await page.wait_for_timeout(1200)
    if not found:
        return fail('search_unavailable' if mode == 'search' else 'no_items')
    return {'ok': True, 'items': list(found.values())[:limit]}


async def select_primary_video(page, timeout_s=20.0, deadline=None, expected_vid=None):
    """Select and lock the largest visible video element with finite positive duration."""
    end = time.monotonic() + min(timeout_s, max(2.0, remaining_sec(deadline) - 2.0))
    while time.monotonic() < end:
        if expected_vid and canonical_id(page.url) != expected_vid:
            return None, None, 'video_switched'
        handle = None
        try:
            handle = await page.evaluate_handle(
                """() => {
                    const vids = Array.from(document.querySelectorAll('video'));
                    let best = null;
                    let bestArea = 0;
                    for (const v of vids) {
                        if (!v.isConnected) continue;
                        const r = v.getBoundingClientRect();
                        const cs = getComputedStyle(v);
                        if (r.width < 32 || r.height < 32) continue;
                        if (r.bottom <= 0 || r.top >= innerHeight || r.right <= 0 || r.left >= innerWidth) continue;
                        if (cs.visibility === 'hidden' || cs.display === 'none' || parseFloat(cs.opacity || '1') <= 0.05) continue;
                        if (!Number.isFinite(v.duration) || v.duration <= 0 || v.readyState < 1) continue;
                        const area = r.width * r.height;
                        if (area > bestArea) { best = v; bestArea = area; }
                    }
                    return best;
                }"""
            )
            elem = handle.as_element()
            if elem is None:
                await handle.dispose()
                handle = None
            else:
                meta = await elem.evaluate(
                    """v => {
                        v.muted = true;
                        v.volume = 0;
                        v.pause();
                        return {
                            duration: v.duration,
                            src: v.currentSrc || v.src || '',
                            videoWidth: v.videoWidth || 0,
                            videoHeight: v.videoHeight || 0,
                        };
                    }"""
                )
                dur = meta.get('duration') if isinstance(meta, dict) else None
                if isinstance(dur, (int, float)) and math.isfinite(dur) and dur > 0:
                    return handle, meta, None
                await handle.dispose()
                handle = None
        except Exception:
            if handle is not None:
                try:
                    await handle.dispose()
                except Exception:
                    pass
        await page.wait_for_timeout(150)
    return None, None, 'video_unavailable'


async def _video_state(video_handle):
    return await video_handle.evaluate(
        """v => {
            if (!v || !v.isConnected) return { connected: false };
            const r = v.getBoundingClientRect();
            const cs = getComputedStyle(v);
            return {
                connected: true,
                src: v.currentSrc || v.src || '',
                attrSrc: v.src || '',
                currentSrc: v.currentSrc || '',
                duration: v.duration,
                currentTime: v.currentTime,
                seeking: Boolean(v.seeking),
                readyState: Number(v.readyState || 0),
                videoWidth: Number(v.videoWidth || 0),
                videoHeight: Number(v.videoHeight || 0),
                visible: r.width >= 32 && r.height >= 32 && cs.visibility !== 'hidden' && cs.display !== 'none' && parseFloat(cs.opacity || '1') > 0.05,
            };
        }"""
    )


def _same_video(st, init_attr_src, init_cur_src, init_dur):
    if not isinstance(st, dict) or not st.get('connected'):
        return False
    cur_dur = st.get('duration')
    if not isinstance(cur_dur, (int, float)) or not math.isfinite(cur_dur) or cur_dur <= 0:
        return False
    if abs(cur_dur - init_dur) > max(0.5, init_dur * 0.02):
        return False
    if init_attr_src and st.get('attrSrc', '') != init_attr_src:
        return False
    if init_cur_src and st.get('currentSrc', '') != init_cur_src:
        return False
    return True


async def capture_frames_detailed(page, video_handle, duration, count=8, expected_vid=None, deadline=None):
    """Bind strictly to one visible video ElementHandle and verify actual timestamp/identity per frame."""
    targets = sample_times(duration, count)
    if not targets:
        return {
            'targets': [],
            'timestamps': [],
            'skippedTargets': [],
            'switched': False,
            'partialReason': 'video_unavailable',
            'complete': False,
            'frames': [],
        }
    n = len(targets)
    tol = min(0.1, max(0.002, (targets[-1] / max(1, n - 1)) * 0.2))
    min_step = 0.05 if duration >= 1.5 else max(0.01, duration / (n * 3))
    try:
        init_st = await _video_state(video_handle)
    except Exception:
        return {
            'targets': [round(t, 3) for t in targets],
            'timestamps': [],
            'skippedTargets': [round(t, 3) for t in targets],
            'switched': False,
            'partialReason': 'video_unavailable',
            'complete': False,
            'frames': [],
        }
    init_attr_src = init_st.get('attrSrc', '') if isinstance(init_st, dict) else ''
    init_cur_src = init_st.get('currentSrc', '') if isinstance(init_st, dict) else ''
    init_dur = float(duration)

    frames = []
    actual = []
    skipped = []
    switched = False
    partial_reason = ''

    for target in targets:
        if deadline is not None and remaining_sec(deadline) <= 2.5:
            partial_reason = partial_reason or 'browser_timeout'
            skipped.append(round(target, 3))
            continue
        if expected_vid and canonical_id(page.url) != expected_vid:
            switched = True
            partial_reason = 'video_switched'
            break
        try:
            pre = await _video_state(video_handle)
        except Exception:
            switched = True
            partial_reason = 'video_switched'
            break
        if not _same_video(pre, init_attr_src, init_cur_src, init_dur):
            switched = True
            partial_reason = 'video_switched'
            break

        try:
            await video_handle.evaluate(
                """(v, t) => {
                    v.muted = true;
                    v.volume = 0;
                    v.pause();
                    v.currentTime = t;
                }""",
                target,
            )
        except Exception:
            switched = True
            partial_reason = 'video_switched'
            break

        per_frame_budget = 12.0 if deadline is None else max(1.5, min(12.0, remaining_sec(deadline) - 1.5))
        poll_end = time.monotonic() + per_frame_budget
        ready_st = None
        while time.monotonic() < poll_end:
            if expected_vid and canonical_id(page.url) != expected_vid:
                switched = True
                partial_reason = 'video_switched'
                break
            try:
                st = await _video_state(video_handle)
            except Exception:
                switched = True
                partial_reason = 'video_switched'
                break
            if not _same_video(st, init_attr_src, init_cur_src, init_dur):
                switched = True
                partial_reason = 'video_switched'
                break
            at = st.get('currentTime')
            if (
                not st.get('seeking')
                and st.get('readyState', 0) >= 2
                and st.get('videoWidth', 0) > 0
                and st.get('videoHeight', 0) > 0
                and st.get('visible')
                and isinstance(at, (int, float))
                and math.isfinite(at)
                and abs(at - target) <= tol
            ):
                ready_st = st
                break
            await page.wait_for_timeout(80)

        if switched:
            break
        if ready_st is None:
            partial_reason = partial_reason or 'seek_failed'
            skipped.append(round(target, 3))
            continue

        try:
            await video_handle.evaluate(
                """() => new Promise(res => {
                    let done = false;
                    const fin = () => { if (!done) { done = true; res(true); } };
                    setTimeout(fin, 120);
                    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => requestAnimationFrame(fin));
                    else fin();
                })"""
            )
            await page.wait_for_timeout(60)
            data = await video_handle.screenshot(type='jpeg', quality=76, timeout=5000)
            post = await _video_state(video_handle)
        except Exception:
            partial_reason = partial_reason or 'seek_failed'
            skipped.append(round(target, 3))
            continue

        if (expected_vid and canonical_id(page.url) != expected_vid) or not _same_video(post, init_attr_src, init_cur_src, init_dur):
            switched = True
            partial_reason = 'video_switched'
            break

        at_post = post.get('currentTime')
        if (
            not isinstance(at_post, (int, float))
            or not math.isfinite(at_post)
            or abs(at_post - target) > tol
            or post.get('seeking') or post.get('readyState',0) < 2
            or post.get('videoWidth', 0) <= 0
            or post.get('videoHeight', 0) <= 0
            or not post.get('visible')
        ):
            partial_reason = partial_reason or 'seek_failed'
            skipped.append(round(target, 3))
            continue

        if not data or is_blank_frame(data):
            partial_reason = partial_reason or 'frame_blank'
            skipped.append(round(target, 3))
            continue

        if actual and at_post - actual[-1] < min_step:
            partial_reason = partial_reason or 'seek_failed'
            skipped.append(round(target, 3))
            continue

        frames.append((at_post, data))
        actual.append(round(at_post, 3))

    complete = (
        not switched
        and not partial_reason
        and not skipped
        and len(actual) == n >= 2
        and actual[0] <= max(0.5, duration * 0.05)
        and actual[-1] >= duration - max(1.0, duration * 0.05)
        and all(actual[i] - actual[i - 1] >= min_step for i in range(1, len(actual)))
    )
    return {
        'targets': [round(t, 3) for t in targets],
        'timestamps': actual,
        'skippedTargets': skipped,
        'switched': switched,
        'partialReason': partial_reason,
        'complete': complete,
        'frames': contact_sheets(frames) if frames else [],
    }


async def capture_frames(page, locator_or_handle, duration, count=8):
    """Backward-compatible helper returning (actual_timestamps, contact_sheets)."""
    created = False
    handle = locator_or_handle
    if hasattr(locator_or_handle, 'element_handle'):
        handle = await locator_or_handle.element_handle()
        created = True
    if handle is None:
        return [], []
    try:
        detail = await capture_frames_detailed(page, handle, duration, count)
        return detail['timestamps'], detail['frames']
    finally:
        if created:
            try:
                await handle.dispose()
            except Exception:
                pass


async def watch(page, vid, count, deadline=None):
    # Ordinary online works may carry bundled soundtracks; never even navigate to the player.
    return fail('visual_source_required')


async def attachment_frames(data, count):
    # Only bytes from the trusted owner upload are accepted. No filesystem URL, external renderer or profile.
    if not data or len(data)>32*1024*1024:
        return fail('video_unavailable')
    mime = 'video/mp4' if len(data)>12 and data[4:8]==b'ftyp' else 'video/webm' if data.startswith(bytes.fromhex('1a45dfa3')) else None
    if not mime:
        return fail('video_unavailable')
    deadline=time.monotonic()+110
    async with async_playwright() as p:
        browser=await p.chromium.launch(executable_path=str(EDGE),headless=True,args=['--mute-audio','--disable-background-networking','--no-first-run'])
        try:
            ctx=await browser.new_context(offline=True,service_workers='block',accept_downloads=False,viewport={'width':680,'height':520})
            await ctx.route('**/*',lambda route: route.abort())
            page=await ctx.new_page()
            await page.set_content("""<meta http-equiv="Content-Security-Policy" content="default-src 'none'; media-src data:; style-src 'unsafe-inline'"><style>html,body{margin:0;background:#101010}video{width:640px;height:480px;object-fit:contain}</style><video muted preload="auto"></video>""")
            await page.locator('video').evaluate('(v,s)=>{v.src=s;}', 'data:'+mime+';base64,'+base64.b64encode(data).decode('ascii'))
            handle, meta, selerr=await select_primary_video(page,timeout_s=12,deadline=deadline)
            if handle is None:
                return fail(selerr or 'video_unavailable')
            try:
                duration=meta['duration']
                if not sample_times(duration,count):
                    return fail('video_unavailable')
                result=await capture_frames_detailed(page,handle,duration,count,deadline=deadline)
            finally:
                await handle.dispose()
            if not result['frames']:
                return fail(result.get('partialReason') or 'video_unavailable')
            return {'ok':True,'durationSec':round(duration,3),'requested':len(result['targets']),'targetTimestamps':result['targets'], **{k:result[k] for k in ('timestamps','skippedTargets','switched','partialReason','complete','frames')}}
        finally:
            await asyncio.wait_for(browser.close(),timeout=CLOSE_TIMEOUT_SEC)


async def main(args):
    if args.mode=='watch':
        return fail('visual_source_required')
    if args.mode=='attachment':
        try:
            return await asyncio.wait_for(attachment_frames(sys.stdin.buffer.read(32*1024*1024+1),args.frames),timeout=130)
        except (PWTimeout,asyncio.TimeoutError):
            return fail('browser_timeout')
        except Exception:
            return fail('browser_failed')
    profile = pathlib.Path(args.profile)
    if (
        profile.name != PROFILE_NAME
        or profile.is_symlink()
        or profile.parent.is_symlink()
        or profile.parent == profile.parent.parent
    ):
        return fail('profile_invalid')
    marker = profile.parent / MARKER_NAME
    if args.mode != 'login':
        if not profile.is_dir() or not marker_is_prepared(marker):
            return fail('login_required')
    else:
        profile.parent.mkdir(parents=True, exist_ok=True)
    if not EDGE.exists():
        return fail('browser_missing')

    is_login = args.mode == 'login'
    default_timeout = DEFAULT_WATCH_TIMEOUT_SEC if args.mode == 'watch' else DEFAULT_BROWSE_TIMEOUT_SEC
    timeout_sec = None if is_login else max(15.0, min(145.0, float(args.timeout_sec or default_timeout)))
    deadline = None if timeout_sec is None else time.monotonic() + timeout_sec
    launch_ms = 30000 if is_login else int(min(20.0, max(5.0, timeout_sec * 0.4)) * 1000)

    async with async_playwright() as p:
        ctx = None
        try:
            ctx = await p.chromium.launch_persistent_context(
                user_data_dir=str(profile),
                executable_path=str(EDGE),
                headless=not is_login,
                accept_downloads=False, service_workers='block', offline=True,
                viewport={'width': 1050, 'height': 800},
                timeout=launch_ms,
                args=['--mute-audio', '--no-first-run', '--disable-background-networking'],
            )
            page = ctx.pages[0] if ctx.pages else await ctx.new_page()
            await guard_routes(ctx,args.mode,page)
            for extra in list(ctx.pages[1:]):
                await extra.close()
            await ctx.set_offline(False)

            if is_login:
                navigated = False
                try:
                    await page.goto(BASE, wait_until='domcontentloaded', timeout=30000)
                    navigated = True
                except Exception:
                    return fail('browser_failed')
                # Owner manually signs in and closes window; marker NEVER claims authentication succeeded.
                while ctx.pages:
                    cur = ctx.pages[0]
                    try:
                        await cur.wait_for_event('close', timeout=0)
                    except Exception:
                        break
                if navigated and not marker.is_symlink():
                    atomic_write_marker(marker, {
                        'prepared': True,
                        'authenticated': False,
                        'note': 'Manual browser session prepared; login is NOT verified by this marker and is checked only on actual access.',
                    })
                return {'ok': True, 'profilePrepared': True, 'authenticated': False}

            task = list_cards(page, args.mode, args.query, args.limit, deadline=deadline)
            return await asyncio.wait_for(task, timeout=max(5.0, remaining_sec(deadline)))
        except (PWTimeout, asyncio.TimeoutError):
            return fail('browser_timeout')
        except Exception as e:
            msg = str(e).lower()
            return fail('profile_busy' if ('user data directory' in msg or ('profile' in msg and 'in use' in msg)) else 'browser_failed')
        finally:
            if ctx is not None:
                try:
                    await asyncio.wait_for(ctx.close(), timeout=CLOSE_TIMEOUT_SEC)
                except Exception:
                    pass


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--mode', choices=['login', 'feed', 'search', 'watch', 'attachment'], required=True)
    parser.add_argument('--profile', required=True)
    parser.add_argument('--limit', type=int, default=8)
    parser.add_argument('--query', default='')
    parser.add_argument('--id', default='')
    parser.add_argument('--frames', type=int, default=8)
    parser.add_argument('--timeout-sec', type=float, default=0)
    a = parser.parse_args()
    a.limit = max(1, min(10, a.limit))
    a.frames = max(2, min(12, a.frames))
    a.query = a.query[:80]
    print(json.dumps(asyncio.run(main(a)), ensure_ascii=False, separators=(',', ':')), flush=True)
