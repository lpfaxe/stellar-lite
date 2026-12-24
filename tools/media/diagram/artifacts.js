// QQ 可视化作品索引与投递台账：按角色/会话隔离、受控目录、原子落盘、过期与孤儿清理、幂等投递锁。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { VisualError } from './errors.js';

const ID_RE = /^vis_[a-z0-9]{8,48}$/;
const FILE_RE = /^r\d+\.png$/;
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const clone = (v) => JSON.parse(JSON.stringify(v));

function atomicWrite(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp-' + process.pid + '-' + crypto.randomBytes(4).toString('hex');
  try {
    fs.writeFileSync(tmp, data);
    try { fs.renameSync(tmp, file); }
    catch (err) { try { fs.rmSync(file, { force: true }); } catch {} fs.renameSync(tmp, file); }
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch {}
    throw err;
  }
}
function readJson(file, fallback) {
  try { const raw = fs.readFileSync(file, 'utf8'); return JSON.parse(raw); } catch (err) { if (err && err.code === 'ENOENT') return fallback; throw new VisualError('STORE_CORRUPT', '可视化索引损坏，未继续操作', '检查 data/media/visuals 下索引文件；不要手工把路径交给工具。'); }
}
function defaultId() { return 'vis_' + crypto.randomBytes(12).toString('hex'); }

export class VisualArtifactStore {
  constructor({ root, getConfig = () => ({}), now = () => Date.now(), idGenerator = defaultId, logger = null } = {}) {
    if (!root) throw new Error('VisualArtifactStore 需要受控根目录');
    this.root = path.resolve(String(root));
    this.getConfig = getConfig;
    this.now = now;
    this.idGenerator = idGenerator;
    this.logger = logger;
    this._active = new Set();
    this._deliveryChain = Promise.resolve();
    fs.mkdirSync(this.root, { recursive: true });
  }
  roleOf(ctx, cfg) { return this.sanitizeRole(ctx && (ctx.characterId || ctx.role) || (cfg && (cfg.characterId || cfg.role)) || 'cetus'); }
  sanitizeRole(raw) { return String(raw || 'cetus').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '_').slice(0, 32) || 'cetus'; }
  _roleDir(role) { return path.join(this.root, this.sanitizeRole(role)); }
  _indexFile(role) { return path.join(this._roleDir(role), 'index.json'); }
  _deliveriesFile(role) { return path.join(this._roleDir(role), 'deliveries.json'); }
  _objectsDir(role) { return path.join(this._roleDir(role), 'objects'); }
  _objectDir(role, artifactId) { if (!ID_RE.test(String(artifactId))) throw new VisualError('NO_ACCESS', '作品不可用'); return path.join(this._objectsDir(role), artifactId); }
  _loadIndex(role) {
    const idx = readJson(this._indexFile(role), { version: 1, artifacts: {}, last: {} });
    if (!idx || typeof idx !== 'object' || !idx.artifacts || typeof idx.artifacts !== 'object' || !idx.last || typeof idx.last !== 'object') throw new VisualError('STORE_CORRUPT', '可视化索引结构异常', '请检查 data/media/visuals；不要手工编辑索引。');
    return idx;
  }
  _saveIndex(role, idx) { atomicWrite(this._indexFile(role), JSON.stringify(idx, null, 2)); }
  markActive(role, artifactId) { this._active.add(this.sanitizeRole(role) + ':' + artifactId); }
  unmarkActive(role, artifactId) { this._active.delete(this.sanitizeRole(role) + ':' + artifactId); }
  _isActive(role, artifactId) { return this._active.has(this.sanitizeRole(role) + ':' + artifactId); }

  _checkConversation(conversation) {
    const s = String(conversation || '').trim();
    if (!s || s.length > 160) throw new VisualError('NO_ACCESS', '作品不可用', '只能在当前会话查看或使用自己的作品。');
    return s;
  }

  _ttls() {
    const v = (this.getConfig && this.getConfig().qqVisuals) || {};
    const editHours = Number.isFinite(Number(v.editTtlHours)) ? Math.max(1, Number(v.editTtlHours)) : 24;
    const artDays = Number.isFinite(Number(v.artifactTtlDays)) ? Math.max(1, Number(v.artifactTtlDays)) : 7;
    return { editTtlMs: editHours * 3600 * 1000, artifactTtlMs: artDays * 24 * 3600 * 1000 };
  }

  /** 当前会话最近一份仍可修改的作品；无效/过期返回 ok:false 原因。 */
  findEditableBase({ role, conversation, artifactId = '', now = this.now() }) {
    const r = this.sanitizeRole(role);
    const c = this._checkConversation(conversation);
    const idx = this._loadIndex(r);
    const last = idx.last[c];
    if (!last) return { ok: false, reason: artifactId ? 'NOT_EDITABLE' : 'NO_LAST_VISUAL' };
    const rec = idx.artifacts[last.artifactId];
    if (!rec || rec.role !== r || rec.conversation !== c || rec.scope !== 'conversation') return { ok: false, reason: 'NO_LAST_VISUAL' };
    if (artifactId && last.artifactId !== artifactId) return { ok: false, reason: 'NO_ACCESS' };
    const rev = (rec.revisions || []).find((x) => x.revision === last.revision);
    if (!rev) return { ok: false, reason: 'NO_LAST_VISUAL' };
    if (rev.expiresAt <= now || rev.editableUntil <= now || last.editableUntil <= now) return { ok: false, reason: 'EXPIRED' };
    return { ok: true, record: rec, revision: rev, index: idx };
  }

  findDuplicate({ role, conversation, specHash, presentationHash, now = this.now() }) {
    const r = this.sanitizeRole(role);
    const c = this._checkConversation(conversation);
    const idx = this._loadIndex(r);
    for (const rec of Object.values(idx.artifacts)) {
      if (!rec || rec.role !== r || rec.conversation !== c || rec.scope !== 'conversation') continue;
      for (const rev of rec.revisions || []) {
        if (rev.specHash === specHash && rev.presentationHash === presentationHash && rev.expiresAt > now) return { record: rec, revision: rev };
      }
    }
    return null;
  }

  /** 保存新 revision（base=null 为新作品）。调用方负责在 keyed mutex 内先解析 base 并完成渲染。 */
  saveRevision({ role, conversation, base = null, spec, specHash, presentation, presentationHash, semanticHash, buffer, width, height, warnings = [], alt = '', editTtlMs, artifactTtlMs }) {
    const r = this.sanitizeRole(role);
    const c = this._checkConversation(conversation);
    const now = this.now();
    const ttl = this._ttls();
    const eTtl = editTtlMs !== undefined ? editTtlMs : ttl.editTtlMs;
    const aTtl = artifactTtlMs !== undefined ? artifactTtlMs : ttl.artifactTtlMs;
    const idx = this._loadIndex(r);
    let rec, artifactId, revNo;
    if (base) {
      artifactId = base.artifactId;
      rec = idx.artifacts[artifactId];
      if (!rec || rec.role !== r || rec.conversation !== c || rec.scope !== 'conversation') throw new VisualError('NO_ACCESS', '作品不可用');
      const last = idx.last[c];
      if (!last || last.artifactId !== artifactId || last.revision !== base.revision) throw new VisualError('NOT_EDITABLE', '这张图已不是当前会话最近可修改的版本', '重新查看上一张图，或作为新图生成。');
      const baseRev = rec.revisions.find((x) => x.revision === base.revision);
      if (!baseRev || baseRev.expiresAt <= now || baseRev.editableUntil <= now) throw new VisualError('EXPIRED', '这张图已超过可修改时限', '请重新生成一张图。');
      revNo = Math.max(0, ...rec.revisions.map((x) => x.revision)) + 1;
    } else {
      artifactId = String(this.idGenerator());
      if (!ID_RE.test(artifactId) || idx.artifacts[artifactId]) throw new VisualError('STORE_ERROR', '作品编号生成失败');
      revNo = 1;
      rec = null;
    }
    const file = 'r' + revNo + '.png';
    const dir = path.join(this._objectsDir(r), artifactId);
    const filePath = path.join(dir, file);
    const contentHash = sha256(buffer);
    const createdRev = {
      revision: revNo, spec: clone(spec), specHash, presentation: clone(presentation), presentationHash, semanticHash,
      contentHash, width, height, bytes: buffer.length, file, createdAt: now, expiresAt: now + aTtl, editableUntil: now + eTtl,
      warnings: [...new Set(warnings)].slice(0, 12), alt: String(alt || '').slice(0, 200), kind: spec.kind, title: spec.title,
    };
    this.markActive(r, artifactId);
    let wrote = false;
    try {
      fs.mkdirSync(dir, { recursive: true });
      atomicWrite(filePath, buffer);
      wrote = true;
      if (!rec) {
        rec = { artifactId, role: r, conversation: c, scope: 'conversation', createdAt: now, updatedAt: now, currentRevision: revNo, revisions: [] };
        idx.artifacts[artifactId] = rec;
      }
      rec.revisions.push(createdRev);
      rec.currentRevision = revNo;
      rec.updatedAt = now;
      idx.last[c] = { artifactId, revision: revNo, editableUntil: now + eTtl, updatedAt: now };
      this._saveIndex(r, idx);
    } catch (err) {
      if (wrote) { try { fs.rmSync(filePath, { force: true }); } catch {} try { if (!base) fs.rmSync(dir, { recursive: true, force: true }); } catch {} }
      throw err;
    } finally {
      this.unmarkActive(r, artifactId);
    }
    return { record: rec, revision: createdRev };
  }

  /** 只读查看当前会话最近可修改的脱敏 spec。 */
  getLast({ role, conversation }) {
    const found = this.findEditableBase({ role, conversation });
    if (!found.ok) return { ok: true, has: false };
    const rev = found.revision;
    return {
      ok: true, has: true, artifactId: found.record.artifactId, revision: rev.revision, kind: rev.kind, title: rev.title,
      spec: clone(rev.spec), presentation: clone(rev.presentation), width: rev.width, height: rev.height,
      expiresAt: rev.expiresAt, editableUntil: rev.editableUntil, warnings: [...rev.warnings],
    };
  }

  clearLast({ role, conversation }) {
    const r = this.sanitizeRole(role);
    const c = this._checkConversation(conversation);
    const idx = this._loadIndex(r);
    if (!idx.last[c]) return { ok: true, cleared: false };
    delete idx.last[c];
    this._saveIndex(r, idx);
    return { ok: true, cleared: true };
  }

  /** 发送前校验：真实角色/会话/有效期/文件哈希/路径；任何不给访问的情况统一 NO_ACCESS。 */
  resolveForSend({ role, conversation, artifactId, revision }) {
    const r = this.sanitizeRole(role);
    const c = this._checkConversation(conversation);
    const now = this.now();
    if (typeof artifactId !== 'string' || !ID_RE.test(artifactId)) throw new VisualError('NO_ACCESS', '作品不可用', '只能发送当前会话里自己的作品编号。');
    const idx = this._loadIndex(r);
    const rec = idx.artifacts[artifactId];
    if (!rec || rec.role !== r || rec.conversation !== c || rec.scope !== 'conversation' || rec.conversation !== c) throw new VisualError('NO_ACCESS', '作品不可用', '只能发送当前会话里自己的作品编号。');
    let revNum;
    if (revision === undefined || revision === null) revNum = rec.currentRevision;
    else { revNum = Number(revision); if (!Number.isInteger(revNum) || revNum < 1) throw new VisualError('NO_ACCESS', '作品不可用'); }
    const rev = (rec.revisions || []).find((x) => x.revision === revNum);
    if (!rev) throw new VisualError('NO_ACCESS', '作品不可用');
    if (!(rev.expiresAt > now)) throw new VisualError('EXPIRED', '这张作品已过期', '请让角色重新生成一张图。');
    if (rev.file !== 'r' + rev.revision + '.png' || !FILE_RE.test(rev.file)) throw new VisualError('INTEGRITY_ERROR', '作品索引文件异常');
    const dir = path.resolve(this._objectsDir(r), artifactId);
    const filePath = path.resolve(dir, rev.file);
    if (!filePath.startsWith(dir + path.sep)) throw new VisualError('NO_ACCESS', '作品不可用');
    let buffer;
    try { buffer = fs.readFileSync(filePath); } catch { throw new VisualError('NO_ACCESS', '作品不可用'); }
    const v = (this.getConfig && this.getConfig().qqVisuals) || {};
    const maxBytes = Number(v.maxOutputBytes) > 0 ? Number(v.maxOutputBytes) : 3 * 1024 * 1024;
    if (buffer.length !== rev.bytes || buffer.length > maxBytes || sha256(buffer) !== rev.contentHash) throw new VisualError('INTEGRITY_ERROR', '作品文件完整性校验失败', '请让角色重新生成这张图。');
    return { record: rec, revision: rev, buffer, filePath };
  }

  /** 清理过期 revision、失效 last 指针与孤儿对象目录；处理中的作品跳过。 */
  prune({ now = this.now(), orphanGraceMs = 3600 * 1000 } = {}) {
    const report = { roles: 0, artifactsRemoved: 0, revisionsRemoved: 0, orphansRemoved: 0, lastRemoved: 0, skippedActive: 0 };
    let roleNames = [];
    try { roleNames = fs.readdirSync(this.root, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name); } catch { return report; }
    for (const roleDirName of roleNames) {
      const role = this.sanitizeRole(roleDirName);
      if (!fs.existsSync(this._indexFile(role))) continue;
      report.roles += 1;
      let idx;
      try { idx = this._loadIndex(role); } catch { continue; }
      let dirty = false;
      for (const [id, rec] of Object.entries(idx.artifacts)) {
        if (this._isActive(role, id)) { report.skippedActive += 1; continue; }
        const kept = [];
        for (const rev of rec.revisions || []) {
          if (rev.expiresAt > now) kept.push(rev);
          else {
            try { fs.rmSync(path.join(this._objectsDir(role), id, rev.file), { force: true }); } catch {}
            report.revisionsRemoved += 1; dirty = true;
          }
        }
        if (!kept.length) {
          try { fs.rmSync(path.join(this._objectsDir(role), id), { recursive: true, force: true }); } catch {}
          delete idx.artifacts[id]; report.artifactsRemoved += 1; dirty = true;
        } else if (kept.length !== (rec.revisions || []).length) {
          rec.revisions = kept;
          if (!kept.some((r) => r.revision === rec.currentRevision)) { rec.currentRevision = kept[kept.length - 1].revision; rec.updatedAt = now; }
        }
      }
      for (const [conv, ptr] of Object.entries(idx.last || {})) {
        const rec = idx.artifacts[ptr.artifactId];
        const rev = rec && rec.conversation === conv && (rec.revisions || []).find((r) => r.revision === ptr.revision);
        if (!rec || !rev || rev.expiresAt <= now || rev.editableUntil <= now || ptr.editableUntil <= now) { delete idx.last[conv]; report.lastRemoved += 1; dirty = true; }
      }
      if (dirty) this._saveIndex(role, idx);
      // 孤儿对象目录
      const objDir = this._objectsDir(role);
      let dirs = [];
      try { dirs = fs.readdirSync(objDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name); } catch {}
      for (const name of dirs) {
        if (idx.artifacts[name]) continue;
        if (this._isActive(role, name)) { report.skippedActive += 1; continue; }
        const full = path.join(objDir, name);
        try { const st = fs.statSync(full); if (now - st.mtimeMs >= orphanGraceMs) { fs.rmSync(full, { recursive: true, force: true }); report.orphansRemoved += 1; } } catch {}
      }
    }
    return report;
  }

  // ---------- 投递幂等台账 ----------
  async withDeliveryLock(fn) {
    const prev = this._deliveryChain;
    let release;
    this._deliveryChain = new Promise((res) => { release = res; });
    await prev;
    try { return await fn(); } finally { release(); }
  }
  _loadDeliveries(role) {
    const d = readJson(this._deliveriesFile(role), { version: 1, records: {} });
    if (!d || typeof d !== 'object' || !d.records || typeof d.records !== 'object') throw new VisualError('STORE_CORRUPT', '投递台账损坏');
    return d;
  }
  _saveDeliveries(role, data) { atomicWrite(this._deliveriesFile(role), JSON.stringify(data, null, 2)); }
  parseDeliveryKey(key) { const m = /^dlv_([a-z0-9]{16,64})$/.exec(String(key || '')); return m ? m[1] : ''; }
  static makeDeliveryKey({ role, conversation, requestId, artifactId, revision, page = 1, contentHash }) {
    const h = crypto.createHash('sha256').update(JSON.stringify([String(role), String(conversation), String(requestId), String(artifactId), Number(revision), Number(page) || 1, String(contentHash)])).digest('hex').slice(0, 48);
    return 'dlv_' + h;
  }
  readDelivery(role, key) {
    const r = this.sanitizeRole(role);
    const id = this.parseDeliveryKey(key);
    if (!id) return null;
    const d = this._loadDeliveries(r);
    return d.records[id] ? clone(d.records[id]) : null;
  }
  writeDelivery(role, key, rec) {
    const r = this.sanitizeRole(role);
    const id = this.parseDeliveryKey(key);
    if (!id) throw new VisualError('STORE_ERROR', '投递台账键无效');
    const d = this._loadDeliveries(r);
    d.records[id] = clone(rec);
    this._saveDeliveries(r, d);
    return clone(rec);
  }
}

export function deliveryKeyOf(args) { return VisualArtifactStore.makeDeliveryKey(args); }
