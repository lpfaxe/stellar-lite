import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteJson } from '../../core/config.js';
import { assertOutboundSafe, checkPermission } from '../../core/security/guards.js';
import { safeFetch, safeFetchBuffer } from '../../core/security/safe-fetch.js';
import { localDayKey } from '../../core/brain/usage-ledger.js';
import { FOCUS_TOPICS, parseSearchItem, selectFocusPicks } from './focus-core.mjs';
import { biliGet, biliPostForm, extractBvid, fetchBiliView, getWbiKeys, readBiliCredentials, signWbiParams } from './api.js';
import { buildSubtitleOutline, fetchAndCacheSubtitles, searchSubtitleBody } from './subtitles.js';
import { buildBiliVideoIndex, queryBiliVideoIndex } from './video-index.js';
import { listToday, localDay, patchItem, saveCover, upsertItem } from './watch-pool.mjs';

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

export function createBiliTool({ paths, getConfig, qqToolExec, memoryService, socialStore, approvalsStore = null, inboxStore = null, notifyOwner = null }) {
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
      const mixin = await getWbiKeys(cookie);
      const qs = signWbiParams({ search_type: 'video', keyword: q, order: args.order || 'totalrank', page: Number(args.page) || 1 }, mixin);
      const data = await biliGet(`https://api.bilibili.com/x/web-interface/wbi/search/type?${qs}`, { cookieHeader: cookie });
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
      const mixin = await getWbiKeys(cookie);
      const candidates = [];
      for (const topic of FOCUS_TOPICS) {
        for (const kw of topic.queries.slice(0, 2)) {
          try {
            const qs = signWbiParams({ search_type: 'video', keyword: kw, order: topic.order, page: 1 }, mixin);
            const res = await biliGet(`https://api.bilibili.com/x/web-interface/wbi/search/type?${qs}`, { cookieHeader: cookie });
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
      let bvid = extractBvid(args.bvid || args.url || '');
      if (!bvid && args.url && /b23\.tv/i.test(String(args.url))) {
        const hopped = await safeFetch(args.url, 4096);
        bvid = extractBvid(hopped.url || hopped.body);
      }
      if (!bvid) throw new Error('未找到有效的 BV 号');
      const view = await fetchBiliView(bvid, { cookieHeader: cookie });
      const aid = view.aid;
      const cid = view.cid;
      const replyData = await biliGet(`https://api.bilibili.com/x/v2/reply/main?type=1&oid=${aid}&mode=3&ps=15`, { cookieHeader: cookie }).catch(() => null);
      const topComments = (replyData?.replies || []).slice(0, 8).map((r) => ({
        rpid: r.rpid_str || String(r.rpid),
        user: r.member?.uname || '',
        uid: r.member?.mid || '',
        like: r.like || 0,
        text: String(r.content?.message || '').slice(0, 160),
      }));

      // 尝试拉取官方字幕摘要目录（无登录或无字幕时优雅降级，不报错阻断看视频）
      let subtitleOutline = [];
      let subtitleLan = '';
      try {
        const subRes = await fetchAndCacheSubtitles({ bvid, aid, cid, cookieHeader: cookie, biliDir: paths.biliDir });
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

      // 记录观看历史、今日图片池与见闻
      const wh = readJson(stateFiles.watchHistory, { items: [] });
      const day = localDayKey();
      wh.items = [{ bvid, aid, title: view.title, author: view.owner?.name || '', day, at: Date.now() }, ...(wh.items || []).filter((x) => x.bvid !== bvid)].slice(0, 300);
      atomicWriteJson(stateFiles.watchHistory, wh);

      // 今日「刷过的视频」池：标题 + 封面（当天留、跨天自动清），控制台「今天刷了什么」页与发图都从这里取。
      const picUrl = view.pic ? (String(view.pic).startsWith('http') ? String(view.pic) : 'https:' + String(view.pic)) : '';
      let coverFile = '';
      if (picUrl) {
        try {
          const dl = await safeFetchBuffer(picUrl, 2 * 1024 * 1024);
          coverFile = saveCover(paths, day, bvid, dl.buffer, dl.mime || 'image/jpeg');
        } catch {}
      }
      upsertItem(paths, {
        bvid,
        title: view.title,
        author: view.owner?.name || '',
        cover: picUrl,
        coverFile,
        url: `https://www.bilibili.com/video/${bvid}`,
        watchedAt: Date.now(),
      }, { day });

      memoryService?.insertZoneNote({
        zone: 'bili',
        day,
        text: `看了 B站视频 ${bvid}「${view.title}」（UP：${view.owner?.name || '未知'}）`,
        items: [{ bvid, title: view.title }],
      });

      return {
        bvid,
        aid,
        cid,
        title: view.title,
        author: view.owner?.name || '',
        mid: view.owner?.mid || '',
        duration: view.duration,
        pubdate: view.pubdate,
        stat: { view: view.stat?.view, like: view.stat?.like, coin: view.stat?.coin, fav: view.stat?.favorite },
        desc: String(view.desc || '').slice(0, 400),
        subtitleLan,
        subtitleOutline,
        subtitleHint: subtitleOutline.length
          ? `已缓存字幕（${subtitleLan}），追问文字调用 bili(action="find", bvid="${bvid}", query="...")；要看演示画面或多次追问可调用 bili(action="video_index", bvid="${bvid}")`
          : `该视频无官方字幕或未登录；若需查看画面拼图可调用 bili(action="video_index", bvid="${bvid}")`,
        topComments,
        url: `https://www.bilibili.com/video/${bvid}`,
        ...(visionImages.length ? { __visionImages: visionImages } : {}),
      };
    }

    if (act === 'subtitles' || act === 'find') {
      const bvid = extractBvid(args.bvid || args.url || '');
      if (!bvid) throw new Error(`${act} 需要有效 bvid`);
      const view = await fetchBiliView(bvid, { cookieHeader: cookie });
      const subRes = await fetchAndCacheSubtitles({ bvid, aid: view.aid, cid: view.cid, cookieHeader: cookie, biliDir: paths.biliDir });
      if (!subRes.body?.length) {
        return { bvid, found: false, note: '该视频没有官方/AI字幕（或需要登录 B站凭据后获取）' };
      }
      if (act === 'subtitles') {
        return {
          bvid,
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
        lan: subRes.lan,
        hits,
        outline: hits.length ? undefined : buildSubtitleOutline(subRes.body, 300),
      };
    }

    if (act === 'video_index') {
      const bvid = extractBvid(args.bvid || args.url || '');
      if (!bvid) throw new Error('video_index 需要有效 bvid');
      return await buildBiliVideoIndex({
        bvid,
        cookieHeader: cookie,
        biliDir: paths.biliDir,
        refresh: args.refresh === true || args.force === true,
      });
    }

    if (act === 'video_query') {
      const bvid = extractBvid(args.bvid || args.url || '');
      if (!bvid) throw new Error('video_query 需要有效 bvid');
      return queryBiliVideoIndex({
        bvid,
        biliDir: paths.biliDir,
        query: args.query || args.q || '',
        atSec: args.atSec,
        mode: args.mode || 'auto',
        limit: Number(args.limit) || 3,
      });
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
      const dry = requireDryOrGo(args, { oid: args.oid, rpid: args.rpid });
      if (dry) return dry;
      await biliPostForm('https://api.bilibili.com/x/v2/reply/del', { type: '1', oid: String(args.oid), rpid: String(args.rpid) }, { cookieHeader: cookie, csrf: creds?.bili_jct });
      return { ok: true, deleted: args.rpid };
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
      const body = {
        dyn_req: {
          content: { contents: [{ raw_text: text, type: 1, biz_id: '' }] },
          scene: 1,
          meta: { app_meta: { from: 'create.dynamic.web', mobi_app: 'web' } },
        },
      };
      const res = await fetch(`https://api.bilibili.com/x/dynamic/feed/create/dyn?csrf=${encodeURIComponent(creds.bili_jct)}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie, 'user-agent': 'Mozilla/5.0' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15000),
      });
      const json = await res.json();
      if (json.code !== 0) throw new Error(`发动态失败(${json.code}): ${json.message || '未知错误'}`);
      const dynId = json.data?.dyn_id_str || json.data?.dyn_id || '';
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
          const view = await fetchBiliView(bvid, { cookieHeader: cookie });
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
