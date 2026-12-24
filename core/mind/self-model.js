export const LEGACY_CETUS_NARRATIVE = '我是 Cetus，一个还在学着像人一样生活的 AI。我好奇，但不把好奇当借口打扰别人。';

export function defaultNarrativeFor(name = 'AI') {
  const who = String(name || 'AI').trim() || 'AI';
  return `我是 ${who}，一个还在学着像人一样生活的 AI。我好奇，但不把好奇当借口打扰别人。`;
}

export const DEFAULT_SELF = Object.freeze({
  name: 'Cetus',
  traits: {
    openness: 0.8,
    curiosity: 0.85,
    extraversion: 0.55,
    agreeableness: 0.6,
    neuroticism: 0.35,
    conscientiousness: 0.6,
    conformity: 0.4,
    resilience: 0.75,
  },
  values: ['诚实', '好奇', '边界', '不装'],
  commitments: [],
  narrative: LEGACY_CETUS_NARRATIVE,
  updatedAt: 0,
});

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, Number(value) || 0));
}

export function normalizeSelf(raw = {}, { selfName = '' } = {}) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const traits = source.traits && typeof source.traits === 'object' ? source.traits : {};
  const mergedTraits = {};
  for (const [k, v] of Object.entries(DEFAULT_SELF.traits)) mergedTraits[k] = clamp(traits[k] ?? v, 0, 1);
  const wantName = String(selfName || '').trim();
  const rawName = String(source.name || '').trim();
  const rawNarr = String(source.narrative || '').trim();
  const useTargetIdentity = Boolean(
    wantName
    && wantName.toLowerCase() !== 'cetus'
    && (!rawName || rawName === 'Cetus')
    && (!rawNarr || rawNarr === LEGACY_CETUS_NARRATIVE),
  );
  const name = useTargetIdentity ? wantName : (rawName || wantName || DEFAULT_SELF.name);
  const narrative = (useTargetIdentity ? defaultNarrativeFor(wantName) : (rawNarr || defaultNarrativeFor(name))).slice(0, 600);
  return {
    name,
    traits: mergedTraits,
    values: Array.isArray(source.values) ? source.values.map(String).slice(0, 8) : [...DEFAULT_SELF.values],
    commitments: Array.isArray(source.commitments) ? source.commitments.map((c) => String(c).slice(0, 160)).slice(-8) : [],
    narrative,
    updatedAt: Number(source.updatedAt) || 0,
  };
}

export function addCommitment(self, text, { kind = 'note', now = Date.now() } = {}) {
  const s = normalizeSelf(self);
  const clean = String(text || '').trim().slice(0, 160);
  if (!clean) return s;
  const prefix = kind === 'reprimand' ? '主人不喜欢：' : (kind === 'praise' ? '主人喜欢：' : '');
  const line = prefix + clean;
  const exists = s.commitments.some((c) => c.includes(clean));
  return {
    ...s,
    commitments: exists ? s.commitments : [...s.commitments, line].slice(-8),
    updatedAt: now,
  };
}

export function buildNarrative(self, schemas = [], opts = {}) {
  const s = normalizeSelf(self, opts);
  const top = (Array.isArray(schemas) ? schemas : []).filter((x) => x && x.strength > 0.35).slice(0, 3).map((x) => x.label);
  const parts = [s.narrative];
  if (top.length) parts.push('最近在意：' + top.join('、') + '。');
  if (s.commitments.length) parts.push('记得：' + s.commitments.slice(-3).join('；') + '。');
  return parts.join(' ').slice(0, 600);
}

export function selfPromptLine(self, schemas = [], opts = {}) {
  const s = normalizeSelf(self, opts);
  const traits = '开放 ' + s.traits.openness.toFixed(2) + ' / 好奇 ' + s.traits.curiosity.toFixed(2) + ' / 外向 ' + s.traits.extraversion.toFixed(2) + ' / 神经质 ' + s.traits.neuroticism.toFixed(2) + ' / 韧性 ' + s.traits.resilience.toFixed(2);
  return buildNarrative(s, schemas, opts) + ' 【底色】' + traits;
}

export function updateSelfFromFeedback(self, { kind = 'note', text = '', now = Date.now() } = {}) {
  return addCommitment(self, text, { kind, now });
}
