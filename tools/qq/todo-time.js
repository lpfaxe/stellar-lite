/**
 * 解析待办提醒的到期时间：支持毫秒、ISO/常见日期、中文相对时间（N分钟后/N小时后/N天后）与自然日期（今天/明天/后天 HH:mm）。
 */
export function parseTodoDueAt(raw, nowMs = Date.now()) {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return { ok: true, iso: '', ms: 0, label: '' };
  }
  const text = String(raw).trim();

  if (/^\d{10,13}$/.test(text)) {
    const num = Number(text);
    const ms = text.length === 10 ? num * 1000 : num;
    const d = new Date(ms);
    if (!Number.isFinite(d.getTime())) return { ok: false, error: `无效时间戳：${text}` };
    return { ok: true, iso: d.toISOString(), ms: d.getTime(), label: d.toLocaleString('zh-CN', { hour12: false }) };
  }

  // 相对时间："30分钟后" / "2小时后" / "3天后"
  const relM = /^(\d+)\s*(分钟|分|小时|个?小时|时|天)\s*(?:后|之后|以后)?$/i.exec(text);
  if (relM) {
    const qty = Number(relM[1]);
    const unit = relM[2];
    const mult = unit.includes('分') ? 60_000 : unit.includes('天') ? 86_400_000 : 3_600_000;
    const ms = nowMs + qty * mult;
    const d = new Date(ms);
    return { ok: true, iso: d.toISOString(), ms, label: text };
  }

  // 自然日 + 时分："今天 19:00" / "明天早上8点半" / "后天晚上 9:15" / "大后天 10点"
  const cnM = /^(今天|今日|明天|明日|后天|大后天)\s*(凌晨|早上|上午|中午|下午|晚上|今晚|明晚|夜里)?\s*(\d{1,2})\s*(?:[:：点时]\s*(\d{1,2}|半))?\s*分?$/i.exec(text);
  if (cnM) {
    const dayWord = cnM[1];
    const period = cnM[2] || '';
    let hour = Number(cnM[3]);
    const minRaw = cnM[4] || '0';
    const minute = minRaw === '半' ? 30 : Number(minRaw);
    if (!Number.isInteger(hour) || hour < 0 || hour > 24 || !Number.isInteger(minute) || minute < 0 || minute > 59) {
      return { ok: false, error: `无效时间：${text}` };
    }
    if ((/下午|晚上|今晚|明晚|夜里/.test(period) || (/中午/.test(period) && hour < 11)) && hour < 12) {
      hour += 12;
    }
    const dayOffset = dayWord.startsWith('今') ? 0 : dayWord.startsWith('明') ? 1 : dayWord === '后天' ? 2 : 3;
    const base = new Date(nowMs);
    const dt = new Date(base.getFullYear(), base.getMonth(), base.getDate() + dayOffset, hour, minute, 0, 0);
    return { ok: true, iso: dt.toISOString(), ms: dt.getTime(), label: text };
  }

  // 标准 YYYY-MM-DD HH:mm(:ss)? 或 ISO
  const normalized = /^\d{4}-\d{1,2}-\d{1,2}\s+\d{1,2}:\d{2}/.test(text) ? text.replace(/\s+/, 'T') : text;
  const parsed = Date.parse(normalized);
  if (Number.isFinite(parsed)) {
    const d = new Date(parsed);
    return { ok: true, iso: d.toISOString(), ms: d.getTime(), label: text };
  }

  return {
    ok: false,
    error: `无法解析待办提醒时间「${text}」`,
    hint: '请使用如「明天 09:00」「后天晚上 19:30」「30分钟后」或「2026-12-08 18:00」。',
  };
}
