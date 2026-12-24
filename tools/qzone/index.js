import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { atomicWriteJson } from '../../core/config.js';
import { assertOutboundSafe, assertPathInside } from '../../core/security/guards.js';
import { safeFetchBuffer } from '../../core/security/safe-fetch.js';
import { localDayKey } from '../../core/brain/usage-ledger.js';
import { listToday as listSeenToday, localDay as seenDay, patchItem as patchSeenItem, saveImage as saveSeenImage, upsertItem as upsertSeenItem } from './seen-pool.mjs';
import { extractQzoneVideos, watchQzoneVideo } from './video.js';

// QQ 虚拟设备不是真实好友空间，读取会返回 10023 无权限，直接跳过避免噪音。
const VIRTUAL_DEVICE_NAME_RE = /^(?:我的(?:手机|Pad|iPad|电脑|PC|Android|iPhone|手表|终端)|文件传输助手|QQ邮箱提醒|QQ安全中心|群助手)$/i;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_TOTAL_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_QZONE_IMAGES = 9;

// QQ 空间正文/评论在不同接口里可能是字符串、富文本段数组或 { content } 对象，统一拍平成纯文本。
export function richTextContent(content) {
  if (content == null) return '';
  if (Array.isArray(content)) {
    return content.map((seg) => {
      if (typeof seg === 'string') return seg;
      if (seg && typeof seg === 'object') {
        if (typeof seg.content === 'string') return seg.content;
        if (seg.content && typeof seg.content === 'object') return richTextContent(seg.content);
        return String(seg.text ?? seg.msg ?? '');
      }
      return '';
    }).join('');
  }
  if (typeof content === 'object') {
    if (typeof content.content === 'string') return content.content;
    return richTextContent(content.content ?? content.text ?? '');
  }
  return String(content);
}

function cleanQzoneText(text) {
  return richTextContent(text)
    .replace(/\[em\][^\[\]]*\[\/em\]/gi, '[表情]')
    .replace(/\s*\n+\s*/g, ' / ')
    .trim();
}

function detectMime(buf) {
  if (!buf || buf.length < 12) return 'image/jpeg';
  if (buf[0] === 0x89 && buf[1] === 0x50) return 'image/png';
  if (buf[0] === 0x47 && buf[1] === 0x49) return 'image/gif';
  if (buf[0] === 0x52 && buf[1] === 0x49) return 'image/webp';
  const brand = buf.toString('ascii', 4, 12);
  if (/^(?:ftyp)?(?:avif|avis|heic|heix|mif1|msf1)/.test(brand)) return 'image/avif';
  return 'image/jpeg';
}

function isVisionMime(mime) {
  return mime === 'image/jpeg' || mime === 'image/png' || mime === 'image/gif' || mime === 'image/webp';
}

// m.qpic.cn 默认给 AVIF（模型不接受），用本机 ffmpeg 转成 JPEG，顺便缩到 1600px 内。
// 必须异步：转码一次要几百毫秒，同步会卡住整个机器人进程（含 QQ 心跳与其它会话）。
const FFMPEG_CONCURRENCY = 2;
const FFMPEG_MAX_OUTPUT = 24 * 1024 * 1024;
let ffmpegActive = 0;
const ffmpegWaiters = [];

function acquireFfmpegSlot() {
  return new Promise((resolve) => {
    if (ffmpegActive < FFMPEG_CONCURRENCY) {
      ffmpegActive += 1;
      resolve();
    } else {
      ffmpegWaiters.push(resolve);
    }
  });
}

function releaseFfmpegSlot() {
  const next = ffmpegWaiters.shift();
  if (next) next();
  else ffmpegActive = Math.max(0, ffmpegActive - 1);
}

export async function convertToJpeg(buf, { bin = 'ffmpeg', prefixArgs = [], timeoutMs = 20000, maxBytes = FFMPEG_MAX_OUTPUT } = {}) {
  await acquireFfmpegSlot();
  return new Promise((resolve) => {
    let settled = false;
    let child = null;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      releaseFfmpegSlot();
      resolve(value);
    };
    const timer = setTimeout(() => {
      try { child?.kill('SIGKILL'); } catch {}
      finish(null);
    }, Math.max(1000, Number(timeoutMs) || 20000));
    const args = [
      ...(Array.isArray(prefixArgs) ? prefixArgs : []),
      '-hide_banner', '-loglevel', 'error',
      '-i', 'pipe:0',
      '-frames:v', '1',
      '-vf', "scale='min(1600,iw)':-2",
      '-f', 'image2pipe', '-vcodec', 'mjpeg',
      'pipe:1',
    ];
    try {
      child = spawn(bin, args, { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    } catch {
      finish(null);
      return;
    }
    const chunks = [];
    let size = 0;
    child.stdout.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > maxBytes) {
        try { child.kill('SIGKILL'); } catch {}
        finish(null);
        return;
      }
      chunks.push(chunk);
    });
    child.on('error', () => finish(null));
    child.on('close', (code) => finish(code === 0 && size > 128 ? Buffer.concat(chunks) : null));
    child.stdin.on('error', () => {});
    try { child.stdin.end(buf); } catch { finish(null); }
  });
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

function mediaUrlOf(item) {
  const image = item?.image || item?.video || null;
  const photo = image?.photo_url?.[0];
  return image?.default_url?.url
    || photo?.url?.url
    || (typeof photo?.url === 'string' ? photo.url : '')
    || photo?.photo_url
    || image?.url?.url
    || (typeof image?.url === 'string' ? image.url : '')
    || item?.url?.url
    || (typeof item?.url === 'string' ? item.url : '')
    || '';
}

function normalizeUrlList(list) {
  return (Array.isArray(list) ? list : []).map((entry) => {
    if (typeof entry === 'string') return entry;
    if (entry?.url?.url) return entry.url.url;
    if (typeof entry?.url === 'string') return entry.url;
    return mediaUrlOf(entry);
  }).filter((u) => /^https?:\/\//i.test(u));
}

export function mapReplyCell(reply = {}) {
  return {
    id: String(reply?.id ?? reply?.comment_id ?? ''),
    uin: String(reply?.user?.uin ?? reply?.uin ?? ''),
    nick: reply?.user?.nick || reply?.name || '',
    targetUin: String(reply?.target_user?.uin ?? reply?.target_uin ?? ''),
    targetNick: reply?.target_user?.nick || reply?.target_name || '',
    time: reply?.time ?? '',
    text: cleanQzoneText(reply?.content),
    images: normalizeUrlList(reply?.media_items),
  };
}

export function mapCommentCell(comment = {}) {
  const replies = (comment?.replys || []).map(mapReplyCell);
  return {
    id: String(comment?.id ?? comment?.comment_id ?? ''),
    uin: String(comment?.user?.uin ?? comment?.uin ?? ''),
    nick: comment?.user?.nick || comment?.name || '',
    time: comment?.time ?? '',
    text: cleanQzoneText(comment?.content ?? comment?.content_text ?? ''),
    likeCount: comment?.like?.num ?? comment?.like_count ?? 0,
    replyCount: Number(comment?.reply_num ?? replies.length) || replies.length,
    images: normalizeUrlList(comment?.media_items),
    ...(replies.length ? { replies } : {}),
  };
}

// 结构化动态 cell（home_feeds / feed_detail / public_feeds 通用）。
export function mapFeedCell(feed = {}, { includeComments = false, contentLimit = 0 } = {}) {
  const author = feed?.cell_user_info?.user || feed?.user || {};
  const summary = Array.isArray(feed?.cell_summary?.summary)
    ? feed.cell_summary.summary.map((s) => s?.content || '').join('')
    : (feed?.cell_summary?.summary?.content || feed?.content || '');
  const mediaItems = Array.isArray(feed?.cell_media?.media_items) ? feed.cell_media.media_items : [];
  const images = normalizeUrlList(mediaItems.filter((it) => !it?.video || it?.image));
  const videos = extractQzoneVideos(feed);
  const comments = Array.isArray(feed?.cell_comment?.comments) ? feed.cell_comment.comments.map(mapCommentCell) : [];
  let text = cleanQzoneText(summary);
  if (contentLimit > 0 && text.length > contentLimit) {
    text = text.slice(0, contentLimit) + '…';
  }
  return {
    tid: String(feed?.cell_common?.feed_id || feed?.tid || ''),
    uin: String(author.uin || feed?.uin || ''),
    nickname: author.nick || feed?.nickname || '',
    nick: author.nick || feed?.nickname || '',
    time: feed?.cell_common?.time ?? feed?.time ?? '',
    content: text,
    likeCount: feed?.cell_like?.num ?? feed?.like_count ?? (feed?.cell_like?.like_mans?.length || 0),
    liked: feed?.cell_like?.liked ?? null,
    commentCount: feed?.cell_comment?.num ?? comments.length,
    imageCount: images.length,
    images,
    hasVideo: videos.length > 0,
    videoCount: videos.length,
    ...(videos.length ? { videoDurationsSec: videos.map((v) => v.durationSec) } : {}),
    ...(includeComments ? { comments } : {}),
  };
}

function imageSourcesFromArgs(args, allowedRoots) {
  const raw = [];
  if (Array.isArray(args.images)) raw.push(...args.images);
  if (args.image) raw.push(args.image);
  const picked = raw.map((x) => String(x ?? '').trim()).filter(Boolean).slice(0, MAX_QZONE_IMAGES);
  let total = 0;
  return picked.map((item) => {
    const safe = assertPathInside(item, allowedRoots);
    const stat = fs.statSync(safe);
    if (!stat.isFile()) throw new Error('图片路径不是文件：' + safe);
    if (stat.size > MAX_IMAGE_BYTES) {
      throw new Error('图片过大（' + (stat.size / 1048576).toFixed(1) + 'MB），单张上限 8MB：' + safe);
    }
    total += stat.size;
    if (total > MAX_TOTAL_IMAGE_BYTES) throw new Error('图片总大小超过 20MB，请减少图片数量或压缩后再发');
    return { path: safe, size: stat.size };
  });
}

function toBase64Sources(images) {
  return images.map((img) => 'base64://' + fs.readFileSync(img.path).toString('base64'));
}

export function createQzoneTool({ paths, getConfig, onebot, memoryService, approvalsStore = null, inboxStore = null, notifyOwner = null, watchQzoneVideoFn = watchQzoneVideo }) {
  const postsFile = path.join(paths.stateDir, 'qzone-posts.json');
  const guardFile = paths.stateDir ? path.join(paths.stateDir, 'qzone-autonomy-guard.json') : '';

  function readPosts() {
    if (!fs.existsSync(postsFile)) return { items: [] };
    try { return JSON.parse(fs.readFileSync(postsFile, 'utf8')); } catch { return { items: [] }; }
  }

  function readGuard() {
    if (!guardFile || !fs.existsSync(guardFile)) return { days: {} };
    try {
      const parsed = JSON.parse(fs.readFileSync(guardFile, 'utf8'));
      return { days: parsed?.days && typeof parsed.days === 'object' ? parsed.days : {} };
    } catch { return { days: {} }; }
  }

  function guardToday(day = localDayKey()) {
    const data = readGuard();
    const raw = data.days[day] || {};
    return {
      day,
      data,
      today: {
        likes: Array.isArray(raw.likes) ? raw.likes : [],
        comments: Array.isArray(raw.comments) ? raw.comments : [],
        autoLikes: Number(raw.autoLikes) || 0,
        autoComments: Number(raw.autoComments) || 0,
        autoPosts: Number(raw.autoPosts) || 0,
      },
    };
  }

  function hasLikedToday(tid, day = localDayKey()) {
    const id = String(tid || '').trim();
    if (!id) return false;
    if (guardToday(day).today.likes.includes(id)) return true;
    try {
      return listSeenToday(paths, { day }).some((x) => String(x?.tid || '') === id && x.liked === true);
    } catch { return false; }
  }

  function hasCommentedToday(tid, day = localDayKey()) {
    const id = String(tid || '').trim();
    if (!id) return false;
    if (guardToday(day).today.comments.includes(id)) return true;
    try {
      return listSeenToday(paths, { day }).some((x) => String(x?.tid || '') === id && x.commented === true);
    } catch { return false; }
  }

  function recordGuard(kind, { tid = '', isAuto = false, day = localDayKey() } = {}) {
    if (!guardFile) return;
    const { data, today } = guardToday(day);
    const id = String(tid || '').trim();
    if (kind === 'like') {
      if (id && !today.likes.includes(id)) today.likes.push(id);
      if (isAuto) today.autoLikes += 1;
    } else if (kind === 'comment') {
      if (id && !today.comments.includes(id)) today.comments.push(id);
      if (isAuto) today.autoComments += 1;
    } else if (kind === 'post') {
      if (isAuto) today.autoPosts += 1;
    }
    const keys = Object.keys(data.days).sort();
    while (keys.length > 7) {
      const oldest = keys.shift();
      if (oldest && oldest !== day) delete data.days[oldest];
    }
    data.days[day] = today;
    try {
      fs.mkdirSync(path.dirname(guardFile), { recursive: true });
      atomicWriteJson(guardFile, data);
    } catch {}
  }

  function protectedIds(cfg) {
    return cfg.ownerQQ ? [String(cfg.ownerQQ)] : [];
  }

  async function fetchVisionImages(urls = [], labelPrefix = '空间图', maxImages = 4) {
    const out = [];
    const seen = new Set();
    for (const u of (Array.isArray(urls) ? urls : []).slice(0, maxImages)) {
      const s = typeof u === 'string' ? u : (u?.url?.url || u?.url || u?.default_url?.url || '');
      if (!/^https?:\/\//i.test(s) || seen.has(s)) continue;
      seen.add(s);
      try {
        const dl = await safeFetchBuffer(s, 6 * 1024 * 1024, { timeoutMs: 15000, allowNonImage: true });
        const mime = detectMime(dl.buffer);
        if (isVisionMime(mime)) {
          out.push({ mime, base64: dl.buffer.toString('base64'), label: labelPrefix });
        } else {
          const jpeg = await convertToJpeg(dl.buffer);
          if (jpeg) out.push({ mime: 'image/jpeg', base64: jpeg.toString('base64'), label: labelPrefix });
        }
      } catch {}
    }
    return out;
  }

  // 读取某个主页（自己/好友）的结构化动态；home_feeds 支持 cursor 翻页。
  async function readHomeFeeds({ targetUin = 0, num = 10, maxPages = 3 } = {}) {
    const items = [];
    let cursor = '';
    let hasMore = false;
    let nextCursor = '';
    let pages = 0;
    do {
      const body = {};
      if (targetUin) body.target_uin = Number(targetUin) || targetUin;
      if (cursor) body.cursor = cursor;
      const data = await onebot.call('get_qzone_home_feeds', body);
      const feeds = Array.isArray(data?.feeds) ? data.feeds : [];
      for (const feed of feeds) {
        const mapped = mapFeedCell(feed, { contentLimit: 500 });
        if (mapped.tid) items.push(mapped);
      }
      hasMore = Boolean(data?.has_more);
      nextCursor = String(data?.next_cursor || '');
      cursor = nextCursor;
      pages += 1;
    } while (hasMore && cursor && items.length < num && pages < maxPages);
    return { items: items.slice(0, num), hasMore, nextCursor };
  }

  // 聚合好友动态：旧的 get_qzone_feeds 只返回机器人自己且大量 tid 为空，改用逐好友主页。
  async function readFriendsFeeds({ num = 10 } = {}) {
    const raw = await onebot.call('get_friend_list', {});
    const list = Array.isArray(raw) ? raw : (raw?.friends || []);
    let selfUin = '';
    try {
      const login = await onebot.call('get_login_info', {});
      selfUin = String(login?.user_id || login?.uin || '');
    } catch {}
    const targets = [];
    const skippedDevices = [];
    for (const friend of list) {
      const uin = String(friend?.user_id ?? friend?.uin ?? '').trim();
      const name = String(friend?.remark || friend?.nickname || '').trim();
      if (!/^\d{4,15}$/.test(uin)) continue;
      if (selfUin && uin === selfUin) continue;
      if (VIRTUAL_DEVICE_NAME_RE.test(name)) {
        skippedDevices.push({ uin, name });
        continue;
      }
      targets.push({ uin, name });
    }
    const results = await Promise.allSettled(
      targets.slice(0, 8).map((t) => readHomeFeeds({ targetUin: t.uin, num: Math.min(10, Math.max(5, num)), maxPages: 1 })),
    );
    const items = [];
    const errors = [];
    results.forEach((result, index) => {
      if (result.status === 'fulfilled') {
        items.push(...result.value.items);
      } else {
        errors.push({
          uin: targets[index].uin,
          name: targets[index].name,
          message: String(result.reason?.message || result.reason || '读取好友动态失败').slice(0, 180),
        });
      }
    });
    items.sort((a, b) => Number(b.time || 0) - Number(a.time || 0));
    return { items: items.slice(0, num), errors, skippedDevices, scanned: targets.length };
  }

  async function resolveFeedOwnerUin(tid) {
    try {
      const detail = await onebot.call('get_qzone_feed_detail', { tid });
      const owner = detail?.feed?.cell_user_info?.user?.uin;
      if (owner) return String(owner);
    } catch {}
    return '';
  }

  function mapLegacyFeed(item) {
    const images = normalizeUrlList(item?.images || item?.photo || []);
    return {
      tid: String(item?.tid || ''),
      uin: String(item?.uin || ''),
      nickname: item?.nickname || '',
      nick: item?.nickname || '',
      time: item?.time ?? '',
      content: cleanQzoneText(item?.content || '').slice(0, 300),
      likeCount: item?.like_count ?? 0,
      commentCount: item?.comment_count ?? item?.comment_num ?? 0,
      imageCount: images.length,
      images,
    };
  }

  /** 读完好友动态后：1) 记一条当天滚动见闻；2) 把这一批说说连图存进「好友爱看」足迹池（控制台页面用）。 */
  async function recordSeenZone(args, out) {
    try {
      const actName = String(args?.action || '').toLowerCase();
      if (!['feeds', 'public_feeds', 'list'].includes(actName)) return;
      // 「好友爱看」只记真的在看好朋友：list scope=mine/owner 是她自己/主人的空间，跳过。
      if (actName === 'list' && !['friends', 'friend', 'person', 'other'].includes(String(args?.scope || 'mine').toLowerCase())) return;
      if (!out || out.simulated || !Array.isArray(out.items) || !out.items.length) return;
      if (!memoryService || typeof memoryService.upsertDailyZoneNote !== 'function') return;
      const heads = out.items
        .slice(0, 5)
        .map((x) => String(x?.content || x?.summary || x?.text || x?.title || '').replace(/\s+/g, ' ').trim().slice(0, 30))
        .filter(Boolean);
      if (!heads.length) return;
      const text = '翻了好友 QQ 空间动态 ' + out.items.length + ' 条：' + heads.join('；');
      memoryService.upsertDailyZoneNote({
        zone: 'qzone',
        day: localDayKey(),
        source: 'qzone-feed',
        text,
        items: out.items.slice(0, 8).map((x) => ({ tid: String(x?.tid || ''), uin: String(x?.uin || x?.user?.uin || '') })),
      });
    } catch {}
  }

  /** 把这一批说说存进今日足迹池：正文、作者、评论数、图片（每条最多 2 张，下载失败就只存 URL）。 */
  async function recordSeenPool(out) {
    const day = seenDay();
    const picked = (Array.isArray(out?.items) ? out.items : []).slice(0, 30);
    for (const it of picked) {
      try {
        const tid = String(it?.tid || '').trim();
        if (!tid) continue;
        const imageUrls = Array.isArray(it?.images) ? it.images.filter((u) => /^https?:\/\//i.test(String(u))) : [];
        const imageFiles = [];
        for (const [i, url] of imageUrls.slice(0, 2).entries()) {
          try {
            const dl = await safeFetchBuffer(url, 6 * 1024 * 1024, { timeoutMs: 12000, allowNonImage: true });
            const mime = detectMime(dl.buffer);
            imageFiles.push(saveSeenImage(paths, day, tid, i, dl.buffer, mime || 'image/jpeg'));
          } catch {}
        }
        upsertSeenItem(paths, {
          tid,
          uin: String(it?.uin || it?.user?.uin || ''),
          nick: String(it?.nickname || it?.nick || ''),
          content: String(it?.content || '').slice(0, 500),
          commentCount: Number(it?.commentCount) || 0,
          likeCount: Number(it?.likeCount) || 0,
          liked: it?.liked === true,
          imageUrls,
          images: imageFiles,
          time: Number(it?.time) || 0,
          at: Date.now(),
        }, { day });
      } catch {}
    }
  }

  async function runQzone(args = {}, ctx = {}) {
    const cfg = getConfig();
    if (cfg.qzone?.enabled === false) throw new Error('QQ 空间通道已被控制台关闭');
    const act = String(args.action || '').trim().toLowerCase();
    if (['post', 'delete', 'react'].includes(act) && ctx && ctx.isOwner === false && !ctx.autonomySelf) {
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
          summary: 'QQ 空间 ' + act + (args.text ? '：' + String(args.text).slice(0, 60) : ''),
        });
        inboxStore?.ingest?.({
          source: 'qzone',
          channelKey: 'qzone:approval',
          kind: 'approval',
          dedupKey: 'approval:' + rec.id,
          senderId: String(ctx.peerId || ''),
          senderName: String(ctx.conversationKey || '非主人会话'),
          summary: '[待审批 #' + rec.id + '] ' + rec.summary,
          detail: JSON.stringify(rec.args).slice(0, 500),
          ref: { approvalId: rec.id, tool: 'qzone', action: act },
          audience: 'owner',
          priority: 'urgent',
          status: 'pending',
        });
        if (typeof notifyOwner === 'function') {
          try { await notifyOwner('[待审批 ' + rec.id + '] 来自 ' + (rec.fromKey || '会话') + '：' + rec.summary + '\n回复「同意 ' + rec.id + '」或「拒绝 ' + rec.id + '」，也可在控制台审批。'); } catch {}
        }
        return {
          ok: true,
          pendingApproval: true,
          approvalId: rec.id,
          message: '已提交主人审批（' + rec.id + '），主人同意后将自动执行。',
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
        const merged = await readFriendsFeeds({ num });
        if (!merged.items.length) {
          // 好友主页全部读失败时退回旧好友流，至少保留可用信息。
          try {
            const data = await onebot.call('get_qzone_feeds', { page_num: 1, count: num });
            const legacy = (data?.feeds ?? []).filter((it) => it && it.tid).map(mapLegacyFeed);
            if (legacy.length) {
              return {
                source: 'snowluma', scope: 'friends', fallback: 'legacy-feeds',
                count: legacy.length, items: legacy,
                ...(merged.errors.length ? { errors: merged.errors } : {}),
              };
            }
          } catch {}
        }
        return {
          source: 'snowluma', scope: 'friends',
          count: merged.items.length,
          scannedFriends: merged.scanned,
          ...(merged.skippedDevices.length ? { skippedDevices: merged.skippedDevices } : {}),
          ...(merged.errors.length ? { errors: merged.errors } : {}),
          items: merged.items,
        };
      }
      if (scope === 'person' || scope === 'friend' || scope === 'other') {
        const targetUin = Number(args.uin || 0);
        if (!targetUin) throw new Error('list scope=' + scope + ' 需要提供好友 uin');
        const page = await readHomeFeeds({ targetUin, num, maxPages: 4 });
        return {
          source: 'snowluma', scope, targetUin: String(targetUin),
          count: page.items.length, items: page.items,
          ...(page.hasMore ? { hasMore: true, nextCursor: page.nextCursor } : {}),
        };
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
      const list = (data?.msglist ?? []).filter((it) => it && it.tid).map((it) => {
        const images = normalizeUrlList(it.images || it.photo || []);
        return {
          tid: it.tid,
          time: it.time,
          content: cleanQzoneText(it.content).slice(0, 300),
          likeCount: it.like_count ?? 0,
          commentCount: it.comment_num ?? 0,
          isPrivate: Boolean(it.is_private),
          imageCount: images.length,
          images,
        };
      });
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
        const list = rawFeeds.filter((f) => f?.cell_summary || f?.tid).slice(0, count).map((f) => mapFeedCell(f, { contentLimit: 300 }));
        return { source: 'snowluma', count: list.length, items: list };
      }
      const merged = await readFriendsFeeds({ num: count });
      if (merged.items.length) {
        return {
          source: 'snowluma', count: merged.items.length, items: merged.items,
          scannedFriends: merged.scanned,
          ...(merged.errors.length ? { errors: merged.errors } : {}),
        };
      }
      const data = await onebot.call('get_qzone_feeds', { page_num: 1, count });
      const list = (data?.feeds ?? []).filter((it) => it && it.tid).map(mapLegacyFeed);
      return {
        source: 'snowluma', count: list.length, items: list,
        ...(merged.errors.length ? { errors: merged.errors } : {}),
      };
    }

    if (act === 'detail' || act === 'card') {
      const parsedRef = parseQzoneCardRef({ url: args.url, tid: args.tid || args.id, uin: args.uin });
      const tid = parsedRef.tid;
      const targetUin = parsedRef.uin || String(args.uin || '').trim();
      const wantImages = args.withImages !== false;
      if (!tid) throw new Error(act + ' 需要提供有效说说 tid 或包含说说 id 的空间卡片 url');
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
        const item = mapFeedCell(feedDetail, { includeComments: true, contentLimit: 4000 });
        const comments = (item.comments || []).slice(0, 15);
        const commentImageUrls = comments.flatMap((c) => c.images || []);
        const visionImages = wantImages
          ? [
              ...await fetchVisionImages(item.images, '空间动态(' + tid.slice(0, 8) + ')', 4),
              ...await fetchVisionImages(commentImageUrls, '空间评论图', 2),
            ]
          : [];
        return {
          source: 'snowluma',
          tid,
          nick: item.nickname,
          nickname: item.nickname,
          uin: item.uin || targetUin || '',
          time: item.time,
          content: item.content,
          likeCount: item.likeCount,
          liked: item.liked,
          commentCount: item.commentCount,
          imageCount: item.images.length,
          images: item.images,
          hasVideo: item.hasVideo === true,
          videoCount: item.videoCount || 0,
          ...(item.videoDurationsSec ? { videoDurationsSec: item.videoDurationsSec } : {}),
          comments,
          ...(visionImages.length ? { __visionImages: visionImages } : {}),
        };
      }
      const msgBody = { tid, pos: 0, num: Number(args.num) || 20 };
      if (targetUin) msgBody.target_uin = Number(targetUin);
      const data = await onebot.call('get_qzone_msg_detail', msgBody);
      const images = normalizeUrlList(data?.images || data?.photo || []);
      const comments = (data?.comments || []).slice(0, 15).map(mapCommentCell);
      const visionImages = wantImages
        ? [
            ...await fetchVisionImages(images, '空间说说(' + tid.slice(0, 8) + ')', 4),
            ...await fetchVisionImages(comments.flatMap((c) => c.images || []), '空间评论图', 2),
          ]
        : [];
      return {
        source: 'snowluma',
        tid,
        uin: targetUin || undefined,
        content: cleanQzoneText(data?.content || ''),
        commentCount: data?.comment_num ?? comments.length,
        imageCount: images.length,
        images,
        comments,
        ...(visionImages.length ? { __visionImages: visionImages } : {}),
      };
    }

    if (act === 'video_watch') {
      const parsedRef = parseQzoneCardRef({ url: args.url, tid: args.tid || args.id, uin: args.uin });
      const tid = parsedRef.tid;
      if (!tid) throw new Error('qzone video_watch 需要提供有效说说 tid 或包含说说 id 的空间卡片 url');
      if (!cfg.snowluma?.enabled) {
        return { ok: false, tid, code: 'qzone.video_unavailable', error: '当前实例未启用 SnowLuma，无法读取 QQ 空间原生视频', hint: '请在配置中启用 SnowLuma 并登录后再试。' };
      }
      let feedDetail = null;
      try {
        const d = await onebot.call('get_qzone_feed_detail', { tid });
        if (d?.feed) feedDetail = d.feed;
      } catch (err) {
        return { ok: false, tid, code: 'qzone.video_feed_failed', error: '读取空间动态失败：' + String(err?.message || err).slice(0, 300), hint: '请确认当前账号的空间登录态/访问权限与网络后重试。' };
      }
      if (!feedDetail) return { ok: false, tid, code: 'qzone.video_feed_not_found', error: '没有读到这条空间动态（可能已删除或无权访问）', hint: '请检查 tid/卡片链接，并确认当前账号可见。' };
      return await watchQzoneVideoFn({ feed: feedDetail, tid, cfg, args, paths });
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
        throw new Error('权限 right=' + right + ' 必须指定 targets QQ 号数组');
      }
      const safeImages = imageSourcesFromArgs(args, [paths.mediaDir, paths.filesDir]);
      const safeImage = safeImages[0]?.path || '';

      const day = localDayKey();
      const store = readPosts();
      const todayCount = (store.items || []).filter((x) => x.day === day).length;
      const rawLimit = cfg.qzone?.dailyLimit;
      const limit = (rawLimit === 0 || rawLimit === null || rawLimit === false)
        ? 0
        : (Number.isFinite(Number(rawLimit)) ? Math.max(0, Number(rawLimit)) : 0);
      if (limit > 0 && todayCount >= limit && args.force !== true) {
        throw new Error('今日说说已达上限（' + todayCount + '/' + limit + ' 条）');
      }

      if (args.go !== true) {
        return { ok: true, dryRun: true, preview: { text, right, image: safeImage, images: safeImages.map((x) => x.path), todayCount, limit, unlimited: limit === 0 }, note: '演练通过，传 go: true 真实发布' };
      }

      const isAutoWrite = Boolean(ctx?.autonomySelf && !ctx?.isOwner) && args.force !== true;
      const maxAutoPosts = cfg.qzone?.autonomyDailyPosts === undefined ? 2 : Math.max(0, Number(cfg.qzone.autonomyDailyPosts) || 0);
      if (isAutoWrite && maxAutoPosts > 0) {
        const { today } = guardToday(day);
        if (today.autoPosts >= maxAutoPosts) {
          throw new Error('今日自主发说说已达上限（' + today.autoPosts + '/' + maxAutoPosts + ' 条）');
        }
      }

      let remoteData = null;
      if (cfg.snowluma?.enabled) {
        const body = {
          content: text,
          ugc_right: right,
          ...(targets.length ? { target_uins: targets } : {}),
          ...(safeImages.length ? { images: toBase64Sources(safeImages) } : {}),
        };
        remoteData = await onebot.call('send_qzone_msg', body);
      }

      const rec = {
        id: remoteData?.tid || ('qz-' + Date.now().toString(36)),
        tid: remoteData?.tid || '',
        day,
        text,
        right,
        images: safeImages.map((x) => x.path),
        image: safeImage,
        at: Date.now(),
        sentViaSnowLuma: Boolean(cfg.snowluma?.enabled),
      };
      store.items = [rec, ...(store.items || [])].slice(0, 100);
      atomicWriteJson(postsFile, store);
      recordGuard('post', { isAuto: isAutoWrite, day });
      memoryService?.insertZoneNote({ zone: 'qzone', day: rec.day, text: '发了一条 QQ 空间说说：' + text.slice(0, 120) });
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
      let ownerUin = String(args.uin || '').trim();
      if (rtype === 'comment') {
        const text = String(args.text || '').trim();
        if (!text) throw new Error('空间评论正文不能为空');
        const isReply = Boolean(args.cid && args.cuin);
        // 楼中楼回复只支持文字（SnowLuma 限制），提前报错而不是吞掉图片。
        if (isReply && (args.image || (Array.isArray(args.images) && args.images.length))) {
          throw new Error('楼中楼回复不支持图片，只能发文字');
        }
        assertOutboundSafe(text, { protectedIds: protectedIds(cfg), surface: 'QQ 空间评论' });
        const safeImages = isReply ? [] : imageSourcesFromArgs(args, [paths.mediaDir, paths.filesDir]);
        if (args.go !== true) {
          return { ok: true, dryRun: true, tid, type: 'comment', text, images: safeImages.map((x) => x.path) };
        }
        const isAutoWrite = Boolean(ctx?.autonomySelf && !ctx?.isOwner) && args.force !== true;
        const day = localDayKey();
        if (isAutoWrite && hasCommentedToday(tid, day)) {
          return { ok: true, skipped: true, duplicate: true, tid, type: 'comment', note: '今天已经评论过这条说说，自动跳过不重复评论' };
        }
        const maxAutoComments = cfg.qzone?.autonomyDailyComments === undefined ? 5 : Math.max(0, Number(cfg.qzone.autonomyDailyComments) || 0);
        if (isAutoWrite && maxAutoComments > 0) {
          const { today } = guardToday(day);
          if (today.autoComments >= maxAutoComments) {
            throw new Error('今日自主空间评论已达上限（' + today.autoComments + '/' + maxAutoComments + ' 条）');
          }
        }
        if (cfg.snowluma?.enabled) {
          if (!ownerUin) ownerUin = await resolveFeedOwnerUin(tid);
          if (!ownerUin) throw new Error('无法确定说说作者：请传 uin，或确认当前账号有权访问该说说');
          const body = { tid, content: text, target_uin: Number(ownerUin) };
          if (isReply) {
            body.comment_id = String(args.cid);
            body.comment_uin = Number(args.cuin);
          }
          if (safeImages.length) body.images = toBase64Sources(safeImages);
          const data = await onebot.call('comment_qzone', body);
          try { patchSeenItem(paths, tid, { commented: true, commentedAt: Date.now(), commentText: text.slice(0, 200) }); } catch {}
          recordGuard('comment', { tid, isAuto: isAutoWrite, day });
          return {
            ok: true, tid, type: 'comment',
            commentId: data?.comment_id || '',
            targetUin: String(ownerUin),
            images: safeImages.length,
          };
        }
        recordGuard('comment', { tid, isAuto: isAutoWrite, day });
        return { ok: true, tid, type: 'comment', commentId: '', images: 0 };
      }

      if (rtype === 'like' || rtype === 'unlike') {
        if (args.go !== true) return { ok: true, dryRun: true, tid, type: rtype };
        const isAutoWrite = Boolean(ctx?.autonomySelf && !ctx?.isOwner) && args.force !== true;
        const day = localDayKey();
        if (rtype === 'like' && isAutoWrite) {
          if (hasLikedToday(tid, day)) {
            return { ok: true, skipped: true, duplicate: true, tid, type: 'like', note: '今天已经赞过这条说说，自动跳过不重复点赞' };
          }
          const maxAutoLikes = cfg.qzone?.autonomyDailyLikes === undefined ? 10 : Math.max(0, Number(cfg.qzone.autonomyDailyLikes) || 0);
          if (maxAutoLikes > 0) {
            const { today } = guardToday(day);
            if (today.autoLikes >= maxAutoLikes) {
              throw new Error('今日自主空间点赞已达上限（' + today.autoLikes + '/' + maxAutoLikes + ' 次）');
            }
          }
        }
        if (cfg.snowluma?.enabled) {
          if (!ownerUin) ownerUin = await resolveFeedOwnerUin(tid);
          if (!ownerUin) throw new Error('无法确定说说作者：请传 uin，或确认当前账号有权访问该说说');
          const body = { tid, target_uin: Number(ownerUin) };
          if (args.time) body.abstime = Number(args.time);
          await onebot.call(rtype === 'like' ? 'like_qzone' : 'unlike_qzone', body);
          try { patchSeenItem(paths, tid, { liked: rtype === 'like', likedAt: Date.now() }); } catch {}
          if (rtype === 'like') recordGuard('like', { tid, isAuto: isAutoWrite, day });
          return { ok: true, tid, type: rtype, done: true, targetUin: String(ownerUin) };
        }
        if (rtype === 'like') recordGuard('like', { tid, isAuto: isAutoWrite, day });
        return { ok: true, tid, type: rtype, done: true };
      }

      throw new Error('未知 react type：' + rtype + '（支持 like / unlike / comment）');
    }

    throw new Error('未知 qzone 动作：' + act);
  }

  return async function executeQzone(args = {}, ctx = {}) {
    const out = await runQzone(args, ctx);
    try {
      const actName = String(args?.action || '').toLowerCase();
      const scopeName = String(args?.scope || 'mine').toLowerCase();
      const isFriendRead = actName === 'feeds' || actName === 'public_feeds'
        || (actName === 'list' && ['friends', 'friend', 'person', 'other'].includes(scopeName));
      await recordSeenZone(args, out);
      if (isFriendRead && out && !out.simulated && Array.isArray(out.items) && out.items.length) await recordSeenPool(out);
    } catch {}
    return out;
  };
}
