const MAX = Number.MAX_SAFE_INTEGER;
const isObj = (v) => v !== null && typeof v === 'object';
const own = (o, k) => (isObj(o) && Object.prototype.hasOwnProperty.call(o, k) ? o[k] : undefined);
const safeInt = (v) => (Number.isSafeInteger(v) && v >= 0 ? (v === 0 ? 0 : v) : 0);
const satAdd = (a, b) => (a >= MAX - b ? MAX : a + b);

function normBucket(raw) {
  const calls = safeInt(own(raw, 'calls'));
  const matchedCalls = Math.min(calls, safeInt(own(raw, 'matchedCalls')));
  const returned = safeInt(own(raw, 'returned'));
  const chars = safeInt(own(raw, 'chars'));
  return { calls, matchedCalls, returned, chars };
}

export function normalizeMetrics(raw) {
  return {
    search: normBucket(own(raw, 'search')),
    recall: normBucket(own(raw, 'recall')),
  };
}

export function addRetrieval(raw, action, count, chars) {
  if (action !== 'search' && action !== 'recall') {
    throw new TypeError('Invalid action');
  }
  if (!Number.isSafeInteger(count) || count < 0) {
    throw new TypeError('Invalid count');
  }
  if (!Number.isSafeInteger(chars) || chars < 0) {
    throw new TypeError('Invalid chars');
  }
  const next = normalizeMetrics(raw);
  const b = next[action];
  next[action] = {
    calls: satAdd(b.calls, 1),
    matchedCalls: satAdd(b.matchedCalls, count > 0 ? 1 : 0),
    returned: satAdd(b.returned, count),
    chars: satAdd(b.chars, chars),
  };
  return next;
}
