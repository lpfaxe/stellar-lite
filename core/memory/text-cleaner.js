/**
 * 记忆文本入池清洗与摘要预处理（零外部依赖）：
 * - 提取 QQ 小程序 / 分享卡片 [CQ:json,data=...] 的可读标题，消灭标题/摘要里的 JSON 碎片；
 * - 剥离 [qq:active-mode] / [引用 xxx：...] 等外层协议壳，保留真实语义；
 * - 统一供 triggers/qq-ws.js、core/memory/memory-worker.js、core/brain/session-store.js 与 agent-loop.js 复用。
 */

const PURE_GREETING_RE = /^(?:(?:在吗|在不在|你好|哈喽|嗨|早|早安|午安|晚安|忙完啦|周末忙完啦|刚忙完|嗯+|哈哈+|嘿嘿+|好的|好哒|哦+|啊+|收到|ok|OK|谢谢|行吧|可以)[\s，,。.~～!！?？]*){1,3}$/i;
const PLACEHOLDER_ONLY_RE = /^(?:\[(?:图片|表情|语音|视频|文件|分享卡片)\][\s，,。.]*)+$/;

export function decodeCqEntities(str) {
  return String(str || '')
    .replace(/&#91;/g, '[')
    .replace(/&#93;/g, ']')
    .replace(/&#44;/g, ',')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&');
}

function cleanCardTitle(raw) {
  return String(raw || '')
    .replace(/^\[(?:QQ小程序|分享|卡片|视频|链接)\]\s*/i, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60);
}

/** 从 [CQ:json,data=...] 的 data（或 segment.data.data）提取紧凑可读标签，如「[分享卡片:xxx]」。 */
export function extractCqJsonSummary(rawJson) {
  let text = '';
  if (rawJson && typeof rawJson === 'object') {
    const inner = rawJson.data !== undefined ? rawJson.data : rawJson;
    text = typeof inner === 'string' ? decodeCqEntities(inner) : JSON.stringify(inner);
  } else {
    text = decodeCqEntities(rawJson);
  }
  text = String(text || '').trim();
  if (!text) return '[分享卡片]';

  let title = '';
  try {
    const obj = JSON.parse(text);
    const meta = obj && typeof obj.meta === 'object' ? obj.meta : {};
    const candidates = [
      obj?.prompt,
      meta?.detail_1?.desc,
      meta?.detail_1?.title,
      meta?.news?.title,
      meta?.news?.desc,
      meta?.music?.title,
      meta?.video?.title,
      obj?.desc,
      obj?.title,
    ];
    for (const c of candidates) {
      const cleaned = cleanCardTitle(c);
      if (cleaned && cleaned.length >= 2) {
        title = cleaned;
        break;
      }
    }
  } catch {
    const m = /"(?:prompt|desc|title)"\s*:\s*"([^"\\]{2,120})/.exec(text);
    if (m) title = cleanCardTitle(m[1]);
  }
  return title ? `[分享卡片:${title}]` : '[分享卡片]';
}

/** 清洗单条入站/持久化文本里的 CQ 协议噪声（保留可读占位与卡片标题）。 */
export function cleanInboundText(raw) {
  let s = String(raw || '');
  if (!s) return '';
  s = s.replace(/\[CQ:json,data=([^\]]+)\]/gi, (_, data) => extractCqJsonSummary(data));
  s = s.replace(/\[CQ:reply,[^\]]*\]/gi, '');
  s = s.replace(/\[CQ:at,qq=([^,\]]+)[^\]]*\]/gi, '');
  s = s.replace(/\[CQ:(?:m?face),[^\]]*\]/gi, '[表情]');
  s = s.replace(/\[CQ:image,[^\]]*\]/gi, '[图片]');
  s = s.replace(/\[CQ:record,[^\]]*\]/gi, '[语音]');
  s = s.replace(/\[CQ:video,[^\]]*\]/gi, '[视频]');
  s = s.replace(/\[CQ:[a-z0-9_]+(?:,[^\]]*)?\]/gi, '');
  return s.replace(/\s+/g, ' ').trim();
}

function stripMessageEnvelope(raw) {
  let s = String(raw || '').trim();
  // 去掉历史时间戳前缀 [MM-DD HH:mm]
  s = s.replace(/^(?:\[\d{2}-\d{2}\s+\d{2}:\d{2}\]\s*)+/, '');
  // 去掉事件标签外壳 [qq:active-mode] xxx发来消息： / [console:chat] / [autonomy:...]
  s = s.replace(/^\[(?:qq|console|autonomy|inbox|town|bili|qzone)(?::[^\]]+)?\]\s*/i, '');
  s = s.replace(/^[^\n:：]{1,24}(?:发来消息|在群[^：:]{0,20}说|说)[:：]\s*/, '');
  return s.trim();
}

function stripLeadingQuote(raw) {
  const s = String(raw || '').trim();
  const m = /^\[引用\s+[^：:\]]{1,24}[：:]([^\]]{0,200})\]\s*([\s\S]*)$/.exec(s);
  if (!m) return s;
  const replyBody = String(m[2] || '').trim();
  if (replyBody) return replyBody;
  return String(m[1] || '').trim();
}

/** 生成话题自动标题：去壳、去引用头、去 CQ 码、优先保留回复正文。 */
export function cleanForMemoryTitle(raw, { maxChars = 24 } = {}) {
  const cap = Math.max(8, Math.min(80, Number(maxChars) || 24));
  const unwrapped = stripLeadingQuote(stripMessageEnvelope(cleanInboundText(raw)));
  const cleaned = unwrapped.replace(/\s+/g, ' ').trim();
  return cleaned ? cleaned.slice(0, cap) : '';
}

/** 生成会话压缩摘要片段：去协议壳与 CQ 噪声，避免截断出半截 mode] / JSON。 */
export function cleanForSessionSummary(raw, { maxChars = 60 } = {}) {
  const cap = Math.max(12, Math.min(200, Number(maxChars) || 60));
  const unwrapped = stripLeadingQuote(stripMessageEnvelope(cleanInboundText(raw)));
  const cleaned = unwrapped.replace(/\s+/g, ' ').trim();
  return cleaned ? cleaned.slice(0, cap) : '';
}

/** 判断文本是否仅为空白、占位符或纯寒暄（不适合当标题或进摘要）。 */
export function isNoiseOnlyText(raw) {
  const cleaned = cleanForSessionSummary(raw, { maxChars: 120 });
  if (!cleaned) return true;
  if (PLACEHOLDER_ONLY_RE.test(cleaned)) return true;
  if (PURE_GREETING_RE.test(cleaned)) return true;
  return false;
}

/** 从本轮看图回复或工具 summary 提炼 <=60 字画面语义描述，回写到时间表防止看图失忆。 */
export function extractMediaCaption({ summary = '', assistantText = '', labels = [] } = {}) {
  const primary = cleanForSessionSummary(summary, { maxChars: 60 });
  const fallback = cleanForSessionSummary(assistantText, { maxChars: 60 });
  const chosen = primary && !isNoiseOnlyText(primary) ? primary : (fallback && !isNoiseOnlyText(fallback) ? fallback : '');
  if (!chosen) return '';
  return `[图片内容：${chosen}]`;
}

const WEEKDAY_MAP = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 7, 天: 7 };

function fmtMmDd(ms) {
  const d = new Date(ms);
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${m}-${day}`;
}

/**
 * 相对时间绝对化锚定（0 运行时 token 成本）：
 * 在写入概要/事实前，把「明天/后天/昨天/下周X」补上 (MM-DD)，防止跨天召回算错日期。
 */
export function normalizeRelativeDatesInText(text, anchorMs = Date.now()) {
  const src = String(text || '');
  if (!src) return '';
  const base = Number(anchorMs) || Date.now();
  const offsets = {
    大前天: -3,
    前天: -2,
    昨天: -1,
    昨日: -1,
    今天: 0,
    今日: 0,
    明天: 1,
    明日: 1,
    后天: 2,
    大后天: 3,
  };
  let out = src.replace(/(大前天|前天|昨天|昨日|今天|今日|明天|明日|后天|大后天)(?!\(\d{2}-\d{2}\))/g, (_, word) => {
    const off = offsets[word];
    if (off === undefined) return word;
    return `${word}(${fmtMmDd(base + off * 86400000)})`;
  });
  out = out.replace(/(下(?:个)?(?:周|星期)([一二三四五六日天]))(?!\(\d{2}-\d{2}\))/g, (_, full, wdChar) => {
    const targetWd = WEEKDAY_MAP[wdChar];
    if (!targetWd) return full;
    const d = new Date(base);
    const curWd = d.getDay() === 0 ? 7 : d.getDay();
    const daysToNextMon = 8 - curWd;
    const deltaDays = daysToNextMon + (targetWd - 1);
    return `${full}(${fmtMmDd(base + deltaDays * 86400000)})`;
  });
  return out;
}

/**
 * 写入时零成本概要质检（抽查第 1 层）：
 * 检查是否残留 CQ 码/引用壳，以及原文的关键反转词/明确日期数字是否在概要里丢失。
 */
export function checkSummaryQuality({ summary = '', rawText = '', allowedNumbers=[] } = {}) {
  const sum = String(summary || '').trim();
  const raw = String(rawText || '').trim();
  const reasons = [];
  if (!sum || sum.length < 4) reasons.push('too_short');
  if (/\[CQ:/i.test(sum) || /^\[引用\s+/.test(sum)) reasons.push('dirty_envelope');
  if (raw) {
    if (/(?:取消了?|改成了|换成|不再|作废|别再提)/.test(raw) && !/(?:不|没|取消|改|换|作废|别)/.test(sum)) {
      reasons.push('missing_negation_or_change');
    }
    const values=x=>String(x||'').match(/\d+(?:\.\d+)?/g)||[];
    const numbers=new Set([...values(raw),...(Array.isArray(allowedNumbers)?allowedNumbers:[])].map(x=>String(Number(x))));
    if(values(sum).some(n=>!numbers.has(String(Number(n)))))reasons.push('unsupported_number_or_date');
    const numMatch = /(\d{1,2}月\d{1,2}[日号]?|\d{4,})/.exec(raw);
    if (numMatch && sum.length < 40 && !/\d/.test(sum)) {
      reasons.push('missing_key_number_or_date');
    }
  }
  return { ok: reasons.length === 0, reasons };
}
