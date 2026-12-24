// 宿主侧的结构化证据回执：只提取已知工具的真实写入结果，不把模型自述或网页标题当进展。
import { createHash } from 'node:crypto';
import { normalizeHostReceipt, normalizedContentDigest, normalizeSourceRefs } from './work-cards.js';

const NOTE_ID = /^cn-\d{8}-\d{6}-[a-z0-9]{4}$/;
const REVISION = /^[a-f0-9]{64}$/;
const EVIDENCE_ID = /^ev_[a-f0-9]{24}$/;
const evidenceDigest = (parts) => 'ev_' + createHash('sha256').update(parts.join('|')).digest('hex').slice(0, 24);

export function makeNoteEvidence(tool, id, revision) {
  return evidenceDigest(['document', String(tool), String(id), String(revision)]);
}

/** 只读取 notes.save / notes.update 的成功、已变更回执。重复保存、失败、未知和只读动作永远返回空。 */
export function extractLifeEvidence({ tool = '', args = {}, result = null } = {}) {
  const name = String(tool || '').trim(); const action = String(args?.action || args?.params?.action || '').trim().toLowerCase();
  if (name !== 'notes' || !['save','update'].includes(action) || !result || typeof result !== 'object') return [];
  if (result.ok !== true || result.changed !== true) return [];
  const id = String(result.note?.id || '').trim(); const revision = String(result.revision || '');
  if (!NOTE_ID.test(id) || !REVISION.test(revision)) return [];
  const change = action === 'save' && result.created === true ? 'new_entry' : 'new_version';
  return [{ id: makeNoteEvidence(name, id, revision), kind: 'document', change, tool: name, revision, ref: 'notes:' + id }];
}

/** 回执 ID 由宿主工具计算的版本摘要派生；模型参数中没有入口写入这里。 */
export function normalizeLifeEvidence(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (raw.kind !== 'document' || !['new_entry','new_version'].includes(raw.change)) return null;
  const id = String(raw.id || ''); if (!EVIDENCE_ID.test(id)) return null;
  const revision = String(raw.revision || ''); if (!REVISION.test(revision)) return null;
  if (raw.tool !== 'notes' || !NOTE_ID.test(String(raw.ref || '').replace(/^notes:/, ''))) return null;
  return { id, kind: 'document', change: raw.change, ref: String(raw.ref), revision };
}

/** 二期：从工具的真实返回构造宿主回执。模型只负责选工具，不能自报成功、来源或进度。 */
export function buildHostReceipts({ roleId = '', runId = '', stepId = '', projectId = '', tool = '', action = '', args = {}, result = null, at = Date.now() } = {}) {
  const out = [];
  for (const ev of extractLifeEvidence({ tool, args, result })) {
    const a = args?.params && typeof args.params === 'object' ? { ...args, ...args.params } : (args || {});
    const title = String(a.title ?? result?.note?.title ?? '').trim();
    // 只信 NotesStore 返回的已落库正文、旧正文和来源；模型参数中的自述/来源都不能替代真实返回。
    const text = String(result.content ?? result.body ?? '').trim();
    const afterContent = text || title ? { title: String(result?.note?.title || title), text } : '';
    const beforeContent = result.previousContent ? { title: String(result.previousContent.title || ''), text: String(result.previousContent.text || '') } : '';
    const sources = result.sourceRefs ?? result.note?.sourceRefs ?? [];
    const normalized = normalizeHostReceipt({ roleId, runId, stepId, projectId, tool: nameForReceipt(tool), action: action || a.action, resourceKind: 'document', resourceId: 'notes:' + result.note.id,
      beforeHash: String(result.previousRevision || ''), afterHash: ev.revision, beforeContent, afterContent, sourceRefs: normalizeSourceRefs(sources), status: 'ok', persisted: true, changed: true, relevant: a.relevant !== false && a.onTopic !== false, at });
    if (normalized.ok) out.push(normalized.receipt);
  }
  const a = args?.params && typeof args.params === 'object' ? { ...args, ...args.params } : (args || {});
  if (tool === 'life' && ['interest', 'remove'].includes(action) && result?.ok === true && result.item && out.length === 0) {
    // 生命周期转换只认服务端返回的真实状态。complete 必须有宿主独立核验的 doneWhenMet；模型说“做完了”不算。
    const requested = String(a.status || '').trim().toLowerCase();
    const item = result.item;
    let decision = '';
    if (action === 'interest' && requested === 'waiting' && item.status === 'waiting') decision = 'wait';
    else if (action === 'interest' && requested === 'abandoned' && item.status === 'abandoned') decision = 'abandon';
    else if ((action === 'interest' && requested === 'completed' && item.status === 'completed') || (action === 'remove' && item.archived === true)) {
      if (item.completionVerified === true && item.doneWhenMet === true) decision = 'complete';
    }
    let reason = String(a.reason || item.reason || '').trim().slice(0, 300);
    // 旧接口仍允许简单暂停/放弃；但没有可核验理由时只算普通状态变更，不算合法工作卡 decision。
    if ((decision === 'wait' || decision === 'abandon') && !reason) decision = '';
    if (decision === 'complete') reason = reason || '宿主独立核验完成条件';
    if (decision) {
      const normalized = normalizeHostReceipt({ roleId, runId, stepId, projectId, tool: 'life', action: 'interest', resourceKind: 'decision', resourceId: String(item.id || ''), afterHash: 'host-state:' + String(item.status) + ':' + String(item.updatedAt || at), status: 'ok', persisted: true, changed: true,
        relevant: true, decision, reason, awaiting: decision === 'wait' ? (item.awaiting || 'new_material') : '', resumeAfter: item.resumeAfter || item.nextEligibleAt || 0, doneWhenMet: decision === 'complete' && item.doneWhenMet === true, at });
      if (normalized.ok) out.push(normalized.receipt);
    }
  }
  if (out.length === 0 && result && typeof result === 'object') {
    // 真实只读/失败/未知也留回执：只读成功记 acted_only，不授予进展；失败与外部结果未知分开。
    const failed = result.ok === false || result.error;
    const unknown = failed && (result.unknown === true || result.timeout === true || /timeout|timed out|socket hang up|ECONNRESET|ETIMEDOUT/i.test(String(result.error || result.message || result.code || '')));
    if (failed || result.ok === true || result.changed === true || result.saved === true) {
      const normalized = normalizeHostReceipt({ roleId, runId, stepId, projectId, tool: String(tool || ''), action: String(action || a.action || ''), resourceKind: 'observation', resourceId: '', status: unknown ? 'unknown' : failed ? 'failed' : 'ok', persisted: false, changed: false, relevant: false, at, error: failed ? String(result.error || result.message || result.code || '工具失败').slice(0, 160) : '' });
      if (normalized.ok) out.push(normalized.receipt);
    }
  }
  return out;
}
function nameForReceipt(tool) { return String(tool || '').trim(); }
