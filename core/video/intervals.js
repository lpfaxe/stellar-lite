// 视频证据时间轴用的纯区间运算：一律按源视频秒数，输出已排序、已合并的区间，时长只按并集计一次。
// 不依赖任何 I/O，方便离线测试和在别处复用。
export const TIME_EPSILON = 1e-6;

function roundSec(n) { return Math.round(n * 1e6) / 1e6; }

export function toSpan(item) {
  if (!item) return null;
  let a, b;
  if (Array.isArray(item)) { a = Number(item[0]); b = Number(item[1]); }
  else {
    a = Number(item.startSec ?? item.start ?? item.from);
    b = Number(item.endSec ?? item.end ?? item.to);
  }
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  if (b < a) [a, b] = [b, a];
  return { startSec: a, endSec: b };
}

// 截到 [0, durationSec]，丢掉零长/负长区间。durationSec 缺省/非正表示上界未知。
export function normalizeIntervals(items = [], { durationSec = Infinity, minDuration = 0 } = {}) {
  const dur = Number.isFinite(Number(durationSec)) && Number(durationSec) > 0 ? Number(durationSec) : Infinity;
  const minDur = Math.max(0, Number(minDuration) || 0);
  const out = [];
  for (const item of Array.isArray(items) ? items : []) {
    const sp = toSpan(item);
    if (!sp) continue;
    let a = Math.max(0, sp.startSec);
    let b = Math.min(dur, sp.endSec);
    if (b - a <= TIME_EPSILON || b - a < minDur) continue;
    out.push({ startSec: roundSec(a), endSec: roundSec(b) });
  }
  out.sort((x, y) => x.startSec - y.startSec || x.endSec - y.endSec);
  return out;
}

// 区间并集：重叠或首尾相接（浮点容差内）的区间合并，累计时长绝不重复。
export function unionIntervals(items = [], opts = {}) {
  const sorted = normalizeIntervals(items, opts);
  const merged = [];
  for (const cur of sorted) {
    const last = merged[merged.length - 1];
    if (last && cur.startSec <= last.endSec + TIME_EPSILON) {
      if (cur.endSec > last.endSec) last.endSec = roundSec(cur.endSec);
    } else {
      merged.push({ startSec: cur.startSec, endSec: cur.endSec });
    }
  }
  return merged;
}

export function totalSeconds(items = [], opts = {}) {
  const merged = unionIntervals(items, opts);
  let total = 0;
  for (const s of merged) total += s.endSec - s.startSec;
  return roundSec(total);
}

export function intersectIntervals(a = [], b = [], opts = {}) {
  const A = unionIntervals(a, opts), B = unionIntervals(b, opts);
  const out = [];
  let i = 0, j = 0;
  while (i < A.length && j < B.length) {
    const s = Math.max(A[i].startSec, B[j].startSec);
    const e = Math.min(A[i].endSec, B[j].endSec);
    if (e - s > TIME_EPSILON) out.push({ startSec: roundSec(s), endSec: roundSec(e) });
    if (A[i].endSec < B[j].endSec) i += 1; else j += 1;
  }
  return out;
}

// base 减去 remove；按并集语义，重叠的 remove 不会导致重复扣减。
export function subtractIntervals(base = [], remove = [], opts = {}) {
  const A = unionIntervals(base, opts), B = unionIntervals(remove, opts);
  if (!B.length) return A;
  const out = [];
  let j = 0;
  for (const seg of A) {
    let cursor = seg.startSec;
    while (j < B.length && B[j].endSec <= cursor + TIME_EPSILON) j += 1;
    let k = j;
    while (k < B.length && B[k].startSec < seg.endSec - TIME_EPSILON) {
      const cut = B[k];
      if (cut.startSec > cursor + TIME_EPSILON) out.push({ startSec: roundSec(cursor), endSec: roundSec(Math.min(cut.startSec, seg.endSec)) });
      cursor = Math.max(cursor, cut.endSec);
      if (cursor >= seg.endSec - TIME_EPSILON) break;
      k += 1;
    }
    if (cursor < seg.endSec - TIME_EPSILON) out.push({ startSec: roundSec(cursor), endSec: seg.endSec });
  }
  return out;
}

export function complementIntervals(covered = [], durationSec = 0, opts = {}) {
  const dur = Number(durationSec);
  if (!Number.isFinite(dur) || dur <= 0) return [];
  return subtractIntervals([{ startSec: 0, endSec: dur }], covered, { ...opts, durationSec: dur });
}

export function intervalsOverlap(a, b, tolerance = TIME_EPSILON) {
  const A = unionIntervals(a), B = unionIntervals(b);
  let i = 0, j = 0;
  while (i < A.length && j < B.length) {
    if (Math.min(A[i].endSec, B[j].endSec) - Math.max(A[i].startSec, B[j].startSec) > tolerance) return true;
    if (A[i].endSec < B[j].endSec) i += 1; else j += 1;
  }
  return false;
}

export function pointInIntervals(sec, intervals = []) {
  const t = Number(sec);
  if (!Number.isFinite(t)) return false;
  for (const s of intervals) if (t >= s.startSec - TIME_EPSILON && t <= s.endSec + TIME_EPSILON) return true;
  return false;
}

export function formatTimecode(sec, { decimals = 1 } = {}) {
  const n = Math.max(0, Number(sec) || 0);
  const total = Math.floor(n + TIME_EPSILON);
  const h = Math.floor(total / 3600), m = Math.floor((total % 3600) / 60), s = total % 60;
  const p = (x) => String(x).padStart(2, '0');
  const base = (h > 0 ? p(h) + ':' : '') + p(m) + ':' + p(s);
  if (!decimals) return base;
  const frac = Math.floor((n - total) * (10 ** decimals) + 1e-6);
  return base + '.' + String(frac).padStart(decimals, '0');
}
