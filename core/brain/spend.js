import { localDayKey } from './usage-ledger.js';

// Retained turns already appear verbatim in the model input. Match the host's
// second block only, never a quote inside an event/tool result.
export function pendingSummary(state) {
  const summary = state.summary || '';
  if (!summary) return '';
  const block = '\n\n【前情摘要】\n' + summary + '\n\n';
  for (const m of state.messages || []) {
    if (m?.role !== 'user' || typeof m.eventText !== 'string') continue;
    const s = Array.isArray(m.content) ? m.content[0]?.text : m.content;
    if (typeof s !== 'string' || !s.startsWith('【现在】')) continue;
    if (s.indexOf(block) >= 0 && s.indexOf(block) === s.indexOf('\n\n')) return '';
  }
  return summary;
}

const labels = {
  frames:'视频抽帧与看帧', visual:'可视化制图', video:'视频资料与字幕',
  image:'图片理解', web:'网页检索', memory:'记忆处理', mixed:'多项工具混合',
  chat:'聊天与回复', work:'工作任务', free:'自由探索', screen:'主动筛选',
  studio:'创作工作室', bili:'B 站其他', other:'其他请求', legacy:'历史未细分'
};

export function toolSpend(tool, action) {
  if (tool === 'media' && /^diagram_(visual|function|curve|mindmap)$/.test(action)) return 'visual';
  if (tool === 'bili' && /^(video_clip|video_index|video_query)$/.test(action)) return 'frames';
  if (tool === 'bili' && /^(debrief|link|find|subtitles)$/.test(action)) return 'video';
  if (tool === 'web') return 'web';
  if (tool === 'qq' && action === 'images') return 'image';
  if (tool === 'memory') return 'memory';
  return '';
}

export function requestSpend(message, inputs = []) {
  const tags = new Set(inputs.filter(Boolean));
  for (const call of message?.tool_calls || []) {
    const fn = call?.function;
    try {
      const a = JSON.parse(fn?.arguments || '{}');
      const tool = fn.name === 'tool_use' ? a.tool : fn.name;
      const tag = toolSpend(tool, a.action || a.params?.action);
      if (tag) tags.add(tag);
    } catch { /* malformed call is still billed to its conversation */ }
  }
  return tags.size > 1 ? 'mixed' : [...tags][0] || 'base';
}

function source(row) {
  const sk = String(row.sessionKey || '');
  const match = /^(?:qq:)?(private|group):(\d+)$/.exec(sk);
  if (match) return [match[1] === 'group' ? '群聊 ' + match[2] : '私聊 ' + match[2], 'chat'];
  if (sk === 'owner:private') return ['主人私聊','chat'];
  if (sk.startsWith('console:')) return ['控制台','chat'];
  if (sk.startsWith('memory:')) return ['记忆处理','memory'];
  if (sk.startsWith('work:')) return ['工作任务','work'];
  if (sk === 'autonomy:free') return ['自由探索','free'];
  if (sk.startsWith('initiative:') || sk.startsWith('autonomy:')) return ['主动活动','screen'];
  if (sk.startsWith('studio:')) return ['创作工作室','studio'];
  if (row.category === 'qq') return ['QQ 其他','chat'];
  if (row.category === 'bili') return ['B 站','bili'];
  return ['其他来源','other'];
}

// For old rows require an unambiguous same-session round, identical buckets,
// price and time window. Never mutate the financial ledger.
function historical(rows, traces) {
  const key = (sk, b, c) => JSON.stringify([sk,b?.cacheHit,b?.cacheMiss,b?.output,c]);
  const index = new Map(), matched = new Map();
  for (const row of rows) {
    const k = key(row.sessionKey, row.buckets, row.costCny);
    if (!index.has(k)) index.set(k, []);
    index.get(k).push(row);
  }
  for (const t of traces) {
    if (!(t?.durationMs > 0) || !Array.isArray(t.rounds) || !Array.isArray(t.tools)) continue;
    for (const round of t.rounds) {
      if (!round) continue;
      const candidates = (index.get(key(t.sessionKey, round, round.costCny)) || [])
        .filter(r => r.at >= t.at - t.durationMs && r.at <= t.at);
      if (candidates.length !== 1) continue;
      const row = candidates[0];
      const tags = t.tools.filter(a => a?.round === round.round || (a?.round === round.round - 1 && a.ok))
        .map(a => toolSpend(a.tool,a.action));
      matched.set(row, matched.has(row) ? null : requestSpend(null,tags));
    }
  }
  return matched;
}

const micro = v => Math.round((Number(v) || 0) * 1e6);
export function spendReport(ledger, days, traces = [], now = Date.now()) {
  const start = new Date(now);
  start.setHours(0,0,0,0);
  start.setDate(start.getDate() - days + 1);
  const from = localDayKey(start), to = localDayKey(now);
  const rows = ledger.readAll(now).filter(r => r && r.day >= from && r.day <= to && r.at <= now);
  const matched = historical(rows.filter(r => !r.spendKind), traces);
  const cells = new Map();
  let unknown = 0, recovered = 0;
  for (const r of rows) {
    const [channel, fallback] = source(r);
    const kind = r.spendKind || matched.get(r);
    if (!r.spendKind && kind) recovered++;
    const untagged = !kind && ['chat','free','work','other','bili'].includes(fallback);
    if (untagged) unknown++;
    const activity = untagged ? labels.legacy : Object.hasOwn(labels,kind) ? labels[kind] : labels[fallback];
    const peer = /^群聊 /.test(channel) && /^\d+$/.test(r.peerId) ? '群内触发者 ' + r.peerId : channel;
    const key = JSON.stringify([r.day,activity,channel,peer]);
    if (!cells.has(key)) cells.set(key,{day:r.day,activity,channel,peer,calls:0,amount:0,hit:0,miss:0,out:0,hitFee:0,missFee:0,outFee:0});
    const c = cells.get(key);
    c.calls++;
    c.amount += micro(r.costCny);
    c.hit += Number(r.buckets?.cacheHit) || 0;
    c.miss += Number(r.buckets?.cacheMiss) || 0;
    c.out += Number(r.buckets?.output) || 0;
    c.hitFee += micro(r.costDetail?.cacheHit);
    c.missFee += micro(r.costDetail?.cacheMiss);
    c.outFee += micro(r.costDetail?.output);
  }
  return {from,to,unknown,recovered,cells:[...cells.values()]};
}
