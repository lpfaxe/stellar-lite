// 自主动机第一版：可解释、确定性的本地规则。不训练、不调用模型，也不把标签当成真实情绪。
const clamp01 = (v) => Math.max(0, Math.min(1, Number(v) || 0));
const round = (v, n = 4) => Number((Number(v) || 0).toFixed(n));
const HOUR = 3600_000; const DAY = 24 * HOUR;

export const MOTIVATION_WEIGHTS = Object.freeze({ motivation: 0.25, continuity: 0.25, freshness: 0.20, reward: 0.15, situation: 0.15 });
export const MOTIVATION_LABELS = Object.freeze(['好奇','探索','社交','表达','创作','求知','完成','整理']);
export const DEFAULT_THRESHOLD = 0.38;
const LABELS = [
  { label: '好奇', pattern: /好奇|想知道|为什么|怎么回事|谜|秘密|问题/, tauDays: 7, reason: '带着想弄明白的问题' },
  { label: '探索', pattern: /探索|观察|查看|看看|查一查|调查|尝试|发现|迁飞|天象|鸟|星座|地图/, tauDays: 7, reason: '有自己去看、去查的公开方向' },
  { label: '社交', pattern: /朋友|同伴|聊天|社交|合作|一起|分享|问候|社区|回信|交流/, tauHours: 12, reason: '与人交流只在近期活跃，不随离线累积' },
  { label: '表达', pattern: /表达|记录|写下|写一|日记|诗|文章|讲述|分享|博客/, tauDays: 10, reason: '想把自己的发现说出来或写下来' },
  { label: '创作', pattern: /做一|制作|创作|手账|绘画|画画|设计|故事|音乐|代码|工具|实验|作品|手工/, tauDays: 14, reason: '有一个可以动手做出来的小作品' },
  { label: '求知', pattern: /学|研究|了解|阅读|知识|原理|科普|历史|怎么|如何|为什么/, tauDays: 14, reason: '想弄懂一个知识或方法' },
  { label: '整理', pattern: /整理|分类|总结|清单|归档|地图|笔记|手册|索引|收藏/, tauDays: 14, reason: '适合把已有线索整理清楚' },
];

function labelProfile(project, now, inactiveDays) {
  const content = [project?.title, project?.question, project?.nextStep, project?.reason].filter(Boolean).join(' ');
  const out = []; const add = (label, base, reason) => { if (base > 0) out.push({ label, score: round(clamp01(base)), reason }); };
  for (const rule of LABELS) {
    if (rule.label === '好奇' && project?.question) { add('好奇', 0.65 * Math.exp(-inactiveDays / (rule.tauDays || 7)), (project.question ? '有一个自己写下的问题：' : '') + rule.reason); continue; }
    if (!rule.pattern.test(content)) continue;
    const tau = rule.tauHours ? rule.tauHours / 24 : rule.tauDays;
    add(rule.label, (rule.tauHours ? 0.6 : 0.75) * Math.exp(-inactiveDays / tau), rule.reason);
  }
  if (project?.lastProgressAt || (Array.isArray(project?.evidenceRefs) && project.evidenceRefs.length)) {
    const d = Math.max(0, now - Number(project.lastProgressAt || now)) / DAY; add('完成', 0.55 * Math.exp(-d / 3), '已有可核验的小进展，继续收尾更顺手');
  }
  return out.sort((a, b) => b.score - a.score).slice(0, 8);
}

/** 只对已通过门禁、尚未到期的 active/candidate 等可调度项目调用。低于 threshold 只表示先休息，不调用模型。 */
export function scoreProject(project = {}, { now = Date.now(), signals = {}, config = {}, random = Math.random, preferences = {} } = {}) {
  const at = Number(now) || Date.now(); const created = Number(project.createdAt) || Number(project.updatedAt) || at;
  const updated = Math.max(Number(project.updatedAt) || 0, Number(project.lastProgressAt) || 0, created);
  const ageDays = Math.max(0, at - updated) / DAY; const ageDaysCreated = Math.max(0, at - created) / DAY;
  // 服务层投影已给出按周衰减后的 weight；直接用衰减后的强度，不让旧的高 strength 抵销时间。
  const strength = Math.max(0, Math.min(5, Number(project.weight ?? project.strength) || 0));
  const motivation = strength / 5;
  const evidenceCount = Array.isArray(project.evidenceRefs) ? project.evidenceRefs.length : 0;
  let continuity = 0.2;
  if (project.lastProgressAt) continuity = 0.55 + 0.45 * Math.exp(-Math.max(0, at - Number(project.lastProgressAt)) / DAY / 14);
  else if (project.status === 'active') continuity = 0.55; else if (project.status === 'candidate') continuity = 0.4; else if (project.status === 'waiting') continuity = 0.3;
  continuity = clamp01(continuity + Math.min(0.1, evidenceCount * 0.03));
  const seenAt = Number(project.origin?.seenAt) || created; const freshAge = Math.max(0, at - Math.max(updated, Math.min(at, seenAt))) / DAY;
  const freshness = clamp01(Math.exp(-freshAge / 10));
  let reward = 0.2; if (String(project.nextStep || project.next || '').trim()) reward += 0.45; if (String(project.question || '').trim()) reward += 0.2;
  if (String(project.nextStep || project.next || '').trim().length >= 8) reward += 0.1; if (['public_explore','personal_create'].includes(project.origin?.kind)) reward += 0.05; reward = clamp01(reward);
  let situation = project.status === 'active' ? 0.8 : project.status === 'waiting' ? 0.5 : project.status === 'paused' ? 0.45 : 0.65;
  if (at - seenAt >= 0 && at - seenAt <= 6 * HOUR) situation += 0.1; if (project.lastProgressAt && at - Number(project.lastProgressAt) <= 24 * HOUR) situation += 0.05; situation = clamp01(situation);
  const breakdown = [
    { key: 'motivation', label: '动机强度', weight: MOTIVATION_WEIGHTS.motivation, value: round(motivation), points: round(motivation * MOTIVATION_WEIGHTS.motivation) },
    { key: 'continuity', label: '连续性', weight: MOTIVATION_WEIGHTS.continuity, value: round(continuity), points: round(continuity * MOTIVATION_WEIGHTS.continuity) },
    { key: 'freshness', label: '新鲜度', weight: MOTIVATION_WEIGHTS.freshness, value: round(freshness), points: round(freshness * MOTIVATION_WEIGHTS.freshness) },
    { key: 'reward', label: '预期收获', weight: MOTIVATION_WEIGHTS.reward, value: round(reward), points: round(reward * MOTIVATION_WEIGHTS.reward) },
    { key: 'situation', label: '当下情境', weight: MOTIVATION_WEIGHTS.situation, value: round(situation), points: round(situation * MOTIVATION_WEIGHTS.situation) },
  ];
  const base = breakdown.reduce((s, x) => s + x.points, 0);
  const deductions = [];
  const noProgress = Math.max(0, Number(project.noProgress) || 0); const attempts = Math.max(0, Number(project.attempts) || 0);
  const repeat = Math.min(0.16, noProgress * 0.035 + (attempts > 5 ? Math.min(0.04, (attempts - 5) * 0.008) : 0));
  if (repeat > 0) deductions.push({ key: 'repeat', label: '重复无进展', points: round(repeat) });
  let failure = 0; if (project.lastOutcome === 'failed' || project.lastOutcome === 'unknown') failure = Math.max(0, at - Number(project.lastAttemptAt || at)) <= 24 * HOUR ? 0.06 : 0.025;
  if (project.lastOutcome === 'no_progress' && !noProgress) failure = 0.02; if (failure > 0) deductions.push({ key: 'failure', label: project.lastOutcome === 'unknown' ? '上次回执未知' : '近期失败或空转', points: round(failure) });
  const recentCostCny = Math.max(0, Math.min(1000, Number(signals.recentCostCny) || 0)); const recentModelCalls = Math.max(0, Math.min(10000, Number(signals.recentModelCalls) || 0));
  const cost = Math.min(0.12, recentCostCny * 0.2 + recentModelCalls * 0.004); if (cost > 0.0001) deductions.push({ key: 'cost', label: '近期调用成本', points: round(cost) });
  const rate = Math.max(0, Math.min(0.5, Number(config.probeRate ?? 0.12))); const maxBonus = Math.max(0, Math.min(0.1, Number(config.maxExplorationBonus ?? 0.08)));
  const roll = Math.max(0, Math.min(0.999999, Number(random()) || 0)); const sampled = rate > 0 && roll < rate;
  const bonus = sampled ? Math.min(maxBonus, 0.05 + 0.03 * (1 - roll / rate)) : 0;
  const labels = labelProfile(project, at, Math.max(ageDays, ageDaysCreated * 0.25));
  // 可调起点与主人反馈：只在规则总分上做有界加减，不改变门禁/权限、不训练、不累加旧轮次。撤销后精确回到未调整的规则结果。
  const adjMap=preferences?.labelAdjustments && typeof preferences.labelAdjustments==='object' ? preferences.labelAdjustments : {}; const preferenceNotes=[];
  const adjWeight=(v)=>Math.max(-1,Math.min(1,Number(v)||0)); const maxLabel=Math.max(0,Math.min(0.2,Number(config.preferenceMaxEffect??0.12)));
  let labelRaw=0; for(const l of labels){const w=adjWeight(adjMap[l.label]); if(Math.abs(w)>1e-9){const effect=l.score*w; labelRaw+=effect; preferenceNotes.push({source:'label',label:l.label,adjustment:w,effect:round(effect),_raw:effect});}}
  const labelEffect=Math.max(-maxLabel,Math.min(maxLabel,labelRaw)); for(const n of preferenceNotes){const raw=n._raw; delete n._raw; n.effect=round(labelRaw!==0?labelEffect*(raw/labelRaw):0);}
  const feedbackKinds=Array.isArray(preferences?.projectFeedback)?preferences.projectFeedback.map(x=>String(x)):[]; const fbBoost=Math.max(0,Math.min(0.1,Number(config.feedbackBoost??0.06))); const fbPenalty=Math.max(0,Math.min(0.12,Number(config.feedbackPenalty??0.08)));
  let feedbackRaw=0; if(feedbackKinds.includes('more')){feedbackRaw+=fbBoost; preferenceNotes.push({source:'feedback',kind:'more',effect:round(fbBoost)});} if(feedbackKinds.includes('less')){feedbackRaw-=fbPenalty; preferenceNotes.push({source:'feedback',kind:'less',effect:round(-fbPenalty)});}
  const feedbackEffect=Math.max(-fbPenalty,Math.min(fbBoost,feedbackRaw)); const preferenceAdjustment=round(Math.max(-0.2,Math.min(0.2,labelEffect+feedbackEffect)));
  const total = clamp01(base - deductions.reduce((s, x) => s + x.points, 0) + bonus + preferenceAdjustment);
  const threshold = Math.max(0.1, Math.min(0.9, Number(config.threshold ?? DEFAULT_THRESHOLD)));
  const passes = total + 1e-9 >= threshold; const topLabels = labels.slice(0, 2).map(x => x.label).join('、') || '日常兴趣';
  const summary = total.toFixed(2) + (passes ? ' ≥ ' : ' < ') + threshold.toFixed(2) + ' · 主要来自' + topLabels + (deductions.length ? '；已扣 ' + deductions.map(x => x.label).join('、') : '；无近期扣分') + (bonus > 0 ? '；小额随机探索加分' : '') + (Math.abs(preferenceAdjustment)>1e-9 ? '；可撤销偏好 ' + (preferenceAdjustment>0?'+':'') + preferenceAdjustment.toFixed(3) : '');
  return { projectId: String(project.id || ''), title: String(project.title || ''), score: round(total), base: round(base), threshold: round(threshold), passes, breakdown, deductions, exploration: { sampled, rate, roll: round(roll), bonus: round(bonus) }, labels, preferenceAdjustment, preferenceNotes, summary, weights: { ...MOTIVATION_WEIGHTS } };
}
