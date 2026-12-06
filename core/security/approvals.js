import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteJson } from '../config.js';

const TTL_MS = 30 * 60 * 1000;
const KEEP_MS = 7 * 24 * 60 * 60 * 1000;

export const APPROVAL_ACTIONS = Object.freeze({
  'qzone:post': { label: '发 QQ 空间说说' },
  'qzone:react': { label: 'QQ 空间互动（赞/评论）' },
  'qzone:delete': { label: '删除空间说说' },
  'bili:dynamic_post': { label: '发 B站动态' },
  'bili:daily_dynamic': { label: '发 B站每日动态' },
  'bili:share_dynamic': { label: '发 B站分享动态' },
  'bili:comment_post': { label: '发 B站评论' },
  'bili:share_to_qq': { label: '分享 B站视频到 QQ' },
});

function canonicalArgs(args) {
  try {
    return JSON.parse(JSON.stringify(args ?? {}));
  } catch {
    return {};
  }
}

export function hashArgs(args) {
  return crypto.createHash('sha256').update(JSON.stringify(canonicalArgs(args))).digest('hex');
}

export class ApprovalStore {
  constructor({ stateDir, getConfig, logger = null } = {}) {
    this.file = path.join(String(stateDir || '.'), 'approvals.json');
    this.auditFile = path.join(String(stateDir || '.'), 'approvals-audit.jsonl');
    this.getConfig = typeof getConfig === 'function' ? getConfig : () => ({});
    this.logger = logger;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
  }

  isEnabled() {
    const cfg = this.getConfig();
    return cfg?.approvals?.enabled !== false;
  }

  _read() {
    if (!fs.existsSync(this.file)) return { version: 1, approvals: [] };
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      return {
        version: 1,
        approvals: Array.isArray(parsed?.approvals) ? parsed.approvals : [],
      };
    } catch {
      return { version: 1, approvals: [] };
    }
  }

  _write(store) {
    const cutoff = Date.now() - KEEP_MS;
    const trimmed = (store.approvals || []).filter((r) => (Number(r.createdAt) || 0) >= cutoff).slice(0, 200);
    atomicWriteJson(this.file, { version: 1, updatedAt: Date.now(), approvals: trimmed });
  }

  _audit(event, data = {}) {
    try {
      fs.appendFileSync(this.auditFile, JSON.stringify({ at: Date.now(), event, ...data }) + '\n', 'utf8');
    } catch {}
    this.logger?.audit?.(`approval.${event}`, data);
  }

  _expire(store, now = Date.now()) {
    let changed = false;
    for (const r of store.approvals) {
      if ((r.status === 'pending' || r.status === 'approved') && Number(r.expiresAt) > 0 && now > Number(r.expiresAt)) {
        r.status = 'expired';
        r.expiredAt = now;
        changed = true;
      }
    }
    return changed;
  }

  submit({ tool, action, args = {}, fromKey = '', fromPeer = '', summary = '' } = {}, now = Date.now()) {
    const key = `${String(tool || '').toLowerCase()}:${String(action || '').toLowerCase()}`;
    if (!APPROVAL_ACTIONS[key]) {
      throw new Error(`动作 ${key} 不在审批白名单内`);
    }
    const store = this._read();
    this._expire(store, now);
    const cleanArgs = canonicalArgs(args);
    const id = `apr_${now.toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
    const rec = {
      id,
      tool: String(tool || '').toLowerCase(),
      action: String(action || '').toLowerCase(),
      label: APPROVAL_ACTIONS[key].label,
      summary: String(summary || APPROVAL_ACTIONS[key].label).slice(0, 240),
      fromKey: String(fromKey || ''),
      fromPeer: String(fromPeer || ''),
      args: cleanArgs,
      argsHash: hashArgs(cleanArgs),
      status: 'pending',
      createdAt: now,
      expiresAt: now + TTL_MS,
      decidedAt: 0,
      decidedBy: '',
      decisionReason: '',
      executedAt: 0,
      resultSummary: '',
    };
    store.approvals.unshift(rec);
    this._write(store);
    this._audit('submit', { id, key, fromKey, fromPeer });
    return rec;
  }

  list({ status = '', limit = 30 } = {}) {
    const store = this._read();
    if (this._expire(store)) this._write(store);
    const want = String(status || '').trim().toLowerCase();
    return (store.approvals || [])
      .filter((r) => !want || String(r.status || '').toLowerCase() === want)
      .slice(0, Math.max(1, Math.min(100, Number(limit) || 30)));
  }

  get(id) {
    const store = this._read();
    if (this._expire(store)) this._write(store);
    return (store.approvals || []).find((r) => r.id === id) || null;
  }

  decide(id, { decision = 'approve', by = 'owner', reason = '' } = {}, now = Date.now()) {
    const store = this._read();
    this._expire(store, now);
    const rec = (store.approvals || []).find((r) => r.id === id);
    if (!rec) return { ok: false, code: 'approval_not_found', error: `未找到审批单 ${id}` };
    if (rec.status !== 'pending') {
      return { ok: false, code: 'approval_already_handled', error: `审批单 ${id} 当前状态为 ${rec.status}，无法重复处理`, item: rec };
    }
    const act = String(decision || '').toLowerCase();
    rec.status = act === 'reject' ? 'rejected' : 'approved';
    rec.decidedAt = now;
    rec.decidedBy = String(by || 'owner');
    rec.decisionReason = String(reason || '').slice(0, 200);
    this._write(store);
    this._audit(rec.status, { id, by: rec.decidedBy, reason: rec.decisionReason });
    return { ok: true, item: rec };
  }

  verifyForExecution(id, now = Date.now()) {
    const store = this._read();
    if (this._expire(store, now)) this._write(store);
    const rec = (store.approvals || []).find((r) => r.id === id);
    if (!rec) return { ok: false, code: 'approval_not_found', error: `未找到审批单 ${id}` };
    if (rec.status === 'executed') {
      return { ok: false, code: 'approval_replay', error: `审批单 ${id} 已执行过，禁止重复执行` };
    }
    if (rec.status === 'expired') {
      return { ok: false, code: 'approval_expired', error: `审批单 ${id} 已过期（超过 30 分钟）` };
    }
    if (rec.status !== 'approved') {
      return { ok: false, code: 'approval_not_approved', error: `审批单 ${id} 未获批准（状态：${rec.status}）` };
    }
    const actualHash = hashArgs(rec.args);
    if (actualHash !== rec.argsHash) {
      this._audit('tamper_detected', { id, expected: rec.argsHash, actual: actualHash });
      return { ok: false, code: 'approval_tampered', error: `审批单 ${id} 参数哈希校验失败，已拒绝执行` };
    }
    return { ok: true, item: rec };
  }

  markExecuted(id, { ok = true, resultSummary = '', error = '' } = {}, now = Date.now()) {
    const store = this._read();
    const rec = (store.approvals || []).find((r) => r.id === id);
    if (!rec) return null;
    rec.status = ok ? 'executed' : 'failed';
    rec.executedAt = now;
    rec.resultSummary = String(ok ? resultSummary : error).slice(0, 300);
    this._write(store);
    this._audit(ok ? 'executed' : 'exec_failed', { id, summary: rec.resultSummary });
    return rec;
  }
}
