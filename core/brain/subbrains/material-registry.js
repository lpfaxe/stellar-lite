import fs from 'node:fs';
import path from 'node:path';
import { sniffWalletPlatformFromBytes } from '../../work/finance/tabular-reader.js';
import {
  hasPathTraversalToken,
  isFinancialMaterial,
  makeOpaqueId,
  normalizeExt,
  safeFilenameDisplay,
  sha256Buf,
} from './shared.js';

export const DOC_EXTS = new Set(['.pdf', '.docx', '.txt', '.md', '.rtf', '.html', '.htm', '.pptx', '.odt']);
export const TABLE_EXTS = new Set(['.csv', '.tsv', '.xlsx', '.ods']);
export const ALL_MATERIAL_EXTS = new Set([...DOC_EXTS, ...TABLE_EXTS]);

const DEFAULT_TTL_MS = 30 * 60_000;
const DEFAULT_MAX_ENTRIES = 200;
const DEFAULT_MAX_BYTES = 32 * 1024 * 1024;
const FULL_BIND_HASH_LIMIT = 8 * 1024 * 1024;

const EXPLICIT_FILE_RE = /([^\s"'`<>|?*()（）【】\[\]，,。！？!?；;：:]+?\.(?:pdf|docx|txt|md|rtf|html?|pptx|odt|csv|tsv|xlsx|ods))(?=$|[\s"'`<>|?*()（）【】\[\]，,。！？!?；;：:])/gi;

function isInsideRealDir(targetReal, rootReal) {
  const t = path.resolve(targetReal);
  const r = path.resolve(rootReal);
  const cmpT = process.platform === 'win32' ? t.toLowerCase() : t;
  const cmpR = process.platform === 'win32' ? r.toLowerCase() : r;
  return cmpT === cmpR || cmpT.startsWith(cmpR + path.sep);
}

function computePartialHash(fd, size) {
  const edge = Math.min(65536, size);
  const head = Buffer.alloc(edge);
  fs.readSync(fd, head, 0, edge, 0);
  const tail = Buffer.alloc(edge);
  fs.readSync(fd, tail, 0, edge, Math.max(0, size - edge));
  return sha256Buf(Buffer.concat([head, tail, Buffer.from(String(size))]));
}

export function extKindOf(ext) {
  if (DOC_EXTS.has(ext)) return 'doc';
  if (TABLE_EXTS.has(ext)) return 'table';
  return '';
}

export function createMaterialRegistry({
  paths,
  ttlMs = DEFAULT_TTL_MS,
  maxEntries = DEFAULT_MAX_ENTRIES,
  now = () => Date.now(),
} = {}) {
  const records = new Map();
  const byMessage = new Map();

  function purge() {
    const t = now();
    for (const [ref, rec] of records) {
      if (!rec || rec.expiresAt <= t) records.delete(ref);
    }
    for (const [mk, rec] of byMessage) {
      if (!rec || rec.expiresAt <= t) byMessage.delete(mk);
    }
  }

  function cap() {
    while (records.size > maxEntries) {
      records.delete(records.keys().next().value);
    }
  }

  function verifyCabinetPath(rawName) {
    if (!paths?.filesDir) return { ok: false, code: 'cabinet_unavailable' };
    const s = String(rawName || '').trim();
    if (!s || s.includes('\0') || s.includes('/') || s.includes('\\') || s.includes('..')) {
      return { ok: false, code: 'path_traversal_denied' };
    }
    const base = path.basename(s);
    if (base !== s || base === 'index.jsonl' || base.startsWith('.')) {
      return { ok: false, code: 'path_traversal_denied' };
    }
    const joined = path.join(paths.filesDir, base);
    let rootReal;
    try {
      rootReal = fs.realpathSync(paths.filesDir);
    } catch {
      return { ok: false, code: 'cabinet_unavailable' };
    }
    let lst;
    try {
      lst = fs.lstatSync(joined);
    } catch (err) {
      if (err?.code === 'ENOENT') return { ok: false, code: 'not_found' };
      return { ok: false, code: 'path_access_denied' };
    }
    let targetReal;
    try {
      targetReal = fs.realpathSync(joined);
    } catch {
      return { ok: false, code: 'path_traversal_denied' };
    }
    if (!isInsideRealDir(targetReal, rootReal)) {
      return { ok: false, code: 'path_traversal_denied' };
    }
    if (lst.isSymbolicLink()) {
      const targetStat = fs.statSync(targetReal);
      if (!targetStat.isFile()) return { ok: false, code: 'not_a_file' };
    } else if (!lst.isFile()) {
      return { ok: false, code: 'not_a_file' };
    }
    return { ok: true, name: base, targetReal, rootReal };
  }

  function snapshotCabinetFile(targetReal) {
    const st = fs.statSync(targetReal);
    let bindSha256 = null;
    let bindPartialSha256 = null;
    let sampleHead = null;
    const fd = fs.openSync(targetReal, 'r');
    try {
      const headLen = Math.min(16384, st.size);
      sampleHead = Buffer.alloc(headLen);
      if (headLen > 0) fs.readSync(fd, sampleHead, 0, headLen, 0);
      if (st.size <= FULL_BIND_HASH_LIMIT) {
        const full = Buffer.alloc(st.size);
        if (st.size > 0) fs.readSync(fd, full, 0, st.size, 0);
        bindSha256 = sha256Buf(full);
      } else {
        bindPartialSha256 = computePartialHash(fd, st.size);
      }
    } finally {
      fs.closeSync(fd);
    }
    return {
      size: st.size,
      mtimeMs: st.mtimeMs,
      bindSha256,
      bindPartialSha256,
      sampleHead,
    };
  }

  function registerInboundFiles({ roleKey = '', sessionKey = '', ownerId = '', messageId = '', files = [], resolveBytes } = {}) {
    purge();
    const rk = String(roleKey || 'role:default');
    const sk = String(sessionKey || '');
    const oid = String(ownerId || '');
    const mid = String(messageId || '');
    if (!rk || !sk || !oid || !mid || typeof resolveBytes !== 'function') return [];
    const mk = `${rk}\0${sk}\0${oid}\0${mid}`;
    const existing = byMessage.get(mk);
    if (existing) return existing.public.map((x) => ({ ...x }));

    const t = now();
    const expiresAt = t + ttlMs;
    const pub = [];
    for (const f of Array.isArray(files) ? files : []) {
      if (!f || !f.name) continue;
      const safeName = safeFilenameDisplay(f.name);
      const ext = normalizeExt(safeName);
      if (!ALL_MATERIAL_EXTS.has(ext)) continue;
      const kind = extKindOf(ext);
      const blockedReason = isFinancialMaterial(safeName, null) ? 'financial_material_blocked' : '';
      let ref;
      do { ref = makeOpaqueId('mat:'); } while (records.has(ref));
      const rec = {
        ref,
        source: 'inbound',
        roleKey: rk,
        sessionKey: sk,
        ownerId: oid,
        messageId: mid,
        name: safeName,
        ext,
        kind,
        size: Math.max(0, Number(f.size) || 0),
        declaredHash: String(f.fileHash || '').trim(),
        contentSha256: null,
        blockedReason,
        fileMeta: { ...f },
        resolveBytes: (opts = {}) => resolveBytes(f, opts),
        createdAt: t,
        expiresAt,
      };
      records.set(ref, rec);
      if (!blockedReason) {
        pub.push({ ref, name: rec.name, size: rec.size, kind });
      }
      if (pub.length >= 6) break;
    }
    byMessage.set(mk, { public: pub, expiresAt });
    cap();
    return pub.map((x) => ({ ...x }));
  }

  function registerCabinetCandidate(fileName, { roleKey = '', sessionKey = '', ownerId = '' } = {}) {
    purge();
    const rk = String(roleKey || 'role:default');
    const sk = String(sessionKey || '');
    const oid = String(ownerId || '');
    if (!rk || !sk || !oid) return { ok: false, code: 'bad_scope' };

    const check = verifyCabinetPath(fileName);
    if (!check.ok) return check;
    const ext = normalizeExt(check.name);
    if (!ALL_MATERIAL_EXTS.has(ext)) return { ok: false, code: 'unsupported_ext' };

    let snap;
    try {
      snap = snapshotCabinetFile(check.targetReal);
    } catch {
      return { ok: false, code: 'read_failed' };
    }
    if (isFinancialMaterial(check.name, snap.sampleHead)) {
      return { ok: false, code: 'financial_material_blocked', name: check.name };
    }
    if (extKindOf(ext) === 'table' && snap.size <= FULL_BIND_HASH_LIMIT) {
      try {
        const rawBytes = fs.readFileSync(check.targetReal);
        if (sniffWalletPlatformFromBytes(rawBytes)) {
          return { ok: false, code: 'financial_material_blocked', name: check.name };
        }
      } catch {}
    }

    const t = now();
    const expiresAt = t + ttlMs;
    const existing = [...records.values()].find((r) => (
      r.source === 'cabinet' && r.roleKey === rk && r.sessionKey === sk && r.ownerId === oid
      && r.name === check.name
      && ((snap.bindSha256 && r.bindSha256 === snap.bindSha256)
        || (!snap.bindSha256 && r.bindSize === snap.size && r.bindMtimeMs === snap.mtimeMs && r.bindPartialSha256 === snap.bindPartialSha256))
    ));
    if (existing) {
      existing.expiresAt = expiresAt;
      return { ok: true, ref: existing.ref, name: existing.name, size: existing.size, kind: existing.kind };
    }

    let ref;
    do { ref = makeOpaqueId('cab:'); } while (records.has(ref));
    const rec = {
      ref,
      source: 'cabinet',
      roleKey: rk,
      sessionKey: sk,
      ownerId: oid,
      messageId: '',
      name: check.name,
      ext,
      kind: extKindOf(ext),
      size: snap.size,
      bindSize: snap.size,
      bindMtimeMs: snap.mtimeMs,
      bindSha256: snap.bindSha256,
      bindPartialSha256: snap.bindPartialSha256,
      contentSha256: snap.bindSha256,
      blockedReason: '',
      createdAt: t,
      expiresAt,
    };
    records.set(ref, rec);
    cap();
    return { ok: true, ref, name: rec.name, size: rec.size, kind: rec.kind };
  }

  function extractExplicitFileMentions(text) {
    const s = String(text || '');
    const mentions = [];
    const seen = new Set();
    let m;
    EXPLICIT_FILE_RE.lastIndex = 0;
    while ((m = EXPLICIT_FILE_RE.exec(s))) {
      const raw = String(m[1] || '').trim();
      if (!raw || seen.has(raw)) continue;
      seen.add(raw);
      mentions.push(raw);
    }
    return mentions;
  }

  function activeInboundForScope(roleKey, sessionKey, ownerId, kinds) {
    purge();
    const kindSet = new Set(kinds);
    return [...records.values()]
      .filter((r) => r.source === 'inbound' && r.roleKey === roleKey && r.sessionKey === sessionKey && r.ownerId === ownerId && kindSet.has(r.kind))
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  function areDistinctVersions(list) {
    if (list.length < 2) return false;
    const fingerprints = new Set();
    for (const r of list) {
      const fp = r.contentSha256 || r.bindSha256 || r.declaredHash || '';
      if (fp) fingerprints.add('h:' + fp);
      else fingerprints.add('m:' + r.messageId + ':' + r.size + ':' + r.ref);
    }
    return fingerprints.size > 1;
  }

  function resolveCandidatesForTurn({ roleKey = '', sessionKey = '', ownerId = '', messageId = '', text = '', kinds = ['doc'] } = {}) {
    purge();
    const rk = String(roleKey || 'role:default');
    const sk = String(sessionKey || '');
    const oid = String(ownerId || '');
    const mid = String(messageId || '');
    const body = String(text || '');
    const kindSet = new Set(kinds);

    // Explicitly catch traversal attempts regardless of file extension (e.g. ../config.json, C:\..., /etc/passwd)
    const rawMentions = extractExplicitFileMentions(body);
    if (hasPathTraversalToken(body) || rawMentions.some((m) => m.includes('..') || m.includes('/') || m.includes('\\'))) {
      return { ok: false, code: 'path_traversal_denied', error: '拒绝跨目录或绝对路径访问，请只引用已上传文件或文件柜中的文件名。' };
    }

    const inbound = activeInboundForScope(rk, sk, oid, kinds);
    const sameMsg = inbound.filter((r) => mid && r.messageId === mid);

    if (rawMentions.length > 0) {
      const resolved = [];
      const missing = [];
      const blocked = [];
      for (const name of rawMentions) {
        const clean = safeFilenameDisplay(name);
        const mentionedKind = extKindOf(normalizeExt(clean));
        if (mentionedKind && !kindSet.has(mentionedKind)) continue;
        const matchesInbound = inbound.filter((r) => r.name.toLowerCase() === clean.toLowerCase());
        const blockedInbound = matchesInbound.filter((r) => r.blockedReason);
        if (blockedInbound.length > 0 && matchesInbound.length === blockedInbound.length) {
          blocked.push(clean);
          continue;
        }
        const okInbound = matchesInbound.filter((r) => !r.blockedReason);

        let cabRes = null;
        if (paths?.filesDir) {
          const v = verifyCabinetPath(clean);
          if (v.code === 'path_traversal_denied') {
            return { ok: false, code: 'path_traversal_denied', error: `拒绝访问越界或非法文件：${clean}` };
          }
          if (v.ok) {
            const reg = registerCabinetCandidate(clean, { roleKey: rk, sessionKey: sk, ownerId: oid });
            if (reg.ok && kindSet.has(reg.kind)) cabRes = records.get(reg.ref);
            else if (reg.code === 'financial_material_blocked') blocked.push(clean);
          }
        }

        const pool = [...okInbound];
        if (cabRes) pool.push(cabRes);
        if (pool.length === 0) {
          if (!blocked.includes(clean)) missing.push(clean);
          continue;
        }
        if (areDistinctVersions(pool)) {
          return {
            ok: false,
            ambiguous: true,
            code: 'material_ambiguous',
            filename: clean,
            candidates: pool.map((r) => ({ ref: r.ref, name: r.name, size: r.size, source: r.source, kind: r.kind })),
            error: `找到 ${pool.length} 份同名但内容可能不同的「${clean}」，请说明要读取哪一份。`,
          };
        }
        resolved.push(pool[0]);
      }

      if (blocked.length > 0) {
        return { ok: false, code: 'financial_material_blocked', blocked, error: `以下材料属于财务或账单类，禁止转交普通副脑，请走专用账本流程：${blocked.join('、')}` };
      }
      if (missing.length > 0) {
        return { ok: false, missing, code: 'material_missing', error: `未找到指定文件：${missing.join('、')}。请确认已发送或已存入文件柜。` };
      }
      return {
        ok: true,
        candidates: resolved.map((r) => ({ ref: r.ref, name: r.name, size: r.size, source: r.source, kind: r.kind })),
      };
    }

    // No explicit filename in text: prefer same-message non-blocked attachments, else recent inbound
    const pickFrom = (sameMsg.length ? sameMsg : inbound).filter((r) => !r.blockedReason);
    if (pickFrom.length === 0) {
      const blockedOnly = (sameMsg.length ? sameMsg : inbound).filter((r) => r.blockedReason);
      if (blockedOnly.length > 0) {
        return {
          ok: false,
          code: 'financial_material_blocked',
          blocked: blockedOnly.map((r) => r.name),
          error: `附件属于财务或账单类，禁止转交普通副脑：${blockedOnly.map((r) => r.name).join('、')}`,
        };
      }
      return { ok: true, candidates: [] };
    }

    // Group by lowercase filename to detect ambiguous duplicate uploads with no filename specified
    const byName = new Map();
    for (const r of pickFrom) {
      const key = r.name.toLowerCase();
      if (!byName.has(key)) byName.set(key, []);
      byName.get(key).push(r);
    }
    for (const [, group] of byName) {
      if (areDistinctVersions(group)) {
        return {
          ok: false,
          ambiguous: true,
          code: 'material_ambiguous',
          filename: group[0].name,
          candidates: group.map((r) => ({ ref: r.ref, name: r.name, size: r.size, source: r.source, kind: r.kind })),
          error: `找到 ${group.length} 份同名但版本可能不同的「${group[0].name}」，请指明具体份数或重命名后再处理。`,
        };
      }
    }

    const deduped = [...byName.values()].map((g) => g[0]);
    return {
      ok: true,
      candidates: deduped.map((r) => ({ ref: r.ref, name: r.name, size: r.size, source: r.source, kind: r.kind })),
    };
  }

  function getRecordMeta(ref, { roleKey = '', sessionKey = '', ownerId = '' } = {}) {
    purge();
    const rec = records.get(String(ref || '').trim());
    if (!rec || rec.expiresAt <= now()) return null;
    if (rec.roleKey !== String(roleKey || 'role:default') || rec.sessionKey !== String(sessionKey || '') || rec.ownerId !== String(ownerId || '')) {
      return null;
    }
    return { ref: rec.ref, name: rec.name, ext: rec.ext, kind: rec.kind, size: rec.size, source: rec.source, blockedReason: rec.blockedReason, contentSha256: rec.contentSha256 };
  }

  async function materializeRef(ref, { roleKey = '', sessionKey = '', ownerId = '', maxBytes = DEFAULT_MAX_BYTES, signal = null } = {}) {
    purge();
    if (signal?.aborted) {
      const e = new Error('material_aborted');
      e.code = 'material_aborted';
      throw e;
    }
    const r = String(ref || '').trim();
    const rec = records.get(r);
    if (!rec || rec.expiresAt <= now()) {
      return { ok: false, code: 'material_ref_invalid', error: '材料引用已过期或不存在，请重新发送或指定文件。' };
    }
    if (rec.roleKey !== String(roleKey || 'role:default') || rec.sessionKey !== String(sessionKey || '') || rec.ownerId !== String(ownerId || '')) {
      return { ok: false, code: 'material_ref_invalid', error: '材料引用归属校验失败。' };
    }
    if (rec.blockedReason) {
      return { ok: false, code: rec.blockedReason, error: `材料「${rec.name}」不允许转交普通副脑。` };
    }

    let buffer;
    if (rec.source === 'cabinet') {
      const check = verifyCabinetPath(rec.name);
      if (!check.ok) {
        return { ok: false, code: check.code || 'path_traversal_denied', error: `文件柜访问被拒绝：${rec.name}` };
      }
      const st = await fs.promises.stat(check.targetReal);
      if (st.size > maxBytes) {
        return { ok: false, code: 'file_too_large', error: `文件「${rec.name}」过大（${(st.size / 1048576).toFixed(1)} MB），超出 ${(maxBytes / 1048576).toFixed(1)} MB 上限。` };
      }
      buffer = await fs.promises.readFile(check.targetReal, { signal: signal || undefined });
      if (buffer.length > maxBytes) {
        return { ok: false, code: 'file_too_large', error: `文件「${rec.name}」超出大小上限。` };
      }
      const currentSha = sha256Buf(buffer);
      if (rec.bindSha256 && currentSha !== rec.bindSha256) {
        return { ok: false, code: 'material_changed_after_check', error: `文件「${rec.name}」在绑定后内容已发生变化，已中止读取。` };
      }
      if (!rec.bindSha256) {
        const fd = fs.openSync(check.targetReal, 'r');
        let curPartial = '';
        try { curPartial = computePartialHash(fd, st.size); } finally { fs.closeSync(fd); }
        if (st.size !== rec.bindSize || st.mtimeMs !== rec.bindMtimeMs || curPartial !== rec.bindPartialSha256) {
          return { ok: false, code: 'material_changed_after_check', error: `文件「${rec.name}」在绑定后已变更，已中止读取。` };
        }
      }
      rec.contentSha256 = currentSha;
    } else {
      const raw = await rec.resolveBytes({ signal, maxBytes });
      if (signal?.aborted) {
        return { ok: false, code: 'material_aborted', error: '读取材料时任务已取消。' };
      }
      if (raw && typeof raw === 'object' && !Buffer.isBuffer(raw) && raw.ok === false) {
        if (raw.code === 'financial_material_blocked') rec.blockedReason = 'financial_material_blocked';
        return {
          ok: false,
          code: raw.code || 'material_bytes_unavailable',
          error: raw.error || `未能获取附件「${rec.name}」的内容。`,
        };
      }
      const resolvedBuf = Buffer.isBuffer(raw) ? raw : (Buffer.isBuffer(raw?.buffer) ? raw.buffer : null);
      if (!resolvedBuf || !resolvedBuf.length) {
        return { ok: false, code: 'material_bytes_unavailable', error: `未能获取附件「${rec.name}」的内容。` };
      }
      buffer = resolvedBuf;
      if (buffer.length > maxBytes) {
        return { ok: false, code: 'file_too_large', error: `附件「${rec.name}」过大（${(buffer.length / 1048576).toFixed(1)} MB），超出 ${(maxBytes / 1048576).toFixed(1)} MB 上限。` };
      }
      rec.contentSha256 = sha256Buf(buffer);
    }

    if (isFinancialMaterial(rec.name, buffer.subarray(0, 16384)) || (rec.kind === 'table' && sniffWalletPlatformFromBytes(buffer))) {
      rec.blockedReason = 'financial_material_blocked';
      return { ok: false, code: 'financial_material_blocked', error: `检测到「${rec.name}」为财务或账单材料，已阻断普通副脑处理，请使用专用账本流程。` };
    }

    return {
      ok: true,
      ref: rec.ref,
      name: rec.name,
      ext: rec.ext,
      kind: rec.kind,
      source: rec.source,
      bytes: buffer.length,
      contentSha256: rec.contentSha256,
      buffer,
    };
  }

  function revokeOwner(ownerId) {
    const oid = String(ownerId || '');
    for (const [ref, rec] of records) {
      if (rec.ownerId === oid) records.delete(ref);
    }
    for (const [mk] of byMessage) {
      if (mk.includes(`\0${oid}\0`)) byMessage.delete(mk);
    }
  }

  function clear() {
    records.clear();
    byMessage.clear();
  }

  return {
    registerInboundFiles,
    registerCabinetCandidate,
    resolveCandidatesForTurn,
    getRecordMeta,
    materializeRef,
    revokeOwner,
    clear,
    purge,
    size: () => { purge(); return records.size; },
  };
}
