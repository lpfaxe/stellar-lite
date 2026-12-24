// 时间轴选帧：fast 只复用已有故事板；detailed 在图片预算内优先使用本地关键帧，再补故事板。
// 这里只准备模型输入（recordModelInput pending），不假设模型已经看过；ACL/模型回执走 recordModelSeen。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { timelineAssetDir, recordModelInput } from './timeline.js';
import { storyboardSheetInfos, catalogFrames } from './storyboard.js';
import { unionIntervals, totalSeconds, formatTimecode } from './intervals.js';

function norm(s) { return String(s || '').toLowerCase(); }
function clamp(n, a, b) { return Math.max(a, Math.min(b, n)); }
function mimeOf(file) { return /\.png$/i.test(String(file || '')) ? 'image/png' : 'image/jpeg'; }
function sha256(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }
const UNKNOWN_COST = { known: false, currency: null, note: '本查询未调用付费模型；金额未知，沿用既有费用账本，不在时间轴重复累计。' };
const LOCAL_CACHE_USE = { localIndexRead: true, paidModelCalls: 0, remoteFetches: 0 };

export function buildKeywordAnchors(hits = []) {
  const list = Array.isArray(hits) ? hits : []; const anchors = []; let rawHitCount = 0, timedHitCount = 0, untimedHitCount = 0, duplicateHits = 0, ignoredHits = 0;
  for (let i = 0; i < list.length; i++) {
    const h = list[i]; if (!h || h.keywordMatched === false) { ignoredHits++; continue; } rawHitCount++;
    const sRaw = h.startSec === null || h.startSec === undefined || h.startSec === '' ? NaN : Number(h.startSec);
    if (!Number.isFinite(sRaw) || sRaw < 0) { untimedHitCount++; continue; } timedHitCount++;
    const eRaw = h.endSec === null || h.endSec === undefined || h.endSec === '' ? NaN : Number(h.endSec); const startSec = sRaw; const endSec = Number.isFinite(eRaw) && eRaw >= startSec ? eRaw : startSec;
    const prev = anchors.find((a) => Math.abs(a.timeSec - startSec) < 1.0);
    if (prev) { duplicateHits++; prev.endSec = Math.max(prev.endSec, endSec); prev.hitIndices.push(i); if (h.axis && !prev.axes.includes(String(h.axis))) prev.axes.push(String(h.axis)); if (h.evidenceId && !prev.evidenceIds.includes(h.evidenceId)) prev.evidenceIds.push(h.evidenceId); continue; }
    anchors.push({ index: anchors.length, rank: i + 1, timeSec: startSec, startSec, endSec, axes: h.axis ? [String(h.axis)] : [], evidenceIds: h.evidenceId ? [h.evidenceId] : [], hitIndices: [i], keywordScore: Number(h.keywordScore) || 0 });
  }
  return { anchors, rawHitCount, timedHitCount, untimedHitCount, duplicateHits, ignoredHits };
}
export function searchTimelineEvidence(timeline, { query = '', atSec = null, limit = 3 } = {}) {
  const rows = [];
  for (const table of ['subtitles', 'speech', 'ocr']) {
    for (const row of (timeline?.[table] || [])) {
      if (!row || row.available === false || !String(row.text || '').trim()) continue;
      rows.push({ ...row, axis: table });
    }
  }
  const cap = Math.max(1, Math.min(8, Number(limit) || 3));
  const hasAt = atSec !== null && atSec !== undefined && atSec !== '' && Number.isFinite(Number(atSec));
  const target = hasAt ? Math.max(0, Number(atSec)) : null;
  const terms = String(query || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
  let matched = [];
  if (hasAt) matched = rows.filter((r) => r.endSec >= target - 25 && r.startSec <= target + 25).map((r) => ({ ...r, score: 1 }));
  else if (terms.length) matched = rows.map((r) => { const lc = norm(r.text); const score = terms.reduce((n, t) => n + (lc.includes(t) ? 1 : 0), 0); return { ...r, score }; }).filter((r) => r.score > 0).sort((a, b) => b.score - a.score || a.startSec - b.startSec);
  const hits = [];
  for (const r of matched) {
    if (hits.some((h) => Math.abs(h.startSec - r.startSec) < 1.0 && h.axis === r.axis)) continue;
    hits.push({ evidenceId: r.id || null, axis: r.axis, source: r.origin || r.engine || r.provider || r.axis, startSec: r.startSec, endSec: r.endSec, timeRange: `${formatTimecode(r.startSec)}-${formatTimecode(r.endSec)}`, ...(r.score !== undefined ? { score: r.score } : {}), text: `[${formatTimecode(r.startSec)}] ${r.text}`.slice(0, 800) });
    if (hits.length >= cap) break;
  }
  return { hits, rows: matched, totalMatched: matched.length };
}

function chooseTargetTimes(timeline, { query, atSec, mode }) {
  const out = []; const seen = [];
  const push = (t, why) => { if (!Number.isFinite(Number(t))) return; const v = Math.max(0, Number(t)); if (seen.some((x) => Math.abs(x - v) < 0.35)) return; seen.push(v); out.push({ timeSec: v, why }); };
  const hasAt = atSec !== null && atSec !== undefined && atSec !== '' && Number.isFinite(Number(atSec));
  if (hasAt) push(Number(atSec), 'requested-atSec');
  const matched = searchTimelineEvidence(timeline, { query, atSec: hasAt ? atSec : null, limit: 6 });
  for (const r of matched.rows.slice(0, 8)) push(r.startSec, `text-${r.axis}`);
  const events = [...(timeline.visualEvents || [])].sort((a, b) => a.startSec - b.startSec);
  const prio = { cut: 1, 'slide-change': 1, flash: 2, 'gradual-change': 3 };
  for (const e of events.sort((a, b) => (prio[a.type] || 5) - (prio[b.type] || 5) || a.startSec - b.startSec)) { push(e.startSec, 'event-' + e.type); if (out.length >= 12) break; }
  const cps = [...(timeline.checkpoints || [])].sort((a, b) => ({ 'long-static': 1, 'scene-midpoint': 2, end: 3, periodic: 4 }[a.reason] || 5) - ({ 'long-static': 1, 'scene-midpoint': 2, end: 3, periodic: 4 }[b.reason] || 5) || a.timeSec - b.timeSec);
  for (const c of cps) { push(c.timeSec, 'checkpoint-' + c.reason); if (out.length >= 14) break; }
  for (const k of (timeline.localAvailable?.keyframes || [])) { push(k.timeSec, 'local-keyframe'); if (out.length >= 18) break; }
  if (!out.length) { const dur = Math.max(1, Number(timeline.durationSec) || 60); for (const r of [0.2, 0.5, 0.8]) push(Math.round(dur * r * 10) / 10, 'uniform-fallback'); }
  return out;
}

// 返回可直接并入 video_query 的结构：images 给 __visionImages，其他字段是选择元数据。
export const POINT_MATCH_TOLERANCE_SEC = 2;
function roundSelectionSec(v) { return Number.isFinite(Number(v)) ? Math.round(Number(v) * 1000) / 1000 : null; }
function spreadEven(rows, k) {
  if (!Array.isArray(rows) || !rows.length || !(k > 0)) return [];
  if (k >= rows.length) return rows.slice();
  if (k === 1) return [rows[Math.floor((rows.length - 1) / 2)]];
  const idx = []; for (let i = 0; i < k; i++) { const j = Math.round(i * (rows.length - 1) / (k - 1)); if (!idx.includes(j)) idx.push(j); }
  return idx.map((j) => rows[j]);
}
export function selectTimelineVisuals(timeline, { baseDir = null, query = '', atSec = null, mode = 'auto', detailLevel = 'fast', maxImages = null, maxKeyframes = null, selectionMode = 'legacy', keywordAnchors = [] } = {}) {
  const detailed = String(detailLevel || '').toLowerCase() === 'detailed';
  const requestedPolicy = ['whole-video', 'point-query', 'keyword-query'].includes(selectionMode) ? selectionMode : 'legacy';
  const cap = Math.max(0, Math.min(6, Math.round(Number(maxImages ?? (detailed ? 4 : 2)))));
  const keyCap = detailed ? Math.max(0, Math.min(cap, Math.round(Number(maxKeyframes ?? (requestedPolicy === 'whole-video' || requestedPolicy === 'keyword-query' ? cap : 2))))) : 0;
  const dur = Math.max(0, Number(timeline.durationSec) || 0);
  const assetDir = baseDir ? timelineAssetDir(baseDir, timeline.partId) : null;
  const localKeyRows = (timeline.localAvailable?.keyframes || []).filter((k) => k && Number.isFinite(Number(k.timeSec)) && k.file);
  const actualKeyRows = assetDir ? localKeyRows.filter((k) => { try { return fs.statSync(path.join(assetDir, k.file)).size > 0; } catch { return false; } }).sort((a, b) => Number(a.timeSec) - Number(b.timeSec)) : [];
  const hasTargetSec = atSec !== null && atSec !== undefined && atSec !== '' && Number.isFinite(Number(atSec));
  const pointTargetSec = hasTargetSec ? Math.max(0, Number(atSec)) : null;
  let activeMode = requestedPolicy;
  if (activeMode === 'point-query' && pointTargetSec === null) activeMode = 'legacy';
  if (activeMode === 'whole-video' && !actualKeyRows.length) activeMode = 'legacy';
  const keywordAnchorList = activeMode === 'keyword-query' && Array.isArray(keywordAnchors) ? keywordAnchors.filter((a) => a && Number.isFinite(Number(a.timeSec)) && Number(a.timeSec) >= 0).map((a, i) => ({ ...a, index: Number.isInteger(a.index) ? a.index : i })).sort((a, b) => Number(a.rank ?? (a.index + 1)) - Number(b.rank ?? (b.index + 1))) : [];
  let targets;
  if (activeMode === 'whole-video') targets = spreadEven(actualKeyRows, keyCap).map((k) => ({ timeSec: Number(k.timeSec), why: 'whole-video-spread' }));
  else if (activeMode === 'keyword-query') { const arr = []; for (let round = 0; arr.length < keyCap && keywordAnchorList.length && round <= keyCap; round++) { for (const a of keywordAnchorList) { if (arr.length >= keyCap) break; arr.push({ timeSec: a.timeSec, why: 'keyword-anchor-hit', anchorIndex: a.index, anchorRank: a.rank ?? null, anchorRound: round }); } } targets = arr; }
  else if (activeMode === 'point-query') targets = actualKeyRows.slice().sort((a, b) => Math.abs(Number(a.timeSec) - pointTargetSec) - Math.abs(Number(b.timeSec) - pointTargetSec) || Number(a.timeSec) - Number(b.timeSec)).slice(0, keyCap).map((k) => ({ timeSec: Number(k.timeSec), why: 'point-nearest-actual-keyframe' }));
  else targets = chooseTargetTimes(timeline, { query, atSec, mode });
  const catalog = timeline.remoteDeclared?.storyboard;
  const localSheetIds = new Set((timeline.localAvailable?.storyboard || []).map((s) => Number(s.sheetIndex)));
  const infos = storyboardSheetInfos(catalog || {}, dur);
  const frames = catalogFrames(catalog || {}).filter((f) => localSheetIds.has(f.sheetIndex));
  const sheetSet = new Set(localSheetIds);
  const images = []; const visualFrames = []; const chosenKeyframes = []; const chosenSheets = []; const chosenAnchorTargets = []; const usedKey = new Set(); const usedSheets = new Set(); const coverage = [];
  const sheetRecById = new Map((timeline.localAvailable?.storyboard || []).map((s) => [Number(s.sheetIndex), s]));
  const nearestKey = (t) => { let best = null, bd = Infinity; for (const k of (activeMode === 'legacy' ? localKeyRows : actualKeyRows)) { if (usedKey.has(k.id)) continue; const d = Math.abs(Number(k.timeSec) - t); if (d < bd) { bd = d; best = k; } } return best && (activeMode !== 'legacy' || bd <= Math.max(12, dur * 0.12)) ? best : null; };
  const nearestFrame = (t) => { let best = null, bd = Infinity; for (const f of frames) { const d = Math.abs(f.timeSec - t); if (d < bd - 1e-9) { bd = d; best = f; } } return best; };
  for (const target of targets) {
    if (images.length >= cap) break;
    if (detailed && chosenKeyframes.length < keyCap) {
      const k = nearestKey(target.timeSec);
      if (k) {
        const file = path.join(assetDir, k.file);
        if (fs.existsSync(file)) {
          const buf = fs.readFileSync(file);
          if (buf.length) {
            usedKey.add(k.id); const t = Number(k.timeSec); const half = 0.5;
            const a = Math.max(0, t - half), b = dur > 0 ? Math.min(dur, t + half) : t + half;
            coverage.push({ startSec: a, endSec: Math.max(a + 0.001, b), granularity: 'keyframe-approx' });
            const label = `${timeline.contentId} 关键帧 ${formatTimecode(t)}（${k.reason || 'scan-keyframe'}，源视频时间）`;
            const mime = mimeOf(k.file);
            images.push({ mime, base64: buf.toString('base64'), label, kind: 'keyframe', timeSec: t, evidenceId: k.id || null, file: k.file });
            const krec = { id: k.id || null, timeSec: t, timeLabel: formatTimecode(t), reason: k.reason || '', mime, bytes: buf.length, sha256: sha256(buf), file: k.file, label };
            chosenKeyframes.push(krec); visualFrames.push({ source: 'timeline-keyframe', keyframeId: k.id || null, sheetIndex: null, frameIndex: null, row: null, col: null, timestampSec: t, timeLabel: formatTimecode(t), keyframeFile: k.file }); if (target.anchorIndex !== undefined) chosenAnchorTargets.push({ ...target, keyframeId: k.id || null });
          }
        }
      }
    }
    if (images.length >= cap) break;
    const fr = activeMode === 'legacy' ? nearestFrame(target.timeSec) : null;
    if (!fr) continue;
    const rec = sheetRecById.get(fr.sheetIndex);
    const rel = rec?.file || `sheets/sheet-${fr.sheetIndex}.jpg`;
    const sheetAbs = assetDir ? path.join(assetDir, rel) : null;
    const grid = `${catalog.imgXLen || 10}x${catalog.imgYLen || 10}`;
    const vf = { source: 'timeline-storyboard', sheetIndex: fr.sheetIndex, frameIndex: fr.frameIndex, frameInSheet: fr.frameInSheet, row: fr.row, col: fr.col, grid, timestampSec: fr.timeSec, timeLabel: formatTimecode(fr.timeSec), ...(sheetSet.has(fr.sheetIndex) ? { local: true } : {}) };
    if (!usedSheets.has(fr.sheetIndex) && !sheetSet.has(fr.sheetIndex)) continue;
    if (!usedSheets.has(fr.sheetIndex)) {
      if (!sheetAbs || !fs.existsSync(sheetAbs)) continue;
      const buf = fs.readFileSync(sheetAbs); if (!buf.length) continue;
      usedSheets.add(fr.sheetIndex);
      const info = infos[fr.sheetIndex] || {}; const a = Number(info.startSec ?? fr.timeSec), b = Number(info.endSec ?? dur);
      if (Number.isFinite(a) && Number.isFinite(b) && b > a) coverage.push({ startSec: a, endSec: b, granularity: 'storyboard-sparse' });
      const mime = mimeOf(rel);
      const label = `${timeline.contentId} 故事板图${fr.sheetIndex + 1}（${grid} 网格，${formatTimecode(fr.timeSec)} 约在第 ${fr.row} 行第 ${fr.col} 列；源视频时间）`;
      images.push({ mime, base64: buf.toString('base64'), label, kind: 'storyboard', sheetIndex: fr.sheetIndex, timeSec: fr.timeSec, file: rel });
      chosenSheets.push({ sheetIndex: fr.sheetIndex, file: rel, timeSec: fr.timeSec, frameCount: info.frameCount || rec?.frameCount || 0, startSec: info.startSec ?? null, endSec: info.endSec ?? null, mime, bytes: buf.length, sha256: sha256(buf), label });
    }
    if (visualFrames.length < Math.max(4, cap * 2)) visualFrames.push(vf);
  }
  if (activeMode === 'keyword-query') {
    for (let j = 0; j < chosenKeyframes.length; j++) {
      const kf = chosenKeyframes[j]; const tg = chosenAnchorTargets[j]; const anchor = keywordAnchorList.find((a) => a.index === tg?.anchorIndex); if (!anchor) continue;
      const delta = roundSelectionSec(kf.timeSec - anchor.timeSec); const off = roundSelectionSec(Math.abs(delta)); const approx = off > POINT_MATCH_TOLERANCE_SEC;
      const extra = { hitTimeSec: anchor.timeSec, hitStartSec: anchor.startSec, hitEndSec: anchor.endSec, anchorIndex: anchor.index, anchorRank: anchor.rank ?? null, targetDeltaSec: delta, absoluteOffsetSec: off, uncertaintySec: roundSelectionSec(off + 0.5), exact: !approx, approximate: approx, withinHitRange: kf.timeSec >= anchor.startSec && kf.timeSec <= anchor.endSec };
      Object.assign(chosenKeyframes[j], extra); if (images[j] && images[j].kind === 'keyframe') Object.assign(images[j], extra); if (visualFrames[j] && visualFrames[j].source === 'timeline-keyframe') Object.assign(visualFrames[j], extra);
    }
  }
  if (activeMode === 'point-query' && pointTargetSec !== null) {
    for (const vf of visualFrames) { if (vf.source !== 'timeline-keyframe') continue; const off = roundSelectionSec(Math.abs(Number(vf.timestampSec) - pointTargetSec)); vf.targetDeltaSec = roundSelectionSec(Number(vf.timestampSec) - pointTargetSec); vf.absoluteOffsetSec = off; vf.uncertaintySec = roundSelectionSec(off + 0.5); vf.exact = off <= POINT_MATCH_TOLERANCE_SEC; vf.approximate = !vf.exact; }
    for (const im of images) { if (im.kind !== 'keyframe') continue; const off = roundSelectionSec(Math.abs(Number(im.timeSec) - pointTargetSec)); im.targetDeltaSec = roundSelectionSec(Number(im.timeSec) - pointTargetSec); im.absoluteOffsetSec = off; im.uncertaintySec = roundSelectionSec(off + 0.5); im.exact = off <= POINT_MATCH_TOLERANCE_SEC; im.approximate = !im.exact; }
  }
  const selectionExtra = {};
  if (requestedPolicy !== 'legacy' && activeMode === requestedPolicy) {
    selectionExtra.selectionPolicy = activeMode;
    if (activeMode === 'point-query') {
      const first = chosenKeyframes[0] || null; const off = first ? roundSelectionSec(Math.abs(first.timeSec - pointTargetSec)) : null;
      selectionExtra.pointQuery = { requestedSec: pointTargetSec, actualSec: first ? first.timeSec : null, offsetSec: first ? roundSelectionSec(first.timeSec - pointTargetSec) : null, absoluteOffsetSec: off, uncertaintySec: off === null ? null : roundSelectionSec(off + 0.5), toleranceSec: POINT_MATCH_TOLERANCE_SEC, exact: off !== null && off <= POINT_MATCH_TOLERANCE_SEC, approximate: off !== null && off > POINT_MATCH_TOLERANCE_SEC, match: off !== null && off <= POINT_MATCH_TOLERANCE_SEC ? 'target-exact' : 'nearest-available-approximate', note: 'timeSec 是实际所选可用帧的源视频时间；absoluteOffsetSec 是它与请求时刻的偏差，uncertaintySec 另含关键帧时间粒度约±0.5秒。偏差超过容差时是近似可用帧，不是目标时刻事实。' };
      selectionExtra.samplingCaveat = '定点模式优先选择最接近请求时刻的真实可用关键帧，并明示偏差；长片不以固定比例容差丢弃可用邻帧，也不把近似帧冒称目标时刻。';
    } else if (activeMode === 'keyword-query') {
      const anchorsOut = keywordAnchorList.map((a) => ({ index: a.index, rank: a.rank ?? null, timeSec: a.timeSec, startSec: a.startSec, endSec: a.endSec, axes: [...(a.axes || [])], evidenceIds: [...(a.evidenceIds || [])] }));
      const assignments = chosenKeyframes.map((k) => ({ keyframeId: k.id || null, timeSec: k.timeSec, hitTimeSec: k.hitTimeSec, hitStartSec: k.hitStartSec, hitEndSec: k.hitEndSec, anchorIndex: k.anchorIndex, anchorRank: k.anchorRank, absoluteOffsetSec: k.absoluteOffsetSec, targetDeltaSec: k.targetDeltaSec, uncertaintySec: k.uncertaintySec, exact: k.exact === true, approximate: k.approximate === true, withinHitRange: k.withinHitRange === true }));
      const covered = [...new Set(assignments.map((a) => a.anchorIndex))]; const uncovered = anchorsOut.filter((a) => !covered.includes(a.index));
      selectionExtra.keywordQuery = { status: assignments.length ? 'matched' : (keywordAnchorList.length ? 'unresolved_no_usable_frames' : 'no_timed_hits'), strategy: 'multi-anchor-distinct-coverage', anchorCount: keywordAnchorList.length, coveredAnchorCount: covered.length, uncoveredAnchors: uncovered, coverageComplete: uncovered.length === 0, budget: keyCap, selectedImages: assignments.length, anchors: anchorsOut, assignments, note: '多个关键词命中按相关性顺序逐轮分配最近未用真实关键帧，优先覆盖不同命中时间；timeSec为实际帧时间，hitTimeSec/hitStartSec/hitEndSec为命中锚点，absoluteOffsetSec为与命中起点绝对偏差，超出容差标 approximate，不是命中时刻精确截图；未覆盖的命中不等于不存在。' };
      selectionExtra.samplingCaveat = '关键词多锚点模式所选帧为对应命中时间最近的真实可用关键帧（约±0.5秒粒度）；超容差只是近似，不冒充精确命中画面。';
    } else {
      selectionExtra.sampling = { strategy: 'whole-video-spread', availableKeyframes: actualKeyRows.length, budget: keyCap, selectedKeyframes: chosenKeyframes.length, selectedTimes: chosenKeyframes.map((k) => k.timeSec) };
      selectionExtra.samplingCaveat = '全片模式按实际可用关键帧的时间分布等距抽样，只代表所选时间点（每帧约±0.5秒）；不是连续覆盖、不等同于逐帧看全片或模型已理解画面，未被抽到的时间仍属抽样局限。';
    }
  }
  const cov = unionIntervals(coverage, { durationSec: dur > 0 ? dur : Infinity });
  const selectedTimes = [...chosenKeyframes.map((k) => k.timeSec), ...visualFrames.map((v) => Number(v.timestampSec))].filter(Number.isFinite);
  const near = (a, b, tol) => Math.abs(Number(a) - Number(b)) <= tol;
  const evidenceIds = new Set();
  for (const row of [...(timeline.subtitles || []), ...(timeline.speech || []), ...(timeline.ocr || [])]) if (selectedTimes.some((t) => near(row.startSec, t, 8) || (row.startSec <= t && row.endSec >= t))) if (row.id) evidenceIds.add(row.id);
  for (const p of (timeline.evidencePoints || [])) if (selectedTimes.some((t) => near(p.timeSec, t, 2.5)) && p.id) evidenceIds.add(p.id);
  const evidenceList = [...evidenceIds];
  const inputImages = [
    ...chosenKeyframes.map((k) => ({ kind: 'keyframe', id: k.id, timeSec: k.timeSec, bytes: k.bytes, sha256: k.sha256, mime: k.mime })),
    ...chosenSheets.map((s) => ({ kind: 'storyboard', sheetIndex: s.sheetIndex, timeSec: s.timeSec, bytes: s.bytes, sha256: s.sha256, mime: s.mime })),
  ];
  const input = recordModelInput(timeline, { detailLevel: detailed ? 'detailed' : 'fast', query, atSec, evidenceIds: evidenceList, sheets: chosenSheets.map((s) => s.sheetIndex), keyframes: chosenKeyframes.map((k) => k.id).filter(Boolean), images: inputImages, coverage: cov, cost: UNKNOWN_COST, cache: LOCAL_CACHE_USE, now: Date.now() });
  return { ...selectionExtra, detailLevel: detailed ? 'detailed' : 'fast', images, visualFrames, keyframes: chosenKeyframes, sheets: chosenSheets, evidenceIds: evidenceList, coverage: cov, coverageSeconds: totalSeconds(cov), coverageCaveat: 'coverage 为模型输入所附图片的近似覆盖：故事板每张代表稀疏采样时间，关键帧按 ±0.5 秒计；不等于逐帧视觉理解。', inputId: input.id, inputPending: true, seen: false, cost: { ...UNKNOWN_COST }, cache: { ...LOCAL_CACHE_USE } };
}
