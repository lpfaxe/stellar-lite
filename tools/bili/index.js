import { acquirePart } from './verified-source.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteJson } from '../../core/config.js';
import { assertOutboundSafe, checkPermission } from '../../core/security/guards.js';
import { safeFetch, safeFetchBuffer } from '../../core/security/safe-fetch.js';
import { localDayKey } from '../../core/brain/usage-ledger.js';
import { FOCUS_TOPICS, parseSearchItem, selectFocusPicks } from './focus-core.mjs';
import { biliGet, biliGetWbi, biliPostForm, extractBvid, fetchBiliView, readBiliCredentials } from './api.js';
import { buildSubtitleOutline, fetchAndCacheSubtitles, searchSubtitleBody } from './subtitles.js';
import { buildBiliVideoIndex, queryBiliVideoIndex } from './video-index.js';
import { extractBiliVideoClip } from './video-clip.js';
import { listToday, localDay, patchItem, saveCover, upsertItem } from './watch-pool.mjs';
import { analyzeShareUrl, selectBiliPage } from '../../core/qq/share-card.js';
import { resolveShareCardInput, isShareCardRef, shareCardRoleKey } from '../../core/qq/share-card-registry.js';
import { BILI_CACHE_VERSION, biliRoleKey, biliVideoIndexDir, resolveBiliTarget } from './target-part.js';
import { runVideoWatchFlow } from '../../core/video/watch-flow.js';

function readJson(file, fallback) {
  if (!fs.existsSync(file)) return fallback;
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

const BILI_WRITE_ACTIONS = new Set([
  'score', 'comment_post', 'comment_del', 'dynamic_post', 'daily_dynamic',
  'share_dynamic', 'share_to_qq', 'fav', 'triple', 'dm', 'danmaku', 'diary', 'report',
]);

const BILI_APPROVAL_ACTIONS = new Set([
  'comment_post', 'dynamic_post', 'daily_dynamic', 'share_dynamic',
]);

// Only record delivered content, never search results, misses or failed extraction.
export function recordBiliWatch(paths,action,result) {
  if(!result?.bvid || result.ok===false)return result;
  if(action==='video_query'&&!result.hits?.length&&!result.__visionImages?.length)return result;
  if(action==='video_index'&&result.capabilities?.subtitles!=='ready'&&result.capabilities?.storyboard!=='ready')return result;
  const at=Date.now(),day=localDayKey(at),bvid=String(result.bvid);
  const cid=result.cid===undefined||result.cid===null?'':String(result.cid).trim();
  // 有 cid 的新记录只合并没有同一 cid 的行；旧无 cid 记录只和旧无 cid 行合并，绝不把不同分P合并成一条观看记录。
  const sameTarget=(x)=>String(x?.bvid||'')===bvid&&(cid?String(x?.cid??'')===cid:!String(x?.cid??'').trim());
  const file=path.join(paths.biliDir,'watch-history.json');
  const history=readJson(file,{items:[]});
  const items=Array.isArray(history.items)?history.items:[];
  const prev=items.find(sameTarget)||{};
  const page=Number(result.page)||Number(prev.page)||1;
  const entryRole=result.roleKey||prev.role||'';
  const entry={bvid,...(cid?{cid}:{}),...(entryRole?{role:String(entryRole)}:{}),
    cacheVersion:Number(result.cacheVersion)||BILI_CACHE_VERSION,
    aid:result.aid||prev.aid,title:result.title||prev.title||bvid,
    ...(result.videoTitle?{videoTitle:result.videoTitle}:{}),
    ...(result.partTitle?{partTitle:result.partTitle}:{}),...(result.part?{part:String(result.part)}:{}),
    ...(result.partId?{partId:String(result.partId)}:{}),page,
    author:result.author||prev.author||'',day,at,action};
  history.items=[entry,...items.filter(x=>!sameTarget(x))].slice(0,300);
  atomicWriteJson(file,history);
  upsertItem(paths,{...entry,watchedAt:at,url:'https://www.bilibili.com/video/'+bvid+(page>1?'?p='+page:''),
    ...(result.cover?{cover:result.cover}:{}),...(result.coverFile?{coverFile:result.coverFile}:{})},{day});
  return result;
}

const BILI_NO_LOCAL_STREAM_MESSAGE = '没有本地可读视频流；仅故事板/字幕可用';
function normalizeBiliWatchLevel(value) {
  return ['detailed', 'detail', 'deep'].includes(String(value || '').trim().toLowerCase()) ? 'detailed' : 'fast';
}

function biliWatchSubtitleRows(result, paths) {
  try {
    if (!result?.bvid || !result?.cid || !result?.roleKey) return [];
    const dir = biliVideoIndexDir({ biliDir: paths.biliDir, bvid: result.bvid, cid: result.cid, role: result.roleKey });
    const mf = readJson(path.join(dir, 'manifest.json'), null);
    if (!mf || mf.version !== BILI_CACHE_VERSION || mf.role !== result.roleKey || mf.bvid !== result.bvid || String(mf.cid ?? '') !== String(result.cid)) return [];
    return (Array.isArray(mf.utterances) ? mf.utterances : [])
      .map((u) => ({ startSec: Number(u?.startSec) || 0, endSec: Number(u?.endSec ?? u?.startSec) || 0, text: String(u?.text || '') }))
      .filter((u) => u.text);
  } catch { return []; }
}

function markBiliNoLocalWatchStream(result, detailLevel, rejectedLocalArg = false) {
  const message = BILI_NO_LOCAL_STREAM_MESSAGE;
  const timeline = result.timeline && typeof result.timeline === 'object' && !Array.isArray(result.timeline) ? result.timeline : {};
  timeline.videoStream = { available: false, hasVideo: false, code: 'video.no_stream', message };
  timeline.frameScan = { status: 'skipped_no_video_stream', complete: false, processedThisRun: 0, chunksTotal: 0, chunksDone: 0, remainingChunks: 0, resumed: false };
  // Keep the old subtitle/storyboard timeline (and its available flag) intact.
  result.timeline = timeline;
  result.videoStream = timeline.videoStream;
  result.frameScan = timeline.frameScan;
  result.videoWatch = { status: 'no_video_stream', code: 'video.no_stream', available: false, mode: detailLevel, detailLevel, message, ...(rejectedLocalArg ? { reason: 'local_file_not_in_owned_cache_or_not_readable' } : {}) };
  return result;
}

// Only service-resolved, verified material can be attached to this part.
async function attachBiliWatchFlowToQuery(result, args, { paths, cfg, roleKey, watchFlowFn, acquire, cookie, fetchPlayStreamsFn }) {
  if (!result || typeof result !== 'object') return result;
  const detailLevel = normalizeBiliWatchLevel(args.detailLevel || args.timelineDetail || 'fast');
  if ([args.localFile,args.videoPath,args.localVideoPath,args.videoFile,args.file].some(Boolean)) {
    return markBiliNoLocalWatchStream(result, detailLevel, true);
  }
  if (detailLevel !== 'detailed' || result.ok === false || result.roleKey !== roleKey || !result.cid) {
    return markBiliNoLocalWatchStream(result, detailLevel);
  }
  let verified;
  try {
    verified = await acquire({target:result,home:paths.dataDir,cookieHeader:cookie,
      streams:fetchPlayStreamsFn,ffmpegBin:cfg.ffmpegBin || 'ffmpeg',refresh:args.refresh===true});
  } catch { /* no signed URL or path in user-visible errors */ }
  if (!verified) return markBiliNoLocalWatchStream(result,detailLevel);
  const localPath = verified.file;
  const cid = String(result.cid ?? '');
  const hasAtSec = args.atSec !== undefined && args.atSec !== null && args.atSec !== '' && Number.isFinite(Number(args.atSec));
  const queryText = String(args.query ?? args.q ?? '');
  const input = {
    file: localPath, cfg, rootDir:verified.root, expectedHash:verified.hash,
    roleId: result.roleKey || roleKey || 'default',
    contentId: 'bili:' + String(result.bvid || '') + ':' + cid,
    cid, partId: String(result.partId || (cid ? 'cid-' + cid : 'main')),
    page: result.page,
    title: result.partTitle || result.title || '',
    durationSec: Number(result.duration) || 0,
    scope: 'private',
    subtitles: biliWatchSubtitleRows(result, paths),
    detailLevel,
    ...(hasAtSec ? { atSec: Number(args.atSec) } : {}),
    ...(queryText ? { query: queryText } : {}),
    refresh: args.refresh === true,
  };
  let flow;
  try { flow = await watchFlowFn(input); }
  catch (err) { flow = { ok: false, status: 'failed', code: 'video.flow_failed', error: String(err?.message || err).slice(0, 800), mode: detailLevel, detailLevel, timeline: null }; }
  if (!flow || typeof flow !== 'object') flow = { ok: false, status: 'failed', code: 'video.flow_failed', error: '视频观看流程未返回有效结果', mode: detailLevel, detailLevel, timeline: null };
  result.videoWatch = flow;
  if (flow.detailLevel) result.detailLevel = flow.detailLevel;
  if (flow.error) result.timelineError = flow.error;
  const timeline = result.timeline && typeof result.timeline === 'object' && !Array.isArray(result.timeline) ? result.timeline : {};
  result.timeline = timeline;
  const flowTimeline = flow.timeline && typeof flow.timeline === 'object' && !Array.isArray(flow.timeline) ? flow.timeline : null;
  if (flowTimeline) {
    // Non-destructive: keep legacy storyboard/subtitle timeline fields; expose the unified view under videoWatch.
    timeline.videoWatch = flowTimeline;
    const stream = flow.videoStream || flowTimeline.videoStream;
    if (stream) timeline.videoStream = stream;
    const frameScan = flowTimeline.frameScan || flow.frameScan;
    if (frameScan) timeline.frameScan = frameScan;
    result.videoStream = stream || undefined;
    result.frameScan = frameScan || undefined;
    for (const key of ['timelineFile', 'timelineCache', 'resource', 'metrics', 'localOcr', 'localAsr', 'evidence', 'events', 'visualEvents']) {
      if (flow[key] !== undefined) result[key] = flow[key];
    }
  } else {
    const message = flow.error || flow.message || BILI_NO_LOCAL_STREAM_MESSAGE;
    timeline.videoStream = flow.videoStream || { available: false, hasVideo: false, code: flow.code || 'video.source_missing', error: message };
    timeline.frameScan = { status: 'skipped_no_video_stream', complete: false, processedThisRun: 0, chunksTotal: 0, chunksDone: 0, remainingChunks: 0, resumed: false };
    result.videoStream = timeline.videoStream;
    result.frameScan = timeline.frameScan;
  }
  return result;
}

export function createBiliTool({ paths, getConfig, qqToolExec, memoryService, socialStore, approvalsStore = null, inboxStore = null, notifyOwner = null, fetchViewFn = fetchBiliView, fetchSubsFn = fetchAndCacheSubtitles, biliGetFn = biliGet, fetchBufferFn = safeFetchBuffer, fetchPlayStreamsFn, fetchShortLinkFn = safeFetch, ffmpegExec, analyzeEventsFn, transcribeFn, acquire = acquirePart, watchFlowFn = runVideoWatchFlow } = {}) {
  const stateFiles = {
    watchHistory: path.join(paths.biliDir, 'watch-history.json'),
    scores: path.join(paths.biliDir, 'scores.json'),
    dynamics: path.join(paths.biliDir, 'daily-dynamic.json'),
    triple: path.join(paths.biliDir, 'triple.json'),
    quota: path.join(paths.biliDir, 'quota.json'),
    diary: path.join(paths.biliDir, 'diary.json'),
    reports: path.join(paths.biliDir, 'reports.json'),
    focus: path.join(paths.biliDir, 'focus-picks.json'),
  };

  function getQuotaToday() {
    const day = localDayKey();
    const q = readJson(stateFiles.quota, { days: {} });
    const d = {
      comments: 0,
      dynamics: 0,
      shares: 0,
      dm: 0,
      danmaku: 0,
      autoComments: 0,
      autoDynamics: 0,
      commentedBvids: [],
      ...(q.days?.[day] || {}),
    };
    if (!Array.isArray(d.commentedBvids)) d.commentedBvids = [];
    return { day, data: q, today: d };
  }

  function bumpQuota(field, { autoField = '', bvid = '' } = {}) {
    const { day, data, today } = getQuotaToday();
    today[field] = (today[field] || 0) + 1;
    if (autoField) today[autoField] = (today[autoField] || 0) + 1;
    if (bvid && !today.commentedBvids.includes(bvid)) today.commentedBvids.push(bvid);
    data.days = data.days || {};
    data.days[day] = today;
    atomicWriteJson(stateFiles.quota, data);
    return today;
  }

  function protectedIds(cfg) {
    const creds = readBiliCredentials(paths);
    return [cfg.ownerQQ, creds?.mid].filter(Boolean);
  }

  function checkOut(text, cfg, surface) {
    assertOutboundSafe(text, { protectedIds: protectedIds(cfg), surface });
  }

  function requireDryOrGo(args, preview) {
    if (args.go !== true) {
      return { ok: true, dryRun: true, preview, note: '当前为演练模式，确认无误请传 go: true 执行。' };
    }
    return null;
  }

  return async function executeBili(args = {}, ctx = {}) {
    const cfg = getConfig();
    if (cfg.bili?.enabled === false) {
      throw new Error('B站通道已被控制台关闭');
    }
    // QQ 分享卡片的临时引用：只解析到本次调用的局部 resolvedUrl（带当前会话上下文）；不写回 args，审批/日志只看到原引用。
    const inputUrl = args && typeof args.url === 'string' ? args.url : '';
    let resolvedUrl = inputUrl;
    if (inputUrl && isShareCardRef(inputUrl)) {
      const resolvedCard = resolveShareCardInput(inputUrl, { roleKey: shareCardRoleKey(paths, cfg), context: ctx });
      resolvedUrl = resolvedCard.url;
    }
    const targetArgs = resolvedUrl && resolvedUrl !== inputUrl ? { ...args, url: resolvedUrl } : args;
    const roleKey = biliRoleKey({ biliDir: paths.biliDir, role: '', cfg });
    const act = String(args.action || '').trim().toLowerCase();
    if (BILI_WRITE_ACTIONS.has(act) && ctx && ctx.isOwner === false && !ctx.autonomySelf) {
      if (BILI_APPROVAL_ACTIONS.has(act) && approvalsStore && approvalsStore.isEnabled()) {
        if (args.go !== true) {
          return {
            ok: true,
            dryRun: true,
            needsApproval: true,
            note: '非主人会话演练通过；若确定需要执行，请传 go: true 提交给主人审批。',
          };
        }
        const rec = approvalsStore.submit({
          tool: 'bili',
          action: act,
          args,
          fromKey: ctx.conversationKey || ctx.sessionKey || '',
          fromPeer: ctx.peerId || '',
          summary: `B站 ${act}${args.text || args.message ? `：${String(args.text || args.message).slice(0, 60)}` : ''}`,
        });
        inboxStore?.ingest?.({
          source: 'bili',
          channelKey: 'bili:approval',
          kind: 'approval',
          dedupKey: `approval:${rec.id}`,
          senderId: String(ctx.peerId || ''),
          senderName: String(ctx.conversationKey || '非主人会话'),
          summary: `[待审批 #${rec.id}] ${rec.summary}`,
          detail: JSON.stringify(rec.args).slice(0, 500),
          ref: { approvalId: rec.id, tool: 'bili', action: act },
          audience: 'owner',
          priority: 'urgent',
          status: 'pending',
        });
        if (typeof notifyOwner === 'function') {
          try { await notifyOwner(`[待审批 ${rec.id}] 来自 ${rec.fromKey || '会话'}：${rec.summary}\n回复「同意 ${rec.id}」或「拒绝 ${rec.id}」，也可在控制台审批。`); } catch {}
        }
        return {
          ok: true,
          pendingApproval: true,
          approvalId: rec.id,
          message: `已提交主人审批（${rec.id}），主人同意后将自动执行。`,
        };
      }
      throw new Error('仅在主人明确指令时允许执行 B站写操作');
    }
    const creds = readBiliCredentials(paths);
    const cookie = creds?.cookieHeader || '';

    if (act === 'status' || act === 'quota') {
      const { day, today } = getQuotaToday();
      const wh = readJson(stateFiles.watchHistory, { items: [] });
      const scores = readJson(stateFiles.scores, { days: {} });
      const dyn = readJson(stateFiles.dynamics, { items: [] });
      const tri = readJson(stateFiles.triple, { days: {} });
      const todayWatched = (wh.items || []).filter((x) => x.day === day);
      return {
        day,
        loggedIn: Boolean(creds?.mid),
        account: creds ? { mid: creds.mid, name: creds.name } : null,
        watchedToday: todayWatched.length,
        todayQuota: today,
        todayScores: scores.days?.[day] || [],
        todayTriple: tri.days?.[day] || null,
        recentDynamics: (dyn.items || []).slice(0, 5),
      };
    }

    if (act === 'watch_history') {
      const wh = readJson(stateFiles.watchHistory, { items: [] });
      const limit = Math.max(1, Math.min(50, Number(args.limit) || 20));
      return { items: (wh.items || []).slice(0, limit) };
    }

    if (act === 'today') {
      const items = listToday(paths);
      return {
        day: localDay(),
        count: items.length,
        dir: path.join(paths.biliDir, 'watch-pool', localDay()),
        note: '这是今天刷过的视频（标题+封面路径）。封面可以直接用 qq(action="send_image", filePath=coverFile) 发出去，或挑一张给说说/动态配图；跨天自动清空。',
        items,
      };
    }

    if (act === 'search') {
      const q = String(args.query || args.q || '').trim();
      if (!q) throw new Error('search 需要提供 query');
      const data = await biliGetWbi('https://api.bilibili.com/x/web-interface/wbi/search/type', { search_type: 'video', keyword: q, order: args.order || 'totalrank', page: Number(args.page) || 1 }, { cookieHeader: cookie });
      const list = (data.result || []).slice(0, Math.min(20, Number(args.limit) || 8)).map((v) => ({
        bvid: v.bvid,
        aid: v.aid,
        title: String(v.title || '').replace(/<[^>]+>/g, ''),
        author: v.author,
        mid: v.mid,
        duration: v.duration,
        play: v.play,
        pubdate: v.pubdate,
        url: `https://www.bilibili.com/video/${v.bvid}`,
      }));
      return { query: q, count: list.length, videos: list };
    }

    if (act === 'feed') {
      const n = Math.max(1, Math.min(10, Number(args.n) || 4));
      const data = await biliGet(`https://api.bilibili.com/x/web-interface/popular?ps=${Math.min(30, n * 3)}&pn=1`, { cookieHeader: cookie });
      const wh = new Set((readJson(stateFiles.watchHistory, { items: [] }).items || []).map((x) => x.bvid));
      const picks = (data.list || []).filter((v) => !wh.has(v.bvid)).slice(0, n).map((v) => ({
        bvid: v.bvid,
        aid: v.aid,
        title: v.title,
        author: v.owner?.name || '',
        duration: v.duration,
        desc: String(v.desc || '').slice(0, 120),
        url: `https://www.bilibili.com/video/${v.bvid}`,
      }));
      return { count: picks.length, picks };
    }

    if (act === 'focus') {
      const day = localDayKey();
      const cache = readJson(stateFiles.focus, {});
      if (cache.day === day && args.refresh !== true && Array.isArray(cache.picks) && cache.picks.length) {
        return cache;
      }
      const candidates = [];
      for (const topic of FOCUS_TOPICS) {
        for (const kw of topic.queries.slice(0, 2)) {
          try {
            const res = await biliGetWbi('https://api.bilibili.com/x/web-interface/wbi/search/type', { search_type: 'video', keyword: kw, order: topic.order, page: 1 }, { cookieHeader: cookie });
            for (const raw of (res.result || []).slice(0, 8)) {
              const parsed = parseSearchItem(raw, topic);
              if (parsed) candidates.push(parsed);
            }
          } catch {}
        }
      }
      const picks = selectFocusPicks(candidates, { n: Number(args.n) || 3, perTopic: 1 });
      const saved = { day, at: Date.now(), picks };
      atomicWriteJson(stateFiles.focus, saved);
      return saved;
    }

    if (act === 'debrief' || act === 'link') {
      const target = await resolveBiliTarget(targetArgs, { cookieHeader: cookie, fetchViewFn, fetchShortLinkFn, role: roleKey, cfg, biliDir: paths.biliDir });
      const { bvid, aid, view, cid, page, pageCount, part, startSec } = target;
      const partTitle = target.partTitle || view.title || '';
      const targetRole = target.roleKey || roleKey;
      const partId = target.partId;
      const chosenDuration = target.duration;
      const replyData = await biliGet(`https://api.bilibili.com/x/v2/reply/main?type=1&oid=${aid}&mode=3&ps=15`, { cookieHeader: cookie }).catch(() => null);
      const topComments = (replyData?.replies || []).slice(0, 8).map((r) => ({
        rpid: r.rpid_str || String(r.rpid),
        user: r.member?.uname || '',
        uid: r.member?.mid || '',
        like: r.like || 0,
        text: String(r.content?.message || '').slice(0, 160),
      }));

      // 尝试拉取目标分P的官方字幕摘要目录（无登录或无字幕时优雅降级，不报错阻断看视频）
      let subtitleOutline = [];
      let subtitleLan = '';
      try {
        const subRes = await fetchSubsFn({ bvid, aid, cid, cookieHeader: cookie, biliDir: paths.biliDir, role: targetRole });
        if (subRes.body?.length) {
          subtitleOutline = buildSubtitleOutline(subRes.body, 300);
          subtitleLan = subRes.lan || '';
        }
      } catch {}

      let visionImages = [];
      if (args.withCover === true && view.pic) {
        try {
          const picUrl = String(view.pic).startsWith('http') ? view.pic : `https:${view.pic}`;
          const dl = await safeFetchBuffer(picUrl, 2 * 1024 * 1024);
          visionImages = [{ mime: 'image/jpeg', base64: dl.buffer.toString('base64'), label: `B站封面(${bvid})` }];
        } catch {}
      }

      const day = localDayKey();
      // 今日「刷过的视频」池：标题 + 封面（当天留、跨天自动清），控制台「今天刷了什么」页与发图都从这里取。
      const picUrl = view.pic ? (String(view.pic).startsWith('http') ? String(view.pic) : 'https:' + String(view.pic)) : '';
      let coverFile = '';
      if (picUrl) {
        try {
          const dl = await safeFetchBuffer(picUrl, 2 * 1024 * 1024);
          coverFile = saveCover(paths, day, bvid, dl.buffer, dl.mime || 'image/jpeg');
        } catch {}
      }
      recordBiliWatch(paths, act, { bvid, aid, cid, page, part, partTitle, partId, roleKey: targetRole, cacheVersion: BILI_CACHE_VERSION, title: partTitle, videoTitle: view.title || '', author: view.owner?.name, cover: picUrl, coverFile });

      memoryService?.insertZoneNote({
        zone: 'bili',
        day,
        text: `看了 B站视频 ${bvid}「${view.title}」${page > 1 ? ` 第${page}P「${partTitle}」` : ''}（UP：${view.owner?.name || '未知'}）`,
        items: [{ bvid, ...(cid ? { cid: String(cid) } : {}), page, title: view.title, ...(page > 1 ? { partTitle } : {}) }],
      });

      const targetLabel = `bvid="${bvid}", cid="${cid}"` + (page > 1 ? `, p=${page}` : '');
      return {
        bvid,
        aid,
        cid,
        page,
        pageCount,
        part: part || '',
        partTitle,
        partId,
        videoTitle: view.title || '',
        roleKey: targetRole,
        cacheVersion: BILI_CACHE_VERSION,
        startSec,
        title: partTitle,
        author: view.owner?.name || '',
        mid: view.owner?.mid || '',
        duration: chosenDuration,
        pubdate: view.pubdate,
        stat: { view: view.stat?.view, like: view.stat?.like, coin: view.stat?.coin, fav: view.stat?.favorite },
        desc: String(view.desc || '').slice(0, 400),
        subtitleLan,
        subtitleOutline,
        subtitleHint: subtitleOutline.length
          ? `已缓存字幕（${subtitleLan}），追问文字调用 bili(action="find", ${targetLabel}, query="...")；要看演示画面或多次追问可调用 bili(action="video_index", ${targetLabel})；要看高清片段或识别拍门/脚步等非人声音效可调用 bili(action="video_clip", ${targetLabel}, startSec=${startSec}, durationSec=32)`
          : `该视频无官方字幕或未登录；若需查看画面拼图可调用 bili(action="video_index", ${targetLabel})，或调 bili(action="video_clip", ${targetLabel}, startSec=${startSec}, durationSec=32) 看高清抽帧与识别音效`,
        topComments,
        url: 'https://www.bilibili.com/video/' + bvid + (page > 1 ? '?p=' + page : '') + (startSec > 0 ? (page > 1 ? '&' : '?') + 't=' + startSec : ''),
        ...(visionImages.length ? { __visionImages: visionImages } : {}),
      };
    }
    if (act === 'subtitles' || act === 'find') {
      const target = await resolveBiliTarget(targetArgs, { cookieHeader: cookie, fetchViewFn, fetchShortLinkFn, role: roleKey, cfg, biliDir: paths.biliDir });
      const { bvid, aid, view, cid, page, pageCount, part, startSec } = target;
      const partTitle = target.partTitle || view.title || '';
      const targetRole = target.roleKey || roleKey;
      const partId = target.partId;
      const subRes = await fetchSubsFn({ bvid, aid, cid, cookieHeader: cookie, biliDir: paths.biliDir, role: targetRole });
      if (!subRes.body?.length) {
        return { bvid, cid, page, pageCount, part: part || '', partTitle, partId, videoTitle: view.title || '', roleKey: targetRole, cacheVersion: BILI_CACHE_VERSION, startSec, found: false, note: '该视频没有官方/AI字幕（或需要登录 B站凭据后获取）' };
      }
      recordBiliWatch(paths, act, { bvid, aid, cid, page, part, partTitle, partId, roleKey: targetRole, cacheVersion: BILI_CACHE_VERSION, title: partTitle, videoTitle: view.title || '', author: view.owner?.name, cover: view.pic });
      if (act === 'subtitles') {
        return {
          bvid,
          cid,
          page,
          pageCount,
          part: part || '',
          partTitle,
          partId,
          videoTitle: view.title || '',
          roleKey: targetRole,
          cacheVersion: BILI_CACHE_VERSION,
          startSec,
          found: true,
          lan: subRes.lan,
          srtPath: subRes.srtPath || '',
          lines: subRes.body.length,
          outline: buildSubtitleOutline(subRes.body, 300),
          sample: subRes.body.slice(0, Math.min(20, Number(args.limit) || 12)),
        };
      }
      const hits = searchSubtitleBody(subRes.body, {
        query: args.query || args.q || '',
        atSec: args.atSec,
        limit: Number(args.limit) || 3,
      });
      return {
        bvid,
        cid,
        page,
        pageCount,
        part: part || '',
        partTitle,
        partId,
        videoTitle: view.title || '',
        roleKey: targetRole,
        cacheVersion: BILI_CACHE_VERSION,
        startSec,
        lan: subRes.lan,
        hits,
        outline: hits.length ? undefined : buildSubtitleOutline(subRes.body, 300),
      };
    }
    if (act === 'video_index') {
      const target = await resolveBiliTarget(targetArgs, { cookieHeader: cookie, fetchViewFn, fetchShortLinkFn, role: roleKey, cfg, biliDir: paths.biliDir });
      const built = await buildBiliVideoIndex({
        bvid: target.bvid, cid: target.cid, page: target.page, role: target.roleKey, cfg, view: target.view,
        cookieHeader: cookie, biliDir: paths.biliDir,
        refresh: args.refresh === true || args.force === true,
        timeline: args.timeline === true || cfg?.videoTimeline?.enabled === true,
        fetchViewFn, fetchSubsFn, biliGetFn, fetchBufferFn,
      });
      return recordBiliWatch(paths, act, built);
    }

    if (act === 'video_query') {
      const hasQueryTarget = Boolean(String(targetArgs.url || '').trim() || args.p != null || args.page != null || args.cid != null || args.startSec != null || args.t != null);
      const wantTimeline = args.timeline === true || cfg?.videoTimeline?.enabled === true || normalizeBiliWatchLevel(args.detailLevel || args.timelineDetail) === 'detailed';
      let result;
      if (hasQueryTarget) {
        const target = await resolveBiliTarget(targetArgs, { cookieHeader: cookie, fetchViewFn, fetchShortLinkFn, role: roleKey, cfg, biliDir: paths.biliDir });
        result = queryBiliVideoIndex({
          bvid: target.bvid, cid: target.cid, page: target.page, role: target.roleKey, cfg,
          biliDir: paths.biliDir,
          query: args.query || args.q || '',
          atSec: args.atSec,
          mode: args.mode || 'auto',
          limit: Number(args.limit) || 3,
          timeline: wantTimeline,
          detailLevel: args.detailLevel || args.timelineDetail || 'fast',
        });
        if (target.startSec > 0) result.startSec = target.startSec;
      } else {
        const bvid = extractBvid(args.bvid || '');
        if (!bvid) throw new Error('video_query 需要有效 bvid');
        result = queryBiliVideoIndex({
          bvid, biliDir: paths.biliDir, role: roleKey, cfg,
          query: args.query || args.q || '',
          atSec: args.atSec,
          mode: args.mode || 'auto',
          limit: Number(args.limit) || 3,
          timeline: wantTimeline,
          detailLevel: args.detailLevel || args.timelineDetail || 'fast',
        });
      }
      if (wantTimeline) await attachBiliWatchFlowToQuery(result, args, { paths, cfg, roleKey, watchFlowFn, acquire, cookie, fetchPlayStreamsFn });
      return recordBiliWatch(paths, act, result);
    }

    if (act === 'video_clip') {
      const target = await resolveBiliTarget(targetArgs, { cookieHeader: cookie, fetchViewFn, fetchShortLinkFn, includeAtSec: true, role: roleKey, cfg, biliDir: paths.biliDir });
      const clip = await extractBiliVideoClip({
        bvid: target.bvid, cid: target.cid, page: target.page, role: target.roleKey, view: target.view,
        cookieHeader: cookie,
        biliDir: paths.biliDir,
        cfg,
        startSec: target.startSec,
        durationSec: args.durationSec ?? 32,
        withFrames: args.withFrames !== false,
        withAudio: args.withAudio !== false,
        withAsr: args.withAsr === true,
        maxFrames: args.maxFrames ?? 4,
        prompt: String(args.prompt || ''),
        timeline: args.timeline === true || cfg?.videoTimeline?.enabled === true,
        fetchViewFn, fetchSubsFn, fetchPlayStreamsFn, ffmpegExec, analyzeEventsFn, transcribeFn,
      });
      return recordBiliWatch(paths, act, clip);
    }
    if (act === 'comments') {
      const bvid = extractBvid(args.bvid || '');
      let oid = Number(args.oid) || 0;
      if (!oid && bvid) {
        const view = await fetchBiliView(bvid, { cookieHeader: cookie });
        oid = view.aid;
      }
      if (!oid) throw new Error('comments 需要 bvid 或 oid');
      const mode = args.sort === 'new' ? 2 : 3;
      const data = await biliGet(`https://api.bilibili.com/x/v2/reply/main?type=1&oid=${oid}&mode=${mode}&ps=${Math.min(40, Number(args.n) || 20)}`, { cookieHeader: cookie });
      return {
        oid,
        bvid,
        comments: (data?.replies || []).map((r) => ({
          rpid: r.rpid_str || String(r.rpid),
          user: r.member?.uname || '',
          mid: r.member?.mid || '',
          like: r.like || 0,
          rcount: r.rcount || 0,
          text: String(r.content?.message || '').slice(0, 240),
        })),
      };
    }

    if (act === 'comment_digest' || act === 'likes') {
      if (!cookie) throw new Error('查看 B站通知需要登录凭据');
      const endpoint = act === 'likes' ? 'https://api.bilibili.com/x/msgfeed/like' : 'https://api.bilibili.com/x/msgfeed/reply';
      return await biliGet(endpoint, { cookieHeader: cookie });
    }

    if (act === 'my') {
      if (!creds?.mid) throw new Error('B站未登录');
      const sub = String(args.sub || 'history');
      if (sub === 'history') return await biliGet('https://api.bilibili.com/x/web-interface/history/cursor?ps=20', { cookieHeader: cookie });
      if (sub === 'account') return await biliGet('https://api.bilibili.com/x/web-interface/nav', { cookieHeader: cookie });
      return await biliGet(`https://api.bilibili.com/x/space/arc/search?mid=${creds.mid}&ps=15`, { cookieHeader: cookie });
    }

    if (act === 'score') {
      const bvid = extractBvid(args.bvid || '');
      const scoreVal = Number(args.score);
      if (!bvid || !Number.isFinite(scoreVal) || scoreVal < 0 || scoreVal > 20) {
        throw new Error('score 需要有效 bvid 和 0~20 的分数');
      }
      const day = localDayKey();
      const sdata = readJson(stateFiles.scores, { days: {} });
      sdata.days[day] = [{ bvid, score: scoreVal, title: args.title || '', at: Date.now() }, ...(sdata.days[day] || []).filter((x) => x.bvid !== bvid)];
      atomicWriteJson(stateFiles.scores, sdata);
      return { ok: true, day, bvid, score: scoreVal };
    }

    if (act === 'comment_post') {
      if (cfg.capabilities?.interact === false || cfg.bili?.interact?.enabled === false) {
        throw new Error('B站自动互动已被控制台关闭');
      }
      const msg = String(args.message || args.text || '').trim();
      if (!msg) throw new Error('评论内容不能为空');
      checkOut(msg, cfg, 'B站评论');
      const bvid = extractBvid(args.bvid || '');
      let oid = Number(args.oid) || 0;
      if (!oid && bvid) {
        const view = await fetchBiliView(bvid, { cookieHeader: cookie });
        oid = view.aid;
      }
      if (!oid) throw new Error('缺少 bvid 或 oid');
      const dry = requireDryOrGo(args, { oid, bvid, message: msg, root: args.root || '', parent: args.parent || '' });
      if (dry) return dry;
      const isAutoWrite = Boolean(ctx?.autonomySelf && !ctx?.isOwner) && args.force !== true;
      if (isAutoWrite) {
        const { day: qDay, today } = getQuotaToday();
        if (bvid && (today.commentedBvids.includes(bvid) || listToday(paths, { day: qDay }).some((x) => x.bvid === bvid && x.commented === true))) {
          return { ok: true, skipped: true, duplicate: true, bvid, note: '今天已经评论过这个视频，自动跳过不重复评论' };
        }
        const maxAutoComments = cfg.bili?.autonomyDailyComments === undefined ? 5 : Math.max(0, Number(cfg.bili.autonomyDailyComments) || 0);
        if (maxAutoComments > 0 && (today.autoComments || 0) >= maxAutoComments) {
          throw new Error('今日自主 B站评论已达上限（' + (today.autoComments || 0) + '/' + maxAutoComments + ' 条）');
        }
      }
      const form = { type: '1', oid: String(oid), message: msg };
      if (args.root) form.root = String(args.root);
      if (args.parent) form.parent = String(args.parent);
      const res = await biliPostForm('https://api.bilibili.com/x/v2/reply/add', form, { cookieHeader: cookie, csrf: creds?.bili_jct });
      bumpQuota('comments', { autoField: isAutoWrite ? 'autoComments' : '', bvid });
      if (bvid) patchItem(paths, bvid, { commented: true, commentedAt: Date.now(), commentText: msg.slice(0, 200) });
      return { ok: true, oid, rpid: res?.rpid_str || res?.rpid || '' };
    }

    if (act === 'comment_del') {
      const oid = String(args.oid ?? '').trim();
      const rpid = String(args.rpid ?? '').trim();
      if (!/^\d+$/.test(oid) || !/^\d+$/.test(rpid)) throw new Error('comment_del 需要合法的 oid 与 rpid（纯数字）');
      const dry = requireDryOrGo(args, { oid, rpid });
      if (dry) return dry;
      await biliPostForm('https://api.bilibili.com/x/v2/reply/del', { type: '1', oid, rpid }, { cookieHeader: cookie, csrf: creds?.bili_jct });
      return { ok: true, deleted: rpid };
    }

    if (act === 'dynamic_list') {
      if (creds?.mid && cookie) {
        try {
          const live = await biliGet(`https://api.bilibili.com/x/polymer/web-dynamic/v1/feed/space?host_mid=${creds.mid}`, { cookieHeader: cookie });
          const items = (live?.items || []).slice(0, 15).map((it) => ({
            id: it.id_str || '',
            type: it.type || '',
            text: String(it.modules?.module_dynamic?.desc?.text || it.modules?.module_dynamic?.major?.archive?.title || '').slice(0, 200),
            pubTime: it.modules?.module_author?.pub_time || '',
          }));
          if (items.length) return { source: 'live', items };
        } catch {}
      }
      const dyn = readJson(stateFiles.dynamics, { items: [] });
      return { source: 'local', items: (dyn.items || []).slice(0, 20) };
    }

    if (act === 'dynamic_post' || act === 'daily_dynamic' || act === 'share_dynamic') {
      if (cfg.capabilities?.dynamics === false) throw new Error('B站发动态能力已被控制台关闭');
      const text = String(args.text || '').trim();
      if (!text) throw new Error('动态正文不能为空');
      checkOut(text, cfg, 'B站动态');
      const dry = requireDryOrGo(args, { kind: args.kind || act, text, bvid: args.bvid || '' });
      if (dry) return dry;
      const isAutoWrite = Boolean(ctx?.autonomySelf && !ctx?.isOwner) && args.force !== true;
      if (isAutoWrite) {
        const { today } = getQuotaToday();
        const maxAutoDynamics = cfg.bili?.autonomyDailyDynamics === undefined ? 2 : Math.max(0, Number(cfg.bili.autonomyDailyDynamics) || 0);
        if (maxAutoDynamics > 0 && (today.autoDynamics || 0) >= maxAutoDynamics) {
          throw new Error('今日自主 B站动态已达上限（' + (today.autoDynamics || 0) + '/' + maxAutoDynamics + ' 条）');
        }
      }
      if (!cookie || !creds?.bili_jct) throw new Error('发动态需要登录 B站凭据');
      // 统一走 biliPostForm：JSON 体、csrf 放 query，并复用风控重试与可读错误。
      const res = await biliPostForm('https://api.bilibili.com/x/dynamic/feed/create/dyn', {}, {
        cookieHeader: cookie,
        csrf: creds.bili_jct,
        jsonBody: {
          dyn_req: {
            content: { contents: [{ raw_text: text, type: 1, biz_id: '' }] },
            scene: 1,
            meta: { app_meta: { from: 'create.dynamic.web', mobi_app: 'web' } },
          },
        },
      });
      const dynId = res?.dyn_id_str || res?.dyn_id || '';
      const dyn = readJson(stateFiles.dynamics, { items: [] });
      dyn.items.unshift({ id: dynId, kind: args.kind || act, bvid: args.bvid || '', text, at: Date.now() });
      atomicWriteJson(stateFiles.dynamics, { items: dyn.items.slice(0, 100) });
      bumpQuota('dynamics', { autoField: isAutoWrite ? 'autoDynamics' : '' });
      return { ok: true, dynId, text };
    }

    if (act === 'share_to_qq') {
      checkPermission(ctx, 'owner', { allowAutonomySelf: true });
      if (cfg.capabilities?.shareToFriends === false) throw new Error('分享到 QQ 已被控制台关闭');
      const bvid = extractBvid(args.bvid || '');
      if (!bvid) throw new Error('share_to_qq 需要有效的 bvid');
      const targetKey = String(args.key || (cfg.ownerQQ ? `private:${cfg.ownerQQ}` : '')).trim();
      if (!targetKey) throw new Error('未指定接收方 key 且未配置 ownerQQ');
      if (!ctx.isOwner && !ctx.autonomySelf && targetKey !== `private:${cfg.ownerQQ}`) {
        throw new Error('非主人会话不允许向任意第三方群或好友主动分享视频');
      }
      const note = String(args.note || '').trim();
      const url = `https://www.bilibili.com/video/${bvid}`;
      const messageText = [note, `视频链接：${url}`].filter(Boolean).join('\n');
      const dry = requireDryOrGo(args, { targetKey, bvid, messageText });
      if (dry) return dry;
      if (!qqToolExec) throw new Error('QQ 工具未就绪');
      const st = args.socialToken || socialStore?.get?.(targetKey)?.agentToken || '';
      // 卡片默认走 SnowLuma `get_mini_app_ark` 生成的小程序卡（Vela 同款，实测能显示）：
      // 自己拼 structmsg 会被 QQ 判「发送者版本过低」；card:false 可强制只发文本。
      if (args.card !== false) {
        try {
          const view = await fetchViewFn(bvid, { cookieHeader: cookie });
          const pic = view.pic ? (String(view.pic).startsWith('http') ? String(view.pic) : 'https:' + String(view.pic)) : '';
          const content = [note, view.owner?.name ? 'UP：' + view.owner.name : ''].filter(Boolean).join(' · ').slice(0, 120);
          await qqToolExec({
            action: 'share_card',
            key: targetKey,
            token: st,
            share: {
              title: view.title || `B站视频 ${bvid}`,
              url,
              content,
              image: pic,
              // Vela 同款：让 SnowLuma 生成小程序卡片；自己拼 structmsg 会被 QQ 判「发送者版本过低」
              miniApp: { type: 'bili', title: view.title || `B站视频 ${bvid}`, desc: content, picUrl: pic, jumpUrl: url },
              linkText: note ? note + '\n视频链接：' + url : '视频链接：' + url,
            },
          }, ctx);
          bumpQuota('shares');
          return { ok: true, sharedTo: targetKey, bvid, url, card: true, mode: 'miniApp', note: '小程序卡片已发出（点开若提示「小程序已下架」是 B站 侧限制）' };
        } catch (err) {
          // 卡片失败 → 继续走文本，下面会重试；把原因带回去方便排查
          args.__cardError = err?.message ? String(err.message).slice(0, 200) : String(err).slice(0, 200);
        }
      }
      await qqToolExec({ action: 'send', key: targetKey, token: st, messages: [messageText] }, ctx);
      bumpQuota('shares');
      return { ok: true, sharedTo: targetKey, bvid, url, card: false, ...(args.__cardError ? { cardError: args.__cardError } : {}) };
    }

    if (act === 'triple') {
      const bvid = extractBvid(args.bvid || '');
      const day = localDayKey();
      const tri = readJson(stateFiles.triple, { days: {} });
      if (cfg.bili?.triple?.dailyCap === true && tri.days?.[day]?.done && !args.force) {
        return { ok: false, reason: '今天已经完成过每日三连', record: tri.days[day] };
      }
      if (!bvid) return { ok: true, status: tri.days?.[day] || null };
      const dry = requireDryOrGo(args, { day, bvid, coin: 1 });
      if (dry) return dry;
      const isAutoWrite = Boolean(ctx?.autonomySelf && !ctx?.isOwner) && args.force !== true;
      if (isAutoWrite) {
        const doneToday = Array.isArray(tri.days?.[day]?.items) && tri.days[day].items.some((x) => x.bvid === bvid);
        const seenLiked = listToday(paths, { day }).some((x) => x.bvid === bvid && x.liked === true);
        if (doneToday || seenLiked) {
          return { ok: true, skipped: true, duplicate: true, bvid, note: '今天已经给这个视频三连过了，自动跳过' };
        }
      }
      await biliPostForm('https://api.bilibili.com/x/web-interface/archive/like/triple', { bvid }, { cookieHeader: cookie, csrf: creds?.bili_jct });
      const prevItems = Array.isArray(tri.days?.[day]?.items) ? tri.days[day].items : [];
      const item = { bvid, like: true, coin: 1, fav: true, at: Date.now() };
      tri.days[day] = { bvid, like: true, coin: 1, fav: true, done: true, at: item.at, items: [item, ...prevItems.filter((x) => x.bvid !== bvid)].slice(0, 50) };
      atomicWriteJson(stateFiles.triple, tri);
      patchItem(paths, bvid, { liked: true, likedAt: Date.now() });
      return { ok: true, day, bvid, done: true };
    }

    if (act === 'fav') {
      const bvid = extractBvid(args.bvid || '');
      if (!bvid) throw new Error('fav 需要提供有效 bvid');
      const dry = requireDryOrGo(args, { bvid, reason: args.reason || '' });
      if (dry) return dry;
      if (!cookie || !creds?.bili_jct || !creds?.mid) throw new Error('收藏视频需要先登录 B站凭据');
      const view = await fetchBiliView(bvid, { cookieHeader: cookie });
      const folders = await biliGet(`https://api.bilibili.com/x/v3/fav/folder/created/list-all?up_mid=${creds.mid}`, { cookieHeader: cookie });
      const folder = (folders?.list || [])[0];
      if (!folder?.id) throw new Error('未找到可用收藏夹');
      await biliPostForm('https://api.bilibili.com/x/v3/fav/resource/deal', {
        rid: String(view.aid),
        type: '2',
        add_media_ids: String(folder.id),
      }, { cookieHeader: cookie, csrf: creds.bili_jct });
      return { ok: true, aid: view.aid, bvid, title: view.title, folderId: folder.id, folderTitle: folder.title };
    }

    if (act === 'dm') {
      checkPermission(ctx, 'owner', { allowAutonomySelf: true });
      const receiverMid = String(args.receiverMid || args.mid || '').replace(/\D/g, '');
      const text = String(args.text || args.message || '').trim();
      if (!receiverMid || !text) throw new Error('dm 需要 receiverMid 和 text');
      checkOut(text, cfg, 'B站私信');
      const dry = requireDryOrGo(args, { receiverMid, text });
      if (dry) return dry;
      if (!cookie || !creds?.bili_jct || !creds?.mid) throw new Error('发 B站私信需要先登录凭据');
      await biliPostForm('https://api.vc.bilibili.com/web_im/v1/web_im/send_msg', {
        'msg[sender_uid]': String(creds.mid),
        'msg[receiver_id]': receiverMid,
        'msg[receiver_type]': '1',
        'msg[msg_type]': '1',
        'msg[dev_id]': crypto.randomUUID(),
        'msg[timestamp]': String(Math.floor(Date.now() / 1000)),
        'msg[content]': JSON.stringify({ content: text }),
      }, { cookieHeader: cookie, csrf: creds.bili_jct });
      bumpQuota('dm');
      return { ok: true, receiverMid, text };
    }

    if (act === 'danmaku') {
      const roomId = String(args.roomId || args.oid || '').replace(/\D/g, '');
      const msg = String(args.text || args.message || '').trim();
      if (!roomId || !msg) throw new Error('danmaku 需要 roomId 和 text');
      checkOut(msg, cfg, 'B站直播弹幕');
      const dry = requireDryOrGo(args, { roomId, msg });
      if (dry) return dry;
      if (!cookie || !creds?.bili_jct) throw new Error('发直播弹幕需要先登录 B站凭据');
      await biliPostForm('https://api.live.bilibili.com/msg/send', {
        roomid: roomId,
        msg,
        rnd: String(Math.floor(Date.now() / 1000)),
        fontsize: '25',
        color: '16777215',
        mode: '1',
      }, { cookieHeader: cookie, csrf: creds.bili_jct });
      bumpQuota('danmaku');
      return { ok: true, roomId, msg };
    }

    if (act === 'diary') {
      const d = readJson(stateFiles.diary, { items: [] });
      if (args.text) {
        d.items.unshift({ text: String(args.text).slice(0, 600), kind: args.kind || 'note', at: Date.now(), day: localDayKey() });
        atomicWriteJson(stateFiles.diary, { items: d.items.slice(0, 120) });
        return { ok: true, item: d.items[0] };
      }
      return { items: (d.items || []).slice(0, 15) };
    }

    if (act === 'report') {
      const r = readJson(stateFiles.reports, { items: [] });
      if (args.text) {
        checkOut(args.text, cfg, 'B站日报');
        r.items.unshift({ day: localDayKey(), text: String(args.text).slice(0, 2000), at: Date.now() });
        atomicWriteJson(stateFiles.reports, { items: r.items.slice(0, 60) });
        return { ok: true, report: r.items[0] };
      }
      return { items: (r.items || []).slice(0, 10) };
    }

    if (act === 'fish_guard') {
      return { enabled: cfg.capabilities?.fishGuard !== false, note: '评论区同质账号密聚保护已启用' };
    }

    throw new Error(`未知 bili 动作：${act}（可用 tool_help(topic="bili") 查看）`);
  };
}
