// Orchestration for Douyin watch/query. Only safe public fields leave this module;
// raw metadata json, media urls, timeline paths and credentials never do.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { safeFetchResource } from '../../../core/security/safe-fetch.js';
import { privateRoot } from '../../../core/video/private-root.js';
import { runVideoWatchFlow, probeLocalMedia } from '../../../core/video/watch-flow.js';
import { summarizeTimeline, loadTimeline, recordModelSeen, saveTimeline } from '../../../core/video/timeline.js';
import { registerVisionAck } from '../../../core/video/vision-acks.js';
import { searchTimelineEvidence, selectTimelineVisuals, buildKeywordAnchors } from '../../../core/video/selection.js';
import { isShareCardRef, shareCardRoleKey, resolveShareCardInput } from '../../../core/qq/share-card-registry.js';
import { videoAttachmentRegistry, isVideoAttachmentRef } from '../../../core/qq/video-attachments.js';
import { isOwnerVoiceContext } from '../../../core/voice/service.js';
import { DouyinError, parseDouyinInput, parseDouyinUrl, canonicalVideoUrl, isDouyinPageHost, isAllowedMediaUrl } from './parse.js';
import { DouyinSourceStore, sha256File, DOUYIN_MAX_SOURCE_BYTES } from './source.js';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36 Edg/159.0.0.0';
export const DOUYIN_WATCH_REF_TTL_MS = 30 * 60 * 1000;
const MAX_TEXT = 700;

export function douyinPagePolicy(urlLike) {
  let u; try { u = urlLike instanceof URL ? urlLike : new URL(String(urlLike)); } catch { throw new DouyinError('douyin.invalid_url', '来源URL格式无效'); }
  if (!/^https?:$/.test(u.protocol) || !isDouyinPageHost(u.hostname)) throw new DouyinError('douyin.redirect_not_allowed', '抖音短链/页面跳转到非抖音平台域名，已在发请求前停止');
  return true;
}

export function detailApiUrl(videoId) {
  return 'https://www.douyin.com/aweme/v1/web/aweme/detail/?device_platform=webapp&aid=6383&channel=channel_pc_web&aweme_id=' + encodeURIComponent(String(videoId));
}

export function normalizeDouyinDetail(a, videoId) {
  if (!a || typeof a !== 'object') throw new DouyinError('douyin.detail_mismatch', '详情响应没有作品数据');
  if (String(a.aweme_id || '') !== String(videoId)) throw new DouyinError('douyin.detail_mismatch', '详情响应的作品 ID 与请求不一致，拒绝使用');
  const v = a.video && typeof a.video === 'object' ? a.video : {};
  const raw = [];
  for (const k of ['play_addr_h264', 'play_addr', 'play_addr_265']) for (const u of (v[k] && Array.isArray(v[k].url_list) ? v[k].url_list : [])) raw.push(u);
  const urls = [...new Set(raw.filter((u) => isAllowedMediaUrl(u)))];
  const desc = String(a.desc || '').slice(0, 2000);
  const author = a.author && typeof a.author === 'object' ? a.author : {};
  const st = a.statistics && typeof a.statistics === 'object' ? a.statistics : {};
  return {
    videoId: String(videoId), desc, title: desc.split(/\r?\n/)[0].slice(0, 140),
    author: { nickname: String(author.nickname || '').slice(0, 100), uniqueId: String(author.unique_id || author.short_id || '').slice(0, 80) },
    durationSec: Number(v.duration ?? a.duration) > 0 ? Number(v.duration ?? a.duration) / 1000 : 0,
    width: Number(v.width) || null, height: Number(v.height) || null,
    stats: { diggCount: Number(st.digg_count) || 0, commentCount: Number(st.comment_count) || 0, shareCount: Number(st.share_count) || 0, collectCount: Number(st.collect_count) || 0 },
    videoUrls: urls, hasVideo: urls.length > 0,
    nativeSubtitles: { available: false, note: '未从详情确认可用原生字幕；只以视频流/LOCAL ASR/OCR 作为证据，不把作者简介或界面文字当台词。' },
  };
}

export function normalizeProviderMeta(meta, videoId) {
  if (!meta || typeof meta !== 'object' || String(meta.videoId || '') !== String(videoId)) throw new DouyinError('douyin.provider_mismatch', '授权来源返回的作品不一致');
  const urls = [...new Set((Array.isArray(meta.videoUrls) ? meta.videoUrls : []).filter(isAllowedMediaUrl))];
  const desc = String(meta.desc || meta.title || '').slice(0, 2000);
  return { videoId: String(videoId), desc, title: String(meta.title || desc.split(/\r?\n/)[0] || '').slice(0, 140), author: meta.author && typeof meta.author === 'object' ? { nickname: String(meta.author.nickname || '').slice(0, 100), uniqueId: String(meta.author.uniqueId || meta.author.unique_id || '').slice(0, 80) } : null, durationSec: Number(meta.durationSec) || 0, width: Number(meta.width) || null, height: Number(meta.height) || null, stats: meta.stats || null, videoUrls: urls, hasVideo: urls.length > 0, nativeSubtitles: meta.nativeSubtitles || { available: false, note: '授权来源未提供原生字幕；只用视频流/LOCAL ASR/OCR。' } };
}

function publicMeta(meta) {
  if (!meta) return null;
  return { title: meta.title || meta.desc || '', desc: meta.desc || '', author: meta.author || null, durationSec: Number(meta.durationSec) || 0, width: meta.width || null, height: meta.height || null, stats: meta.stats || null };
}

function cleanText(t, n = MAX_TEXT) { return String(t == null ? '' : t).replace(/\s+/g, ' ').trim().slice(0, n); }
function mmss(sec) { const n = Math.max(0, Number(sec) || 0); const s = Math.floor(n); return String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0'); }
function cleanErr(e) { let m = cleanText(e && (e.message || e) || 'operation failed', 300).replace(/[A-Za-z]:[\\/][^\s]+/g, '<path>'); m = m.replace(/https?:\/\/[^\s"'<>]+/gi, '<url>'); m = m.replace(/\b(cookie|uifid|token|authorization)\s*[:=]\s*\S+/gi, '$1=<redacted>'); return m.slice(0, 300); }
function safeNum(v) { if (v === null || v === undefined || v === '') return null; const n = Number(v); return Number.isFinite(n) ? n : null; }
function oneOf(x, keys) { const o = {}; if (x && typeof x === 'object') for (const k of keys) if (x[k] !== undefined) o[k] = x[k]; return o; }
function decodeEntities(s) { return String(s || '').replace(/&amp;/gi, '&').replace(/&quot;/gi, '"').replace(/&#39;|&#x27;/gi, "'").replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/&nbsp;/gi, ' '); }
function pageMetaFromHtml(html) {
  const title = decodeEntities((html.match(/<title[^>]*>([^<]{1,400})<\/title>/i) || [])[1] || '').trim();
  let desc = '';
  for (const m of html.matchAll(/<meta\b[^>]*>/gi)) {
    const tag = m[0]; if (!/(?:name|property)=["'](?:og:)?description["']/i.test(tag)) continue;
    const c = tag.match(/content=["']([^"']{1,800})["']/i); if (c) { desc = decodeEntities(c[1]).trim(); break; }
  }
  return { title, desc };
}

export const SUMMARY_AXIS_MAX = 12;
export const SUMMARY_TEXT_MAX = 6000;
const SUMMARY_DEDUPE_GAP_SEC = 1;
const HIT_TIME_WINDOWS = Object.freeze({ speech: 25, ocr: 15 });
function round3(v) { return Number.isFinite(Number(v)) ? Math.round(Number(v) * 1000) / 1000 : null; }
function rawEvidenceText(t) { return String(t == null ? '' : t).replace(/\s+/g, ' ').trim(); }
function normalizeEvidenceRow(axis, raw, index) {
  if (!raw || typeof raw !== 'object' || raw.available === false) return null;
  const fullText = rawEvidenceText(raw.text); if (!fullText) return null;
  const rawTime = safeNum(raw.timeSec); const startSec = safeNum(raw.startSec) ?? rawTime;
  const endSec = safeNum(raw.endSec) ?? (axis === 'ocr' ? rawTime : startSec) ?? startSec;
  return { axis, index, rawId: raw.id ?? null, startSec, endSec, timeSec: axis === 'ocr' ? (rawTime ?? startSec) : undefined, fullText, text: cleanText(raw.text), origin: String(raw.origin || axis), source: String(raw.origin || raw.engine || axis) };
}
function dedupeAdjacentEvidence(timed) {
  const rows = []; let removed = 0;
  for (const row of timed) {
    const prev = rows[rows.length - 1];
    const adjacent = prev && prev.fullText === row.fullText && prev.startSec !== null && row.startSec !== null && row.startSec <= Math.max(prev.endSec ?? prev.startSec, prev.startSec) + SUMMARY_DEDUPE_GAP_SEC;
    if (adjacent) { prev.endSec = Math.max(prev.endSec ?? prev.startSec, row.endSec ?? row.startSec); if (prev.axis === 'ocr' && prev.timeSec === null) prev.timeSec = prev.startSec; removed++; }
    else rows.push({ ...row });
  }
  return { rows, removed };
}
function prepareAxisEvidence(axis, input) {
  const raw = Array.isArray(input) ? input : []; const normalized = [];
  for (let i = 0; i < raw.length; i++) { const r = normalizeEvidenceRow(axis, raw[i], i); if (r) normalized.push(r); }
  const timed = normalized.filter((r) => r.startSec !== null).sort((x, y) => x.startSec - y.startSec || (x.startSec - y.startSec) || (x.endSec ?? x.startSec) - (y.endSec ?? y.startSec) || x.index - y.index);
  const unknown = normalized.filter((r) => r.startSec === null); const ded = dedupeAdjacentEvidence(timed);
  return { rawValid: normalized.length, timed: ded.rows, unknown, removed: ded.removed, rows: ded.rows.concat(unknown) };
}
function quartileOf(t, dur) { if (t === null || t === undefined || !Number.isFinite(Number(t)) || !(dur > 0)) return null; return Math.max(0, Math.min(3, Math.floor(Math.max(0, Number(t)) / dur * 4))); }
function allocateQuotas(counts, limit) {
  const q = [0, 0, 0, 0]; const nonempty = [0, 1, 2, 3].filter((i) => counts[i] > 0); let remaining = Math.min(limit, nonempty.reduce((n, i) => n + counts[i], 0));
  const seed = []; if (nonempty.length) { seed.push(nonempty[0]); if (nonempty.length > 1) seed.push(nonempty[nonempty.length - 1]); for (const i of nonempty.slice(1, -1)) seed.push(i); }
  for (const i of seed) { if (remaining <= 0) break; q[i]++; remaining--; }
  const tie = [0, 2, 1, 3];
  while (remaining > 0) { const c = nonempty.filter((i) => q[i] < counts[i]); if (!c.length) break; c.sort((x, y) => q[x] - q[y] || tie.indexOf(x) - tie.indexOf(y)); q[c[0]]++; remaining--; }
  return q;
}
function evenlySpaced(rows, k) {
  if (!(k > 0) || !rows.length) return [];
  if (k >= rows.length) return rows.slice();
  if (k === 1) return [rows[Math.floor((rows.length - 1) / 2)]];
  const idx = []; for (let i = 0; i < k; i++) { const j = Math.round(i * (rows.length - 1) / (k - 1)); if (!idx.includes(j)) idx.push(j); }
  return idx.map((j) => rows[j]);
}
function chooseAxisEvidence(axis, prep, dur) {
  const buckets = [[], [], [], []]; const unbucketed = [];
  for (const r of prep.timed) { const q = quartileOf(r.startSec, dur); if (q === null) unbucketed.push(r); else buckets[q].push(r); }
  const unknownPool = unbucketed.concat(prep.unknown); const available = buckets.map((x) => x.length); const quotas = allocateQuotas(available, SUMMARY_AXIS_MAX);
  let chosen = []; for (let q = 0; q < 4; q++) chosen.push(...evenlySpaced(buckets[q], quotas[q]).map((r) => ({ ...r, bucket: q })));
  if (chosen.length < SUMMARY_AXIS_MAX && unknownPool.length) chosen.push(...evenlySpaced(unknownPool, SUMMARY_AXIS_MAX - chosen.length).map((r) => ({ ...r, bucket: null })));
  return { prep, buckets, unknownPool, available, quotas, chosen };
}
function trimEvidenceBudget(rows, limit) {
  let total = rows.reduce((n, r) => n + r.text.length, 0); const removed = new Set(); let clipped = false;
  while (total > limit) {
    const groups = new Map(); for (const r of rows) { if (removed.has(r)) continue; const key = r.axis + ':' + (r.bucket === null ? 'unknown' : r.bucket); if (!groups.has(key)) groups.set(key, []); groups.get(key).push(r); }
    let target = null; for (const arr of groups.values()) if (arr.length > 1 && (!target || arr.length > target.length)) target = arr;
    if (!target) break; const idx = target.length >= 3 ? Math.floor(target.length / 2) : target.length - 1; const gone = target.splice(idx, 1)[0]; removed.add(gone); total -= gone.text.length;
  }
  while (total > limit) { let longest = null; for (const r of rows) { if (removed.has(r)) continue; if (!longest || r.text.length > longest.text.length) longest = r; } if (!longest || longest.text.length <= 1) break; const cut = Math.min(total - limit, longest.text.length - 1); if (cut <= 0) break; longest.text = longest.text.slice(0, longest.text.length - cut); longest.clipped = true; clipped = true; total -= cut; }
  return { total, removed, clipped };
}
function latestTimes(rows) { let start = null, end = null; for (const r of rows) { if (r.startSec === null) continue; start = start === null ? r.startSec : Math.max(start, r.startSec); end = end === null ? (r.endSec ?? r.startSec) : Math.max(end, r.endSec ?? r.startSec); } return { latestStartSec: start, latestEndSec: end }; }
function evidenceAxisState(axis, uniqueValid, returned, sum, timeline, flow, activeFailures, dur) {
  const local = axis === 'speech' ? (flow?.localAsr || timeline?.localAsr) : (flow?.localOcr || timeline?.localOcr);
  const code = String(local?.code || ''); const audio = timeline?.videoStream?.hasAudio ?? flow?.videoStream?.hasAudio ?? flow?.media?.hasAudio ?? flow?.hasAudio;
  if (axis === 'speech' && (code === 'video.no_audio' || audio === false || (activeFailures || []).some((f) => String(f?.code || '') === 'video.no_audio'))) return 'no_audio';
  const src = axis === 'speech' ? ['asr', 'speech'] : ['ocr']; const axisFail = (activeFailures || []).some((f) => src.includes(String(f?.source || '').toLowerCase()));
  const proc = String(sum?.processing?.[axis]?.status || ''); const localFail = Boolean(local && (local.status === 'failed' || (local.ok === false && code !== 'video.no_audio')));
  if (axis === 'speech') {
    if (!uniqueValid) return (axisFail || localFail || proc === 'failed') ? 'failed' : 'silent';
    if (axisFail || localFail || proc === 'failed') return 'partial';
    const covSeconds = Number(sum?.coverage?.speech?.seconds) || 0; if (dur > 0 && covSeconds / dur < 0.1) return 'sparse'; return 'normal';
  }
  if (!uniqueValid) return (axisFail || localFail || proc === 'failed') ? 'failed' : 'none';
  if (axisFail || localFail || proc === 'failed') return 'partial'; return 'normal';
}
function cleanEvidenceOut(axis, list) {
  const timed = list.filter((r) => r.startSec !== null).sort((x, y) => x.startSec - y.startSec || x.endSec - y.endSec || x.index - y.index); const unknown = list.filter((r) => r.startSec === null);
  return timed.concat(unknown).map((r) => axis === 'speech' ? ({ startSec: r.startSec, endSec: r.endSec, text: r.text, source: 'asr', origin: r.origin }) : ({ startSec: r.startSec, endSec: r.endSec, timeSec: r.timeSec, text: r.text, source: 'ocr', origin: r.origin }));
}
export function conflictPairs(timeline) {
  const norm = (s) => cleanText(s, 1000).toLowerCase().replace(/\s+/g, ''); const nums = (s) => (norm(s).match(/\d+(?:\.\d+)?/g) || []).slice(0, 12).join(','); const neg = (s) => /(?:不|没|无|未|别|not\b|n't\b)/i.test(s);
  const sp = (timeline.speech || []).filter((s) => s && s.available !== false && cleanText(s.text)); const oc = (timeline.ocr || []).filter((o) => o && o.available !== false && cleanText(o.text));
  const items = []; let pairs = 0;
  for (const s of sp) {
    const a = safeNum(s.startSec) ?? safeNum(s.timeSec); const b = safeNum(s.endSec) ?? a; if (a === null || b === null) continue;
    for (const o of oc) {
      const ot = safeNum(o.timeSec) ?? safeNum(o.startSec); const os = safeNum(o.startSec) ?? ot; const oe = safeNum(o.endSec) ?? os ?? ot; if (ot === null || os === null || oe === null) continue;
      if (b < os - 1.5 || a > oe + 1.5) continue; pairs++;
      const ns = nums(s.text), no = nums(o.text); let type = ''; if (ns && no && ns !== no) type = 'number_conflict'; else if (neg(norm(s.text)) !== neg(norm(o.text))) type = 'negation_conflict';
      if (!type || items.length >= 8) continue;
      items.push({ type, atSec: Math.round((Math.max(a, os) + Math.min(b, oe)) * 100) / 100, asr: { startSec: a, endSec: b, text: cleanText(s.text, 300), source: 'asr' }, ocr: { timeSec: ot, text: cleanText(o.text, 300), source: 'ocr' }, note: 'ASR 与 OCR 并列，不判断哪一路正确；请回看原片核实。' });
    }
  }
  return { checkedPairs: pairs, count: items.length, items, note: '只作核对候选，不判真伪；未提到的轴/覆盖失败不能当不存在。' };
}
export function sanitizeFlowSummary(flow, timeline, args = {}) {
  flow = flow && typeof flow === 'object' ? flow : {}; const sum = summarizeTimeline(timeline);
  const cov = {}; for (const k of ['decoded', 'subtitles', 'speech', 'ocr', 'visual', 'silent', 'failed']) if (sum.coverage && sum.coverage[k] !== undefined) cov[k] = sum.coverage[k];
  const activeFailures = Array.isArray(sum.activeFailures) ? sum.activeFailures : []; const failures = activeFailures.slice(0, 8).map((f) => ({ source: cleanText(f.source, 30), code: cleanText(f.code, 80), startSec: safeNum(f.startSec), endSec: safeNum(f.endSec), ...(f.timeLabel ? { timeLabel: cleanText(f.timeLabel, 40) } : {}) }));
  const dur = Math.max(0, Number(timeline.durationSec) || 0); const speechPrep = prepareAxisEvidence('speech', timeline.speech); const ocrPrep = prepareAxisEvidence('ocr', timeline.ocr);
  const speechSel = chooseAxisEvidence('speech', speechPrep, dur); const ocrSel = chooseAxisEvidence('ocr', ocrPrep, dur); const all = speechSel.chosen.concat(ocrSel.chosen);
  const trimmed = trimEvidenceBudget(all, SUMMARY_TEXT_MAX); const speechKept = speechSel.chosen.filter((r) => !trimmed.removed.has(r)); const ocrKept = ocrSel.chosen.filter((r) => !trimmed.removed.has(r));
  const speech = cleanEvidenceOut('speech', speechKept); const ocr = cleanEvidenceOut('ocr', ocrKept);
  const statFor = (axis, prep, sel, kept, out) => { const ret = quartileOfkept(kept, dur); const allLatest = latestTimes(prep.timed); const retLatest = latestTimes(kept); const uniqueValid = prep.timed.length + prep.unknown.length; const returned = kept.length; const chars = kept.reduce((n, r) => n + r.text.length, 0); return { rawValid: prep.rawValid, uniqueValid, duplicatesRemoved: prep.removed, returned, unknownTime: prep.unknown.length + prep.timed.filter((r) => r.startSec === null).length, quartiles: { available: sel.available, returned: ret }, latestAvailableStartSec: allLatest.latestStartSec, latestAvailableEndSec: allLatest.latestEndSec, latestReturnedStartSec: retLatest.latestStartSec, latestReturnedEndSec: retLatest.latestEndSec, returnedChars: chars, truncated: returned < uniqueValid || kept.some((r) => r.clipped === true), state: evidenceAxisState(axis, uniqueValid, returned, sum, timeline, flow, activeFailures, dur) }; };
  const speechStats = statFor('speech', speechPrep, speechSel, speechKept, speech); const ocrStats = statFor('ocr', ocrPrep, ocrSel, ocrKept, ocr);
  const failuresTotal = activeFailures.length; const evidenceSummary = { maxPerAxis: SUMMARY_AXIS_MAX, textCharLimit: SUMMARY_TEXT_MAX, returnedChars: speechStats.returnedChars + ocrStats.returnedChars, returnedJsonChars: JSON.stringify({ speech, ocr }).length, truncated: speechStats.truncated || ocrStats.truncated || failuresTotal > failures.length, failures: { total: failuresTotal, returned: failures.length, truncated: failuresTotal > failures.length }, axes: { speech: speechStats, ocr: ocrStats }, note: '返回的是按时间分桶的有限代表证据，不是全量或完整识别覆盖率；最晚时间仅指所列条目，latestAvailable 也不等于完整覆盖率。' };
  return { coverage: cov, processing: oneOf(sum.processing, ['speech', 'ocr', 'visual', 'subtitles', 'keyframes']), modelSeen: oneOf(sum.modelSeen, ['acks', 'inputs', 'pendingInputs', 'coverageSeconds']), activeFailures: failures, recognitionDegraded: Boolean(timeline.recognitionDegraded || flow.recognitionDegraded), localAsr: oneOf(flow.localAsr, ['status', 'available', 'ok', 'code', 'provider']), localOcr: oneOf(flow.localOcr, ['status', 'available', 'ok', 'code', 'provider']), speech, ocr, conflicts: conflictPairs(timeline), evidenceSummary, limits: { scansAreNotUnderstanding: true, visualUnderstoodOnlyAfterModelAck: true } };
}
function quartileOfkept(rows, dur) { const out = [0, 0, 0, 0]; for (const r of rows) { const q = quartileOf(r.startSec, dur); if (q !== null) out[q]++; } return out; }
function hitDistance(row, target) { if (row.startSec === null) return null; const a = row.startSec; const b = Math.max(a, row.endSec ?? a); return round3(target < a ? a - target : target > b ? target - b : 0); }
function keywordScoreOf(row, terms) { if (!terms.length) return 0; const lc = row.fullText.toLowerCase(); let score = 0; for (const t of terms) if (lc.includes(t)) score++; return score; }
function buildHit(row, extra) { const prefix = row.startSec === null ? '[时间未知] ' : '[' + mmss(row.startSec) + '] '; return { evidenceId: row.rawId, axis: row.axis, source: row.source, startSec: row.startSec, endSec: row.endSec, timeRange: row.startSec === null ? '时间未知' : mmss(row.startSec) + '-' + mmss(row.endSec ?? row.startSec), text: prefix + cleanText(row.fullText, 800), ...extra }; }
export function selectHitsDetailed(timeline, { query = '', atSec = null, limit = 5 } = {}) {
  const cap = Math.max(1, Math.min(10, Number(limit) || 5)); const terms = String(query || '').trim().toLowerCase().split(/\s+/).filter(Boolean); const hasAt = atSec !== null && atSec !== undefined && atSec !== '' && Number.isFinite(Number(atSec));
  const preps = { speech: prepareAxisEvidence('speech', timeline?.speech), ocr: prepareAxisEvidence('ocr', timeline?.ocr) };
  if (!hasAt) {
    const base = terms.length ? searchTimelineEvidence(timeline, { query: String(query || ''), atSec: null, limit: cap }) : { hits: [], rows: [], totalMatched: 0 };
    const hits = base.hits.map((h) => ({ ...h, keywordMatched: true, nearby: false, approximate: false, keywordScore: terms.length, timeDistanceSec: null, windowSec: null, match: 'keyword' }));
    const axes = {}; for (const axis of ['speech', 'ocr']) axes[axis] = { validRows: preps[axis].timed.length + preps[axis].unknown.length, nearCount: 0, returned: hits.filter((h) => h.axis === axis).length, windowSec: HIT_TIME_WINDOWS[axis], noNearby: true, farNearest: null };
    return { hits, summary: { mode: terms.length ? 'keyword' : 'none', atSec: null, axisWindows: { ...HIT_TIME_WINDOWS }, axes, keywordMatchedTotal: base.totalMatched, keywordReturned: hits.length, returned: hits.length, noNearbyAxes: ['speech', 'ocr'], note: '纯关键词检索完整时间轴；无指定时间窗。' } };
  }
  const target = Math.max(0, Number(atSec)); const recs = [];
  for (const axis of ['speech', 'ocr']) { const windowSec = HIT_TIME_WINDOWS[axis]; for (const row of preps[axis].rows) { const dist = hitDistance(row, target); const kw = keywordScoreOf(row, terms); recs.push({ row, axis, dist, kwScore: kw, kwMatched: kw > 0, nearby: dist !== null && dist <= windowSec, windowSec }); } }
  const nearByAxis = { speech: [], ocr: [] }; for (const r of recs) if (r.nearby) nearByAxis[r.axis].push(r); for (const a of ['speech', 'ocr']) nearByAxis[a].sort((x, y) => (x.dist - y.dist) || ((x.row.startSec ?? 0) - (y.row.startSec ?? 0)) || (x.row.index - y.row.index));
  const nearCandidates = nearByAxis.speech.slice(0, 3).concat(nearByAxis.ocr.slice(0, 3));
  const both = nearCandidates.filter((r) => r.kwMatched).sort((x, y) => x.dist - y.dist || x.row.index - y.row.index);
  const nearOnly = nearCandidates.filter((r) => !r.kwMatched).sort((x, y) => x.dist - y.dist || x.row.index - y.row.index);
  const nearKeys = new Set(nearCandidates.map((r) => r.axis + ':' + r.row.index));
  const keywordOthers = recs.filter((r) => r.kwMatched && !nearKeys.has(r.axis + ':' + r.row.index)).sort((x, y) => y.kwScore - x.kwScore || ((x.nearby ? 0 : 1) - (y.nearby ? 0 : 1)) || ((x.dist ?? Infinity) - (y.dist ?? Infinity)) || ((x.row.startSec ?? Infinity) - (y.row.startSec ?? Infinity)));
  const farByAxis = { speech: null, ocr: null }; for (const axis of ['speech', 'ocr']) if (!nearByAxis[axis].length) { const c = recs.filter((r) => r.axis === axis && r.dist !== null).sort((x, y) => x.dist - y.dist || x.row.index - y.row.index); farByAxis[axis] = c[0] || null; }
  const hits = []; const used = new Set(); const add = (rec, kind) => { const key = rec.axis + ':' + rec.row.index; if (!rec || used.has(key) || hits.length >= cap) return false; used.add(key); const approx = kind === 'approximate'; hits.push(buildHit(rec.row, { keywordMatched: rec.kwMatched, keywordScore: rec.kwScore, nearby: rec.nearby, approximate: approx, match: kind === 'both' ? 'nearby+keyword' : kind, timeDistanceSec: rec.dist, windowSec: rec.windowSec })); return true; };
  for (const r of both) add(r, 'both'); if (keywordOthers.length && hits.length < cap) add(keywordOthers[0], 'keyword'); for (const r of nearOnly) add(r, 'nearby'); for (let i = 1; i < keywordOthers.length && hits.length < cap; i++) add(keywordOthers[i], 'keyword');
  for (const axis of ['speech', 'ocr']) { const r = farByAxis[axis]; if (r && !r.kwMatched) add(r, 'approximate'); }
  const axes = {}; for (const axis of ['speech', 'ocr']) { const near = nearByAxis[axis]; const far = farByAxis[axis]; axes[axis] = { validRows: preps[axis].timed.length + preps[axis].unknown.length, nearCount: near.length, returned: hits.filter((h) => h.axis === axis).length, windowSec: HIT_TIME_WINDOWS[axis], noNearby: near.length === 0, farNearest: !near.length && far ? { timeSec: far.row.timeSec ?? far.row.startSec, distanceSec: far.dist } : null }; }
  const noNearbyAxes = ['speech', 'ocr'].filter((a) => nearByAxis[a].length === 0);
  return { hits, summary: { mode: terms.length ? 'time+keyword' : 'time', atSec: target, axisWindows: { ...HIT_TIME_WINDOWS }, axes, keywordMatchedTotal: recs.filter((r) => r.kwMatched).length, keywordReturned: hits.filter((h) => h.keywordMatched).length, returned: hits.length, approximateReturned: hits.filter((h) => h.approximate).length, noNearbyAxes, note: 'ASR/OCR 使用各自固定时间窗；nearby 表示时间邻近，keywordMatched 表示关键词命中，approximate 表示目标附近无该轴证据时的较远时间回退，不能当作目标时刻事实。' } };
}
export function selectHits(timeline, opts = {}) { return selectHitsDetailed(timeline, opts).hits; }

export class DouyinService {
  constructor({ paths, getConfig, logger = null, now = () => Date.now(), safeFetchResourceImpl = safeFetchResource, watchFlowFn = runVideoWatchFlow, probeMediaFn = probeLocalMedia, sourceStore = null, sourceRootDir = null, ensurePrivateTreeImpl = undefined, authorizedSessionProvider = null, sourceProvider = null } = {}) {
    if (!paths) throw new Error('DouyinService requires paths');
    if (typeof getConfig !== 'function') throw new Error('DouyinService requires getConfig');
    this.paths = paths; this.getConfig = getConfig; this.logger = logger; this.now = now; this.safeFetchResourceImpl = safeFetchResourceImpl; this.watchFlowFn = watchFlowFn; this.probeMediaFn = probeMediaFn; this.authorizedSessionProvider = authorizedSessionProvider; this.sourceProvider = sourceProvider;
    this._sourceStore = sourceStore; this._sourceRootDir = sourceRootDir || null; this._ensurePrivateTreeImpl = ensurePrivateTreeImpl;
    this._refs = new Map(); this._pending = new Map();
  }

  _roleId(cfg) { return String(cfg?.characterId || cfg?.console?.instanceId || path.basename(this.paths.dataDir || '') || 'default').trim() || 'default'; }
  _roleKey(cfg) { return shareCardRoleKey(this.paths, cfg); }
  _scope(ctx) { return String(ctx?.conversationKey || ctx?.sessionKey || '').trim(); }
  _getSourceStore(cfg) {
    if (this._sourceStore) return this._sourceStore;
    const root = this._sourceRootDir || privateRoot(this.paths.dataDir);
    const opts = { rootDir: root, roleId: this._roleId(cfg), now: this.now, safeFetchResourceImpl: this.safeFetchResourceImpl, probeMediaFn: this.probeMediaFn, logger: this.logger };
    if (this._ensurePrivateTreeImpl) opts.ensurePrivateTreeImpl = this._ensurePrivateTreeImpl;
    this._sourceStore = new DouyinSourceStore(opts); return this._sourceStore;
  }
  async _session() {
    if (typeof this.authorizedSessionProvider !== 'function') return null;
    try { const s = await this.authorizedSessionProvider(); if (s && s.cookie && s.uifid) return { cookie: String(s.cookie), uifid: String(s.uifid) }; } catch (e) { this.logger?.warn?.('douyin_session', 'provider_failed'); }
    return null;
  }
  async _resolveTarget(args, ctx, cfg) {
    let u = String(args.url || '').trim(); let text = String(args.text || '').trim();
    let card = u && isShareCardRef(u) ? u : (text && isShareCardRef(text) ? text : '');
    if (card) {
      let resolved; try { resolved = resolveShareCardInput(card, { roleKey: this._roleKey(cfg), context: ctx }); } catch (e) { throw new DouyinError('douyin.card_unavailable', e?.message || '分享卡片临时引用无效、已过期或不属于当前会话，请重新发送原卡片'); }
      u = String(resolved?.url || '').trim(); text = '';
    }
    let t = parseDouyinInput({ url: u, text });
    if (t.kind === 'short') {
      const r = await this.safeFetchResourceImpl(t.inputUrl, { maxBytes: 300000, timeoutMs: 30000, maxRedirects: 6, urlPolicy: douyinPagePolicy, headers: { 'user-agent': UA, accept: 'text/html,*/*;q=0.5', 'accept-language': 'zh-CN,zh;q=0.9' } });
      if (r.statusCode < 200 || r.statusCode >= 400) throw new DouyinError('douyin.link_unavailable', '抖音短链解析失败 HTTP ' + r.statusCode);
      let pos; try { pos = parseDouyinUrl(r.url); } catch (e) { if (e.code === 'douyin.host_not_allowed') throw new DouyinError('douyin.redirect_not_allowed','短链跳转到非抖音平台域名，已停止'); throw e; }
      if (pos.kind !== 'video') throw new DouyinError('douyin.unsupported_content', '短链指向的不是单条视频：' + pos.kind, { status: 422, kind: pos.kind });
      t = pos;
    }
    if (t.kind !== 'video') {
      const label = t.kind === 'note' ? '图文作品' : t.kind === 'live' ? '直播' : t.kind === 'collection' ? '合集' : t.kind === 'user' ? '用户页' : t.kind === 'search' ? '搜索页' : '非单条视频内容';
      throw new DouyinError('douyin.unsupported_content', '当前只支持公开单条视频；该链接是' + label + '，不自动解析或下载。', { status: 422, kind: t.kind });
    }
    return t;
  }

  async _loadMeta(videoId, signal = null) {
    const warnings = [];
    if (this.sourceProvider && typeof this.sourceProvider.status === 'function') {
      try {
        const st = await this.sourceProvider.status();
        if (st === 'ready') {
          const r = await this.sourceProvider.resolve({ videoId, signal });
          if (r && r.kind === 'media' && r.meta) return { meta: normalizeProviderMeta(r.meta, videoId), source: 'authorized-provider', grantId: String(r.grantId || ''), warnings };
          if (r && r.kind === 'metadata' && r.meta) return { meta: normalizeProviderMeta({ ...r.meta, videoId }, videoId), source: 'provider-metadata', grantId: '', warnings: warnings.concat([{ stage: 'provider', code: 'douyin.provider_metadata_only', message: '授权来源只返回作品信息（没有可用视频流）' }]) };
          if (r && r.kind === 'unavailable') warnings.push({ stage: 'provider', code: 'douyin.provider_unavailable', message: '授权来源不可用：' + cleanText(r.reason || '', 120) });
        } else if (st === 'expired') warnings.push({ stage: 'provider', code: 'douyin.provider_expired', message: '授权已过期，请重新授权' });
      } catch (e) { warnings.push({ stage: 'provider', code: String(e?.code || 'douyin.provider_failed'), message: cleanErr(e) }); }
    }
    const session = await this._session();
    if (session) {
      try {
        const res = await this.safeFetchResourceImpl(detailApiUrl(videoId), { maxBytes: 2000000, timeoutMs: 30000, urlPolicy: douyinPagePolicy, headers: { 'user-agent': UA, accept: 'application/json,text/plain,*/*', 'accept-language': 'zh-CN,zh;q=0.9', referer: 'https://www.douyin.com/video/' + videoId, cookie: session.cookie, uifid: session.uifid, 'accept-encoding': 'identity' } });
        if (res.statusCode !== 200) throw new DouyinError('douyin.detail_http', '详情接口 HTTP ' + res.statusCode);
        let j; try { j = JSON.parse((res.buffer || Buffer.from('')).toString('utf8')); } catch { throw new DouyinError('douyin.detail_not_json', '详情接口没有返回 JSON（可能是验证页）'); }
        if (!j || !j.aweme_detail) throw new DouyinError('douyin.detail_empty', '详情接口没有作品数据（status_code=' + String(j?.status_code) + '）');
        return { meta: normalizeDouyinDetail(j.aweme_detail, videoId), source: 'authorized', warnings };
      } catch (e) { warnings.push({ stage: 'detail', code: String(e?.code || 'douyin.detail_fetch_failed'), message: cleanErr(e) }); }
    }
    try {
      const res = await this.safeFetchResourceImpl(canonicalVideoUrl(videoId), { maxBytes: 1500000, timeoutMs: 30000, urlPolicy: douyinPagePolicy, headers: { 'user-agent': UA, accept: 'text/html,application/xhtml+xml,*/*;q=0.8', 'accept-language': 'zh-CN,zh;q=0.9' } });
      const html = (res.buffer || Buffer.from('')).toString('utf8');
      if (res.statusCode === 200) {
        const pm = pageMetaFromHtml(html);
        const challenge = /jsvmprt|verifycenter|captcha|verify.*challenge/i.test(html) || (!pm.title && !pm.desc);
        if (pm.title || pm.desc) {
          const meta = { videoId, desc: pm.desc || pm.title || '', title: pm.title || pm.desc || '', author: null, durationSec: 0, width: null, height: null, stats: null, videoUrls: [], hasVideo: false, nativeSubtitles: { available: false, note: '公开页只取标题/简介；没有可用视频流。' } };
          return { meta, source: 'public-page', warnings: warnings.concat([{ stage: 'public_page', code: 'douyin.public_metadata_only', message: '公开页只提供标题/简介（无可用视频源）' }]) };
        }
        warnings.push({ stage: 'public_page', code: challenge ? 'douyin.public_challenge' : 'douyin.public_metadata_empty', message: '公开页只返回验证/挑战壳或无作品文本；未登录无法取得公开作品详情' });
      } else warnings.push({ stage: 'public_page', code: 'douyin.public_http', message: '公开作品页 HTTP ' + res.statusCode });
    } catch (e) { warnings.push({ stage: 'public_page', code: String(e?.code || 'douyin.public_fetch_failed'), message: cleanErr(e) }); }
    return { meta: null, source: 'none', warnings };
  }

  _rememberRef({ roleKey, scope, videoId = null, sourceKind = 'douyin_link', title = '', grantId = '', attachmentRef = '', timeline, timelineBase, file, hash, detailLevel }) {
    for (const [k, r] of this._refs) if (r.expiresAt <= this.now()) this._refs.delete(k);
    let ref; do { ref = 'dwr-' + crypto.randomBytes(12).toString('hex'); } while (this._refs.has(ref));
    this._refs.set(ref, { roleKey, scope, videoId, sourceKind, title, grantId, attachmentRef, timeline, timelineBase, file, hash, detailLevel, createdAt: this.now(), expiresAt: this.now() + DOUYIN_WATCH_REF_TTL_MS });
    return ref;
  }

  _visualsFor(timeline, baseDir, query, atSec, maxImages = 4, hitResult = null) {
    let sel = null;
    const hasAt = atSec !== null && atSec !== undefined && atSec !== '' && Number.isFinite(Number(atSec)); const queryText = String(query ?? '').trim();
    const imageBudget = Math.max(1, Math.min(4, Number(maxImages) || 4)); let policy = hasAt ? 'point-query' : (queryText ? 'keyword-query' : 'whole-video');
    let kwInfo = null, keywordKind = null, effectiveAt = atSec;
    if (!hasAt && queryText) {
      const hr = hitResult && Array.isArray(hitResult.hits) ? hitResult : selectHitsDetailed(timeline, { query: queryText, atSec: null, limit: 5 }); kwInfo = buildKeywordAnchors(hr.hits);
      if (!kwInfo.anchors.length) policy = 'keyword-unresolved';
      else if (kwInfo.anchors.length === 1) { policy = 'point-query'; keywordKind = 'single-anchor-point-query'; effectiveAt = kwInfo.anchors[0].timeSec; }
      else { policy = 'keyword-query'; keywordKind = 'multi-anchor-distinct-coverage'; }
    }
    if (baseDir && policy !== 'keyword-unresolved') {
      try { const opts = { baseDir, query, atSec: effectiveAt, mode: 'auto', detailLevel: 'detailed', maxImages: imageBudget, maxKeyframes: policy === 'whole-video' || policy === 'keyword-query' ? imageBudget : Math.min(2, imageBudget), selectionMode: policy }; if (policy === 'keyword-query') opts.keywordAnchors = kwInfo.anchors; sel = selectTimelineVisuals(timeline, opts); } catch { sel = null; }
    }
    if (keywordKind === 'single-anchor-point-query') {
      if (sel && sel.selectionPolicy === 'point-query' && sel.images.length) { const a = kwInfo.anchors[0]; for (const im of sel.images) { if (im.absoluteOffsetSec === undefined) continue; im.hitTimeSec = a.timeSec; im.hitStartSec = a.startSec; im.hitEndSec = a.endSec; im.anchorIndex = a.index; im.anchorRank = a.rank ?? null; im.withinHitRange = Number(im.timeSec) >= a.startSec && Number(im.timeSec) <= a.endSec; } } else sel = null;
    }
    const visualFrames = sel ? sel.images.map((im, i) => ({ index: i, mime: im.mime, label: cleanText(im.label, 180), kind: im.kind, timeSec: safeNum(im.timeSec), evidenceId: im.evidenceId || null, ...(im.absoluteOffsetSec !== undefined ? { absoluteOffsetSec: im.absoluteOffsetSec, targetDeltaSec: im.targetDeltaSec ?? null, uncertaintySec: im.uncertaintySec ?? null, exact: im.exact === true, approximate: im.approximate === true } : {}), ...(im.hitTimeSec !== undefined ? { hitTimeSec: im.hitTimeSec, hitStartSec: im.hitStartSec ?? null, hitEndSec: im.hitEndSec ?? null, anchorIndex: im.anchorIndex ?? null, anchorRank: im.anchorRank ?? null, withinHitRange: im.withinHitRange === true } : {}) })) : [];
    let keywordQuery = null;
    if (kwInfo) {
      const common = { rawHitCount: kwInfo.rawHitCount, timedHitCount: kwInfo.timedHitCount, untimedHitCount: kwInfo.untimedHitCount, duplicateHits: kwInfo.duplicateHits }; const anchors = kwInfo.anchors;
      if (keywordKind === 'single-anchor-point-query') {
        if (sel) { const assignments = visualFrames.map((im) => ({ timeSec: im.timeSec, hitTimeSec: im.hitTimeSec, hitStartSec: im.hitStartSec, hitEndSec: im.hitEndSec, anchorIndex: im.anchorIndex, anchorRank: im.anchorRank, absoluteOffsetSec: im.absoluteOffsetSec, targetDeltaSec: im.targetDeltaSec, uncertaintySec: im.uncertaintySec, exact: im.exact === true, approximate: im.approximate === true, withinHitRange: im.withinHitRange === true })); keywordQuery = { ...common, status: 'matched', strategy: 'single-anchor-point-query', anchorCount: 1, coveredAnchorCount: 1, uncoveredAnchors: [], coverageComplete: true, budget: imageBudget, selectedImages: visualFrames.length, anchors, assignments, note: '单个关键词定时命中复用 point-query：按命中起点选择最近真实可用关键帧，timeSec 为实际帧时间，hitTimeSec/hitStartSec/hitEndSec 为命中时间与区间，absoluteOffsetSec 为偏差，超容差标 approximate，不是命中时刻的精确截图。' }; }
        else keywordQuery = { ...common, status: 'unresolved_no_usable_frames', strategy: 'single-anchor-point-query', anchorCount: 1, coveredAnchorCount: 0, uncoveredAnchors: anchors, coverageComplete: false, budget: imageBudget, selectedImages: 0, anchors, assignments: [], note: '关键词有单个可靠定时命中，但没有可用的本地关键帧，无法定位对应画面；未返回图像，不用全片概览冒充命中画面。' };
      } else if (keywordKind === 'multi-anchor-distinct-coverage') {
        if (sel && sel.keywordQuery) { keywordQuery = { ...common, ...sel.keywordQuery, strategy: 'multi-anchor-distinct-coverage' }; if (!keywordQuery.selectedImages) keywordQuery.note = '关键词有多个可靠定时命中，但没有可用的本地关键帧，无法定位对应画面；未返回图像，不用全片概览冒充命中画面。'; }
        else keywordQuery = { ...common, status: 'unresolved_no_usable_frames', strategy: 'multi-anchor-distinct-coverage', anchorCount: anchors.length, coveredAnchorCount: 0, uncoveredAnchors: anchors, coverageComplete: false, budget: imageBudget, selectedImages: 0, anchors, assignments: [], note: '关键词有多个可靠定时命中，但没有可用的本地关键帧，无法定位对应画面；未返回图像，不用全片概览冒充命中画面。' };
      } else if (!anchors.length) {
        const noHit = kwInfo.rawHitCount === 0; keywordQuery = { ...common, status: noHit ? 'unresolved_no_keyword_hit' : 'unresolved_no_reliable_time', strategy: 'unresolved_no_images', anchorCount: 0, coveredAnchorCount: 0, uncoveredAnchors: [], coverageComplete: false, budget: imageBudget, selectedImages: 0, anchors: [], assignments: [], note: noHit ? '关键词在可用时间轴文字中没有命中，无法定位对应画面；未返回图像，也不会把全片概览称作关键词对应画面。' : '关键词文字命中但命中没有可靠时间（缺失或无效），无法定位对应画面；未返回图像，也不会把全片概览称作关键词对应画面。' }; sel = null;
      }
    }
    let visualSelection;
    if (sel) { visualSelection = { detailLevel: sel.detailLevel, coverage: sel.coverage, coverageSeconds: sel.coverageSeconds, coverageCaveat: sel.coverageCaveat, inputId: sel.inputId, inputPending: sel.inputPending === true, seen: sel.seen === true, imageCount: sel.images.length, images: visualFrames, ...(sel.selectionPolicy ? { selectionPolicy: sel.selectionPolicy } : {}), ...(sel.pointQuery ? { pointQuery: sel.pointQuery } : {}), ...(sel.sampling ? { sampling: sel.sampling } : {}), ...(sel.samplingCaveat ? { samplingCaveat: sel.samplingCaveat } : {}), ...(keywordQuery ? { keywordQuery } : {}) }; if (keywordQuery && keywordQuery.status.startsWith('unresolved')) visualSelection.note = keywordQuery.note; }
    else if (keywordQuery) visualSelection = { imageCount: 0, images: visualFrames, pending: false, selectionPolicy: 'keyword-query', keywordQuery, note: keywordQuery.note };
    else visualSelection = { imageCount: 0, pending: false, note: '没有选出图像；仅基于时间轴文字/声学证据。' };
    return { sel, visualSelection };
  }

  _registerVisualAck(timeline, sel, baseDir) {
    if (!sel || !Array.isArray(sel.images) || !sel.images.length) return [];
    try {
      const token = registerVisionAck(() => { try { recordModelSeen(timeline, { inputId: sel.inputId }); if (baseDir) saveTimeline(baseDir, timeline); } catch {} });
      return token ? [token] : [];
    } catch { return []; }
  }

  async watch(args = {}, ctx = {}, opts = {}) {
    const cfg = this.getConfig() || {};
    const signal = opts.signal || null;
    if (!this._scope(ctx)) return { ok: false, platform: 'douyin', action: 'douyin_watch', code: 'douyin.context_missing', error: '缺少会话上下文，不能创建绑定会话的 watchRef' };
    if (!isOwnerVoiceContext(ctx)) {
      const attachment = Object.prototype.hasOwnProperty.call(args || {}, 'attachmentRef');
      return { ok: false, platform: attachment ? 'local_video' : 'douyin', action: 'douyin_watch', code: 'douyin.owner_only', error: (attachment ? '视频附件分析' : '抖音视频分析') + '仅主人私聊或已认证主人控制台可用' };
    }
    if (Object.prototype.hasOwnProperty.call(args || {}, 'attachmentRef')) return await this._watchAttachment(args, ctx, cfg, opts);
    const level = String(args.detailLevel || args.timelineDetail || 'fast').toLowerCase() === 'detailed' ? 'detailed' : 'fast';
    let target;
    try { target = await this._resolveTarget(args, ctx, cfg); }
    catch (e) { return { ok: false, platform: 'douyin', action: 'douyin_watch', status: 'failed', code: String(e?.code || 'douyin.input_error'), error: cleanErr(e), ...(e?.candidates ? { candidates: e.candidates } : {}), ...(e?.kind ? { kind: e.kind } : {}) }; }
    const videoId = target.videoId; const url = canonicalVideoUrl(videoId);
    const m = await this._loadMeta(videoId, signal);
    const warnings = m.warnings.slice();
    const base = { platform: 'douyin', action: 'douyin_watch', videoId, url, detailLevel: level };
    if (!m.meta) return { ...base, ok: false, status: 'metadata_only', code: 'douyin.metadata_unavailable', error: '未取得抖音作品公开详情（可能需登录、验证码或页面为 JS 挑战）；没有猜测视频内容。', warnings, hint: '可以直接把原视频发到会话走已有视频/附件流程；或由用户在平台允许的方式下授权会话后重试。' };
    const pub = publicMeta(m.meta);
    const out = { ...base, ...pub, metadataSource: m.source, warnings };
    if (level !== 'detailed') return { ...out, ok: true, status: 'metadata_only', hint: 'fast 模式只取公开元数据/已存在证据，未下载未分析；需要看/听/核对视频时用 detailLevel:"detailed"。' };
    if (!m.meta.hasVideo || !m.meta.videoUrls?.length) return { ...out, ok: false, status: 'metadata_only', code: 'douyin.video_source_unavailable', error: '作品详情没有实测放行的可下载视频流（可能是图文/无音视频/需登录）；没有用简介猜内容。', hint: '请用户直接发送原视频附件，或换用可访问的作品。' };
    let acquired;
    try { acquired = await this._getSourceStore(cfg).acquire({ videoId, urls: m.meta.videoUrls, meta: m.meta, refresh: args.refresh === true, signal }); }
    catch (e) { return { ...out, ok: false, status: 'metadata_only', code: String(e?.code || 'douyin.video_source_failed'), error: '取得公开标题简介，但视频下载/校验未成功：' + cleanErr(e), warnings, hint: '可让用户直接发送原视频附件；本次没有可分析原片，不编造台词。' }; }
    const atSec = safeNum(args.atSec); const atLimit = Number(acquired.durationSec || m.meta.durationSec || 0);
    if (atSec !== null && (atSec < 0 || (atLimit > 0 && atSec > atLimit + 0.05))) return { ...out, ok: false, status: 'failed', code: 'douyin.at_sec_invalid', error: 'atSec 必须是非负且不超过视频时长的秒数' };
    const query = String(args.query ?? args.q ?? '').slice(0, 2000);
    const input = { file: acquired.file, cfg, rootDir: acquired.rootDir, expectedHash: acquired.hash, roleId: this._roleId(cfg), contentId: 'douyin:' + videoId, cid: 'douyin:' + videoId, partId: 'douyin-' + videoId + '-' + acquired.hash.slice(0, 12), title: m.meta.title || ('抖音作品 ' + videoId), durationSec: acquired.durationSec || m.meta.durationSec || 0, scope: 'private', detailLevel: 'detailed', refresh: args.refresh === true, shortForm: true, ...(atSec !== null ? { atSec } : {}), ...(query ? { query } : {}), ...(signal ? { signal } : {}) };
    let flow; try { flow = await this.watchFlowFn(input); } catch (e) { flow = { ok: false, status: 'failed', code: 'video.flow_failed', error: cleanErr(e), detailLevel: 'detailed' }; }
    if (!flow || typeof flow !== 'object') flow = { ok: false, status: 'failed', code: 'video.flow_failed', detailLevel: 'detailed' };
    const baseDir = flow.timelineFile ? path.dirname(flow.timelineFile) : null;
    // flow.timeline is the WATCH_FLOW view (schema WATCH_FLOW_SCHEMA); summarizeTimeline needs the full Stellar timeline on disk.
    let timeline = null;
    try { timeline = baseDir ? loadTimeline(baseDir, flow.partId || input.partId) : null; } catch {}
    if (!timeline && flow.timeline && flow.timeline.schema === 'stellar.video.timeline.v1') timeline = flow.timeline;
    if (!timeline) return { ...out, ok: false, status: flow.status || 'failed', code: String(flow.code || 'douyin.analysis_failed'), error: '视频下载校验成功，但分析引擎没有返回可用 timeline：' + cleanErr(flow.error || flow.code || 'analysis failed'), warnings, source: { cached: acquired.cached, refreshed: acquired.refreshed } };
    const ref = this._rememberRef({ roleKey: this._roleKey(cfg), scope: this._scope(ctx), videoId, sourceKind: 'douyin_link', title: m.meta.title || ('抖音作品 ' + videoId), grantId: m.grantId || '', timeline, timelineBase: baseDir, file: acquired.file, hash: acquired.hash, detailLevel: 'detailed' });
    const fsafe = sanitizeFlowSummary(flow, timeline, args);
    const hitResult = selectHitsDetailed(timeline, { query, atSec, limit: 5 });
    const hits = hitResult.hits;
    const status = flow.ok === false ? (flow.status || 'partial') : (flow.status === 'ready' || flow.ok === true ? 'ready' : 'partial');
    const { sel, visualSelection } = this._visualsFor(timeline, baseDir, query, atSec, args.maxImages, hitResult);
    const ackIds = this._registerVisualAck(timeline, sel, baseDir);
    return { ...out, ok: flow.ok !== false, status, watchRef: ref, ...fsafe, hits, hitSummary: hitResult.summary, visualSelection,
      ...(sel && sel.images.length ? { __visionImages: sel.images, __visionAckIds: ackIds } : {}),
      source: { cached: acquired.cached === true, refreshed: acquired.refreshed === true },
      analysis: { detailLevel: flow.detailLevel || 'detailed', cached: flow.cached === true, code: flow.code || '', timelineSeconds: Number(timeline.durationSec) || 0 },
      media: { durationSec: acquired.durationSec || 0, hasAudio: acquired.hasAudio === true, width: acquired.width || null, height: acquired.height || null },
      hint: '追问用 douyin_query 的 watchRef；引用绑定当前角色/会话/作品/内容版本，30 分钟内有效。没有收到视觉回执时不能声称模型已经看懂画面。' };
  }

  // Input is a host-created, role/session/inbound-message-bound QQ upload grant, never a URL or path from the model.
  async readAttachmentForFrames(ref, ctx, maxBytes = 32 * 1024 * 1024) {
    const invalid = {ok:false, code:'douyin.attachment_ref_invalid', error:'请在主人私聊重新上传视频文件；不接受链接或本地路径。'};
    if (!isOwnerVoiceContext(ctx) || !isVideoAttachmentRef(ref)) return invalid;
    const roleKey=this._roleKey(this.getConfig() || {});
    const record=videoAttachmentRegistry.resolve(ref,{roleKey,context:ctx});
    if (!record.ok) return invalid;
    const tooLarge={ok:false,code:'douyin.attachment_too_large',error:'纯画面抽帧最多接受 32 MiB 的视频文件。'};
    if (Number(record.file?.size)>maxBytes) return tooLarge;
    try {
      const url=await record.resolveUrl();
      if (!/^https?:\/\//i.test(String(url))) return invalid;
      const r=await this.safeFetchResourceImpl(url,{maxBytes,timeoutMs:45000});
      if (r.statusCode<200 || r.statusCode>=300 || !Buffer.isBuffer(r.buffer) || !r.buffer.length) return invalid;
      if (r.buffer.length>maxBytes) return tooLarge;
      if (!videoAttachmentRegistry.resolve(ref,{roleKey:this._roleKey(this.getConfig() || {}),context:ctx}).ok) return invalid;
      return {ok:true,buffer:r.buffer};
    } catch { return {ok:false,code:'douyin.attachment_unavailable',error:'无法在限额内读取本条消息的视频附件，未取得画面。'}; }
  }

  async _watchAttachment(args = {}, ctx = {}, cfg = {}, opts = {}) {
    const signal = opts.signal || null;
    const level = String(args.detailLevel || args.timelineDetail || 'detailed').toLowerCase() === 'detailed' ? 'detailed' : 'fast';
    const ref = String(args.attachmentRef || '').trim();
    const base = { platform: 'local_video', sourceKind: 'user_file', action: 'douyin_watch', detailLevel: level, attachmentRef: ref, note: '基于你发来的视频文件；不是抖音链接作品，不伪造作品ID/作者。' };
    if (!isOwnerVoiceContext(ctx)) return { ...base, ok: false, status: 'failed', code: 'douyin.owner_only', error: '视频附件分析仅主人私聊或已认证主人控制台可用' };
    if (!isVideoAttachmentRef(ref)) return { ...base, ok: false, status: 'failed', code: 'douyin.attachment_ref_invalid', error: '视频附件引用无效、已过期或不属于当前角色/会话，请重新发送视频文件' };
    const got = videoAttachmentRegistry.resolve(ref, { roleKey: this._roleKey(cfg), context: ctx });
    if (!got.ok) return { ...base, ok: false, status: 'failed', code: got.code === 'attachment_owner_only' ? 'douyin.owner_only' : 'douyin.attachment_ref_invalid', error: '视频附件引用无效、已过期或不属于当前角色/会话，请重新发送视频文件' };
    const fileName = cleanText(got.file?.name || 'video.mp4', 120) || 'video.mp4';
    base.title = fileName; base.fileName = fileName; base.attachmentSize = Math.max(0, Number(got.file?.size) || 0);
    if (level !== 'detailed') return { ...base, ok: true, status: 'metadata_only', hint: '视频附件已收到；fast 只看文件信息，不下载不分析。明确要理解视频时请用 detailLevel:"detailed"。' };
    let buffer;
    try {
      if (base.attachmentSize > DOUYIN_MAX_SOURCE_BYTES) throw new DouyinError('douyin.source_too_large', '视频附件超过大小限额');
      const url = await got.resolveUrl();
      if (!url || !/^https?:/i.test(String(url))) throw new DouyinError('douyin.attachment_url_unavailable', '无法取得QQ视频附件的下载地址');
      const res = await this.safeFetchResourceImpl(url, { maxBytes: DOUYIN_MAX_SOURCE_BYTES, timeoutMs: 120000 });
      if (res.statusCode < 200 || res.statusCode >= 300) throw new DouyinError('douyin.attachment_download_failed', '视频附件下载 HTTP ' + res.statusCode);
      buffer = res.buffer;
      if (!buffer || !buffer.length) throw new DouyinError('attachment.empty', '视频附件为空或读取失败');
    } catch (e) {
      return { ...base, ok: false, status: 'failed', code: String(e?.code || 'douyin.attachment_download_failed'), error: '未能读取你发来的视频附件：' + cleanErr(e), hint: '请重新发送视频文件或改用较小的 mp4；没有生成视频内容结论。' };
    }
    if (signal?.aborted) return { ...base, ok: false, status: 'failed', code: 'douyin.cancelled', error: '已取消' };
    let acquired;
    try { acquired = await this._getSourceStore(cfg).saveBuffer({ buffer, fileName, signal }); }
    catch (e) { return { ...base, ok: false, status: 'failed', code: String(e?.code || 'douyin.attachment_invalid'), error: '视频附件校验未通过：' + cleanErr(e), hint: '请确认发送的是带可用视频轨道的 mp4/mov 等文件，必要时重新发送；没有生成视频内容结论。' }; }
    const atSec = safeNum(args.atSec); const atLimit = Number(acquired.durationSec) || 0;
    if (atSec !== null && (atSec < 0 || (atLimit > 0 && atSec > atLimit + 0.05))) return { ...base, ok: false, status: 'failed', code: 'douyin.at_sec_invalid', error: 'atSec 必须是非负且不超过视频时长的秒数' };
    const query = String(args.query ?? args.q ?? '').slice(0, 2000);
    const verticalShort = Boolean(acquired.width && acquired.height && Number(acquired.height) > Number(acquired.width) && Number(acquired.durationSec) >= 10 && Number(acquired.durationSec) <= 60);
    const contentId = 'attachment:' + acquired.hash.slice(0, 16); const partId = 'attachment-' + acquired.hash.slice(0, 16);
    const input = { file: acquired.file, cfg, rootDir: acquired.rootDir, expectedHash: acquired.hash, roleId: this._roleId(cfg), contentId, partId, title: fileName, durationSec: acquired.durationSec, scope: 'private', detailLevel: 'detailed', refresh: false, shortForm: verticalShort, ...(atSec !== null ? { atSec } : {}), ...(query ? { query } : {}), ...(signal ? { signal } : {}) };
    let flow; try { flow = await this.watchFlowFn(input); } catch (e) { flow = { ok: false, status: 'failed', code: 'video.flow_failed', error: cleanErr(e), detailLevel: 'detailed' }; }
    if (!flow || typeof flow !== 'object') flow = { ok: false, status: 'failed', code: 'video.flow_failed', detailLevel: 'detailed' };
    const baseDir = flow.timelineFile ? path.dirname(flow.timelineFile) : null;
    let timeline = null;
    try { timeline = baseDir ? loadTimeline(baseDir, flow.partId || input.partId) : null; } catch {}
    if (!timeline && flow.timeline && flow.timeline.schema === 'stellar.video.timeline.v1') timeline = flow.timeline;
    if (!timeline) return { ...base, ok: false, status: flow.status || 'failed', code: String(flow.code || 'douyin.analysis_failed'), error: '视频附件已校验，但分析引擎没有返回可用 timeline：' + cleanErr(flow.error || flow.code || 'analysis failed'), source: { cached: acquired.cached, refreshed: false } };
    const refId = this._rememberRef({ roleKey: this._roleKey(cfg), scope: this._scope(ctx), videoId: null, sourceKind: 'attachment', title: fileName, attachmentRef: got.ref, timeline, timelineBase: baseDir, file: acquired.file, hash: acquired.hash, detailLevel: 'detailed' });
    const fsafe = sanitizeFlowSummary(flow, timeline, args);
    const hitResult = selectHitsDetailed(timeline, { query, atSec, limit: 5 });
    const hits = hitResult.hits;
    const status = flow.ok === false ? (flow.status || 'partial') : (flow.status === 'ready' || flow.ok === true ? 'ready' : 'partial');
    const { sel, visualSelection } = this._visualsFor(timeline, baseDir, query, atSec, args.maxImages, hitResult);
    const ackIds = this._registerVisualAck(timeline, sel, baseDir);
    const warnings = acquired.hasAudio === true ? [] : [{ stage: 'audio', code: 'video.no_audio', message: '视频附件没有可用音轨；只基于画面/OCR/视觉证据，不补写口播。' }];
    return { ...base, durationSec: acquired.durationSec || 0, ok: flow.ok !== false, status, watchRef: refId, ...fsafe, hits, hitSummary: hitResult.summary, visualSelection, warnings,
      ...(sel && sel.images.length ? { __visionImages: sel.images, __visionAckIds: ackIds } : {}),
      source: { cached: acquired.cached === true, refreshed: false, original: 'user_file' },
      analysis: { detailLevel: flow.detailLevel || 'detailed', cached: flow.cached === true, code: flow.code || '', timelineSeconds: Number(timeline.durationSec) || 0 },
      media: { durationSec: acquired.durationSec || 0, hasAudio: acquired.hasAudio === true, width: acquired.width || null, height: acquired.height || null, shortForm: verticalShort },
      hint: '这是基于你发来的视频文件（不是链接作品）；追问用 douyin_query + watchRef。没有收到视觉回执时不能声称模型已经看懂画面。' };
  }

  async query(args = {}, ctx = {}) {
    const key = String(args.watchRef || '').trim();
    const r = this._refs.get(key);
    const attachment = r?.sourceKind === 'attachment';
    const platform = attachment ? 'local_video' : 'douyin';
    if (!isOwnerVoiceContext(ctx)) return { ok: false, platform, action: 'douyin_query', code: 'douyin.owner_only', error: (attachment ? '视频附件追问' : '抖音追问') + '仅主人私聊或已认证主人控制台可用' };
    if (!key) return { ok: false, platform: 'douyin', action: 'douyin_query', code: 'douyin.watch_ref_missing', error: 'douyin_query 需要上一次 douyin_watch 返回的 watchRef' };
    const invalid = { ok: false, platform, action: 'douyin_query', code: 'douyin.watch_ref_invalid', error: attachment ? 'watchRef 无效、已过期或不属于当前角色/会话，请重新发送视频文件并分析' : 'watchRef 无效、已过期或不属于当前角色/会话，请重新观看作品' };
    if (!r || r.expiresAt <= this.now()) { this._refs.delete(key); return invalid; }
    const cfg = this.getConfig() || {};
    if (r.roleKey !== this._roleKey(cfg) || r.scope !== this._scope(ctx)) return invalid;
    if (r.sourceKind === 'attachment' && r.attachmentRef && !videoAttachmentRegistry.isActive(r.attachmentRef)) return { ...invalid, code: 'douyin.attachment_ref_invalid', error: '视频附件引用已撤销或过期，旧时间轴不再可用，请重新发送视频文件' };
    if (r.grantId) {
      try {
        if (this.sourceProvider && typeof this.sourceProvider.isGrantValid === 'function') { if (!(await this.sourceProvider.isGrantValid(r.grantId))) return invalid; }
        else if (this.sourceProvider && typeof this.sourceProvider.status === 'function' && (await this.sourceProvider.status()) !== 'ready') return invalid;
      } catch { return invalid; }
    }
    try { if (await sha256File(r.file) !== r.hash) return { ...invalid, code: 'douyin.source_changed', error: '本地源视频内容已改变，旧时间轴不再可用，请重新观看' }; } catch { return invalid; }
    const query = String(args.query ?? args.q ?? '').slice(0, 2000); const atSec = safeNum(args.atSec); const atLimit = Number(r.timeline.durationSec) || 0;
    if (atSec !== null && (atSec < 0 || (atLimit > 0 && atSec > atLimit + 0.05))) return { ok: false, platform, action: 'douyin_query', code: 'douyin.at_sec_invalid', error: 'atSec 必须是非负且不超过视频时长的秒数' };
    const limit = Math.max(1, Math.min(10, Number(args.limit) || 5));
    const hitResult = selectHitsDetailed(r.timeline, { query, atSec, limit });
    const hits = hitResult.hits;
    const f = sanitizeFlowSummary({}, r.timeline, args);
    const { sel, visualSelection } = this._visualsFor(r.timeline, r.timelineBase, query, atSec, args.maxImages, hitResult);
    const ackIds = this._registerVisualAck(r.timeline, sel, r.timelineBase);
    const out = { ok: true, platform: r.sourceKind === 'attachment' ? 'local_video' : 'douyin', action: 'douyin_query', detailLevel: r.detailLevel, title: r.title || '', watchRef: key, hits, hitSummary: hitResult.summary, ...f, visualSelection, ...(sel && sel.images.length ? { __visionImages: sel.images, __visionAckIds: ackIds } : {}), note: 'ASR/OCR/画面是不同证据轴；hits 与 conflicts 并列，不把 OCR 当台词，也不能把未附帧当已理解画面。' };
    if (r.sourceKind === 'attachment') return { ...out, sourceKind: 'user_file' };
    return { ...out, sourceKind: 'douyin_link', videoId: r.videoId, url: canonicalVideoUrl(r.videoId) };
  }
}
