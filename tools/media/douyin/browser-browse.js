import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { isVideoAttachmentRef } from '../../../core/qq/video-attachments.js';
import { assertOutboundSafe } from '../../../core/security/guards.js';

const runFile = promisify(execFile);
const VIDEO_ID = /^\d{6,25}$/;
const ACTIONS = new Set(['douyin_browse', 'douyin_browser_watch']);
const ALLOWED_BROWSE_KEYS = new Set(['action', 'query', 'n']);
const ALLOWED_WATCH_KEYS = new Set(['action', 'id', 'url','attachmentRef']);
const BACKGROUND_SOURCES = new Set(['autonomy', 'scheduled', 'proactive', 'work']);
const BROWSE_WORKER_TIMEOUT_SEC = 75;
const BROWSE_NODE_TIMEOUT_MS = 105_000;
const WATCH_WORKER_TIMEOUT_SEC = 135;
const WATCH_NODE_TIMEOUT_MS = 165_000;
const MAX_QUERY_LEN = 80;
const MAX_DURATION_SEC = 1800;

const clean = (v, n = 160) => String(v ?? '').replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, n);
const error = (code, message) => ({ ok: false, platform: 'douyin', code, error: message });

const ERRORS = {
  login_required: '请先在 Vela 独立浏览器内手动登录抖音，关闭窗口后再试。',
  login_or_challenge: '当前页面要求登录或人工验证；请主人亲自处理，不自动绕过。',
  profile_busy: '独立浏览器正在使用，请完成登录并关闭窗口后再试。',
  profile_invalid: '专用浏览器 profile 目录校验失败（路径不合法或存在符号链接）。',
  browser_missing: '未检测到可用的 Microsoft Edge 浏览器或运行环境。',
  invalid_query: '搜索词格式不合法或超出 80 字符上限。',
  search_unavailable: '当前抖音搜索页面结构无法可靠识别或未取得可见视频卡片（未猜测结果）。',
  no_items: '已访问页面，但没有可靠读取到可见视频卡片。',
  visual_source_required: '推荐和搜索只读取可见卡片。普通在线作品不能安全分离音轨，不会播放。请在主人 QQ 私聊直接上传 MP4/WebM 视频文件，再按时间轴抽帧。',
  video_unavailable: '该作品没有可访问的标准视频播放器，未能完成抽帧。',
  video_switched: '抽帧过程中作品或页面发生切换，未继续采集或虚报完整覆盖。',
  seek_failed: '视频播放器无法可靠定位到目标时间点，未能完成抽帧。',
  frame_blank: '视频播放器画面为空或未渲染出有效画面，不能冒充视频帧。',
  browser_timeout: '浏览器访问超时；已请求内部超时回收，未自动重试。',
  browser_failed: '浏览器未能完成操作，可能需要重新手动登录或检查网络。',
};

function role(cfg) {
  const inst = clean(cfg?.console?.instanceId, 40).toLowerCase();
  const charId = clean(cfg?.characterId, 40).toLowerCase();
  if (inst && charId && inst !== charId) return '';
  return inst || charId;
}

function background(ctx) {
  const src = clean(ctx?.executionSource, 40).toLowerCase();
  const prin = clean(ctx?.executionPrincipal, 40).toLowerCase();
  return (
    ctx?.autonomySelf === true
    || BACKGROUND_SOURCES.has(src)
    || prin === 'autonomy'
    || prin === 'scheduled'
  );
}

function canUse(ctx, cfg) {
  if (clean(ctx?.workRunId, 80) || ctx?.inboxTriage === true || ['group','other','public'].includes(clean(ctx?.audience).toLowerCase())) return false;
  const k = clean(ctx?.conversationKey, 100);
  const owner = clean(cfg?.ownerQQ, 20);
  const hasOwner = /^\d{4,15}$/.test(owner);
  const peer = clean(ctx?.peerId, 30);
  if (
    hasOwner
    && ctx?.isOwner === true
    && ctx?.trusted === true
    && !background(ctx)
    && (!peer || peer === owner)
    && (k === 'private:' + owner || k === 'owner:private')
  ) {
    return true;
  }
  const src = clean(ctx?.executionSource, 40).toLowerCase();
  const prin = clean(ctx?.executionPrincipal, 40).toLowerCase();
  return (
    ctx?.autonomySelf === true
    && src === 'autonomy'
    && (!prin || prin === 'autonomy')
    && (!k || k.startsWith('autonomy:'))
  );
}

function hasDisallowedKeys(args, allowed) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return true;
  for (const k of Object.keys(args)) {
    if (!allowed.has(k)) return true;
  }
  return false;
}

function videoId(args) {
  if (args?.id !== undefined && args?.id !== null && typeof args.id !== 'string' && typeof args.id !== 'number') return '';
  if (args?.url !== undefined && args?.url !== null && typeof args.url !== 'string') return '';
  const id = clean(args?.id, 30);
  if (id && !VIDEO_ID.test(id)) return '';
  if (!args?.url) return VIDEO_ID.test(id) ? id : '';
  try {
    const u = new URL(args.url);
    const m = /^\/video\/(\d{6,25})\/?$/.exec(u.pathname);
    if (u.protocol !== 'https:' || u.hostname !== 'www.douyin.com' || u.username || u.password || u.port || !m || (id && id !== m[1])) {
      return '';
    }
    return m[1];
  } catch {
    return '';
  }
}

function sameDir(a, b) {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function profilePaths(paths) {
  const root = path.resolve(paths.stateDir);
  return {
    root,
    profile: path.join(root, 'douyin-browser-profile'),
    marker: path.join(root, 'douyin-browser-ready.json'),
  };
}

function localReady(paths) {
  try {
    if (!clean(paths?.stateDir, 500)) return false;
    const { root, profile, marker } = profilePaths(paths);
    const d = fs.lstatSync(root);
    const p = fs.lstatSync(profile);
    const m = fs.lstatSync(marker);
    if (!d.isDirectory() || d.isSymbolicLink() || !p.isDirectory() || p.isSymbolicLink() || !m.isFile() || m.isSymbolicLink()) {
      return false;
    }
    if (m.size <= 0 || m.size > 4096) return false;
    const realRoot = fs.realpathSync(root);
    if (!sameDir(path.dirname(fs.realpathSync(profile)), realRoot)) return false;
    if (!sameDir(path.dirname(fs.realpathSync(marker)), realRoot)) return false;
    const parsed = JSON.parse(fs.readFileSync(marker, 'utf8'));
    return parsed && typeof parsed === 'object' && parsed.prepared === true;
  } catch {
    return false;
  }
}

// Operator-supplied interpreter, never accepted from tool arguments or model context.
export function resolveDouyinPython(paths) {
  const explicit=String(process.env.STELLAR_DOUYIN_PYTHON||'').trim();
  const python=explicit || path.join(paths.root,'data','state','tieba','venv','Scripts','python.exe');
  if(!path.isAbsolute(python) || (process.platform==='win32' && !/^[a-z]:[\\/]/i.test(python)))return '';
  try{return fs.statSync(python).isFile()?python:'';}catch{return '';}
}

function createWorkerRunner(paths) {
  return async (req) => {
    const { profile } = profilePaths(paths);
    const python = resolveDouyinPython(paths);
    const worker = path.join(paths.root, 'scripts', 'douyin', 'browser_worker.py');
    if (!python || !fs.existsSync(worker)) {
      return { ok: false, code: 'browser_missing' };
    }
    const isWatch = req.mode === 'attachment';
    const workerTimeoutSec = isWatch ? WATCH_WORKER_TIMEOUT_SEC : BROWSE_WORKER_TIMEOUT_SEC;
    const nodeTimeoutMs = isWatch ? WATCH_NODE_TIMEOUT_MS : BROWSE_NODE_TIMEOUT_MS;
    const argv = [
      worker,
      `--mode=${req.mode}`,
      `--profile=${profile}`,
      `--limit=${req.limit || 8}`,
      `--timeout-sec=${workerTimeoutSec}`,
    ];
    if (req.mode === 'search') argv.push(`--query=${req.query}`);
    if (isWatch) argv.push('--frames=8');
    try {
      const pending = runFile(python, argv, {
        windowsHide: true,
        timeout: nodeTimeoutMs,
        maxBuffer: 10 * 1024 * 1024,
        encoding: 'utf8',
        env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
      });
      pending.child.stdin?.on('error',()=>{});
      pending.child.stdin?.end(isWatch ? req.buffer : undefined);
      const {stdout}=await pending;
      const lastLine = String(stdout || '').trim().split(/\r?\n/).at(-1) || '';
      const parsed = JSON.parse(lastLine);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { ok: false, code: 'browser_failed' };
      }
      return parsed;
    } catch (e) {
      return { ok: false, code: e?.killed || e?.signal ? 'browser_timeout' : 'browser_failed' };
    }
  };
}

export function createDouyinBrowserTool({ paths, getConfig, runner = null, getAttachmentBuffer = null, isReady = null, now = Date.now } = {}) {
  const execute = runner || createWorkerRunner(paths);
  const ready = isReady || (() => localReady(paths));
  // Only externally visible metadata is browsed. Local attachments do not need a login or browser profile.
  const recent = [];
  let busy = false;

  return async function run(action, args = {}, ctx = {}) {
    const cfg = getConfig() || {};
    if (!ACTIONS.has(action)) return error('douyin.browser_bad_action', '不支持该浏览动作');
    if (role(cfg) !== 'vela') return error('douyin.browser_role_disabled', '抖音独立浏览目前仅启用于 Vela');
    if (!canUse(ctx, cfg)) return error('douyin.browser_owner_only', '仅主人本人或 Vela 受控自主回合可以浏览；群聊和后台工作禁用');

    const allowedKeys = action === 'douyin_browse' ? ALLOWED_BROWSE_KEYS : ALLOWED_WATCH_KEYS;
    if (hasDisallowedKeys(args, allowedKeys)) {
      return error('douyin.browser_bad_args', '不允许传入路径、Cookie、请求头、音频、登录或额外参数');
    }

    if (busy) return error('douyin.browser_busy', ERRORS.profile_busy);

    let req;
    if (action === 'douyin_browse') {
      if (!ready()) return error('douyin.browser_login_required', ERRORS.login_required);
      if (args.query !== undefined && args.query !== null && typeof args.query !== 'string') {
        return error('douyin.invalid_query', ERRORS.invalid_query);
      }
      const rawQuery = typeof args.query === 'string' ? args.query.replace(/[\x00-\x1f\x7f]/g, ' ').trim() : '';
      if (rawQuery.length > MAX_QUERY_LEN) {
        return error('douyin.invalid_query', ERRORS.invalid_query);
      }
      if (rawQuery) {
        try {
          assertOutboundSafe(rawQuery, { protectedIds: cfg.ownerQQ ? [String(cfg.ownerQQ)] : [], surface: '抖音搜索' });
        } catch {
          return error('douyin.browser_query_denied', '搜索词可能含受保护信息，未发送');
        }
      }
      req = {
        mode: rawQuery ? 'search' : 'feed',
        query: rawQuery,
        limit: Math.max(1, Math.min(10, Math.floor(Number(args.n) || 8))),
      };
    } else {
      if (!Object.hasOwn(args,'attachmentRef')) {
        if (!videoId(args)) return error('douyin.browser_bad_video','仅接受规范作品编号、作品页或本条消息的视频附件。');
        return error('douyin.visual_source_required',ERRORS.visual_source_required);
      }
      if (args.id !== undefined || args.url !== undefined || !isVideoAttachmentRef(args.attachmentRef)) return error('douyin.browser_bad_args','附件引用不能混用链接、路径或编号。');
      if (background(ctx) || ctx?.isOwner !== true || ctx?.trusted !== true || typeof getAttachmentBuffer !== 'function') return error('douyin.browser_owner_only','仅主人当前私聊上传的视频文件可以抽帧。');
      req={mode:'attachment'};
    }

    while (recent.length && now() - recent[0] > 3600_000) recent.shift();
    if (!runner && recent.length >= 12) {
      return error('douyin.browser_rate_limit', '独立浏览一小时最多12次调用，稍后再试');
    }
    recent.push(now());
    busy = true;
    let out;
    try {
      if (req.mode==='attachment') {
        const src=await getAttachmentBuffer(args.attachmentRef,ctx);
        if (!src?.ok || !Buffer.isBuffer(src.buffer) || !src.buffer.length || src.buffer.length>32*1024*1024) return error(src?.code || 'douyin.attachment_unavailable',src?.error || '视频附件不可用或超过 32 MiB。');
        const latest=getConfig() || {};
        if (role(latest)!=='vela' || !canUse(ctx,latest) || background(ctx)) return error('douyin.browser_owner_only','角色或私聊权限已变更，未处理附件。');
        req.buffer=src.buffer;
      }
      out = await execute(req);
    } catch {
      out = { ok: false, code: 'browser_failed' };
    } finally {
      busy = false;
    }

    const current=getConfig() || {};
    if(role(current)!=='vela' || !canUse(ctx,current)) return error('douyin.browser_owner_only','当前角色或会话权限已变更，不返回内容。');
    if (out?.ok !== true) {
      const code = Object.hasOwn(ERRORS, out?.code) ? out.code : 'browser_failed';
      return error('douyin.' + code, ERRORS[code]);
    }

    if (req.mode !== 'attachment') {
      const items = [];
      for (const item of Array.isArray(out.items) ? out.items : []) {
        const id = clean(item?.id, 25);
        if (!VIDEO_ID.test(id) || items.some((x) => x.id === id)) continue;
        items.push({ id, title: clean(item.title, 160), url: 'https://www.douyin.com/video/' + id });
        if (items.length >= req.limit) break;
      }
      if (!items.length) {
        const emptyCode = req.mode === 'search' ? 'search_unavailable' : 'no_items';
        return error('douyin.' + emptyCode, ERRORS[emptyCode]);
      }
      return {
        ok: true,
        platform: 'douyin',
        mode: req.mode,
        items,
        note: '仅是页面可见卡片，未观看作品。要看画面，请主人私聊上传视频文件，使用 douyin_browser_watch(attachmentRef)。',
      };
    }

    const dur=Number(out.durationSec);
    const requested=out.requested;
    if (!Number.isFinite(dur) || dur<=0 || dur>MAX_DURATION_SEC || requested!==8 || !Array.isArray(out.timestamps) || !Array.isArray(out.frames)) return error('douyin.browser_no_frames','视频时间轴无效。');
    const timestamps=out.timestamps;
    if (!timestamps.length || timestamps.length>requested || !timestamps.every((x,i)=>Number.isFinite(x)&&x>=0&&x<=dur&&(i===0||x>timestamps[i-1]))) return error('douyin.browser_no_frames','采样时间不完整或顺序异常。');
    const images=[], represented=[];
    for(const sheet of out.frames) {
      if (sheet?.mime!=='image/jpeg' || typeof sheet.base64!=='string' || sheet.base64.length>3*1024*1024 || !Array.isArray(sheet.timestamps) || sheet.count!==sheet.timestamps.length || !Number.isInteger(sheet.count) || sheet.count<1 || sheet.count>4) return error('douyin.browser_no_frames','拼图与时间点不匹配。');
      const bytes=Buffer.from(sheet.base64,'base64');
      if (bytes.length<4||bytes[0]!==255||bytes[1]!==216||bytes[2]!==255) return error('douyin.browser_no_frames','无有效拼图。');
      represented.push(...sheet.timestamps); images.push({mime:'image/jpeg', base64:sheet.base64,label:clean(sheet.label,120)||'附件时间轴'});
    }
    if (represented.length!==timestamps.length || !represented.every((x,i)=>x===timestamps[i])) return error('douyin.browser_no_frames','拼图上的实际采样数与时间轴不一致。');
    const end=dur-Math.min(0.2,dur/10), grid=Array.from({length:requested},(_,i)=>end*i/(requested-1));
    const tol=Math.min(0.1,Math.max(0.002,end/(requested-1)*0.2));
    const targetTimestamps=Array.isArray(out.targetTimestamps)?out.targetTimestamps:[];
    const skippedTargets=Array.isArray(out.skippedTargets)?out.skippedTargets:[];
    const switched=out.switched===true, partialReason=clean(out.partialReason,60);
    const complete=out.complete===true && !switched && !partialReason && !skippedTargets.length && timestamps.length===requested && targetTimestamps.length===requested && timestamps.every((t,i)=>Math.abs(t-grid[i])<=tol && Number.isFinite(targetTimestamps[i]) && Math.abs(targetTimestamps[i]-grid[i])<=0.002);

    const coverage = {
      durationSec: dur,
      requested,
      timestamps,
      complete,
      ...(targetTimestamps ? { targetTimestamps } : {}),
      ...(skippedTargets.length ? { skippedTargets } : {}),
      ...(switched ? { switched: true } : {}),
      ...(partialReason ? { partialReason } : {}),
    };
    const note = complete
      ? '实际取得覆盖视频首尾的抽帧时间轴（不是逐帧或音频理解）；按时间戳看图。'
      : switched
        ? '抽帧过程中作品发生切换，仅保留切换前取得的部分画面，未覆盖完整时间轴，不得说已看完。'
        : '仅取得部分时间点画面，未覆盖完整时间轴，不得说已看完。';

    return {
      ok: true,
      platform: 'local_video',
      sourceKind: 'user_file',
      coverage,
      visionAttached: images.length,
      __visionImages: images,
      note: '仅分析主人在本条消息上传的视频文件，不代表已访问某个在线作品。' + note,
    };
  };
}
