import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { atomicWriteJson } from '../../core/config.js';
import { assertOutboundSafe, assertPathInside } from '../../core/security/guards.js';
import { safeFetchBuffer } from '../../core/security/safe-fetch.js';
import { localDayKey } from '../../core/brain/usage-ledger.js';

function cleanQzoneText(text) {
  return String(text ?? '')
    .replace(/\[em\][^\[\]]*\[\/em\]/gi, '[表情]')
    .replace(/\s*\n+\s*/g, ' / ')
    .trim();
}

function detectMime(buf) {
  if (!buf || buf.length < 12) return 'image/jpeg';
  if (buf[0] === 0x89 && buf[1] === 0x50) return 'image/png';
  if (buf[0] === 0x47 && buf[1] === 0x49) return 'image/gif';
  if (buf[0] === 0x52 && buf[1] === 0x49) return 'image/webp';
  return 'image/jpeg';
}

export function parseQzoneCardRef({ url = '', tid = '', uin = '' } = {}) {
  let resolvedTid = /^[0-9a-fA-F]{24}$/.test(String(tid || '').trim()) ? String(tid).trim() : '';
  let resolvedUin = /^\d{5,15}$/.test(String(uin || '').trim()) ? String(uin).trim() : '';
  let raw = String(url || tid || '').trim();
  if (!raw) return { tid: resolvedTid, uin: resolvedUin };

  for (let i = 0; i < 3; i += 1) {
    try {
      const dec = decodeURIComponent(raw);
      if (dec === raw) break;
      raw = dec;
    } catch {
      break;
    }
  }

  if (!resolvedTid) {
    const tidM = /(?:tid=|feed_?id=|mood\/|说说\s*)([0-9a-fA-F]{24})/i.exec(raw) || /\b([0-9a-fA-F]{24})\b/.exec(raw);
    if (tidM) resolvedTid = tidM[1];
  }
  if (!resolvedUin) {
    const uinM = /(?:uin=|hostuin=|user\.qzone\.qq\.com\/|作者\s*QQ\s*)(\d{5,15})/i.exec(raw);
    if (uinM) resolvedUin = uinM[1];
  }
  return { tid: resolvedTid, uin: resolvedUin };
}

export function createQzoneTool({ paths, getConfig, onebot, memoryService, approvalsStore = null, inboxStore = null, notifyOwner = null }) {
  const postsFile = path.join(paths.stateDir, 'qzone-posts.json');

  function readPosts() {
    if (!fs.existsSync(postsFile)) return { items: [] };
    try { return JSON.parse(fs.readFileSync(postsFile, 'utf8')); } catch { return { items: [] }; }
  }

  function protectedIds(cfg) {
    return cfg.ownerQQ ? [String(cfg.ownerQQ)] : [];
  }

  async function fetchVisionImages(urls = [], labelPrefix = '空间图', maxImages = 4) {
    const out = [];
    for (const u of (Array.isArray(urls) ? urls : []).slice(0, maxImages)) {
      const s = typeof u === 'string' ? u : (u?.url?.url || u?.url || u?.default_url?.url || '');
      if (!/^https?:\/\//i.test(s)) continue;
      try {
        const dl = await safeFetchBuffer(s, 4 * 1024 * 1024, { timeoutMs: 12000 });
        out.push({ mime: detectMime(dl.buffer), base64: dl.buffer.toString('base64'), label: labelPrefix });
      } catch {}
    }
    return out;
  }

  return async function executeQzone(args = {}, ctx = {}) {
    const cfg = getConfig();
    if (cfg.qzone?.enabled === false) throw new Error('QQ 空间通道已被控制台关闭');
    const act = String(args.action || '').trim().toLowerCase();
    if (['post', 'delete', 'react'].includes(act) && ctx && ctx.isOwner === false) {
      if (approvalsStore && approvalsStore.isEnabled()) {
        if (args.go !== true) {
          return {
            ok: true,
            dryRun: true,
            needsApproval: true,
            note: '非主人会话演练通过；若确定需要执行，请传 go: true 将请求提交给主人审批。',
          };
        }
        const rec = approvalsStore.submit({
          tool: 'qzone',
          action: act,
          args,
          fromKey: ctx.conversationKey || ctx.sessionKey || '',
          fromPeer: ctx.peerId || '',
          summary: `QQ 空间 ${act}${args.text ? `：${String(args.text).slice(0, 60)}` : ''}`,
        });
        inboxStore?.ingest?.({
          source: 'qzone',
          channelKey: 'qzone:approval',
          kind: 'approval',
          dedupKey: `approval:${rec.id}`,
          senderId: String(ctx.peerId || ''),
          senderName: String(ctx.conversationKey || '非主人会话'),
          summary: `[待审批 #${rec.id}] ${rec.summary}`,
          detail: JSON.stringify(rec.args).slice(0, 500),
          ref: { approvalId: rec.id, tool: 'qzone', action: act },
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
      throw new Error('仅在主人明确指令时允许执行 QQ 空间写操作');
    }

    if (act === 'profile') {
      if (!cfg.snowluma?.enabled) return { simulated: true, name: cfg.selfName || 'Cetus', ownerQQ: cfg.ownerQQ || '' };
      const data = await onebot.call('get_qzone_profile', {});
      return { source: 'snowluma', profile: data };
    }

    if (act === 'list') {
      const num = Math.max(1, Math.min(30, Number(args.num || args.limit) || 10));
      const scope = String(args.scope || 'mine').toLowerCase();
      if (!cfg.snowluma?.enabled) {
        return { source: 'local', items: (readPosts().items || []).slice(0, num) };
      }
      if (scope === 'friends') {
        const data = await onebot.call('get_qzone_feeds', { page_num: 1, count: num });
        const list = (data?.feeds ?? []).filter((it) => it && it.tid).map((it) => ({
          tid: it.tid,
          uin: it.uin,
          nickname: it.nickname || '',
          time: it.time,
          content: cleanQzoneText(it.content).slice(0, 200),
          likeCount: it.like_count ?? 0,
          commentCount: it.comment_count ?? it.comment_num ?? 0,
          imageCount: Array.isArray(it.images) ? it.images.length : 0,
        }));
        return { source: 'snowluma', scope: 'friends', count: list.length, items: list };
      }
      let targetUin = Number(args.uin || 0) || 0;
      if (!targetUin && scope === 'owner') {
        targetUin = Number(cfg.ownerQQ || 0) || 0;
        if (!targetUin) throw new Error('未配置 ownerQQ，无法读取主人空间');
      }
      const body = { pos: 0, num };
      if (targetUin) body.target_uin = targetUin;
      let data;
      try {
        data = await onebot.call('get_qzone_msg_list', body);
      } catch (err) {
        const msg = String(err?.message || '');
        if (/["']msglist["']\s*:\s*null\b/.test(msg)) {
          data = { msglist: [], total: 0 };
        } else {
          throw err;
        }
      }
      const list = (data?.msglist ?? []).filter((it) => it && it.tid).map((it) => ({
        tid: it.tid,
        time: it.time,
        content: cleanQzoneText(it.content).slice(0, 200),
        likeCount: it.like_count ?? 0,
        commentCount: it.comment_num ?? 0,
        isPrivate: Boolean(it.is_private),
        imageCount: Array.isArray(it.images) ? it.images.length : 0,
      }));
      return { source: 'snowluma', scope, targetUin: targetUin || undefined, total: data?.total ?? list.length, items: list };
    }

    if (act === 'feeds' || act === 'public_feeds') {
      const count = Math.max(1, Math.min(20, Number(args.num || args.limit) || 10));
      if (!cfg.snowluma?.enabled) {
        return { source: 'local', items: (readPosts().items || []).slice(0, count) };
      }
      if (act === 'public_feeds') {
        const data = await onebot.call('get_qzone_public_feeds', {});
        const rawFeeds = Array.isArray(data?.feeds) ? data.feeds : (Array.isArray(data) ? data : []);
        const list = rawFeeds.filter((f) => f?.cell_summary || f?.tid).slice(0, count).map((f) => ({
          id: f?.cell_common?.feed_id || f?.tid || '',
          nick: f?.cell_user_info?.user?.nick || f?.nickname || '',
          uin: f?.cell_user_info?.user?.uin || f?.uin || '',
          text: Array.isArray(f?.cell_summary?.summary)
            ? f.cell_summary.summary.map((s) => s?.content || '').join(' ').slice(0, 200)
            : cleanQzoneText(f?.content || '').slice(0, 200),
          likes: f?.cell_like?.num ?? 0,
          comments: f?.cell_comment?.num ?? 0,
        }));
        return { source: 'snowluma', count: list.length, items: list };
      }
      const data = await onebot.call('get_qzone_feeds', { page_num: 1, count });
      const list = (data?.feeds ?? []).filter((it) => it && it.tid).map((it) => ({
        tid: it.tid,
        uin: it.uin,
        nickname: it.nickname || '',
        time: it.time,
        content: cleanQzoneText(it.content).slice(0, 200),
        likeCount: it.like_count ?? 0,
        commentCount: it.comment_count ?? it.comment_num ?? 0,
        imageCount: Array.isArray(it.images) ? it.images.length : 0,
      }));
      return { source: 'snowluma', count: list.length, items: list };
    }

    if (act === 'detail' || act === 'card') {
      const parsedRef = parseQzoneCardRef({ url: args.url, tid: args.tid || args.id, uin: args.uin });
      const tid = parsedRef.tid;
      const targetUin = parsedRef.uin || String(args.uin || '').trim();
      const wantImages = act === 'card' ? args.withImages !== false : args.withImages === true;
      if (!tid) throw new Error(`${act} 需要提供有效说说 tid 或包含说说 id 的空间卡片 url`);
      if (!cfg.snowluma?.enabled) {
        const found = (readPosts().items || []).find((x) => x.id === tid || x.tid === tid);
        return found ? { source: 'local', tid, item: found } : { source: 'local', tid, item: null };
      }
      let feedDetail = null;
      try {
        const d = await onebot.call('get_qzone_feed_detail', { tid });
        if (d?.feed) feedDetail = d.feed;
      } catch {}
      if (feedDetail) {
        const urls = (feedDetail?.cell_media?.media_items || []).map((m) => m?.image?.default_url?.url || m?.image?.photo_url?.[0]?.url).filter(Boolean);
        const visionImages = wantImages ? await fetchVisionImages(urls, `空间动态(${tid.slice(0, 8)})`, 4) : [];
        return {
          source: 'snowluma',
          tid,
          nick: feedDetail?.cell_user_info?.user?.nick || '',
          uin: feedDetail?.cell_user_info?.user?.uin || targetUin || '',
          content: (feedDetail?.cell_summary?.summary || []).map((s) => s?.content || '').join(' '),
          comments: (feedDetail?.cell_comment?.comments || []).slice(0, 15).map((c) => ({
            id: c.id,
            nick: c.user?.nick || '',
            uin: c.user?.uin || '',
            text: cleanQzoneText(c.content),
          })),
          imageCount: urls.length,
          ...(visionImages.length ? { __visionImages: visionImages } : {}),
        };
      }
      const msgBody = { tid, pos: 0, num: Number(args.num) || 20 };
      if (targetUin) msgBody.target_uin = Number(targetUin);
      const data = await onebot.call('get_qzone_msg_detail', msgBody);
      const visionImages = wantImages ? await fetchVisionImages(data?.images || [], `空间说说(${tid.slice(0, 8)})`, 4) : [];
      return {
        source: 'snowluma',
        tid,
        uin: targetUin || undefined,
        content: cleanQzoneText(data?.content || ''),
        commentCount: data?.comment_num ?? 0,
        comments: (data?.comments || []).slice(0, 15).map((c) => ({
          id: c.id,
          nick: c.user?.nick || '',
          uin: c.user?.uin || '',
          text: cleanQzoneText(c.content),
        })),
        ...(visionImages.length ? { __visionImages: visionImages } : {}),
      };
    }

    if (act === 'post') {
      const text = String(args.text || '').trim();
      if (!text) throw new Error('说说正文不能为空');
      assertOutboundSafe(text, { protectedIds: protectedIds(cfg), surface: 'QQ 空间说说' });
      const right = [1, 4, 16, 64, 128].includes(Number(args.right)) ? Number(args.right) : 4;
      const targets = Array.isArray(args.targets)
        ? args.targets.map((x) => Number(x)).filter(Boolean)
        : String(args.targets || '').split(',').map((s) => Number(s.trim())).filter(Boolean);
      if ((right === 16 || right === 128) && !targets.length) {
        throw new Error(`权限 right=${right} 必须指定 targets QQ 号数组`);
      }
      let safeImage = '';
      if (args.image) {
        safeImage = assertPathInside(args.image, [paths.mediaDir, paths.filesDir]);
      }

      const day = localDayKey();
      const store = readPosts();
      const todayCount = (store.items || []).filter((x) => x.day === day).length;
      const rawLimit = cfg.qzone?.dailyLimit;
      const limit = (rawLimit === 0 || rawLimit === null || rawLimit === false)
        ? 0
        : (Number.isFinite(Number(rawLimit)) ? Math.max(0, Number(rawLimit)) : 0);
      if (limit > 0 && todayCount >= limit && args.force !== true) {
        throw new Error(`今日说说已达上限（${todayCount}/${limit} 条）`);
      }

      if (args.go !== true) {
        return { ok: true, dryRun: true, preview: { text, right, image: safeImage, todayCount, limit, unlimited: limit === 0 }, note: '演练通过，传 go: true 真实发布' };
      }

      let remoteData = null;
      if (cfg.snowluma?.enabled) {
        const body = {
          content: text,
          ugc_right: right,
          ...(targets.length ? { target_uins: targets } : {}),
          ...(safeImage ? { images: [pathToFileURL(safeImage).href] } : {}),
        };
        remoteData = await onebot.call('send_qzone_msg', body);
      }

      const rec = {
        id: remoteData?.tid || ('qz-' + Date.now().toString(36)),
        tid: remoteData?.tid || '',
        day,
        text,
        right,
        image: safeImage,
        at: Date.now(),
        sentViaSnowLuma: Boolean(cfg.snowluma?.enabled),
      };
      store.items = [rec, ...(store.items || [])].slice(0, 100);
      atomicWriteJson(postsFile, store);
      memoryService?.insertZoneNote({ zone: 'qzone', day: rec.day, text: `发了一条 QQ 空间说说：${text.slice(0, 120)}` });
      return { ok: true, post: rec };
    }

    if (act === 'delete') {
      const tid = String(args.tid || args.id || '').trim();
      if (!tid) throw new Error('delete 需要提供 tid');
      if (args.go !== true) return { ok: true, dryRun: true, tid };
      if (cfg.snowluma?.enabled) {
        await onebot.call('delete_qzone_msg', { tid });
      }
      const store = readPosts();
      store.items = (store.items || []).filter((x) => x.id !== tid && x.tid !== tid);
      atomicWriteJson(postsFile, store);
      return { ok: true, deleted: tid };
    }

    if (act === 'react') {
      if (cfg.capabilities?.qzoneReact === false) throw new Error('空间自动点赞/评论已被控制台关闭');
      const tid = String(args.tid || '').trim();
      if (!tid) throw new Error('react 需要提供 tid');
      const rtype = String(args.type || 'like').toLowerCase();
      if (rtype === 'comment') {
        const text = String(args.text || '').trim();
        if (!text) throw new Error('空间评论正文不能为空');
        assertOutboundSafe(text, { protectedIds: protectedIds(cfg), surface: 'QQ 空间评论' });
        if (args.go !== true) return { ok: true, dryRun: true, tid, type: 'comment', text };
        let data = null;
        if (cfg.snowluma?.enabled) {
          const body = { tid, content: text };
          if (args.uin) body.target_uin = Number(args.uin);
          if (args.cid && args.cuin) {
            body.comment_id = String(args.cid);
            body.comment_uin = Number(args.cuin);
          }
          data = await onebot.call('comment_qzone', body);
        }
        return { ok: true, tid, type: 'comment', commentId: data?.comment_id || '' };
      }

      if (rtype === 'like' || rtype === 'unlike') {
        if (args.go !== true) return { ok: true, dryRun: true, tid, type: rtype };
        if (cfg.snowluma?.enabled) {
          const body = { tid };
          if (args.uin) body.target_uin = Number(args.uin);
          if (args.time) body.abstime = Number(args.time);
          await onebot.call(rtype === 'like' ? 'like_qzone' : 'unlike_qzone', body);
        }
        return { ok: true, tid, type: rtype, done: true };
      }

      throw new Error(`未知 react type：${rtype}（支持 like / unlike / comment）`);
    }

    throw new Error(`未知 qzone 动作：${act}`);
  };
}
