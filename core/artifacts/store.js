import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

// M1 产物库：只接受受管目录中的真实文件与版本清单，不向模型暴露任意文件系统路径。
export class ArtifactError extends Error {
  constructor(message, code = 'artifact_error', details = {}) {
    super(message);
    this.name = 'ArtifactError';
    this.code = code;
    this.details = details;
  }
}

const ARTIFACT_ID_RE = /^art_[a-f0-9]{16}$/;
const DELIVERY_ID_RE = /^dl_[a-f0-9]{16}$/;
const MIME_XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

function isObj(v) { return Boolean(v) && typeof v === 'object' && !Array.isArray(v); }
function cloneJson(v) { return v === undefined ? null : JSON.parse(JSON.stringify(v)); }
function cleanLabel(v, max = 120) {
  if (v === undefined || v === null) return null;
  return String(v).replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, max) || null;
}

export function validateArtifactFilename(raw, { extension = '.xlsx' } = {}) {
  if (typeof raw !== 'string') throw new ArtifactError('filename 必须是字符串', 'invalid_filename');
  const name = raw;
  if (!name || name.length > 120) throw new ArtifactError('filename 长度必须为 1–120', 'invalid_filename');
  if (name !== name.trim() || name.endsWith('.')) throw new ArtifactError('filename 不能以空白或点结尾', 'invalid_filename');
  if (name === '.' || name === '..' || name.includes('..')) throw new ArtifactError('filename 不能包含 ..', 'invalid_filename');
  if (/[<>:"/\\|?*\x00-\x1f\x7f]/.test(name) || /[\u202a-\u202e\u2066-\u2069]/.test(name)) throw new ArtifactError('filename 包含不允许的路径或控制字符', 'invalid_filename');
  if (path.basename(name) !== name) throw new ArtifactError('filename 只能是文件名，不能带目录', 'invalid_filename');
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(name)) throw new ArtifactError('filename 不能使用 Windows 保留设备名', 'invalid_filename');
  if (extension && !name.toLowerCase().endsWith(String(extension).toLowerCase())) throw new ArtifactError('filename 扩展名必须为 ' + extension, 'invalid_filename');
  return name;
}

export function publicArtifact(r) {
  if (!r || typeof r !== 'object') return null;
  return {
    artifact_id: r.artifact_id,
    version: r.version,
    filename: r.filename,
    title: r.title,
    mime_type: r.mime_type,
    bytes: r.bytes,
    sha256: r.sha256,
    created_at: r.created_at,
    template: r.template,
    template_version: r.template_version,
    library: r.library || null,
    verification: r.verification || null,
    warnings: Array.isArray(r.warnings) ? [...r.warnings] : [],
    source_summary: r.source_summary || '',
    work_item_id: r.work_item_id ?? null,
    run_id: r.run_id ?? null,
    parent_version: r.parent_version ?? null,
  };
}

export function publicDelivery(d) {
  if (!d || typeof d !== 'object') return null;
  return {
    delivery_id: d.delivery_id,
    artifact_id: d.artifact_id,
    version: d.version,
    target: d.target,
    principal: d.principal,
    status: d.status,
    error_code: d.error_code ?? null,
    error_summary: d.error_summary ?? null,
    receipt: d.receipt ? cloneJson(d.receipt) : null,
    created_at: d.created_at,
    updated_at: d.updated_at,
    resolved_at: d.resolved_at ?? null,
    resolution: d.resolution ?? null,
  };
}

export class ArtifactStore {
  constructor({ root, getConfig = () => ({}), now = () => Date.now(), idGenerator = () => crypto.randomBytes(8).toString('hex'), logger = null } = {}) {
    if (!root) throw new ArtifactError('ArtifactStore 需要受管产物根目录', 'artifact_root_missing');
    this.root = path.resolve(String(root));
    this.objectsDir = path.join(this.root, 'objects');
    this.deliveriesFile = path.join(this.root, 'deliveries.json');
    this.getConfig = getConfig;
    this.now = now;
    this.idGenerator = idGenerator;
    this.logger = logger;
    this._lock = Promise.resolve();
    fs.mkdirSync(this.objectsDir, { recursive: true });
    try { this._recoverInterrupted(); } catch (err) { this.logger?.warn?.('artifacts', 'delivery.recover_failed', { code: err?.code || 'error' }); }
  }

  _iso() { return new Date(this.now()).toISOString(); }
  _maxBytes() {
    const raw = Number(this.getConfig?.()?.artifacts?.maxBytes);
    return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 10 * 1024 * 1024;
  }
  _locked(fn) {
    const next = this._lock.then(() => fn());
    this._lock = next.catch(() => {});
    return next;
  }
  _atomicWrite(file, data) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.tmp-' + process.pid + '-' + crypto.randomBytes(4).toString('hex');
    try {
      fs.writeFileSync(tmp, data, { flag: 'wx' });
      fs.renameSync(tmp, file);
    } catch (err) {
      try { fs.unlinkSync(tmp); } catch {}
      throw err;
    }
  }
  _writeJson(file, obj) { this._atomicWrite(file, JSON.stringify(obj, null, 2)); }
  _readManifest(id) {
    if (!ARTIFACT_ID_RE.test(String(id || ''))) throw new ArtifactError('产物编号格式无效', 'invalid_artifact_id');
    const file = path.join(this.objectsDir, id, 'manifest.json');
    if (!fs.existsSync(file)) throw new ArtifactError('产物不存在或已被移除', 'artifact_not_found');
    let m;
    try { m = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { throw new ArtifactError('产物清单损坏，拒绝继续读取', 'artifact_store_corrupt'); }
    if (!m || m.artifact_id !== id || !Array.isArray(m.versions) || !m.versions.length || !Number.isInteger(m.current_version)) throw new ArtifactError('产物清单内容不完整', 'artifact_store_corrupt');
    return m;
  }
  _recordOf(m, version) {
    let v = version;
    if (v === undefined || v === null || v === '') v = m.current_version;
    v = Number(v);
    if (!Number.isInteger(v) || v < 1) throw new ArtifactError('产物版本号格式无效', 'invalid_artifact_version');
    const rec = m.versions.find((x) => Number(x.version) === v);
    if (!rec) throw new ArtifactError('未找到该产物版本', 'artifact_version_not_found');
    return rec;
  }
  _bytesOf(rec) {
    const m = rec.artifact_id;
    if (!ARTIFACT_ID_RE.test(String(m || ''))) throw new ArtifactError('产物编号格式无效', 'invalid_artifact_id');
    const target = path.resolve(this.root, 'objects', m, 'v' + rec.version, rec.filename);
    const rootWithSep = this.root.endsWith(path.sep) ? this.root : this.root + path.sep;
    if (!target.startsWith(rootWithSep)) throw new ArtifactError('产物路径越界', 'artifact_store_corrupt');
    let bytes;
    try { bytes = fs.readFileSync(target); } catch { throw new ArtifactError('产物文件缺失或不可读', 'artifact_file_missing'); }
    if (bytes.length !== rec.bytes) throw new ArtifactError('产物字节数与清单不符，拒绝使用', 'artifact_integrity_error');
    const hash = crypto.createHash('sha256').update(bytes).digest('hex');
    if (hash !== rec.sha256) throw new ArtifactError('产物校验和不符，拒绝使用', 'artifact_integrity_error');
    return bytes;
  }
  _loadDeliveries() {
    if (!fs.existsSync(this.deliveriesFile)) return { version: 1, deliveries: [] };
    try {
      const d = JSON.parse(fs.readFileSync(this.deliveriesFile, 'utf8'));
      if (!d || !Array.isArray(d.deliveries)) throw new Error('bad shape');
      return { version: 1, deliveries: d.deliveries };
    } catch { throw new ArtifactError('投递记录损坏，拒绝继续修改', 'artifact_deliveries_corrupt'); }
  }
  _saveDeliveries(state) { this._writeJson(this.deliveriesFile, { version: 1, deliveries: state.deliveries }); }
  _recoverInterrupted() {
    if (!fs.existsSync(this.deliveriesFile)) return;
    const state = this._loadDeliveries();
    let changed = false;
    const iso = this._iso();
    for (const d of state.deliveries) {
      if (d.status === 'sending') {
        d.status = 'pending';
        d.error_code = 'delivery_interrupted';
        d.error_summary = '上次发送过程中断，结果未知；需先人工核对，不会自动重发';
        d.updated_at = iso;
        changed = true;
      }
    }
    if (changed) this._saveDeliveries(state);
  }

  async create(input = {}) {
    return await this._locked(() => this._createLocked(input));
  }
  _createLocked(input) {
    if (!isObj(input)) throw new ArtifactError('产物元数据无效', 'invalid_artifact');
    const template = cleanLabel(input.template, 80);
    const templateVersion = Number(input.template_version ?? input.templateVersion);
    if (!template || !Number.isInteger(templateVersion) || templateVersion < 1) throw new ArtifactError('产物模板及版本无效', 'invalid_artifact_template');
    const title = cleanLabel(input.title, 200) || filenameDisplay(input.filename);
    const filename = validateArtifactFilename(input.filename, { extension: input.extension || '.xlsx' });
    if (!Buffer.isBuffer(input.bytes)) throw new ArtifactError('bytes 必须是 Buffer', 'invalid_artifact_bytes');
    const bytes = input.bytes;
    const max = this._maxBytes();
    if (!bytes.length) throw new ArtifactError('产物不能为空', 'artifact_empty');
    if (bytes.length > max) throw new ArtifactError('产物超过受管大小上限 ' + max + ' 字节', 'artifact_too_large');
    const requestedParent = input.basedOnArtifactId ?? input.based_on_artifact_id ?? '';
    let manifest = null;
    let id = '';
    let version = 1;
    let parentVersion = null;
    if (requestedParent) {
      manifest = this._readManifest(String(requestedParent));
      if (manifest.template !== template || Number(manifest.template_version) !== templateVersion) throw new ArtifactError('新版本必须沿用父产物的模板及版本', 'artifact_template_mismatch');
      this._bytesOf(this._recordOf(manifest, manifest.current_version));
      id = manifest.artifact_id;
      parentVersion = manifest.current_version;
      version = parentVersion + 1;
      if (fs.existsSync(path.join(this.objectsDir, id, 'v' + version))) throw new ArtifactError('目标版本目录已存在，拒绝覆盖', 'artifact_version_exists');
    } else {
      for (let i = 0; i < 8; i += 1) {
        const candidate = 'art_' + String(this.idGenerator()).toLowerCase();
        if (!ARTIFACT_ID_RE.test(candidate)) throw new ArtifactError('产物编号生成器返回值无效', 'artifact_id_generator_invalid');
        if (!fs.existsSync(path.join(this.objectsDir, candidate))) { id = candidate; break; }
      }
      if (!id) throw new ArtifactError('无法分配唯一产物编号', 'artifact_id_exhausted');
    }
    const iso = this._iso();
    const vdir = path.join(this.objectsDir, id, 'v' + version);
    fs.mkdirSync(vdir, { recursive: true });
    const target = path.join(vdir, filename);
    if (fs.existsSync(target)) throw new ArtifactError('目标文件已存在，拒绝覆盖', 'artifact_version_exists');
    const record = {
      artifact_id: id,
      version,
      filename,
      title,
      mime_type: String(input.mime_type || MIME_XLSX),
      bytes: bytes.length,
      sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
      created_at: iso,
      template,
      template_version: templateVersion,
      library: isObj(input.library) ? cloneJson(input.library) : null,
      verification: isObj(input.verification) ? cloneJson(input.verification) : null,
      warnings: Array.isArray(input.warnings) ? input.warnings.map((x) => String(x).slice(0, 300)).slice(0, 20) : [],
      source_summary: String(input.source_summary ?? '').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '').slice(0, 2000),
      work_item_id: cleanLabel(input.work_item_id ?? input.workItemId, 120),
      run_id: cleanLabel(input.run_id ?? input.runId, 120),
      parent_version: parentVersion,
    };
    try {
      fs.writeFileSync(target, bytes, { flag: 'wx' });
      if (!manifest) manifest = { version: 1, artifact_id: id, created_at: iso, updated_at: iso, template, template_version: templateVersion, title, current_version: 0, versions: [] };
      if (version !== manifest.current_version + 1 || manifest.versions.some((x) => Number(x.version) === version)) throw new ArtifactError('产物版本状态变化，拒绝并发覆盖', 'artifact_version_conflict');
      manifest.versions.push(record);
      manifest.current_version = version;
      manifest.updated_at = iso;
      manifest.title = title;
      this._writeJson(path.join(this.objectsDir, id, 'manifest.json'), manifest);
    } catch (err) {
      if (!manifest || !manifest.versions.some((x) => x.artifact_id === id && x.version === version)) {
        try { if (fs.existsSync(target)) fs.unlinkSync(target); } catch {}
      }
      throw err;
    }
    return publicArtifact(record);
  }

  async list() {
    return await this._locked(() => {
      const state = this._loadDeliveries();
      const dirs = fs.readdirSync(this.objectsDir, { withFileTypes: true }).filter((d) => d.isDirectory() && ARTIFACT_ID_RE.test(d.name)).map((d) => d.name).sort();
      const rows = [];
      for (const id of dirs) {
        let m;
        try { m = this._readManifest(id); } catch { continue; }
        const versions = m.versions.map((r) => publicArtifact(r));
        const latest = versions.find((v) => v.version === m.current_version) || versions[versions.length - 1];
        rows.push({ ...latest, versions, deliveries: state.deliveries.filter((d) => d.artifact_id === id).map(publicDelivery) });
      }
      rows.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
      return rows;
    });
  }

  async get(id) {
    return await this._locked(() => {
      const m = this._readManifest(id);
      const versions = m.versions.map((r) => publicArtifact(r));
      const latest = versions.find((v) => v.version === m.current_version) || versions[versions.length - 1];
      const deliveries = this._loadDeliveries().deliveries.filter((d) => d.artifact_id === id).map(publicDelivery);
      return { artifact: latest, versions, deliveries };
    });
  }

  async readForDownload(id, version) {
    return await this._locked(() => {
      const m = this._readManifest(id);
      const rec = this._recordOf(m, version);
      const bytes = this._bytesOf(rec);
      return { artifact: publicArtifact(rec), bytes, filename: rec.filename, mime_type: rec.mime_type, sha256: rec.sha256 };
    });
  }

  async beginDelivery(input = {}) {
    return await this._locked(() => {
      const id = String(input.artifact_id || input.artifactId || '');
      const version = Number(input.version);
      if (!Number.isInteger(version) || version < 1) throw new ArtifactError('投递版本号格式无效', 'invalid_artifact_version');
      const m = this._readManifest(id);
      const rec = this._recordOf(m, version);
      this._bytesOf(rec); // 发出前再次验证受管文件的完整性。
      const state = this._loadDeliveries();
      const existing = state.deliveries.find((d) => d.artifact_id === id && Number(d.version) === version && (d.status === 'sending' || d.status === 'pending'));
      if (existing) throw new ArtifactError('该版本有一笔待确认的投递，必须先核对结果，不能自动重发', 'delivery_in_progress', { existingDeliveryId: existing.delivery_id, status: existing.status });
      let deliveryId = 'dl_' + crypto.randomBytes(8).toString('hex');
      for (let i = 0; i < 4 && state.deliveries.some((d) => d.delivery_id === deliveryId); i += 1) deliveryId = 'dl_' + crypto.randomBytes(8).toString('hex');
      const iso = this._iso();
      const principal = ['owner', 'autonomy', 'scheduled'].includes(input.principal) ? input.principal : 'owner';
      const d = {
        delivery_id: deliveryId,
        artifact_id: id,
        version,
        target: String(input.target || '').slice(0, 100) || 'owner',
        principal,
        status: 'sending',
        error_code: null,
        error_summary: null,
        receipt: null,
        created_at: iso,
        updated_at: iso,
        resolved_at: null,
        resolution: null,
      };
      state.deliveries.push(d);
      this._saveDeliveries(state);
      return publicDelivery(d);
    });
  }

  async completeDelivery(deliveryId, receipt = {}) {
    return await this._locked(() => {
      const state = this._loadDeliveries();
      const d = this._delivery(state, deliveryId);
      if (d.status === 'confirmed') return publicDelivery(d);
      if (d.status !== 'sending') throw new ArtifactError('投递状态不是发送中，不能标记成功', 'delivery_not_sending');
      const safeReceipt = {};
      if (isObj(receipt)) {
        if (receipt.file_id) safeReceipt.file_id = String(receipt.file_id).slice(0, 300);
        if (receipt.fileId) safeReceipt.file_id = String(receipt.fileId).slice(0, 300);
        if (receipt.message_id) safeReceipt.message_id = String(receipt.message_id).slice(0, 200);
        if (receipt.messageId) safeReceipt.message_id = String(receipt.messageId).slice(0, 200);
      }
      d.status = 'confirmed';
      d.receipt = safeReceipt;
      d.error_code = null;
      d.error_summary = null;
      d.updated_at = this._iso();
      this._saveDeliveries(state);
      return publicDelivery(d);
    });
  }

  async failDelivery(deliveryId, { uncertain = false, errorCode = 'delivery_failed', errorSummary = '' } = {}) {
    return await this._locked(() => {
      const state = this._loadDeliveries();
      const d = this._delivery(state, deliveryId);
      if (d.status === 'failed' || d.status === 'pending') return publicDelivery(d);
      if (d.status !== 'sending') throw new ArtifactError('投递状态不是发送中，不能标记失败', 'delivery_not_sending');
      d.status = uncertain ? 'pending' : 'failed';
      d.error_code = String(errorCode || (uncertain ? 'delivery_unknown' : 'delivery_failed')).slice(0, 80);
      d.error_summary = String(errorSummary || (uncertain ? '发送结果未知，不自动重发，请人工确认收件情况' : '后端明确未发送成功')).slice(0, 300);
      d.updated_at = this._iso();
      d.resolved_at = null;
      d.resolution = null;
      this._saveDeliveries(state);
      return publicDelivery(d);
    });
  }

  async resolveDelivery(deliveryId, decision) {
    return await this._locked(() => {
      if (decision !== 'failed' && decision !== 'confirmed') throw new ArtifactError('decision 只能是 failed 或 confirmed', 'invalid_delivery_resolution');
      const state = this._loadDeliveries();
      const d = this._delivery(state, deliveryId);
      if (d.status !== 'pending') throw new ArtifactError('只能核对待确认（pending）的投递', 'delivery_not_pending');
      const iso = this._iso();
      d.resolved_at = iso;
      d.updated_at = iso;
      if (decision === 'confirmed') {
        d.status = 'confirmed';
        d.resolution = 'owner_confirmed';
        d.error_code = null;
        d.error_summary = null;
      } else {
        d.status = 'failed';
        d.resolution = 'owner_rejected';
        d.error_code = 'owner_rejected';
        d.error_summary = '主人核对后标记未收到，开放重新尝试';
      }
      this._saveDeliveries(state);
      return publicDelivery(d);
    });
  }

  _delivery(state, id) {
    if (!DELIVERY_ID_RE.test(String(id || ''))) throw new ArtifactError('投递编号格式无效', 'invalid_delivery_id');
    const d = state.deliveries.find((x) => x.delivery_id === id);
    if (!d) throw new ArtifactError('未找到投递记录', 'delivery_not_found');
    return d;
  }
}

function filenameDisplay(filename) {
  const s = String(filename || 'artifact');
  return s.replace(/\.xlsx$/i, '') || 'artifact';
}
