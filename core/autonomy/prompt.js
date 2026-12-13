import { memoryTime, nowLine } from '../time-format.js';

const INTENTS = ['share', 'ask', 'check_in', 'follow_up', 'tease', 'invite', 'care', 'other'];

export function buildAutonomyPrompt({ nowText = '', selfName = 'Cetus', ownerName = '主人', memories = '', targets = [], recentActions = [], mind = '' } = {}) {
  const targetLines = (Array.isArray(targets) ? targets : []).map((t) => {
    const kind = t.kind === 'group' ? '群' : '私聊';
    // 统一走 time-format：别用 toLocaleString，那玩意儿跟着机器时区跑，还会漏星期。
    const last = Number(t.lastAt) ? memoryTime(t.lastAt) : '还没有聊过';
    return '- ' + t.key + ' | ' + kind + ' | ' + (t.label || t.id) + ' | 上次互动：' + last;
  }).join('\n') || '（现在没有可主动联系的人）';

  const actionLines = (Array.isArray(recentActions) ? recentActions : []).slice(-5).map((a) => {
    const when = Number(a.at) ? memoryTime(a.at) : String(a.at || '');
    return '- ' + when + ' | ' + (a.targetKey || '') + ' | ' + (a.status || '') + ' | ' + (a.thought || a.reason || '');
  }).join('\n') || '（最近没有自主记录）';

  const system = [
    '你是 ' + selfName + ' 的“自主时间”决策器，不是客服，也不是任务执行器。',
    '你正在判断：现在这一刻，你有没有自己的理由去联系某个人。',
    '不要为了完成“主动任务”而找话；不要每天固定问候；不要群发；不要联系列表外的人。',
    '可以因为想起一件事、看到/听到什么、担心某人、想分享、想问问题、想继续上次没说完的话而联系。',
    '没有理由就不行动。should_act=false 是正常且被鼓励的。',
    '一次只选一个对象；不要选刚聊过、还有未读的人。',
    '只输出严格 JSON，不要 markdown，不要解释。',
  ].join('\n');

  const user = [
    '【当前时间】' + (nowText || nowLine()),
    '【你是谁】' + selfName + '；主人是 ' + ownerName + '。',
    '【你此刻的状态】',
    mind || '（没有额外的情绪/自我状态）',
    '【你最近记得/在想的事】',
    memories || '（最近没有新的记忆索引）',
    '',
    '【可主动联系的对象】',
    targetLines,
    '',
    '【你最近的自主记录】',
    actionLines,
    '',
    '【输出格式】',
    '{',
    '  "should_act": true 或 false,',
    '  "target_key": "从上面列表原样选一个；不行动时为空字符串",',
    '  "thought": "为什么现在想找这个人；不行动时写为什么不想",',
    '  "intent": "' + INTENTS.join('|') + '",',
    '  "seed": "你心里想说的核心，不是完整消息；不行动时为空字符串",',
    '  "confidence": 0.0 到 1.0,',
    '  "urgency": 0.0 到 1.0',
    '}',
    '',
    '判断标准：如果只是“应该打个招呼”，就不要行动；如果是“我刚想到/看到了/担心一件事，想跟这个人说”，才行动。',
  ].join('\n');

  return { system, user };
}

export function parseAutonomyDecision(text = '') {
  const raw = String(text || '').trim();
  if (!raw) return null;
  const fenced = raw.replace(/^\x60{3}(?:json)?\s*/i, '').replace(/\x60{3}\s*$/i, '').trim();
  const start = fenced.indexOf('{');
  const end = fenced.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  let parsed;
  try {
    parsed = JSON.parse(fenced.slice(start, end + 1));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const shouldAct = parsed.should_act === true;
  const targetKey = String(parsed.target_key || parsed.target || '').trim();
  const confidence = Math.max(0, Math.min(1, Number(parsed.confidence) || 0));
  const urgency = Math.max(0, Math.min(1, Number(parsed.urgency) || 0));
  const intent = INTENTS.includes(String(parsed.intent || '')) ? String(parsed.intent) : 'other';
  return {
    should_act: shouldAct,
    target_key: targetKey,
    thought: String(parsed.thought || '').slice(0, 500),
    intent,
    seed: String(parsed.seed || '').slice(0, 500),
    confidence,
    urgency,
  };
}
