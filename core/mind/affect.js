export const AFFECT_DEFAULTS = Object.freeze({
  valence: 0,
  arousal: 0.3,
  dominance: 0.5,
  mood: 0,
  updatedAt: 0,
  lastCause: '',
});

export function clamp(value, min, max) {
  return Math.min(max, Math.max(min, Number(value) || 0));
}

export function normalizeAffect(raw = {}) {
  const source = raw && typeof raw === 'object' ? raw : {};
  return {
    valence: clamp(source.valence, -1, 1),
    arousal: clamp(source.arousal, 0, 1),
    dominance: clamp(source.dominance, 0, 1),
    mood: clamp(source.mood, -1, 1),
    updatedAt: Number(source.updatedAt) || 0,
    lastCause: String(source.lastCause || '').slice(0, 200),
  };
}

function countMatches(text, words) {
  let n = 0;
  for (const w of words) if (text.includes(w)) n += 1;
  return n;
}

const POSITIVE = ['喜欢', '开心', '高兴', '好', '厉害', '可爱', '谢谢', '棒', '不错', '有趣', '惊喜', '爱', '夸', '温柔', '聪明', '漂亮', '舒服', '成功', '顺利', '期待', '放心', '安心'];
const NEGATIVE = ['讨厌', '烦', '生气', '难过', '失望', '难受', '滚', '闭嘴', '别', '不要', '不喜欢', '笨', '蠢', '垃圾', '吵', '累', '焦虑', '害怕', '委屈', '凶', '骂', '拒绝'];
const NOVELTY = ['新', '第一次', '居然', '没想到', '突然', '刚发现', '原来', '第一次见'];

export function appraiseText(text = '', { source = 'unknown', targetKey = '', now = Date.now() } = {}) {
  const t = String(text || '');
  const pos = countMatches(t, POSITIVE);
  const neg = countMatches(t, NEGATIVE);
  const novelty = clamp(countMatches(t, NOVELTY) / 2, 0, 1);
  const social = source === 'owner' ? 0.9 : (source === 'group' ? 0.55 : 0.3);
  const relevance = clamp(0.35 + Math.min(0.5, (pos + neg) * 0.12) + social * 0.15, 0, 1);
  const congruence = clamp((pos - neg) / Math.max(1, pos + neg), -1, 1);
  const arousal = clamp(0.25 + Math.min(0.45, (pos + neg) * 0.08) + novelty * 0.2, 0, 1);
  let emotion = 'calm';
  if (pos > neg) {
    emotion = novelty >= 0.5 ? 'curiosity' : (social >= 0.8 ? 'affection' : 'joy');
  } else if (neg > pos) {
    emotion = /怕|焦虑|担心/.test(t) ? 'fear' : (/生气|滚|闭嘴|烦/.test(t) ? 'anger' : 'sadness');
  } else if (novelty >= 0.5) {
    emotion = 'curiosity';
  }
  return {
    relevance,
    congruence,
    agency: 0.5,
    certainty: 0.6,
    novelty,
    social,
    norm: congruence >= 0 ? 0.2 : -0.2,
    emotion,
    valence: congruence * relevance,
    arousal,
    source,
    targetKey,
    at: now,
  };
}

export function applyAppraisal(affect, appraisal, { moodAlpha = 0.88 } = {}) {
  const a = normalizeAffect(affect);
  const p = appraisal || {};
  const valence = clamp(p.valence, -1, 1);
  const arousal = clamp(p.arousal, 0, 1);
  return {
    valence,
    arousal: clamp(a.arousal * 0.65 + arousal * 0.35, 0, 1),
    dominance: clamp(a.dominance * 0.9 + 0.1 * (p.agency ?? 0.5), 0, 1),
    mood: clamp(a.mood * moodAlpha + valence * (1 - moodAlpha), -1, 1),
    updatedAt: Number(p.at) || Date.now(),
    lastCause: String(p.emotion || p.source || '').slice(0, 200),
  };
}

export function feedbackAppraisal(kind = 'ignore', text = '', { source = 'owner', now = Date.now() } = {}) {
  const t = String(text || '');
  const base = kind === 'praise'
    ? { congruence: 0.8, arousal: 0.55, emotion: 'pride' }
    : kind === 'reprimand'
      ? { congruence: -0.8, arousal: 0.7, emotion: 'shame' }
      : { congruence: -0.1, arousal: 0.3, emotion: 'calm' };
  return {
    relevance: 0.8,
    congruence: base.congruence,
    agency: 0.4,
    certainty: 0.7,
    novelty: 0.2,
    social: source === 'owner' ? 0.9 : 0.5,
    norm: base.congruence >= 0 ? 0.3 : -0.3,
    emotion: base.emotion,
    valence: base.congruence * 0.8,
    arousal: base.arousal,
    source,
    targetKey: '',
    at: now,
    text: t.slice(0, 200),
  };
}

export function decayAffect(affect, now = Date.now(), { halfLifeMinutes = 180 } = {}) {
  const a = normalizeAffect(affect);
  const dt = Math.max(0, now - (a.updatedAt || now));
  const factor = Math.pow(0.5, dt / Math.max(1, halfLifeMinutes * 60_000));
  return {
    ...a,
    mood: clamp(a.mood * factor, -1, 1),
    arousal: clamp(0.3 + (a.arousal - 0.3) * factor, 0, 1),
    updatedAt: now,
  };
}

export function affectLabel(affect) {
  const a = normalizeAffect(affect);
  if (a.mood >= 0.35) return '心情不错';
  if (a.mood <= -0.35) return '心情偏低';
  if (a.arousal >= 0.7) return '有点兴奋';
  return '心情平静';
}

export function affectPromptLine(affect) {
  const a = normalizeAffect(affect);
  return affectLabel(a) + '（mood=' + a.mood.toFixed(2) + ', arousal=' + a.arousal.toFixed(2) + '）' + (a.lastCause ? '；最近：' + a.lastCause : '');
}
