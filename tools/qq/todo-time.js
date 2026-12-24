/** Compatibility facade: the reminder time parser lives in core/reminders/time.js. */
import { parseReminderDueAt, DEFAULT_REMINDER_TIME_ZONE } from '../../core/reminders/time.js';
export function parseTodoDueAt(raw, nowMs = Date.now()) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return { ok: true, iso: '', ms: 0, label: '' };
  const r = parseReminderDueAt(raw, { nowMs, timeZone: DEFAULT_REMINDER_TIME_ZONE });
  if (!r.ok) return { ok: false, error: r.error };
  return { ok: true, iso: new Date(r.dueAt).toISOString(), ms: r.dueAt, label: r.dueLabel, dueAt: r.dueAt, timeZone: r.timeZone };
}
