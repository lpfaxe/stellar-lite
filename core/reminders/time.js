/** Explicit-timezone reminder due-time parser (no new dependencies). */
export const DEFAULT_REMINDER_TIME_ZONE = 'Asia/Shanghai';
export function normalizeReminderTimeZone(raw) {
  const tz = String(raw || '').trim() || DEFAULT_REMINDER_TIME_ZONE;
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }).format(new Date()); return tz; }
  catch { return DEFAULT_REMINDER_TIME_ZONE; }
}
function parts(ms, tz) {
  const f = new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
  const o = {}; for (const p of f.formatToParts(new Date(ms))) if (p.type !== 'literal') o[p.type] = Number(p.value); return o;
}
function zonedEpoch(y, mo, d, h, mi, s, tz) {
  const guess = Date.UTC(y, mo - 1, d, h, mi, s || 0);
  const p = parts(guess, tz);
  const asUTC = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  let out = guess - (asUTC - guess);
  const p2 = parts(out, tz); const asUTC2 = Date.UTC(p2.year, p2.month - 1, p2.day, p2.hour, p2.minute, p2.second);
  if (asUTC2 !== guess) out -= (asUTC2 - guess);
  return out;
}
function invalid(message) { return { ok: false, error: message }; }

export const REPEATS = ['', 'daily', 'weekdays', 'every3', 'weekly', 'monthly', 'month_end'];

export function calendarDay(time, tz) { return parts(time, tz).day; }

// Work in local calendar dates. The original monthly anchor survives short months.
export function nextOccurrence({ dueAt, timeZone, repeat, anchorDay }, now) {
  if (!repeat || !REPEATS.includes(repeat)) return null;
  const p = parts(dueAt, timeZone);
  const origin = Date.UTC(p.year, p.month - 1, p.day);
  const step = repeat === 'weekly' ? 7 : repeat === 'every3' ? 3 : 1;
  const monthly = repeat === 'monthly' || repeat === 'month_end';
  const today = parts(now, timeZone);
  const elapsed = monthly
    ? (today.year - p.year) * 12 + today.month - p.month
    : (Date.UTC(today.year, today.month - 1, today.day) - origin) / 86400000 / step;
  for (let i = Math.max(1, Math.floor(elapsed)); ; i++) {
    const d = new Date(origin);
    if (monthly) {
      const last = new Date(Date.UTC(p.year, p.month + i, 0));
      d.setUTCMonth(d.getUTCMonth() + i, Math.min(anchorDay || p.day, last.getUTCDate()));
      if (repeat === 'month_end') d.setUTCDate(last.getUTCDate());
    } else d.setUTCDate(p.day + step * i);
    if (repeat === 'weekdays' && [0, 6].includes(d.getUTCDay())) continue;
    const time = zonedEpoch(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), p.hour, p.minute, p.second, timeZone);
    if (!Number.isFinite(time)) throw new Error('周期提醒时间计算失败');
    if (time > now) return time;
  }
}

export function normalizeFirstDue(p, repeat) {
  if (repeat !== 'month_end' && repeat !== 'weekdays') return p;
  const c = parts(p.dueAt, p.timeZone);
  const d = new Date(Date.UTC(c.year, c.month - 1, c.day));
  if (repeat === 'month_end') d.setUTCMonth(c.month, 0);
  else while ([0,6].includes(d.getUTCDay())) d.setUTCDate(d.getUTCDate() + 1);
  const dueAt = zonedEpoch(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), c.hour, c.minute, c.second, p.timeZone);
  return { ...p, dueAt };
}
export function formatReminderDueLabel(ms, tz = DEFAULT_REMINDER_TIME_ZONE) {
  const p = parts(Number(ms), normalizeReminderTimeZone(tz));
  if (!Number.isFinite(Number(ms))) return '';
  const z = (n) => String(n).padStart(2, '0');
  return p.year + '-' + z(p.month) + '-' + z(p.day) + ' ' + z(p.hour) + ':' + z(p.minute);
}
export function parseReminderDueAt(raw, { nowMs = Date.now(), timeZone = DEFAULT_REMINDER_TIME_ZONE } = {}) {
  const dueText = String(raw ?? '').trim(); if (!dueText) return invalid('提醒时间不能为空');
  const tz = normalizeReminderTimeZone(timeZone); let ms = NaN;
  if (/^\d{10,13}$/.test(dueText)) { const n = Number(dueText); ms = dueText.length === 10 ? n * 1000 : n; }
  else if (/^\d{13}$/.test(dueText)) ms = Number(dueText);
  if (!Number.isFinite(ms)) {
    const rel = /^(\d+)\s*(分钟|分|小时|时|天)\s*(?:后|之后|以后)?$/i.exec(dueText);
    if (rel) { const n = Number(rel[1]); ms = nowMs + n * (rel[2].includes('分') ? 60000 : rel[2].includes('天') ? 86400000 : 3600000); }
  }
  if (!Number.isFinite(ms)) {
    const cn = /^(今天|今日|明天|明日|后天|大后天|今晚|明晚)\s*(凌晨|早上|上午|中午|下午|晚上|夜里)?\s*(\d{1,2})\s*(?:[:：点时]\s*(\d{1,2}|半))?\s*分?$/i.exec(dueText);
    if (cn) {
      const dayWord = cn[1]; const period = cn[2] || ''; let hour = Number(cn[3]); const minRaw = cn[4] || '0'; const minute = minRaw === '半' ? 30 : Number(minRaw);
      if (!Number.isInteger(hour) || hour < 0 || hour > 24 || !Number.isInteger(minute) || minute < 0 || minute > 59) return invalid('无效时间：' + dueText);
      if ((/下午|晚上|今晚|明晚|夜里/.test(period) || (/中午/.test(period) && hour < 11)) && hour < 12) hour += 12;
      const off = /^今/.test(dayWord) || dayWord === '今晚' ? 0 : (/^明/.test(dayWord) || dayWord === '明晚' ? 1 : (dayWord === '后天' ? 2 : 3));
      const base = parts(nowMs, tz); const dt = new Date(Date.UTC(base.year, base.month - 1, base.day + off + (hour === 24 ? 1 : 0)));
      ms = zonedEpoch(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate(), hour === 24 ? 0 : hour, minute, 0, tz);
    }
  }
  if (!Number.isFinite(ms)) {
    const wall = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(dueText);
    if (wall) { const y=Number(wall[1]),mo=Number(wall[2]),d=Number(wall[3]),h=wall[4]===undefined?9:Number(wall[4]),mi=wall[5]===undefined?0:Number(wall[5]),se=wall[6]===undefined?0:Number(wall[6]); const chk=new Date(Date.UTC(y,mo-1,d)); if (chk.getUTCMonth()+1!==mo||chk.getUTCDate()!==d||h>23||mi>59||se>59) return invalid('无效时间：'+dueText); ms=zonedEpoch(y,mo,d,h,mi,se,tz); }
  }
  if (!Number.isFinite(ms)) { const parsed = Date.parse(dueText); if (Number.isFinite(parsed)) ms = parsed; }
  if (!Number.isFinite(ms)) return invalid('无法识别的时间：' + dueText + '（示例：明天 09:00、30分钟后、2026-12-17 09:30）');
  if (ms <= Number(nowMs)) return invalid('提醒时间必须晚于现在');
  if (ms - Number(nowMs) > 366 * 86400000) return invalid('提醒时间不能超过创建后一年');
  return { ok: true, dueAt: Math.trunc(ms), dueText, timeZone: tz, dueLabel: formatReminderDueLabel(ms, tz) };
}
