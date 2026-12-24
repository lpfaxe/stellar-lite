export const AUDIO_EVIDENCE_VERSION = 'stellar.audio-evidence.v1';

function round3(v) { return Math.round(Number(v) * 1000) / 1000; }
function fallbackId(i) { return 'seg-' + String(i + 1).padStart(4, '0'); }

export function normalizeTranscript(segments, durationSec = 0) {
  const out = [];
  for (const s of Array.isArray(segments) ? segments : []) {
    let a = Number(s?.startSec); let b = Number(s?.endSec);
    if (!Number.isFinite(a) || !Number.isFinite(b)) continue;
    if (Number.isFinite(durationSec) && durationSec > 0) { a = Math.max(0, Math.min(durationSec, a)); b = Math.max(a, Math.min(durationSec, b)); }
    else { a = Math.max(0, a); b = Math.max(a, b); }
    const text = String(s?.text ?? '').replace(/\s+/g, ' ').trim();
    if (!text) continue;
    if (b - a < 0.01) b = Math.min(Number.isFinite(durationSec) ? durationSec : a + 0.1, a + 0.1);
    if (b <= a) continue;
    const item = { id: String(s?.id || fallbackId(out.length)), startSec: round3(a), endSec: round3(b), text };
    if (s?.speaker) item.speaker = String(s.speaker).slice(0, 40);
    out.push(item);
  }
  out.sort((a, b) => a.startSec - b.startSec || a.endSec - b.endSec || a.id.localeCompare(b.id));
  return out;
}

export function validateEditedSegments(input, durationSec = 0) {
  if (!Array.isArray(input)) return { ok: false, code: 'segments_invalid', error: 'segments 必须是数组' };
  if (!input.length) return { ok: false, code: 'segments_empty', error: '至少保留一段转写' };
  if (input.length > 5000) return { ok: false, code: 'segments_too_many', error: '转写段数超过 5000 上限' };
  const out = [];
  const ids = new Set();
  for (let i = 0; i < input.length; i++) {
    const s = input[i] || {};
    const a = Number(s.startSec); const b = Number(s.endSec);
    if (!Number.isFinite(a) || !Number.isFinite(b) || a < 0 || b <= a) return { ok: false, code: 'segment_time_invalid', error: '第 ' + (i + 1) + ' 段起止时间无效' };
    if (Number.isFinite(durationSec) && durationSec > 0 && b > durationSec + 0.05) return { ok: false, code: 'segment_time_out_of_range', error: '第 ' + (i + 1) + ' 段超出音频时长' };
    const text = String(s.text ?? '').replace(/\r\n?/g, '\n').trim();
    if (!text) return { ok: false, code: 'segment_text_empty', error: '第 ' + (i + 1) + ' 段文本为空' };
    if (text.length > 5000) return { ok: false, code: 'segment_text_too_long', error: '第 ' + (i + 1) + ' 段文本超过 5000 字符' };
    let id = String(s.id || fallbackId(i)).trim().slice(0, 80);
    if (!id || ids.has(id)) id = fallbackId(i) + '-' + (out.length + 1);
    ids.add(id);
    const item = { id, startSec: round3(a), endSec: round3(b), text };
    if (s.speaker) item.speaker = String(s.speaker).slice(0, 40);
    out.push(item);
  }
  return { ok: true, segments: out };
}

function clock(sec, comma) {
  const s = Math.max(0, Number(sec) || 0);
  const h = Math.floor(s / 3600); const m = Math.floor((s % 3600) / 60); const rest = s - h * 3600 - m * 60;
  const whole = Math.floor(rest); const ms = Math.round((rest - whole) * 1000);
  let ss = whole; let mmm = ms;
  if (mmm >= 1000) { mmm = 0; ss += 1; }
  const hh = String(h).padStart(2, '0'); const mm = String(m).padStart(2, '0'); const ss2 = String(ss).padStart(2, '0'); const mmm2 = String(mmm).padStart(3, '0');
  return hh + ':' + mm + ':' + ss2 + (comma ? ',' : '.') + mmm2;
}

export function srtClock(sec) { return clock(sec, true); }
export function shortClock(sec) { return clock(sec, false).slice(0, 8); }
function speakerPrefix(s) { return s && s.speaker ? '[说话人 ' + String(s.speaker) + '] ' : ''; }

export function segmentsToSrt(segments) {
  return (segments || []).map((s, i) => String(i + 1) + '\n' + srtClock(s.startSec) + ' --> ' + srtClock(s.endSec) + '\n' + speakerPrefix(s) + String(s.text || '') + '\n').join('\n');
}
export function segmentsToTxt(segments) {
  return (segments || []).map((s) => '[' + shortClock(s.startSec) + ' - ' + shortClock(s.endSec) + '] ' + speakerPrefix(s) + String(s.text || '')).join('\n') + ((segments || []).length ? '\n' : '');
}
export function segmentsToMarkdown(segments, title = '音频转写') {
  const safeTitle = String(title || '音频转写').replace(/\r?\n/g, ' ').trim() || '音频转写';
  const lines = ['# ' + safeTitle, ''];
  for (const s of segments || []) lines.push('- **' + shortClock(s.startSec) + ' – ' + shortClock(s.endSec) + '** ' + speakerPrefix(s) + String(s.text || '').replace(/\r?\n/g, '\n  '), '');
  return lines.join('\n');
}
export function buildExport(format, segments, title) {
  const f = String(format || '').toLowerCase();
  if (f === 'srt') return { mime: 'application/x-subrip; charset=utf-8', ext: '.srt', body: segmentsToSrt(segments) };
  if (f === 'txt') return { mime: 'text/plain; charset=utf-8', ext: '.txt', body: segmentsToTxt(segments) };
  if (f === 'md' || f === 'markdown') return { mime: 'text/markdown; charset=utf-8', ext: '.md', body: segmentsToMarkdown(segments, title) };
  return null;
}
