// 预留：QQ 可视化给自主性二期的「作品回执」纯接口。只描述/校验已保存且内容有差异的作品，
// 不改动任何自主性调度器；模型自述、配色/版式改版、重复发图、临时预览都不能反复计进展。
export const VISUAL_WORK_RECEIPT_SCHEMA = 'stellar.visual-work-receipt.v1';

/** 从已保存的作品 revision 生成候选回执；stepId/runId 必须由宿主调度上下文提供，模型无权填写。 */
export function makeVisualWorkReceipt(record, revision, context = {}) {
  if (!record || !revision) throw new Error('makeVisualWorkReceipt 需要已保存的作品记录与 revision');
  const stepId = String(context.stepId || '').trim();
  if (!stepId) throw new Error('makeVisualWorkReceipt 需要宿主提供当前步骤 stepId');
  return {
    schema: VISUAL_WORK_RECEIPT_SCHEMA,
    saved: true,
    temporary: context.temporary === true || context.preview === true,
    role: String(record.role || ''),
    artifactId: String(record.artifactId || ''),
    revision: Number(revision.revision),
    kind: String(revision.kind || ''),
    title: String(revision.title || ''),
    semanticHash: String(revision.semanticHash || ''),
    contentHash: String(revision.contentHash || ''),
    expiresAt: Number(revision.expiresAt || 0),
    createdAt: Number(revision.createdAt || 0),
    stepId,
    runId: String(context.runId || ''),
    workItemId: String(context.workItemId || ''),
    page: 1,
  };
}

/**
 * 自主性二期接收端调用：只有「已保存、角色一致、符合当前步骤、语义内容确有新差异」才 progress=1。
 * @param {object} candidate makeVisualWorkReceipt 产出的候选
 * @param {{expected?:object, prior?:Array, now?:number, authoritative?:{record:object,revision:object}|null}} opts
 *   expected: {role, stepId, runId?, workItemId?}; prior: 已接受过的回执数组（或含 artifactId/revision/semanticHash/contentHash 的记录）
 *   authoritative: 可选的存储端最新 record/revision，用于确认候选确实对应已保存文件且未被替换。
 */
export function evaluateVisualWorkReceipt(candidate, { expected = {}, prior = [], now = Date.now(), authoritative = null } = {}) {
  const reject = (reason) => ({ accepted: false, progress: 0, reason });
  if (!candidate || typeof candidate !== 'object' || candidate.schema !== VISUAL_WORK_RECEIPT_SCHEMA) return reject('invalid_receipt');
  if (candidate.saved !== true) return reject('not_saved');
  if (candidate.temporary === true || candidate.preview === true) return reject('temporary_preview');
  if (!String(candidate.artifactId || '').trim() || !Number.isInteger(candidate.revision) || candidate.revision < 1) return reject('invalid_receipt');
  if (!String(candidate.semanticHash || '').trim() || !String(candidate.contentHash || '').trim()) return reject('invalid_receipt');
  const expRole = String(expected.role || '').trim();
  if (!expRole || String(candidate.role || '').trim() !== expRole) return reject('role_mismatch');
  const expStep = String(expected.stepId || '').trim();
  if (!expStep || String(candidate.stepId || '').trim() !== expStep) return reject('step_mismatch');
  if (expected.runId !== undefined && String(expected.runId) !== String(candidate.runId || '')) return reject('step_mismatch');
  if (expected.workItemId !== undefined && String(expected.workItemId) !== String(candidate.workItemId || '')) return reject('step_mismatch');
  if (authoritative) {
    const { record, revision } = authoritative;
    if (!record || !revision || record.role !== expRole || String(record.artifactId) !== String(candidate.artifactId) || revision.revision !== candidate.revision
      || revision.semanticHash !== candidate.semanticHash || revision.contentHash !== candidate.contentHash) return reject('unverified');
    if (!(Number(revision.expiresAt) > now)) return reject('expired');
    if (!(Array.isArray(record.revisions) && record.revisions.some((r) => r.revision === revision.revision && r.contentHash === revision.contentHash))) return reject('not_saved');
  } else if (!(Number(candidate.expiresAt) > now)) return reject('expired');
  const list = Array.isArray(prior) ? prior : [];
  for (const p of list) {
    if (!p || typeof p !== 'object') continue;
    if ((p.artifactId && String(p.artifactId) === String(candidate.artifactId) && Number(p.revision) === candidate.revision) || (p.contentHash && String(p.contentHash) === candidate.contentHash && p.artifactId && String(p.artifactId) === String(candidate.artifactId))) return reject('duplicate_receipt');
  }
  for (const p of list) {
    if (!p || typeof p !== 'object') continue;
    if (p.semanticHash && String(p.semanticHash) === candidate.semanticHash) return reject('content_unchanged');
  }
  return { accepted: true, progress: 1, receipt: { ...candidate } };
}
