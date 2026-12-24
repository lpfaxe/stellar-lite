const isNonEmptyString = (value) => typeof value === 'string' && value.length > 0;
const isKnownBytes = (value) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

export function summarizeNotes(rows, { kind, now } = {}) {
  if (!Array.isArray(rows)) throw new TypeError('rows must be an array');
  if (kind !== 'notes' && kind !== 'notepad') throw new TypeError('kind must be notes or notepad');
  if (typeof now !== 'number' || !Number.isFinite(now)) throw new TypeError('now must be a finite number');

  const isNotes = kind === 'notes';
  const byOrigin = { user: 0, self: 0, external: 0, unknown: 0 };
  const bytesByOrigin = { user: 0, self: 0, external: 0, unknown: 0 };
  const bodyCounts = new Map();
  const conflictValues = new Map();
  let visible = 0;
  let corrected = 0;
  let expired = 0;
  let knownBytes = 0;
  let missingBodies = 0;

  for (const item of rows) {
    const row = item && typeof item === 'object' ? item : {};
    const origin =
      row.origin === 'user' || row.origin === 'self' || row.origin === 'external' ? row.origin : 'unknown';
    byOrigin[origin] += 1;

    const hasBody = isKnownBytes(row.bytes);
    if (hasBody) {
      knownBytes += row.bytes;
      bytesByOrigin[origin] += row.bytes;
    } else {
      missingBodies += 1;
    }

    let isVisible = true;
    if (isNotes) {
      const isCorrected = Array.isArray(row.correctedBy) && row.correctedBy.length > 0;
      const isExpired =
        typeof row.validUntil === 'number' && Number.isFinite(row.validUntil) && row.validUntil <= now;
      if (isCorrected) corrected += 1;
      if (isExpired) expired += 1;
      isVisible = !isCorrected && !isExpired;
    }
    if (!isVisible) continue;
    visible += 1;

    if (hasBody && isNonEmptyString(row.bodyKey)) {
      bodyCounts.set(row.bodyKey, (bodyCounts.get(row.bodyKey) || 0) + 1);
    }
    if (isNotes && isNonEmptyString(row.conflictKey) && isNonEmptyString(row.valueKey)) {
      let values = conflictValues.get(row.conflictKey);
      if (!values) {
        values = new Set();
        conflictValues.set(row.conflictKey, values);
      }
      values.add(row.valueKey);
    }
  }

  let duplicateGroups = 0;
  let duplicateExtras = 0;
  for (const count of bodyCounts.values()) {
    if (count > 1) {
      duplicateGroups += 1;
      duplicateExtras += count - 1;
    }
  }

  let conflictGroups = 0;
  for (const values of conflictValues.values()) {
    if (values.size >= 2) conflictGroups += 1;
  }

  return {
    total: rows.length,
    visible,
    corrected,
    expired,
    knownBytes,
    missingBodies,
    duplicateGroups,
    duplicateExtras,
    conflictGroups,
    byOrigin,
    bytesByOrigin,
  };
}
