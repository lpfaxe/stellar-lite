import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteJson, atomicWriteText } from '../../core/config.js';
import { safeFetch } from '../../core/security/safe-fetch.js';
import { ensureBiliCookie, getWbiKeys, signWbiParams } from './api.js';
import { BILI_CACHE_VERSION, biliSubtitleCachePaths, normalizeBiliCid } from './target-part.js';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export function formatMmSs(sec) {
  const n = Math.max(0, Math.floor(Number(sec) || 0));
  return `${String(Math.floor(n / 60)).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}`;
}

/**
 * 标准 SRT 时间戳（整毫秒四舍五入，避免 999.6ms 进位成 HH:MM:SS,1000 非法格式）。
 */
export function formatSrtTime(sec) {
  const totalMs = Math.max(0, Math.round((Number(sec) || 0) * 1000));
  const ms = totalMs % 1000;
  const totalSec = Math.floor(totalMs / 1000);
  const s = totalSec % 60;
  const totalMin = Math.floor(totalSec / 60);
  const m = totalMin % 60;
  const h = Math.floor(totalMin / 60);
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(ms).padStart(3, '0')}`;
}

export function subtitlesToSrt(body = []) {
  if (!Array.isArray(body) || !body.length) return '';
  const blocks = [];
  let seq = 1;
  for (let i = 0; i < body.length; i += 1) {
    const row = body[i];
    const content = String(row?.content || '').trim();
    if (!content) continue;
    const fromSec = Math.max(0, Number(row?.from) || 0);
    const nextFrom = Number(body[i + 1]?.from);
    const rawTo = Number(row?.to);
    const toSec = Number.isFinite(rawTo) && rawTo > fromSec
      ? rawTo
      : (Number.isFinite(nextFrom) && nextFrom > fromSec ? nextFrom : fromSec + 2);
    blocks.push(`${seq}\n${formatSrtTime(fromSec)} --> ${formatSrtTime(toSec)}\n${content}`);
    seq += 1;
  }
  return blocks.join('\n\n') + (blocks.length ? '\n' : '');
}

export function buildSubtitleOutline(body = [], bucketSec = 300) {
  if (!Array.isArray(body) || !body.length) return [];
  const span = Math.max(60, Number(bucketSec) || 300);
  const buckets = new Map();
  for (const row of body) {
    const t = Number(row.from) || 0;
    const idx = Math.floor(t / span);
    if (!buckets.has(idx)) buckets.set(idx, []);
    buckets.get(idx).push(String(row.content || '').trim());
  }
  const outline = [];
  for (const [idx, lines] of [...buckets.entries()].sort((a, b) => a[0] - b[0])) {
    const joined = lines.filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
    outline.push({
      start: formatMmSs(idx * span),
      end: formatMmSs((idx + 1) * span),
      preview: joined.slice(0, 90),
    });
  }
  return outline;
}

export function searchSubtitleBody(body = [], { query = '', atSec = null, limit = 3, windowSec = 60 } = {}) {
  const list = Array.isArray(body) ? body : [];
  if (!list.length) return [];
  const cap = Math.max(1, Math.min(8, Number(limit) || 3));
  const win = Math.max(15, Math.min(180, Number(windowSec) || 60));

  if (atSec !== null && atSec !== undefined && Number.isFinite(Number(atSec))) {
    const center = Number(atSec);
    const slice = list.filter((r) => Number(r.from) >= center - win / 2 && Number(r.from) <= center + win / 2);
    return slice.length ? [{
      timeRange: `${formatMmSs(Math.max(0, center - win / 2))}~${formatMmSs(center + win / 2)}`,
      score: slice.length,
      text: slice.map((r) => `[${formatMmSs(r.from)}] ${r.content}`).join('\n').slice(0, 1200),
    }] : [];
  }

  const terms = String(query || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return [];

  const matches = [];
  for (let i = 0; i < list.length; i += 1) {
    const content = String(list[i].content || '').toLowerCase();
    let score = 0;
    for (const t of terms) {
      if (content.includes(t)) score += 1;
    }
    if (score > 0) matches.push({ idx: i, time: Number(list[i].from) || 0, score });
  }
  matches.sort((a, b) => b.score - a.score);

  const picked = [];
  for (const m of matches) {
    if (picked.some((p) => Math.abs(p.center - m.time) < win * 0.7)) continue;
    const around = list.filter((r) => Number(r.from) >= m.time - win / 2 && Number(r.from) <= m.time + win / 2);
    picked.push({
      center: m.time,
      timeRange: `${formatMmSs(Math.max(0, m.time - win / 2))}~${formatMmSs(m.time + win / 2)}`,
      score: m.score,
      text: around.map((r) => `[${formatMmSs(r.from)}] ${r.content}`).join('\n').slice(0, 1200),
    });
    if (picked.length >= cap) break;
  }
  return picked.map(({ center: _c, ...rest }) => rest);
}

export async function fetchAndCacheSubtitles({ bvid, aid, cid, cookieHeader = '', biliDir, preferLan = 'ai-zh', role = '', cfg = null } = {}) {
  const subsDir = path.join(biliDir, 'subs');
  const cidKey = normalizeBiliCid(cid);
  const legacyJson = path.join(subsDir, bvid + '.json');
  const legacySrt = path.join(subsDir, bvid + '.srt');
  const compatJson = cidKey ? path.join(subsDir, bvid + '__' + cidKey + '.json') : '';
  const compatSrt = cidKey ? path.join(subsDir, bvid + '__' + cidKey + '.srt') : '';
  // 新版按 role+BV+cid+缓存版本分目录；无 cid 的旧调用仍写 bvid-only 旧键。
  const cache = biliSubtitleCachePaths({ biliDir, bvid, cid: cidKey, role, cfg });
  const cacheFile = cidKey ? cache.json : legacyJson;
  const srtFile = cidKey ? cache.srt : legacySrt;
  const readVersioned = (file, srt) => {
    if (!fs.existsSync(file)) return null;
    try {
      const cached = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!Array.isArray(cached?.body) || !cached.body.length) return null;
      // 身份任何一项不精确（旧文件缺角色/版本/cid）都不当新版命中。
      if (cached.version !== BILI_CACHE_VERSION || cached.role !== cache.roleKey || cached.bvid !== bvid || String(cached.cid ?? '') !== cidKey) return null;
      if (!fs.existsSync(srt)) {
        try {
          const srtText = subtitlesToSrt(cached.body);
          if (srtText) atomicWriteText(srt, srtText);
        } catch {}
      }
      return { cached: true, found: true, lan: cached.lan, source: cached.source, body: cached.body, srtPath: fs.existsSync(srt) ? srt : '' };
    } catch { return null; }
  };
  const readLegacyExact = (file, srt) => {
    // 旧版缓存只读复用：必须文件本身已写明同一 bvid+cid 且 body 非空；绝不写回/补写旧文件。
    if (!file || !fs.existsSync(file)) return null;
    try {
      const cached = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!Array.isArray(cached?.body) || !cached.body.length) return null;
      if (cached.bvid !== bvid || String(cached.cid ?? '') !== cidKey) return null;
      return { cached: true, found: true, lan: cached.lan, source: cached.source, body: cached.body, srtPath: fs.existsSync(srt) ? srt : '' };
    } catch { return null; }
  };
  let cachedHit = null;
  if (cidKey) {
    cachedHit = readVersioned(cacheFile, srtFile) || readLegacyExact(compatJson, compatSrt) || readLegacyExact(legacyJson, legacySrt);
  } else {
    // 无 cid 的旧兼容调用：沿用 bvid-only 缓存行为。
    try {
      if (fs.existsSync(legacyJson)) {
        const legacy = JSON.parse(fs.readFileSync(legacyJson, 'utf8'));
        if (Array.isArray(legacy?.body) && legacy.body.length) {
          if (!fs.existsSync(legacySrt)) { try { const t = subtitlesToSrt(legacy.body); if (t) atomicWriteText(legacySrt, t); } catch {} }
          cachedHit = { cached: true, found: true, lan: legacy.lan, source: legacy.source, body: legacy.body, srtPath: fs.existsSync(legacySrt) ? legacySrt : '' };
        }
      }
    } catch {}
  }
  if (cachedHit) return cachedHit;

  const effectiveCookie = await ensureBiliCookie(cookieHeader);
  const headers = {
    'user-agent': UA,
    referer: `https://www.bilibili.com/video/${bvid}/`,
    ...(effectiveCookie ? { cookie: effectiveCookie } : {}),
  };

  let subs = [];
  let src = 'x/player/wbi/v2';
  try {
    const mixin = await getWbiKeys(effectiveCookie);
    const qs = signWbiParams({ bvid, cid }, mixin);
    const r1 = await fetch(`https://api.bilibili.com/x/player/wbi/v2?${qs}`, { headers, signal: AbortSignal.timeout(12000) });
    const j1 = await r1.json();
    subs = j1?.data?.subtitle?.subtitles || [];
  } catch {}

  if (!subs.length && aid) {
    try {
      const ext = encodeURIComponent(JSON.stringify({ video_type: 1 }));
      const r2 = await fetch(
        `https://api.bilibili.com/x/v2/subtitle/web/view?oid=${aid}&pid=${aid}&context_ext=${ext}&type=1&cur_production_type=0&preferred_language=${encodeURIComponent(preferLan)}&playlist_switch=0`,
        { headers, signal: AbortSignal.timeout(12000) },
      );
      const j2 = await r2.json();
      if (j2?.data?.subtitle?.subtitles?.length) {
        subs = j2.data.subtitle.subtitles;
        src = 'x/v2/subtitle/web/view';
      }
    } catch {}
  }

  if (!subs.length) return { cached: false, found: false, body: [], source: src };

  const pick = subs.find((s) => s.lan === preferLan)
    || subs.find((s) => s.lan === 'zh-CN')
    || subs.find((s) => String(s.lan || '').startsWith('zh'))
    || subs[0];

  if (!pick?.subtitle_url) return { cached: false, found: false, body: [], source: src };
  const subUrl = String(pick.subtitle_url).startsWith('http') ? String(pick.subtitle_url) : `https:${pick.subtitle_url}`;
  const parsedSubUrl = new URL(subUrl);
  if (!['http:', 'https:'].includes(parsedSubUrl.protocol)) {
    throw new Error('字幕地址协议不合法');
  }
  const dl = await safeFetch(subUrl, { maxChars: 2 * 1024 * 1024, timeoutMs: 12000 });
  if (!dl.ok) throw new Error(`下载字幕失败 HTTP ${dl.statusCode}`);
  const subJson = JSON.parse(dl.body || '{}');
  const body = Array.isArray(subJson?.body) ? subJson.body : [];
  if (!body.length) return { cached: false, found: false, body: [], source: src };

  atomicWriteJson(cacheFile, {
    ...(cidKey ? { version: BILI_CACHE_VERSION, role: cache.roleKey, bvid, cid: cidKey } : { bvid }),
    lan: pick.lan,
    lanDoc: pick.lan_doc || '',
    source: src,
    fetchedAt: Date.now(),
    body,
  });
  const srt = subtitlesToSrt(body);
  if (srt) {
    atomicWriteText(srtFile, srt);
  }

  return {
    cached: false,
    found: true,
    lan: pick.lan,
    lanDoc: pick.lan_doc || '',
    source: src,
    body,
    srtPath: srt ? srtFile : '',
  };
}
