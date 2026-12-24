function num(value, fallback = 0) { const n = Number(value); return Number.isFinite(n) ? n : fallback; }
function round(n) { return Math.round(Number(n) * 1000) / 1000; }

export function normalizeEvidenceText(text) {
  return String(text ?? '').replace(/\s+/g, '').replace(/[，。、,.!?！？；;：:（）()\[\]【】"'“”‘’《》<>—\-~～·]/g, '').toLowerCase();
}

function normalizeSubtitle(item, index) {
  const startSec = num(item?.startSec ?? item?.start ?? item?.timeSec ?? item?.time, 0);
  let endSec = num(item?.endSec ?? item?.end ?? item?.endTime, startSec);
  if (endSec < startSec) endSec = startSec;
  return { ...item, source: item?.source || 'subtitle', startSec: round(startSec), endSec: round(endSec), text: String(item?.text ?? ''), _index: index };
}

function normalizeAsr(item, index) {
  const startSec = num(item?.startSec ?? item?.start ?? item?.timeSec ?? item?.time, 0);
  let endSec = num(item?.endSec ?? item?.end ?? item?.endTime, startSec);
  if (endSec < startSec) endSec = startSec;
  return { ...item, source: item?.source || 'asr', startSec: round(startSec), endSec: round(endSec), text: String(item?.text ?? ''), _index: index };
}

function normalizeOcr(item, index) {
  const t = num(item?.timeSec ?? item?.startSec ?? item?.time, 0);
  const startSec = num(item?.startSec ?? t, t);
  let endSec = num(item?.endSec ?? t, t);
  if (endSec < startSec) endSec = startSec;
  return { ...item, source: item?.source || 'ocr', timeSec: round(num(item?.timeSec ?? t, t)), startSec: round(startSec), endSec: round(endSec), text: String(item?.text ?? ''), _index: index };
}

function stripInternal(item) { const { _index, ...rest } = item; return rest; }

/**
 * Merge subtitle, ASR and OCR evidence without changing provenance.
 * OCR is screen text, not dialogue. Conflicting subtitle/OCR ranges are
 * surfaced as unresolved conflicts; neither source overwrites the other.
 */
export function mergeMediaEvidence(input = {}) {
  const subtitles = (Array.isArray(input.subtitles) ? input.subtitles : []).filter(Boolean).map(normalizeSubtitle);
  const asr = (Array.isArray(input.asr) ? input.asr : []).filter(Boolean).map(normalizeAsr);
  const ocr = (Array.isArray(input.ocr) ? input.ocr : []).filter(Boolean).map(normalizeOcr);
  const conflicts = [];
  for (const sub of subtitles) {
    const sEnd = Math.max(sub.endSec, sub.startSec);
    for (const o of ocr) {
      const oEnd = Math.max(o.endSec, o.startSec);
      const overlapStart = Math.max(sub.startSec, o.startSec);
      let overlapEnd = Math.min(sEnd, oEnd);
      if (oEnd === o.startSec && o.timeSec >= sub.startSec && o.timeSec <= sEnd) overlapEnd = Math.max(overlapEnd, oEnd);
      if (overlapEnd + 1e-9 < overlapStart) continue;
      if (o.startSec === o.endSec && (o.timeSec < sub.startSec || o.timeSec > sEnd)) continue;
      const a = normalizeEvidenceText(sub.text); const b = normalizeEvidenceText(o.text);
      if (!a || !b || a === b) continue;
      conflicts.push({
        kind: 'subtitle_ocr_conflict', resolution: 'unresolved',
        startSec: round(overlapStart), endSec: round(overlapEnd),
        subtitle: { ...stripInternal(sub) }, ocr: { ...stripInternal(o) },
        note: '该时段字幕与 OCR 文本不一致；两源均保留，不自动改写字幕，也不把屏幕文字当成台词。',
      });
    }
  }
  const dialogue = [...subtitles, ...asr].sort((a, b) => a.startSec - b.startSec || a.endSec - b.endSec || a._index - b._index).map(stripInternal);
  const screenText = ocr.map(stripInternal).sort((a, b) => a.startSec - b.startSec || a.endSec - b.endSec);
  return {
    bySource: { subtitles: subtitles.map(stripInternal), asr: asr.map(stripInternal), ocr: ocr.map(stripInternal) },
    dialogue, screenText, conflicts,
    stats: { subtitles: subtitles.length, asr: asr.length, ocr: ocr.length, conflictCount: conflicts.length },
    policy: { ocrIsDialogue: false, autoOverwrite: false, conflictsResolved: false },
  };
}
