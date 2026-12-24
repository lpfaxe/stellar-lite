// Batch4: read-only projection of existing per-role autonomy records. No scheduler, no model calls, no raw prompts.
import { createHash } from 'node:crypto';
const DAY = 24 * 3600_000;
const HOUR = 3600_000;
const round = (v, n = 4) => Number((Number(v) || 0).toFixed(n));
const num = (v) => Number.isFinite(Number(v)) ? Number(v) : 0;
const safeText = (v, max = 260) => typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '';
const refList = (v) => Array.isArray(v) ? [...new Set(v.filter(x => typeof x === 'string' && /^[A-Za-z0-9_.:\-@]{1,180}$/.test(x)))] .slice(0, 32) : [];
export function noteEvidenceId(noteId, revision) {
  return 'ev_' + createHash('sha256').update(['document', 'notes', String(noteId || ''), String(revision || '')].join('|')).digest('hex').slice(0, 24);
}
const OUTCOME_LABELS = {
  progress: '有宿主核验进展', decision: '有有效新决定', acted: '有工具动作但无新增核验结果',
  no_action: '本轮没有新增结果', no_progress: '本轮无进展', failed: '本轮执行失败', unknown: '本轮结果未知',
};
const REASON_LABELS = {
  project: '沿用自己已有线索的方向', seed: '从自己的问题种子开始核验', legacy_free: '旧自由活动入口选中',
  timer: '定时评估后选中', focus: '按自己的关注选中', resume: '接着未完成的问题继续',
};
const NO_NEW = new Set(['acted', 'no_action', 'no_progress']);
const FAILED = new Set(['failed', 'unknown']);
const dayKey = (at) => new Date(at).toLocaleDateString('en-CA');
function evidenceKind(ref) {
  if (/^ev_[a-f0-9]{24}$/.test(ref)) return 'note_evidence';
  if (ref.startsWith('artifact:')) return 'artifact';
  if (ref.startsWith('notes:')) return 'note';
  return 'reference';
}
function skipNumber(value, keys) {
  if (!value || typeof value !== 'object') return null;
  for (const k of keys) if (Object.prototype.hasOwnProperty.call(value, k)) {
    const n = Number(value[k]); if (Number.isFinite(n) && n >= 0) return Math.floor(n);
  }
  return null;
}
function readSkipCounts(raw) {
  if (!raw) return { budgetSkips: null, quietSkips: null, observed: false };
  const budgetSkips = skipNumber(raw, ['budgetSkips', 'budget', 'budgetSkipped']);
  const quietSkips = skipNumber(raw, ['quietSkips', 'quiet', 'quietSkipped']);
  return { budgetSkips, quietSkips, observed: budgetSkips !== null || quietSkips !== null };
}
function buildNoteIndex(notes) {
  const byEvidence = new Map(); const byId = new Map();
  if (!Array.isArray(notes)) return { byEvidence, byId, known: false };
  for (const n of notes) {
    if (!n || typeof n !== 'object' || !n.id) continue;
    const meta = { id: String(n.id), title: safeText(n.title, 120) || '未命名笔记', updatedAt: num(n.updatedAt) || null };
    byId.set(meta.id, meta);
    if (typeof n.hash === 'string' && /^[a-f0-9]{64}$/.test(n.hash)) byEvidence.set(noteEvidenceId(n.id, n.hash), meta);
    for (const r of refList(n.sourceRefs)) if (/^ev_[a-f0-9]{24}$/.test(r)) byEvidence.set(r, meta);
    byEvidence.set('notes:' + n.id, meta);
  }
  return { byEvidence, byId, known: true };
}
function previousUpdate(interest, at) {
  const updates = Array.isArray(interest?.updates) ? interest.updates : [];
  const earlier = updates.filter(u => u && u.verified === true && Number(u.at) < at && safeText(u.text || u.summary || u.title, 10)).sort((a, b) => Number(a.at) - Number(b.at));
  const u = earlier[earlier.length - 1];
  return u ? { at: Number(u.at), text: safeText(u.text || u.summary || u.title, 240), evidenceRefs: refList(u.evidenceRefs) } : null;
}
function statusStop(interest) {
  if (!interest) return ''; const st = String(interest.status || '');
  if (!['completed', 'abandoned', 'done', 'deleted', 'paused'].includes(st)) return '';
  const statusLabel = { completed: '已完成', abandoned: '已放下', done: '已完成', deleted: '已删除', paused: '已暂停' }[st];
  const why = safeText(interest.blockedReason, 80);
  return '方向' + statusLabel + (why ? '（' + why + '）' : '');
}
function finalOutcomeReason(outcome, outcomeLabel, interest) {
  if (outcome === 'progress' || outcome === 'decision') return '';
  if (FAILED.has(outcome)) return '本轮失败或结果未知，按已有退避再检查，不把失败写成进展';
  if (NO_NEW.has(outcome)) return '本轮无新增可核验结果，按已有退避冷却；不写空笔记、不为分数打扰用户';
  return '尚无可核验结果，按已有退避处理';
}
const fixedCooldown = (streak, lastAt, { backoffMs, recoveryMs }) => {
  if (streak < 2 || !lastAt) return null;
  const exp = Math.min(24 * HOUR, backoffMs * 2 ** Math.min(streak - 1, 10));
  const wait = streak >= 3 ? Math.max(recoveryMs, exp) : exp;
  return { until: lastAt + wait, reason: 'consecutive_same_topic_no_progress', streak };
};

export function buildActivityQuality(entries = [], options = {}) {
  const now = Number(options.now) || Date.now();
  const days = Math.max(1, Math.min(30, Number(options.windowDays) || 7));
  const from = now - days * DAY; const wantRole = String(options.role || '');
  const backoffMs = Math.max(1, Number(options.backoffMs) || 30 * 60000);
  const recoveryMs = Math.max(1, Number(options.recoveryMs) || 24 * HOUR);
  const noteIndex = buildNoteIndex(options.notes);
  const details = options.details && typeof options.details === 'object' ? options.details : {};
  const d = options.life?.data || options.life || {};
  const marks = Array.isArray(d.turnMarks) ? d.turnMarks : [];
  const bindings = Array.isArray(d.turnBindings) ? d.turnBindings : [];
  const audits = Array.isArray(d.selectionAudit) ? d.selectionAudit : [];
  const interests = Array.isArray(d.interests) ? d.interests : [];
  const markByTurn = new Map(); for (const m of marks) if (m && m.turnId && !markByTurn.has(String(m.turnId))) markByTurn.set(String(m.turnId), m);
  const bindingByTurn = new Map(); for (const b of bindings) if (b && b.turnId) bindingByTurn.set(String(b.turnId), b);
  const interestById = new Map(interests.filter(i => i && i.id).map(i => [String(i.id), i]));
  const selected = (Array.isArray(entries) ? entries : []).filter(e => e && e.decision === 'dispatched' && e.outcome && Number(e.at) >= from && Number(e.at) <= now && (!wantRole || String(e.role || '') === wantRole));
  const byTurn = new Map();
  selected.forEach((e, i) => { const k = e.turnId ? String(e.turnId) : 'anon:' + i; const prev = byTurn.get(k); if (!prev || Number(e.at) >= Number(prev.at)) byTurn.set(k, e); });
  const rows = [...byTurn.values()].sort((a, b) => Number(a.at) - Number(b.at));
  const topicState = new Map();
  const firstEvidenceAt = new Map(); const laterRefs = new Set(); const reusableRefs = new Set();
  const recordsAsc = [];
  rows.forEach((row, idx) => {
    const turnId = String(row.turnId || ''); const at = Number(row.at) || 0; const mark = markByTurn.get(turnId) || null; const binding = bindingByTurn.get(turnId) || null;
    const projectId = String(row.projectId || mark?.projectId || binding?.projectId || '');
    const interest = interestById.get(projectId) || null;
    const auditMatches = audits.filter(a => a && (binding?.selectionId && a.selectionId === binding.selectionId || (!binding?.selectionId && projectId && a.chosenProjectId === projectId)) && Number(a.at) <= at + 5000 && (!a.roleId || !wantRole || a.roleId === wantRole));
    const audit = auditMatches[auditMatches.length - 1] || null;
    const title = safeText(binding?.title || audit?.chosenTitle || interest?.title, 100) || '未命名活动';
    const question = safeText(interest?.question, 260);
    const reason = String(row.reason || audit?.reason || ''); const trigger = String(row.trigger || audit?.trigger || '');
    const basisSummary = safeText(audit?.summary, 320) || REASON_LABELS[reason] || REASON_LABELS[trigger] || (reason ? '记录的原因：' + reason : '未记录选题依据');
    const basis = { summary: basisSummary, reason, trigger, score: Number.isFinite(Number(audit?.finalScore)) ? Number(audit.finalScore) : null, candidateCount: Array.isArray(audit?.candidates) ? audit.candidates.length : 0 };
    const outcome = String(row.outcome || ''); const progress = outcome === 'progress' || mark?.progress === true; const decision = outcome === 'decision' || mark?.decision === true;
    const effective = progress || decision; const failed = FAILED.has(outcome); const noNewResult = NO_NEW.has(outcome);
    const rawRefs = [...new Set([...refList(row.evidenceRefs), ...refList(mark?.evidenceRefs), ...refList(mark?.evidence)])];
    const observation = details[turnId] && typeof details[turnId] === 'object' ? details[turnId] : null;
    const observationNotes = Array.isArray(observation?.notes) ? observation.notes : [];
    const newEvidence = rawRefs.map(ref => {
      const stored = observationNotes.find(n => n && (n.evidenceId === ref || ('notes:' + n.id) === ref || n.id === noteIndex.byEvidence.get(ref)?.id));
      const current = stored ? noteIndex.byId.get(stored.id) : null;
      const mapped = noteIndex.byEvidence.get(ref) || null;
      const note = mapped ? { ...mapped } : (stored ? { id: stored.id, title: safeText(stored.title,120) || safeText(current?.title,120) || '未命名笔记', updatedAt: current?.updatedAt || null } : null);
      if (note && stored) Object.assign(note, { beforeHash: stored.beforeHash || '', afterHash: stored.afterHash || '', revision: stored.afterHash || '', evidenceId: stored.evidenceId || '' });
      return { ref, kind: evidenceKind(ref), ...(note ? { note } : {}) };
    });
    let updatedNotes = []; const seenNotes = new Set();
    const addNote = (note) => { if (!note || !note.id || seenNotes.has(note.id)) return; seenNotes.add(note.id); updatedNotes.push(note); };
    for (const ev of newEvidence) addNote(ev.note || noteIndex.byEvidence.get(ev.ref));
    for (const stored of observationNotes) { if (!stored || !stored.id) continue; const current = noteIndex.byId.get(stored.id) || null; addNote({ id: stored.id, title: safeText(stored.title,120) || safeText(current?.title,120) || ('笔记 ' + stored.id), updatedAt: current?.updatedAt || at, beforeHash: stored.beforeHash || '', afterHash: stored.afterHash || '', revision: stored.afterHash || '', evidenceId: stored.evidenceId || '', action: stored.action || '' }); }
    if (outcome === 'progress' || outcome === 'decision') for (const r of rawRefs) reusableRefs.add(r);
    for (const r of rawRefs) { if (!firstEvidenceAt.has(r)) firstEvidenceAt.set(r, at); else if (at > firstEvidenceAt.get(r)) laterRefs.add(r); }
    const markedFragments = mark?.viewedFragments || mark?.fragments || row.viewedFragments || row.fragments;
    const rawFragments = Array.isArray(markedFragments) ? markedFragments : (observation && Array.isArray(observation.fragments) ? observation.fragments : undefined);
    const fragmentsRecorded = Array.isArray(rawFragments);
    const fragments = fragmentsRecorded ? rawFragments.filter(f => f && (typeof f === 'string' || f.ref || f.label)).slice(0, 12).map(f => typeof f === 'string' ? { ref: safeText(f, 140), label: '' } : { ref: safeText(f.ref || '', 140), label: safeText(f.label || f.title || '', 180) }) : [];
    const prevProgress = previousUpdate(interest, at);
    const nextStep = safeText(interest?.nextStep || interest?.next, 260); const terminal = statusStop(interest);
    const stopReason = terminal || finalOutcomeReason(outcome, OUTCOME_LABELS[outcome] || outcome, interest);
    const nextOrStop = nextStep ? '下一步：' + nextStep + (stopReason ? '；' + stopReason : '') : (stopReason || '记录未保存下一步或停止原因');
    // Display titles (especially the unnamed fallback) are not stable project IDs.
    const topicKey = projectId;
    const tracked = Boolean(projectId);
    const st = topicState.get(topicKey) || { seen: 0, failedPending: false, streak: 0 };
    const duplicateTopic = st.seen > 0; const failedRetry = st.failedPending;
    st.streak = (progress || decision) ? 0 : st.streak + 1;
    const cd = tracked ? fixedCooldown(st.streak, at, { backoffMs, recoveryMs }) : null;
    st.failedPending = failed; st.seen += 1; if (tracked) topicState.set(topicKey, st);
    const correction = mark?.correction === true || (Array.isArray(mark?.outcomes) && mark.outcomes.includes('correction')) || observation?.correction === true || (Array.isArray(observation?.corrections) && observation.corrections.length > 0);
    recordsAsc.push({ id: turnId || ('anon-' + idx), turnId, at, role: String(row.role || ''), title, question, topicKey, basis,
      previousProgress: prevProgress, newEvidence, updatedNotes, fragments, fragmentsRecorded,
      outcome, outcomeLabel: OUTCOME_LABELS[outcome] || outcome || '未结算', progress, decision, effective, noNewResult, failed,
      duplicateTopic, failedRetry, topicNoProgressStreak: tracked ? st.streak : null, correction, cooldown: cd,
      nextStep, stopReason, nextOrStop, costCny: round(num(row.costCny), 6), modelCalls: num(row.modelCalls), durationMs: num(row.durationMs) });
  });
  const attempts = recordsAsc.length; const effectiveTurns = recordsAsc.filter(r => r.effective).length; const progressTurns = recordsAsc.filter(r => r.progress).length;
  const decisionTurns = recordsAsc.filter(r => r.decision).length; const noNewResultTurns = recordsAsc.filter(r => r.noNewResult).length;
  const failedAttempts = recordsAsc.filter(r => r.failed).length; const costCny = round(recordsAsc.reduce((s, r) => s + r.costCny, 0), 6);
  const modelCalls = recordsAsc.reduce((s, r) => s + r.modelCalls, 0);
  const skips = readSkipCounts(options.skipCounts);
  const correctionsInput = options.successfulCorrections ?? options.corrections;
  const explicitCorrections = Number.isFinite(Number(correctionsInput)) ? Math.max(0, Math.floor(Number(correctionsInput))) : null;
  const detectedCorrections = recordsAsc.filter(r => r.correction).length;
  const successfulCorrections = explicitCorrections !== null ? explicitCorrections : (detectedCorrections > 0 ? detectedCorrections : null);
  const trend = []; for (let i = days - 1; i >= 0; i -= 1) { const at = now - i * DAY; const day = dayKey(at); const rs = recordsAsc.filter(r => dayKey(r.at) === day); const eff = rs.filter(r => r.effective).length; const cost = round(rs.reduce((s, r) => s + r.costCny, 0), 6); trend.push({ day, actualExecutions: rs.length, effectiveTurns: eff, progressTurns: rs.filter(r => r.progress).length, noNewResultTurns: rs.filter(r => r.noNewResult).length, failedAttempts: rs.filter(r => r.failed).length, costCny: cost, costPerEffectiveProgress: rs.filter(r => r.progress).length ? round(cost / rs.filter(r => r.progress).length, 6) : null }); }
  const maxRecords = Math.max(1, Math.min(200, Number(options.maxRecords) || 60));
  return { ok: true, role: wantRole || String(recordsAsc[0]?.role || ''), windowDays: days, from, to: now, generatedAt: now,
    actualExecutions: attempts, effectiveAttempts: attempts, effectiveTurns, progressTurns, decisionTurns, noNewResultTurns, noNewResult: noNewResultTurns, failedAttempts, unknownTurns: recordsAsc.filter(r => r.outcome === 'unknown').length,
    effectiveTurnRate: attempts ? round(effectiveTurns / attempts) : null, noNewResultRate: attempts ? round(noNewResultTurns / attempts) : null,
    unboundTurns: recordsAsc.filter(r => !r.topicKey).length,
    repeatedNoResultTurns: recordsAsc.filter(r => r.duplicateTopic && r.noNewResult).length,
    noResultCostCny: round(recordsAsc.reduce((n, r) => n + (r.noNewResult ? r.costCny : 0), 0), 6),
    duplicateTopics: recordsAsc.filter(r => r.duplicateTopic).length, failedRetries: recordsAsc.filter(r => r.failedRetry).length,
    budgetSkips: skips.budgetSkips, quietSkips: skips.quietSkips, skipsObserved: skips.observed,
    reusableEvidence: reusableRefs.size, reusableEvidenceRefs: [...reusableRefs].slice(0, 64), laterCited: laterRefs.size, laterCitedEvidence: laterRefs.size, laterCitedRefs: [...laterRefs].slice(0, 64),
    successfulCorrections, correctionsObserved: successfulCorrections !== null, modelCalls, costCny,
    costPerEffectiveTurn: effectiveTurns ? round(costCny / effectiveTurns, 6) : null, costPerEffectiveProgress: progressTurns ? round(costCny / progressTurns, 6) : null,
    sampleNote: attempts ? '' : '暂无样本（窗口内没有实际执行的自主活动）', progressSampleNote: progressTurns ? '' : '暂无样本（窗口内没有可核验进展）',
    trend, records: recordsAsc.slice().reverse().slice(0, maxRecords), recordTotal: attempts };
}

export const buildAutonomyQuality = buildActivityQuality;

export function topicCooldownState(history = [], options = {}) {
  const now = Number(options.now) || Date.now(); const backoffMs = Math.max(1, Number(options.backoffMs) || 30 * 60000);
  const recoveryMs = Math.max(1, Number(options.recoveryMs) || 24 * HOUR); const maxBackoffMs = Math.max(1, Number(options.maxBackoffMs) || 24 * HOUR);
  const topicKey = String(options.topicKey || '');
  const rows = (Array.isArray(history) ? history : []).filter(r => r && (!topicKey || String(r.topicKey || r.projectId || '') === topicKey)).slice().sort((a, b) => num(a.at) - num(b.at));
  let streak = 0; for (const r of rows) { const progress = r.progress === true || r.outcome === 'progress'; const decision = r.decision === true || r.outcome === 'decision'; streak = (progress || decision) ? 0 : streak + 1; }
  const last = rows[rows.length - 1]; const lastAt = num(last?.at); const existing = Math.max(0, num(options.existingNextEligibleAt));
  if (!rows.length) return { ok: true, topicKey, consecutiveNoProgress: 0, state: 'open', cooling: false, wake: false, nextEligibleAt: existing > now ? existing : 0, reason: 'no_history' };
  if (streak < 2) return { ok: true, topicKey, consecutiveNoProgress: streak, state: 'open', cooling: false, wake: false, nextEligibleAt: existing > now ? existing : 0, reason: 'below_two_consecutive' };
  const newMaterialAt = num(options.newMaterialAt);
  if (newMaterialAt > lastAt) return { ok: true, topicKey, consecutiveNoProgress: streak, state: 'new_material_wake', cooling: false, wake: true, nextEligibleAt: 0, reason: 'new_material' };
  const exp = Math.min(maxBackoffMs, backoffMs * 2 ** Math.min(streak - 1, 10)); const wait = streak >= 3 ? Math.min(maxBackoffMs, Math.max(recoveryMs, exp)) : exp;
  const nextEligibleAt = Math.max(lastAt + wait, existing); const cooling = now < nextEligibleAt;
  return { ok: true, topicKey, consecutiveNoProgress: streak, state: cooling ? 'cooldown' : 'eligible', cooling, wake: false, nextEligibleAt, reason: cooling ? 'consecutive_same_topic_no_progress' : 'cooldown_elapsed' };
}
