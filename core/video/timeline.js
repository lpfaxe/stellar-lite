// 统一视频证据时间轴（纯数据 + 原子落盘）。所有时间均是源视频秒；旧 manifest/查询结构不被改写。
// 三层严格分开：remoteDeclared（上游声明）、localAvailable（本机确实有文件/文本）、modelSeen（已交给模型的输入记录）。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { unionIntervals, complementIntervals, subtractIntervals, totalSeconds, normalizeIntervals, toSpan, formatTimecode } from './intervals.js';

export const TIMELINE_SCHEMA = 'stellar.video.timeline.v1';
export const TIMELINE_VERSION = 1;
export const TIMELINE_ALGORITHM_VERSION = 'video-timeline-1';

function nowMs() { return Date.now(); }
function roundSec(n) { const x = Number(n); return Number.isFinite(x) ? Math.round(x * 1e6) / 1e6 : 0; }
function sha1(text) { return crypto.createHash('sha1').update(String(text)).digest('hex'); }
function sha256(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }
function shortHash(text, n = 10) { return sha1(text).slice(0, n); }
function clampSec(n, dur) { const v = Math.max(0, Number(n) || 0); return Number.isFinite(dur) && dur > 0 ? Math.min(v, dur) : v; }

export function makePartId({ cid = null, page = null, partId = '' } = {}) {
  if (partId !== undefined && partId !== null && String(partId).trim()) return String(partId).trim();
  if (cid !== undefined && cid !== null && String(cid).trim()) return 'cid-' + String(cid).trim();
  if (page !== undefined && page !== null && String(page).trim()) return 'p-' + String(page).trim();
  return 'main';
}

export function safeSegment(value, fallback = 'main') {
  const raw = String(value ?? '').trim() || fallback;
  const cleaned = raw.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '_').slice(0, 72) || fallback;
  if (cleaned === raw && cleaned.length <= 72) return cleaned;
  return cleaned + '-' + shortHash(raw, 8);
}

export function timelineBaseName(partId = 'main') { return 'timeline-' + safeSegment(partId); }
export function timelineFilePath(baseDir, partId = 'main') { return path.join(baseDir, timelineBaseName(partId) + '.json'); }
export function timelineAssetDir(baseDir, partId = 'main') { return path.join(baseDir, timelineBaseName(partId)); }
export function storyboardSheetRelative(sheetIndex) { return 'sheets/sheet-' + Number(sheetIndex) + '.jpg'; }
export function keyframeRelative(timeSec, seq = 0) { return 'keyframes/key-' + String(seq) + '-' + String(Math.round(Math.max(0, Number(timeSec) || 0) * 1000)).padStart(8, '0') + '.jpg'; }

export function computeSourceVersion({ contentId = '', partId = '', cid = '', durationSec = 0, title = '', extra = '' } = {}) {
  return 'sv_' + sha1(JSON.stringify([contentId, partId, cid, Number(durationSec) || 0, title, extra])).slice(0, 16);
}

export function createTimeline({ contentId, partId = 'main', cid = null, page = null, durationSec = 0, title = '', sourceVersion = '', timeBase = {}, now = nowMs() } = {}) {
  if (!contentId) throw new Error('createTimeline 需要 contentId');
  const dur = Math.max(0, Number(durationSec) || 0);
  const pid = String(partId || makePartId({ cid, page }));
  const baseIn = timeBase && typeof timeBase === 'object' ? timeBase : {};
  const tb = { unit: 'seconds', origin: 'source-start', offsetSec: Number(baseIn.offsetSec) || 0, ...(baseIn.precisionSec ? { precisionSec: Number(baseIn.precisionSec) } : {}) };
  return {
    schema: TIMELINE_SCHEMA,
    version: TIMELINE_VERSION,
    algorithmVersion: TIMELINE_ALGORITHM_VERSION,
    contentId: String(contentId),
    partId: pid,
    ...(cid !== undefined && cid !== null ? { cid: String(cid) } : {}),
    ...(page !== undefined && page !== null ? { page: Number(page) || page } : {}),
    title: String(title || ''),
    durationSec: dur,
    timeBase: tb,
    sourceVersion: String(sourceVersion || computeSourceVersion({ contentId, partId: pid, cid, durationSec: dur, title })),
    createdAt: now,
    updatedAt: now,
    remoteDeclared: { metadata: null, subtitles: null, storyboard: null },
    localAvailable: { subtitles: null, storyboard: [], keyframes: [], clips: [] },
    clips: [],
    subtitles: [],
    speech: [],
    ocr: [],
    silent: [],
    visualEvents: [],
    checkpoints: [],
    evidencePoints: [],
    failures: [],
    modelInputs: [],
    modelSeen: [],
    scan: null,
    processing: {},
  };
}

export function ensureTimelineShape(tl) {
  if (!tl || typeof tl !== 'object' || tl.schema !== TIMELINE_SCHEMA) { const e = new Error('不是有效的 Stellar 视频时间轴'); e.code = 'timeline_invalid'; throw e; }
  for (const k of ['subtitles', 'speech', 'ocr', 'silent', 'visualEvents', 'checkpoints', 'evidencePoints', 'failures', 'clips', 'modelInputs', 'modelSeen']) if (!Array.isArray(tl[k])) tl[k] = [];
  tl.remoteDeclared = tl.remoteDeclared || { metadata: null, subtitles: null, storyboard: null };
  tl.localAvailable = tl.localAvailable || { subtitles: null, storyboard: [], keyframes: [], clips: [] };
  for (const k of ['storyboard', 'keyframes', 'clips']) if (!Array.isArray(tl.localAvailable[k])) tl.localAvailable[k] = [];
  tl.processing = tl.processing || {};
  tl.timeBase = tl.timeBase || { unit: 'seconds', origin: 'source-start', offsetSec: 0 };
  tl.algorithmVersion = tl.algorithmVersion || TIMELINE_ALGORITHM_VERSION;
  return tl;
}

export function loadTimeline(baseDir, partId = 'main') {
  const file = timelineFilePath(baseDir, partId);
  if (!fs.existsSync(file)) return null;
  let parsed;
  try { parsed = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (err) { const e = new Error('读取视频时间轴失败（JSON 损坏）：' + err.message); e.code = 'timeline_corrupt'; throw e; }
  try { ensureTimelineShape(parsed); } catch (err) { err.message += '：' + file; throw err; }
  if (parsed.partId !== String(partId)) { const e = new Error('视频时间轴 partId 不匹配：' + parsed.partId + ' != ' + partId); e.code = 'timeline_part_mismatch'; throw e; }
  return parsed;
}

export function saveTimeline(baseDir, timeline) {
  ensureTimelineShape(timeline);
  refreshProcessing(timeline);
  timeline.updatedAt = nowMs();
  fs.mkdirSync(baseDir, { recursive: true });
  const file = timelineFilePath(baseDir, timeline.partId);
  const tmp = file + '.tmp-' + process.pid + '-' + crypto.randomBytes(4).toString('hex');
  try {
    fs.writeFileSync(tmp, JSON.stringify(timeline));
    fs.renameSync(tmp, file);
  } catch (err) {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {}
    throw err;
  }
  return file;
}

export function setRemoteMetadata(timeline, meta = {}) {
  const dur = Number(meta.durationSec);
  if (Number.isFinite(dur) && dur > 0) timeline.durationSec = roundSec(dur);
  if (meta.title !== undefined) timeline.title = String(meta.title || '');
  if (meta.cid !== undefined && meta.cid !== null) timeline.cid = String(meta.cid);
  if (meta.page !== undefined && meta.page !== null) timeline.page = Number(meta.page) || meta.page;
  if (meta.sourceVersion) timeline.sourceVersion = String(meta.sourceVersion);
  else if (meta.refreshSourceVersion === true) timeline.sourceVersion = computeSourceVersion({ contentId: timeline.contentId, partId: timeline.partId, cid: timeline.cid || '', durationSec: timeline.durationSec, title: timeline.title, extra: meta.extra || '' });
  timeline.remoteDeclared.metadata = { title: timeline.title, durationSec: timeline.durationSec, ...(timeline.cid ? { cid: timeline.cid } : {}), ...(meta.aid ? { aid: String(meta.aid) } : {}), sourceVersion: timeline.sourceVersion, capturedAt: meta.now || nowMs() };
  return timeline.remoteDeclared.metadata;
}

export function recordRemoteSubtitlesDeclaration(timeline, meta = {}) {
  timeline.remoteDeclared.subtitles = { available: Boolean(meta.available), count: Number(meta.count) || 0, lan: String(meta.lan || ''), declaredAt: meta.now || nowMs() };
}

function normalizeSubtitleRow(row, i) {
  const start = Number(row?.startSec ?? row?.from ?? row?.start ?? 0);
  let end = Number(row?.endSec ?? row?.to ?? row?.end ?? start);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  if (end < start) end = start;
  const text = String(row?.text ?? row?.content ?? '').trim();
  if (!text) return null;
  return { startSec: Math.max(0, start), endSec: Math.max(0, end), text };
}

export function recordSubtitles(timeline, rows = [], meta = {}) {
  const origin = String(meta.origin || meta.source || 'remote');
  const dur = timeline.durationSec > 0 ? timeline.durationSec : Infinity;
  const items = [];
  let i = 0;
  for (const row of Array.isArray(rows) ? rows : []) {
    const n = normalizeSubtitleRow(row, i); i += 1; if (!n) continue;
    const startSec = clampSec(n.startSec, dur), endSec = clampSec(Math.max(n.startSec, n.endSec), dur);
    items.push({ id: 'sub_' + shortHash(origin + '|' + startSec + '|' + endSec + '|' + n.text), kind: 'subtitle', origin, startSec: roundSec(startSec), endSec: roundSec(endSec), text: n.text, ...(meta.lan ? { lan: String(meta.lan) } : {}) });
  }
  items.sort((a, b) => a.startSec - b.startSec || a.endSec - b.endSec);
  // 同源字幕重取时替换旧字幕，保留其他来源（如未来 OCR/ASR 转写不混入本轴）。
  const keep = timeline.subtitles.filter((s) => (s.origin || 'remote') !== origin);
  timeline.subtitles = [...keep, ...items].sort((a, b) => a.startSec - b.startSec);
  timeline.remoteDeclared.subtitles = { available: items.length > 0, count: items.length, lan: String(meta.lan || ''), ...(meta.declaredAt ? { declaredAt: meta.declaredAt } : {}) };
  timeline.localAvailable.subtitles = { acquired: true, origin, count: items.length, ...(meta.lan ? { lan: String(meta.lan) } : {}), ...(meta.srtPath ? { srtPath: String(meta.srtPath) } : {}), acquiredAt: meta.now || nowMs() };
  return items;
}

export function recordSpeechEvidence(timeline, resultOrItems, meta = {}) {
  const now = meta.now || nowMs();
  const metaStart = Number.isFinite(Number(meta.startSec)) ? Number(meta.startSec) : 0;
  const metaEnd = Number.isFinite(Number(meta.endSec)) ? Number(meta.endSec) : (timeline.durationSec || metaStart);
  if (resultOrItems && !Array.isArray(resultOrItems) && resultOrItems.ok === false) {
    recordFailure(timeline, { source: 'asr', startSec: metaStart, endSec: metaEnd, code: resultOrItems.code || 'asr.failed', error: resultOrItems.error || '语音转写失败', now });
    return [];
  }
  const obj = resultOrItems && !Array.isArray(resultOrItems) ? resultOrItems : {};
  const rawItems = Array.isArray(resultOrItems) ? resultOrItems : (Array.isArray(obj.segments) ? obj.segments : (Array.isArray(obj.items) ? obj.items : (obj.text ? [obj] : [])));
  const dur = timeline.durationSec > 0 ? timeline.durationSec : Infinity;
  let added = 0;
  const ids = new Set(timeline.speech.map((s) => s.id));
  for (const row of rawItems) {
    const text = String(row?.text || '').trim(); if (!text) continue;
    let a = Number(row?.startSec ?? row?.from ?? meta.startSec); if (!Number.isFinite(a)) a = metaStart;
    let b = Number(row?.endSec ?? row?.to ?? meta.endSec); if (!Number.isFinite(b)) b = metaEnd;
    a = clampSec(a, dur); b = clampSec(Math.max(a, b), dur);
    const provider = String(row?.provider || meta.provider || obj.provider || 'asr');
    const model = String(row?.model || meta.model || obj.model || '');
    const id = 'sp_' + shortHash(provider + '|' + model + '|' + roundSec(a) + '|' + roundSec(b) + '|' + text);
    if (ids.has(id)) continue; ids.add(id); added += 1;
    timeline.speech.push({ id, kind: 'speech', origin: 'asr', startSec: roundSec(a), endSec: roundSec(b), text, provider, ...(model ? { model } : {}), ...(row.confidence !== undefined ? { confidence: Number(row.confidence) } : {}), ...(row.language || meta.language ? { language: String(row.language || meta.language) } : {}), recordedAt: now });
  }
  timeline.speech.sort((a, b) => a.startSec - b.startSec);
  if (obj.partial || (Array.isArray(obj.errors) && obj.errors.length)) {
    for (const er of (obj.errors || []).slice(0, 20)) recordFailure(timeline, { source: 'asr', startSec: er.startSec ?? metaStart, endSec: er.endSec ?? metaEnd, code: er.code || 'asr.partial', error: er.error || '部分语音转写失败', now });
    timeline.processing.speech = { ...(timeline.processing.speech || {}), status: added ? 'partial' : 'failed', errors: (obj.errors || []).length, updatedAt: now };
  } else {
    timeline.processing.speech = { status: added ? 'ready' : 'empty', count: timeline.speech.length, updatedAt: now };
  }
  return added;
}

export function recordOcrEvidence(timeline, items = [], meta = {}) {
  const now = meta.now || nowMs();
  const obj = items && !Array.isArray(items) ? items : {};
  const raw = Array.isArray(items) ? items : (Array.isArray(obj.items) ? obj.items : (Array.isArray(obj.segments) ? obj.segments : (Array.isArray(obj.evidence) ? obj.evidence : [])));
  const dur = timeline.durationSec > 0 ? timeline.durationSec : Infinity;
  const ids = new Set(timeline.ocr.map((x) => x.id));
  let added = 0;
  for (const row of raw) {
    const text = String(row?.text || '').trim(); if (!text) continue;
    const pt = Number(row?.timeSec ?? row?.frameTimeSec ?? meta.timeSec);
    let a = Number(row?.startSec ?? row?.from ?? (Number.isFinite(pt) ? pt : meta.startSec)); if (!Number.isFinite(a)) a = 0;
    let b = Number(row?.endSec ?? row?.to ?? meta.endSec); if (!Number.isFinite(b)) b = a;
    a = clampSec(a, dur); b = clampSec(Math.max(a, b), dur);
    const engine = String(row?.engine || row?.source || meta.engine || meta.source || 'ocr');
    const id = 'ocr_' + shortHash(engine + '|' + roundSec(a) + '|' + roundSec(b) + '|' + text);
    if (ids.has(id)) continue; ids.add(id); added += 1;
    timeline.ocr.push({ id, kind: 'ocr', origin: 'ocr', startSec: roundSec(a), endSec: roundSec(b), ...(Number.isFinite(pt) ? { timeSec: roundSec(pt) } : {}), text, engine, ...(row.confidence !== undefined ? { confidence: Number(row.confidence) } : {}), ...(row.region !== undefined ? { region: row.region } : {}), ...(row.framePath ? { framePath: String(row.framePath) } : {}), ...(row.frameId ? { frameId: String(row.frameId) } : {}), ...((row.imageSha256 || row.frameHash) ? { imageSha256: String(row.imageSha256 || row.frameHash) } : {}), ...(row.provider ? { provider: String(row.provider) } : {}), ...(row.model ? { model: String(row.model) } : {}), recordedAt: now });
  }
  timeline.ocr.sort((a, b) => a.startSec - b.startSec);
  if (obj.failed || obj.ok === false) recordFailure(timeline, { source: 'ocr', startSec: meta.startSec ?? 0, endSec: meta.endSec ?? (timeline.durationSec || 0), code: obj.code || 'ocr.failed', error: obj.error || 'OCR 失败', now });
  timeline.processing.ocr = { status: timeline.ocr.length ? (obj.partial ? 'partial' : 'ready') : (obj.failed || obj.ok === false ? 'failed' : 'empty'), count: timeline.ocr.length, updatedAt: now };
  return added;
}

export function recordFailure(timeline, failure = {}) {
  const now = failure.now || nowMs();
  const dur = timeline.durationSec > 0 ? timeline.durationSec : Infinity;
  const a = clampSec(failure.startSec ?? 0, dur);
  const b = clampSec(Math.max(a, failure.endSec ?? a), dur);
  const hasExplicitAttempts = failure.attempts !== undefined && Number.isFinite(Number(failure.attempts));
  const rec = { id: 'fail_' + (timeline.failures.length + 1) + '_' + shortHash(String(failure.source || '') + '|' + a + '|' + b + '|' + now, 6), source: String(failure.source || 'unknown'), startSec: roundSec(a), endSec: roundSec(b), code: String(failure.code || 'failed'), error: String(failure.error || '').slice(0, 500), createdAt: now, attempts: Math.max(1, Math.floor(Number(failure.attempts) || 1)), ...(failure.sheetIndex !== undefined ? { sheetIndex: Number(failure.sheetIndex) } : {}), ...(failure.chunkIndex !== undefined ? { chunkIndex: Number(failure.chunkIndex) } : {}), ...(failure.catalogHash ? { catalogHash: failure.catalogHash } : {}) };
  // 同一未解决故障（同源/代码/区间/页/块/catalog）重试失败只累计次数并刷新最近错误，不堆一串重复 active failure。
  const sameOpt = (x, y) => x === y || (x !== undefined && y !== undefined && String(x) === String(y));
  const existing = timeline.failures.find((f) => !f.resolvedAt && f.source === rec.source && f.code === rec.code && f.startSec === rec.startSec && f.endSec === rec.endSec
    && sameOpt(f.sheetIndex, rec.sheetIndex) && sameOpt(f.chunkIndex, rec.chunkIndex) && sameOpt(f.catalogHash, rec.catalogHash));
  if (existing) { existing.error = rec.error; existing.lastSeenAt = now; existing.attempts = hasExplicitAttempts ? Math.max(Number(existing.attempts) || 1, rec.attempts) : ((Number(existing.attempts) || 1) + 1); return existing; }
  timeline.failures.push(rec);
  return rec;
}

export function resolveFailures(timeline, predicate, now = nowMs()) {
  let n = 0;
  for (const f of timeline.failures) {
    if (f.resolvedAt) continue;
    if (predicate(f)) { f.resolvedAt = now; n += 1; }
  }
  return n;
}

export function recordSilentEvidence(timeline, intervals = [], meta = {}) {
  const dur = timeline.durationSec > 0 ? timeline.durationSec : Infinity;
  const reason = String(meta.reason || 'silence');
  const rows = unionIntervals(intervals, { durationSec: dur });
  // 同一来源的静音检测重算时替换旧的同类区间，保留 no_audio 等其他理由。
  timeline.silent = timeline.silent.filter((x) => (x.reason || 'silence') !== reason);
  for (const r of rows) if (r.endSec > r.startSec) timeline.silent.push({ id: 'sil_' + shortHash(reason + '|' + r.startSec + '|' + r.endSec), startSec: r.startSec, endSec: r.endSec, reason, ...(meta.noiseDb !== undefined ? { noiseDb: meta.noiseDb } : {}), ...(meta.minSilenceSec !== undefined ? { minSilenceSec: meta.minSilenceSec } : {}) });
  timeline.silent.sort((a, b) => a.startSec - b.startSec);
  return rows;
}

function normalizeCost(cost) {
  const obj = cost && typeof cost === 'object' ? cost : {};
  // 没有调用方/账本给出的计价依据时保持未知；时间轴是本地证据，不自行写正式费用账本，也不重复累计一次调用。
  const known = obj.known === true;
  return { ...obj, known, ...(known ? {} : { currency: obj.currency ?? null, note: obj.note || '没有本次模型调用的计价依据；金额未知，不在时间轴重复记账。' }) };
}
function sanitizeImageMeta(im) {
  return { kind: String(im.kind || 'image'), ...(im.id ? { id: String(im.id) } : {}), ...(Number.isFinite(Number(im.timeSec)) ? { timeSec: Number(im.timeSec) } : {}), ...(im.sheetIndex !== undefined ? { sheetIndex: Number(im.sheetIndex) } : {}), ...(Number.isFinite(Number(im.bytes)) ? { bytes: Number(im.bytes) } : {}), ...(im.sha256 ? { sha256: String(im.sha256) } : {}), ...(im.mime ? { mime: String(im.mime) } : {}) };
}
export function recordModelInput(timeline, input = {}) {
  const now = input.now || nowMs();
  const rec = { id: 'mi_' + (timeline.modelInputs.length + 1) + '_' + shortHash(String(now) + '|' + (input.detailLevel || '') + '|' + (input.query || ''), 6), createdAt: now, detailLevel: String(input.detailLevel || 'fast'), ...(input.query ? { query: String(input.query).slice(0, 200) } : {}), ...(input.atSec !== undefined && input.atSec !== null ? { atSec: Number(input.atSec) } : {}), evidenceIds: Array.isArray(input.evidenceIds) ? [...input.evidenceIds] : [], sheets: Array.isArray(input.sheets) ? [...input.sheets] : [], keyframes: Array.isArray(input.keyframes) ? [...input.keyframes] : [], images: Array.isArray(input.images) ? input.images.filter((im) => im && typeof im === 'object').map(sanitizeImageMeta) : [], coverage: normalizeIntervals(input.coverage || [], { durationSec: timeline.durationSec || Infinity }), ...(input.estimatedTokens !== undefined ? { estimatedTokens: input.estimatedTokens } : {}), ...(input.usage && typeof input.usage === 'object' ? { usage: { ...input.usage } } : {}), cost: normalizeCost(input.cost), ...(input.cache && typeof input.cache === 'object' ? { cache: { ...input.cache } } : {}) };
  timeline.modelInputs.push(rec);
  if (timeline.modelInputs.length > 100) timeline.modelInputs.splice(0, timeline.modelInputs.length - 100);
  return rec;
}

export function recordModelSeen(timeline, ack = {}) {
  const now = ack.at || ack.now || nowMs();
  const input = ack.inputId ? timeline.modelInputs.find((x) => x.id === ack.inputId) : null;
  const evidenceIds = ack.evidenceIds || input?.evidenceIds || [];
  const coverage = normalizeIntervals(ack.coverage || input?.coverage || [], { durationSec: timeline.durationSec || Infinity });
  const rec = { id: 'ms_' + (timeline.modelSeen.length + 1) + '_' + shortHash(String(ack.inputId || '') + '|' + now, 6), at: now, ...(ack.inputId ? { inputId: String(ack.inputId) } : {}), evidenceIds: [...evidenceIds], sheets: ack.sheets || input?.sheets || [], keyframes: ack.keyframes || input?.keyframes || [], images: Array.isArray(ack.images) ? ack.images.filter((im) => im && typeof im === 'object').map(sanitizeImageMeta) : (input?.images || []), coverage, ...(ack.cost ? { cost: normalizeCost(ack.cost) } : {}), ...(ack.usage && typeof ack.usage === 'object' ? { usage: { ...ack.usage } } : {}), ...(ack.ledgerRef ? { ledgerRef: String(ack.ledgerRef) } : {}) };
  timeline.modelSeen.push(rec);
  if (input) input.seenAt = now;
  return rec;
}

export function refreshProcessing(timeline) {
  ensureTimelineShape(timeline);
  const dur = Number(timeline.durationSec) || 0;
  const active = timeline.failures.filter((f) => !f.resolvedAt);
  const failSrc = (src) => active.some((f) => f.source === src);
  const subs = timeline.subtitles.length;
  timeline.processing = timeline.processing || {};
  timeline.processing.subtitles = { status: subs ? (failSrc('subtitles') ? 'partial' : 'ready') : (timeline.localAvailable.subtitles?.acquired ? (failSrc('subtitles') ? 'failed' : 'empty') : 'not_started'), count: subs };
  const cat = timeline.remoteDeclared.storyboard;
  const declared = Number(cat?.totalSheets) || (Array.isArray(cat?.images) ? cat.images.length : 0);
  const localSheets = new Set((timeline.localAvailable.storyboard || []).map((s) => Number(s.sheetIndex)));
  let sbStatus = 'not_started';
  if (declared > 0) sbStatus = localSheets.size === 0 ? (failSrc('storyboard') ? 'failed' : 'pending') : (localSheets.size >= declared ? 'ready' : 'partial');
  else if (cat && cat.available === false) sbStatus = 'unavailable';
  timeline.processing.storyboard = { status: sbStatus, declaredSheets: declared, localSheets: localSheets.size, missingSheets: Math.max(0, declared - localSheets.size) };
  const sc = timeline.scan;
  const cov = sc ? unionIntervals(sc.coverage || [], { durationSec: dur || Infinity }) : [];
  const covSec = totalSeconds(cov);
  let scanStatus = 'not_started';
  if (sc && (sc.chunks?.length || sc.coverage?.length)) {
    const decodeFailed = active.some((f) => f.source === 'decode');
    if (dur > 0 && covSec >= dur - 0.05 && !decodeFailed) scanStatus = 'complete';
    else if (covSec > 0) scanStatus = 'partial';
    else scanStatus = decodeFailed ? 'failed' : 'pending';
  }
  timeline.processing.scan = { status: scanStatus, coverageSec: covSec, chunksDone: (sc?.chunks || []).filter((c) => c.status === 'done').length, chunksTotal: (sc?.chunks || []).length, ...(sc?.temporal ? { temporal: sc.temporal } : {}) };
  timeline.processing.speech = { ...(timeline.processing.speech || {}), status: timeline.speech.length ? (failSrc('asr') ? 'partial' : 'ready') : (failSrc('asr') ? 'failed' : (timeline.processing.speech?.status || 'not_started')), count: timeline.speech.length };
  timeline.processing.ocr = { ...(timeline.processing.ocr || {}), status: timeline.ocr.length ? (failSrc('ocr') ? 'partial' : 'ready') : (failSrc('ocr') ? 'failed' : (timeline.processing.ocr?.status || 'not_started')), count: timeline.ocr.length };
  const pendingInputs = timeline.modelInputs.filter((i) => !i.seenAt).length;
  timeline.processing.visual = { status: timeline.modelSeen.length ? 'seen' : (timeline.modelInputs.length ? 'input_pending' : 'not_seen'), inputs: timeline.modelInputs.length, pendingInputs, seenAcks: timeline.modelSeen.length };
  timeline.processing.keyframes = { status: timeline.localAvailable.keyframes.length ? 'ready' : 'none', count: timeline.localAvailable.keyframes.length };
  return timeline.processing;
}

function axisSummary(intervals, dur) {
  const merged = unionIntervals(intervals, { durationSec: dur > 0 ? dur : Infinity });
  const seconds = totalSeconds(merged);
  return { seconds: roundSec(seconds), ...(dur > 0 ? { ratio: Math.round((seconds / dur) * 10000) / 10000 } : { ratio: null }), intervals: merged.map((x) => ({ startSec: x.startSec, endSec: x.endSec, timeLabel: formatTimecode(x.startSec) + '-' + formatTimecode(x.endSec), ...(Math.abs(x.endSec - x.startSec) < 0.001 ? { point: true } : {}) })), ...(dur > 0 ? { gaps: complementIntervals(merged, dur).map((x) => ({ startSec: x.startSec, endSec: x.endSec, timeLabel: formatTimecode(x.startSec) + '-' + formatTimecode(x.endSec), seconds: roundSec(x.endSec - x.startSec) })) } : { gaps: [] }) };
}

// 覆盖总表：每个轴单独求并集，重叠只算一次；不把「扫描过变化」当成「理解每一帧」。
export function summarizeTimeline(timeline) {
  // 摘要必须反映「当前」失败/单轴/模型回执；否则 recordModelInput/recordFailure 之后未 save 会看到过期 processing。
  refreshProcessing(timeline);
  const dur = Number(timeline.durationSec) > 0 ? Number(timeline.durationSec) : 0;
  const sc = timeline.scan || {};
  const activeFailures = timeline.failures.filter((f) => !f.resolvedAt);
  const axes = {
    decoded: axisSummary(sc.coverage || [], dur),
    subtitles: axisSummary((timeline.subtitles || []).filter((s) => s.available !== false), dur),
    speech: axisSummary((timeline.speech || []).filter((s) => s.available !== false), dur),
    ocr: axisSummary(timeline.ocr || [], dur),
    visual: axisSummary((timeline.modelSeen || []).flatMap((m) => m.coverage || []), dur),
    silent: axisSummary(timeline.silent || [], dur),
    failed: axisSummary(activeFailures, dur),
  };
  const declared = timeline.remoteDeclared.storyboard;
  const localSheets = timeline.localAvailable.storyboard || [];
  const seenSheets = new Set((timeline.modelSeen || []).flatMap((m) => m.sheets || []));
  const declaredSheets = Number(declared?.totalSheets) || (Array.isArray(declared?.images) ? declared.images.length : 0);
  const localSheetIds = [...new Set(localSheets.map((s) => Number(s.sheetIndex)))].sort((a, b) => a - b);
  const localFrames = localSheets.reduce((sum, s) => sum + (Number(s.frameCount) || 0), 0);
  const declaredFrames = Number(declared?.declaredFrames) || (Array.isArray(declared?.index) ? Math.min(declared.index.length, declaredSheets * (Number(declared?.perSheet) || 1)) : 0);
  return {
    schema: timeline.schema, algorithmVersion: timeline.algorithmVersion, contentId: timeline.contentId, partId: timeline.partId, ...(timeline.cid ? { cid: timeline.cid } : {}), title: timeline.title,
    durationSec: dur, durationKnown: dur > 0, timeBase: timeline.timeBase, sourceVersion: timeline.sourceVersion,
    remoteDeclared: { metadata: Boolean(timeline.remoteDeclared.metadata), subtitles: timeline.remoteDeclared.subtitles || null, storyboard: declared ? { available: Boolean(declared.available), declaredSheets, declaredFrames, timeSource: declared.timeSource || 'unknown', hasRemoteIndex: Array.isArray(declared.index) && declared.index.length > 0 } : null },
    localAvailable: { subtitles: timeline.subtitles.length, speech: timeline.speech.length, ocr: timeline.ocr.length, visualEvents: timeline.visualEvents.length, checkpoints: timeline.checkpoints.length, keyframes: timeline.localAvailable.keyframes.length, storyboard: { sheets: localSheetIds.length, sheetIds: localSheetIds, frames: localFrames } },
    modelSeen: { acks: timeline.modelSeen.length, inputs: timeline.modelInputs.length, pendingInputs: timeline.modelInputs.filter((i) => !i.seenAt).length, sheets: [...seenSheets].sort((a, b) => a - b), coverageSeconds: axes.visual.seconds },
    coverage: axes,
    storyboard: { declaredSheets, localSheets: localSheetIds.length, localSheetIds, missingSheets: Array.from({ length: declaredSheets }, (_, i) => i).filter((i) => !localSheetIds.includes(i)), localFrames, declaredFrames, modelSeenSheets: seenSheets.size },
    activeFailures: activeFailures.map((f) => ({ id: f.id, source: f.source, startSec: f.startSec, endSec: f.endSec, code: f.code, ...(f.sheetIndex !== undefined ? { sheetIndex: f.sheetIndex } : {}), timeLabel: formatTimecode(f.startSec) + '-' + formatTimecode(f.endSec) })),
    failureHistoryCount: timeline.failures.length,
    processing: JSON.parse(JSON.stringify(timeline.processing || {})),
    limits: { scansAreNotUnderstanding: true, framesUnderstoodOnlyWhenModelSeenAcknowledged: true, storyboardTimeSource: declared?.timeSource || null, temporal: sc.temporal || null, scanParams: sc.params || null },
  };
}

// 通用 clip 结果归并（bili video_clip 的可选接入用）：不改变既有返回字段。
export function recordClipEvidence(timeline, clipResult = {}, meta = {}) {
  const now = meta.now || nowMs();
  const start = Number(meta.startSec ?? clipResult.startSec ?? 0) || 0;
  const end = Number(meta.endSec ?? (clipResult.durationSec !== undefined ? start + Number(clipResult.durationSec) : (Number(clipResult.duration) || start + 30)));
  const clip = { startSec: roundSec(start), endSec: roundSec(Math.max(start, end)), ok: Boolean(clipResult.ok), bvid: timeline.contentId, source: 'video_clip', at: now };
  timeline.clips.push(clip); timeline.localAvailable.clips.push(clip);
  // 旧 clip 的 frames 是低清抽帧（approxSec 只是窗口均匀估计），记录为本地证据点；是否已给模型看另由 createModelInput/recordModelSeen 确认。
  const points = [];
  for (const f of (Array.isArray(clipResult.frames) ? clipResult.frames : [])) {
    const t = Number(f?.approxSec ?? f?.timeSec); if (!Number.isFinite(t)) continue;
    const id = 'ep_' + shortHash('clip-frame|' + t + '|' + (f.index || ''));
    if (!timeline.evidencePoints.some((p) => p.id === id)) timeline.evidencePoints.push({ id, timeSec: roundSec(t), kind: 'clip-frame', source: 'video_clip', approximate: true, ...(f.file ? { file: String(f.file) } : {}), bytes: Number(f.bytes) || 0 });
    points.push({ id, timeSec: roundSec(t) });
  }
  if (Array.isArray(clipResult.subtitles)) {
    // video_clip.subtitles 是带 [MM:SS] 前缀的字符串；仅当调用方另传结构化 rows 时写字幕轴，避免猜测时间。
    if (Array.isArray(meta.subtitleRows)) recordSubtitles(timeline, meta.subtitleRows, { origin: 'remote', ...(meta.subtitleMeta || {}) });
  }
  if (clipResult.asr && clipResult.asr.ok === false) {
    recordFailure(timeline, { source: 'asr', startSec: start, endSec: end, code: clipResult.asr.code || 'asr.failed', error: clipResult.asr.error || '局部语音转写失败', now });
  }
  if (clipResult.asr && clipResult.asr.ok) {
    const asr = clipResult.asr;
    if (Array.isArray(asr.segments)) recordSpeechEvidence(timeline, asr, { provider: asr.provider, model: asr.model, startSec: start, endSec: end, now });
    else if (String(asr.text || '').trim()) recordSpeechEvidence(timeline, { ...asr, segments: [{ startSec: start, endSec: end, text: asr.text, provider: asr.provider, model: asr.model }] }, { now });
  }
  if (clipResult.audioEvents && clipResult.audioEvents.ok) timeline.processing.audioEvents = { ok: true, at: now };
  timeline.processing.subtitles = timeline.processing.subtitles || {};
  return { clip, points };
}

export { unionIntervals, complementIntervals, subtractIntervals, totalSeconds, formatTimecode };
