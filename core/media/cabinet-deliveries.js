import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CABINET_MAX_BYTES,
  CABINET_MAX_NAME,
  resolveCabinetEntry,
  validateCabinetFileName,
} from '../../tools/media/file-cabinet.js';
import { createSingleEntryZip, sha256File } from './cabinet-zip.js';

export const CABINET_DIRECT_SEND_LIMIT = 128 * 1024 * 1024;
const DEFAULT_UPLOAD_TIMEOUT_MS = 10 * 60 * 1000;
const ORPHAN_TMP_MAX_AGE_MS = 2 * 60 * 60 * 1000;
const ORPHAN_TMP_NAME_RE = /^tmp-[a-z0-9]+-[a-f0-9]{12}\.zip$/;

const FORBIDDEN_PATH_OR_CONTENT_KEYS = [
  'filePath', 'file_path', 'path', 'file', 'url', 'fileUrl', 'file_url',
  'downloadPath', 'download_path', 'buffer', 'bytes', 'content', 'base64',
  'data', 'text', 'artifactId', 'artifact_id', 'version',
];

const FORBIDDEN_TARGET_KEYS = [
  'target', 'groupId', 'group_id', 'userId', 'user_id', 'peerId', 'recipient', 'to',
];

const BACKGROUND_SOURCES = new Set(['autonomy', 'scheduled', 'proactive', 'work']);
const BACKGROUND_PRINCIPALS = new Set(['autonomy', 'scheduled']);

function deliveryError(message, code, extra = {}) {
  const err = new Error(message);
  err.code = code;
  Object.assign(err, extra);
  return err;
}

function samePath(a, b) {
  const ra = path.resolve(String(a || ''));
  const rb = path.resolve(String(b || ''));
  return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

function isInsideOrEqual(candidate, parent) {
  const rel = path.relative(parent, candidate);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function sanitizeErrorText(err) {
  return String(err?.message || err || 'unknown')
    .replace(/base64:\/\/[A-Za-z0-9+/=]+/g, '[redacted]')
    .slice(0, 220);
}

function buildZipSendName(sourceName) {
  const raw = String(sourceName || 'file');
  const candidate = `${raw}.zip`;
  if (candidate.length <= CABINET_MAX_NAME) return candidate;
  const maxStem = Math.max(1, CABINET_MAX_NAME - 4);
  return `${raw.slice(0, maxStem).replace(/[. ]+$/, '') || 'file'}.zip`;
}

function ensureSafeTempDir(tempDir, realFilesDir) {
  const target = path.resolve(tempDir ? String(tempDir) : os.tmpdir());
  fs.mkdirSync(target, { recursive: true });
  const lst = fs.lstatSync(target);
  if (lst.isSymbolicLink()) {
    throw deliveryError('临时压缩目录不允许是符号链接或目录联接', 'cabinet_symlink_denied');
  }
  if (!lst.isDirectory()) {
    throw deliveryError('临时压缩目录路径不是目录', 'cabinet_bad_temp_dir');
  }
  const realTemp = fs.realpathSync(target);
  if (realFilesDir && isInsideOrEqual(realTemp, realFilesDir)) {
    throw deliveryError('临时压缩目录禁止位于文件柜目录内', 'cabinet_bad_temp_dir');
  }
  return realTemp;
}

function cleanupOrphanTempZips(tempDir, realFilesDir, nowMs) {
  if (!tempDir || !fs.existsSync(tempDir)) return;
  let realTemp;
  try {
    const lst = fs.lstatSync(tempDir);
    if (lst.isSymbolicLink() || !lst.isDirectory()) return;
    realTemp = fs.realpathSync(tempDir);
    if (realFilesDir && isInsideOrEqual(realTemp, realFilesDir)) return;
  } catch {
    return;
  }
  let names = [];
  try { names = fs.readdirSync(realTemp); } catch { return; }
  for (const name of names) {
    if (!ORPHAN_TMP_NAME_RE.test(name)) continue;
    const file = path.join(realTemp, name);
    try {
      const st = fs.lstatSync(file);
      if (st.isSymbolicLink() || !st.isFile()) continue;
      if (nowMs - st.mtimeMs >= ORPHAN_TMP_MAX_AGE_MS) {
        fs.unlinkSync(file);
      }
    } catch {}
  }
}

function makeTempCleanup(tempFile) {
  let done = false;
  return async () => {
    if (done || !tempFile) return;
    done = true;
    try {
      await fs.promises.unlink(tempFile);
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        try { fs.unlinkSync(tempFile); } catch {}
      }
    }
  };
}

function atomicWriteJson(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `${path.basename(filePath)}.tmp-${process.pid}-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`);
  const payload = JSON.stringify(data, null, 2) + '\n';
  try {
    fs.writeFileSync(tmp, payload, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch {}
    throw err;
  }
}

function toPublicDelivery(rec) {
  if (!rec || typeof rec !== 'object') return null;
  const { idempotencyKey: _hidden, ...pub } = rec;
  return { ...pub, receipt: pub.receipt ? { ...pub.receipt } : null };
}

function roleIdOf(cfg = {}) {
  return String(cfg?.console?.instanceId || cfg?.characterId || 'default').trim().toLowerCase() || 'default';
}

function checkOwnerPrivateBinding({ args, ctx, key, cfg }) {
  const ownerQQ = String(cfg?.ownerQQ || '').trim();
  if (!ownerQQ) {
    return { ok: false, code: 'cabinet_owner_only', error: '未配置主人 QQ，禁止发送文件柜文件' };
  }
  const ownerKey = `private:${ownerQQ}`;
  const execSource = String(ctx?.executionSource || '').trim().toLowerCase();
  const execPrincipal = String(ctx?.executionPrincipal || '').trim().toLowerCase();

  if (
    ctx?.autonomySelf === true
    || Boolean(String(ctx?.workRunId || '').trim())
    || ctx?.inboxTriage === true
    || BACKGROUND_SOURCES.has(execSource)
    || BACKGROUND_PRINCIPALS.has(execPrincipal)
  ) {
    return { ok: false, code: 'cabinet_background_forbidden', error: '后台、自主、定时或收件箱任务禁止发送文件柜文件' };
  }
  if (
    ctx?.isOwner !== true
    || ctx?.trusted !== true
    || String(ctx?.audience || '').trim().toLowerCase() !== 'owner'
  ) {
    return { ok: false, code: 'cabinet_owner_only', error: '只有主人本人受信任私聊才能发送文件柜文件' };
  }
  const convKey = String(ctx?.conversationKey || '').trim();
  if (!convKey || convKey !== ownerKey) {
    return { ok: false, code: 'cabinet_owner_private_only', error: '文件柜文件仅允许在主人本人私聊中发送给主人' };
  }
  if (key && String(key).trim() !== ownerKey) {
    return { ok: false, code: 'cabinet_owner_private_only', error: '禁止跨目标发送文件柜文件，仅限主人本人私聊' };
  }
  const safeArgs = args && typeof args === 'object' ? args : {};
  if (Object.prototype.hasOwnProperty.call(safeArgs, 'key') && safeArgs.key !== undefined && String(safeArgs.key).trim() !== '' && String(safeArgs.key).trim() !== ownerKey) {
    return { ok: false, code: 'cabinet_owner_private_only', error: '禁止跨目标发送文件柜文件，仅限主人本人私聊' };
  }
  if (FORBIDDEN_TARGET_KEYS.some((k) => Object.prototype.hasOwnProperty.call(safeArgs, k) && safeArgs[k] !== undefined)) {
    return { ok: false, code: 'cabinet_owner_private_only', error: 'send_cabinet_file 禁止指定任意收件人、target 或 groupId' };
  }
  if (FORBIDDEN_PATH_OR_CONTENT_KEYS.some((k) => Object.prototype.hasOwnProperty.call(safeArgs, k) && safeArgs[k] !== undefined)) {
    return { ok: false, code: 'cabinet_path_not_allowed', error: 'send_cabinet_file 只接受文件名 name，禁止传入路径、URL、内容或 artifactId' };
  }
  const requestMessageId = String(ctx?.requestMessageId || '').trim();
  if (!requestMessageId) {
    return { ok: false, code: 'cabinet_request_id_required', error: '缺少宿主请求消息 ID，无法幂等安全发送文件' };
  }
  return { ok: true, ownerQQ, ownerKey, requestMessageId };
}

/**
 * 准备文件柜外发载荷：
 * - 0 字节或 > maxCabinetBytes 拒绝；
 * - <= maxDirectBytes 原件直发（不创建临时文件）；
 * - (maxDirectBytes, maxCabinetBytes] 流式生成无损临时 ZIP，压后 <= maxDirectBytes 才放行。
 */
export async function prepareCabinetPayload({
  dir,
  name,
  maxDirectBytes = CABINET_DIRECT_SEND_LIMIT,
  maxCabinetBytes = CABINET_MAX_BYTES,
  tempDir = null,
} = {}) {
  const directLimit = Number(maxDirectBytes);
  const cabinetLimit = Number(maxCabinetBytes);
  if (!Number.isFinite(directLimit) || directLimit <= 0 || !Number.isFinite(cabinetLimit) || cabinetLimit < directLimit) {
    throw deliveryError('文件发送阈值参数不合法', 'cabinet_bad_limits');
  }

  const entry = resolveCabinetEntry(dir, name);
  if (entry.bytes === 0) {
    throw deliveryError('文件是空的（0 字节），无法发送', 'cabinet_file_empty');
  }
  if (entry.bytes > cabinetLimit) {
    throw deliveryError(`文件大小超出文件柜上限（${cabinetLimit} 字节）`, 'cabinet_file_too_large', {
      bytes: entry.bytes,
      maxCabinetBytes: cabinetLimit,
    });
  }

  if (entry.bytes <= directLimit) {
    const { sha256: sourceSha256, bytes: sourceBytes } = await sha256File(entry.path, {
      expectedBytes: entry.bytes,
      maxBytes: directLimit,
    });
    if (sourceBytes === 0) {
      throw deliveryError('文件是空的（0 字节），无法发送', 'cabinet_file_empty');
    }
    return {
      mode: 'raw',
      compressed: false,
      sourceName: entry.name,
      sourcePath: entry.path,
      sourceBytes,
      sourceSha256,
      sendName: entry.name,
      filePath: entry.path,
      sendBytes: sourceBytes,
      sendSha256: sourceSha256,
      tempFile: null,
      cleanup: async () => {},
    };
  }

  const realTempDir = ensureSafeTempDir(tempDir, entry.dir);
  const zipRes = await createSingleEntryZip({
    sourcePath: entry.path,
    entryName: entry.name,
    expectedBytes: entry.bytes,
    mtimeMs: entry.mtimeMs,
    tempDir: realTempDir,
    maxZipBytes: directLimit,
    maxSourceBytes: cabinetLimit,
    level: 6,
  });

  const cleanup = makeTempCleanup(zipRes.tempFile);
  return {
    mode: 'zip',
    compressed: true,
    sourceName: entry.name,
    sourcePath: entry.path,
    sourceBytes: zipRes.sourceBytes,
    sourceSha256: zipRes.sourceSha256,
    sendName: buildZipSendName(entry.name),
    filePath: zipRes.tempFile,
    sendBytes: zipRes.sendBytes,
    sendSha256: zipRes.sendSha256,
    tempFile: zipRes.tempFile,
    cleanup,
  };
}

export function createCabinetDeliveryService({
  paths,
  getConfig = () => ({}),
  onebot = null,
  governor = null,
  socialStore = null,
  memoryService = null,
  logger = null,
  now = () => Date.now(),
  maxDirectBytes = CABINET_DIRECT_SEND_LIMIT,
  maxCabinetBytes = CABINET_MAX_BYTES,
  tempDir = null,
  uploadTimeoutMs = DEFAULT_UPLOAD_TIMEOUT_MS,
} = {}) {
  if (!paths || !paths.filesDir || !paths.stateDir) {
    throw deliveryError('createCabinetDeliveryService 需要包含 filesDir 与 stateDir 的 paths', 'cabinet_bad_paths');
  }
  const ledgerFile = path.join(paths.stateDir, 'cabinet-deliveries.json');
  const resolvedTempDir = path.resolve(tempDir || path.join(paths.stateDir, 'cabinet-delivery-tmp'));
  let lockChain = Promise.resolve();
  let ledger = null;

  function loadLedger() {
    if (ledger) return ledger;
    let parsed = null;
    if (fs.existsSync(ledgerFile)) {
      try {
        parsed = JSON.parse(fs.readFileSync(ledgerFile, 'utf8'));
      } catch (err) {
        logger?.warn?.('cabinet', 'ledger.read_failed', { error: sanitizeErrorText(err) });
      }
    }
    const items = Array.isArray(parsed?.deliveries) ? parsed.deliveries.filter((x) => x && typeof x === 'object') : [];
    let dirty = false;
    const recoveredAt = now();
    for (const item of items) {
      if (item.status === 'sending') {
        item.status = 'pending';
        item.errorCode = 'delivery_interrupted';
        item.errorSummary = '进程重启前上传尚未收到确认回执；需人工核对，绝不自动重发';
        item.updatedAt = recoveredAt;
        dirty = true;
      }
    }
    ledger = { version: 1, deliveries: items };
    if (dirty) {
      try { atomicWriteJson(ledgerFile, ledger); } catch (err) {
        logger?.warn?.('cabinet', 'ledger.recover_save_failed', { error: sanitizeErrorText(err) });
      }
    }
    return ledger;
  }

  function saveLedger(data) {
    atomicWriteJson(ledgerFile, data);
  }

  function saveLedgerSafe(data) {
    try { saveLedger(data); } catch (err) {
      logger?.warn?.('cabinet', 'ledger.save_failed', { error: sanitizeErrorText(err) });
    }
  }

  function withLock(fn) {
    const prev = lockChain;
    let release;
    lockChain = new Promise((resolve) => { release = resolve; });
    return prev.then(fn).finally(() => release());
  }

  // 启动时恢复遗留 sending 并清理过期孤儿临时包（不触碰 filesDir）。
  loadLedger();
  try {
    const filesReal = fs.existsSync(paths.filesDir) && !fs.lstatSync(paths.filesDir).isSymbolicLink()
      ? fs.realpathSync(paths.filesDir)
      : null;
    cleanupOrphanTempZips(resolvedTempDir, filesReal, now());
  } catch {}

  async function sendToOwner({ name, args = {}, ctx = {}, key = '' } = {}) {
    const curCfg = getConfig() || {};
    const binding = checkOwnerPrivateBinding({ args, ctx, key, cfg: curCfg });
    if (!binding.ok) {
      return { ok: false, sent: false, code: binding.code, error: binding.error };
    }

    let cleanName;
    try {
      cleanName = validateCabinetFileName(name);
    } catch (err) {
      return { ok: false, sent: false, code: err?.code || 'cabinet_bad_name', error: sanitizeErrorText(err) };
    }

    if (curCfg.snowluma?.enabled !== true) {
      return { ok: false, sent: false, simulated: true, code: 'delivery_simulated', error: 'QQ 通道未启用，文件未发送' };
    }
    const hasStreamUpload = typeof onebot?.uploadPrivateFileStream === 'function';
    const hasLegacyUpload = typeof onebot?.uploadPrivateFile === 'function';
    if (!hasStreamUpload && !hasLegacyUpload) {
      return { ok: false, sent: false, code: 'qq_file_delivery_unavailable', error: '当前 OneBot 适配器不支持私聊文件上传，文件未发送' };
    }

    const roleId = roleIdOf(curCfg);
    const idempotencyKey = crypto
      .createHash('sha256')
      .update(`${roleId}|${binding.ownerKey}|${binding.requestMessageId}|${cleanName}`)
      .digest('hex');

    return await withLock(async () => {
      const data = loadLedger();
      const existing = data.deliveries.find((d) => d.idempotencyKey === idempotencyKey);
      if (existing) {
        if (existing.status === 'confirmed') {
          return {
            ok: true,
            sent: false,
            deduplicated: true,
            status: 'confirmed',
            deliveryId: existing.deliveryId,
            mode: existing.mode,
            compressed: existing.compressed,
            sourceName: existing.sourceName,
            sourceBytes: existing.sourceBytes,
            sendName: existing.sendName,
            sendBytes: existing.sendBytes,
            receipt: existing.receipt ? { ...existing.receipt } : null,
          };
        }
        if (existing.status === 'sending' || existing.status === 'pending') {
          return {
            ok: false,
            sent: false,
            deliveryPending: true,
            deduplicated: true,
            status: 'pending',
            code: existing.errorCode || 'delivery_unknown',
            deliveryId: existing.deliveryId,
            error: '同一文件请求正在发送或结果未知，不会自动重发；请人工核对后决定',
          };
        }
        return {
          ok: false,
          sent: false,
          deduplicated: true,
          status: 'failed',
          code: existing.errorCode || 'delivery_failed',
          deliveryId: existing.deliveryId,
          error: existing.errorSummary || '同一文件请求上次失败，不会自动重发',
        };
      }

      let payload;
      try {
        payload = await prepareCabinetPayload({
          dir: paths.filesDir,
          name: cleanName,
          maxDirectBytes,
          maxCabinetBytes,
          tempDir: resolvedTempDir,
        });
      } catch (err) {
        return {
          ok: false,
          sent: false,
          code: err?.code || 'cabinet_prepare_failed',
          error: sanitizeErrorText(err),
        };
      }

      try {
        const ts = now();
        const rec = {
          deliveryId: `cdl_${crypto.randomBytes(8).toString('hex')}`,
          idempotencyKey,
          roleId,
          conversationKey: binding.ownerKey,
          requestMessageId: binding.requestMessageId,
          sourceName: payload.sourceName,
          sourceBytes: payload.sourceBytes,
          sourceSha256: payload.sourceSha256,
          sendName: payload.sendName,
          sendBytes: payload.sendBytes,
          sendSha256: payload.sendSha256,
          mode: payload.mode,
          compressed: payload.compressed,
          status: 'sending',
          receipt: null,
          errorCode: '',
          errorSummary: '',
          createdAt: ts,
          updatedAt: ts,
        };
        data.deliveries.push(rec);
        saveLedger(data);

        // 上传前再次校验原件未发生替换或篡改（TOCTOU 防护）。
        try {
          const recheckEntry = resolveCabinetEntry(paths.filesDir, payload.sourceName);
          if (!samePath(recheckEntry.path, payload.sourcePath) || recheckEntry.bytes !== payload.sourceBytes) {
            throw deliveryError('文件在发送前发生变化，已取消上传', 'cabinet_file_changed');
          }
          const reHash = await sha256File(recheckEntry.path, { expectedBytes: payload.sourceBytes });
          if (reHash.sha256 !== payload.sourceSha256) {
            throw deliveryError('文件内容在发送前发生变化，已取消上传', 'cabinet_file_changed');
          }
          if (payload.mode === 'zip' && payload.tempFile) {
            const zLst = fs.lstatSync(payload.tempFile);
            if (zLst.isSymbolicLink() || !zLst.isFile() || zLst.size !== payload.sendBytes) {
              throw deliveryError('临时压缩包校验失败，已取消上传', 'cabinet_file_changed');
            }
          }
        } catch (err) {
          rec.status = 'failed';
          rec.errorCode = err?.code || 'cabinet_file_changed';
          rec.errorSummary = sanitizeErrorText(err);
          rec.updatedAt = now();
          saveLedgerSafe(data);
          return {
            ok: false,
            sent: false,
            status: 'failed',
            code: rec.errorCode,
            deliveryId: rec.deliveryId,
            error: rec.errorSummary,
          };
        }

        const doUpload = async () => {
          if (hasStreamUpload) {
            return await onebot.uploadPrivateFileStream(binding.ownerQQ, {
              filePath: payload.filePath,
              name: payload.sendName,
              expectedBytes: payload.sendBytes,
              expectedSha256: payload.sendSha256,
              maxBytes: maxDirectBytes,
              timeoutMs: uploadTimeoutMs,
            });
          }
          const buf = await fs.promises.readFile(payload.filePath);
          if (buf.length !== payload.sendBytes) {
            throw deliveryError('待上传文件字节数变化，已中止发送', 'cabinet_file_changed', { notSent: true });
          }
          return await onebot.uploadPrivateFile(binding.ownerQQ, {
            file: `base64://${buf.toString('base64')}`,
            name: payload.sendName,
          });
        };

        let raw;
        try {
          raw = governor && typeof governor.runSend === 'function'
            ? await governor.runSend(ctx, { kind: 'file', target: binding.ownerKey }, doUpload)
            : await doUpload();
        } catch (err) {
          if (err?.code === 'governance_denied' || err?.code === 'governance_stopped' || err?.notSent === true) {
            rec.status = 'failed';
            rec.errorCode = String(err?.code || 'delivery_failed');
            rec.errorSummary = sanitizeErrorText(err);
            rec.updatedAt = now();
            saveLedgerSafe(data);
            return {
              ok: false,
              sent: false,
              status: 'failed',
              code: rec.errorCode,
              deliveryId: rec.deliveryId,
              error: rec.errorSummary,
            };
          }
          rec.status = 'pending';
          rec.errorCode = 'delivery_unknown';
          rec.errorSummary = `文件上传出现网络或超时异常（${sanitizeErrorText(err)}），无法确认送达；绝不自动重发`;
          rec.updatedAt = now();
          saveLedgerSafe(data);
          return {
            ok: false,
            sent: false,
            deliveryPending: true,
            status: 'pending',
            code: 'delivery_unknown',
            deliveryId: rec.deliveryId,
            error: '文件发送结果未知，需核对主人是否收到；不会自动重发',
          };
        }

        // 仅认可非空 file_id / fileId 作为送达确认；仅 message_id 不算数。
        const fileId = String(raw?.file_id ?? raw?.fileId ?? '').trim();
        const messageId = String(raw?.message_id ?? raw?.messageId ?? '').trim();
        if (!fileId) {
          rec.status = 'pending';
          rec.errorCode = 'delivery_unknown';
          rec.errorSummary = 'OneBot 上传回执缺少 file_id，无法确认送达；绝不自动重发';
          rec.updatedAt = now();
          saveLedgerSafe(data);
          return {
            ok: false,
            sent: false,
            deliveryPending: true,
            status: 'pending',
            code: 'delivery_unknown',
            deliveryId: rec.deliveryId,
            error: '发送结果未知：OneBot 回执缺少 file_id，需核对后由主人决定是否发起新请求',
          };
        }

        const receipt = { file_id: fileId, ...(messageId ? { message_id: messageId } : {}) };
        rec.status = 'confirmed';
        rec.receipt = receipt;
        rec.errorCode = '';
        rec.errorSummary = '';
        rec.updatedAt = now();
        try {
          saveLedger(data);
        } catch (err) {
          rec.status = 'pending';
          rec.errorCode = 'delivery_unknown';
          rec.errorSummary = `上传已有回执，但本地台账落盘失败（${sanitizeErrorText(err)}）；需人工核对，绝不自动重发`;
          rec.updatedAt = now();
          return {
            ok: false,
            sent: false,
            deliveryPending: true,
            status: 'pending',
            code: 'delivery_unknown',
            deliveryId: rec.deliveryId,
            receipt,
            error: '上传已有回执但台账写入异常，请核对文件是否收到；不会自动重发',
          };
        }

        const agentName = curCfg.selfName || 'Cetus';
        try {
          socialStore?.appendInbound?.(binding.ownerKey, {
            isSelf: true,
            sender: agentName,
            text: `[文件] ${payload.sendName}`,
            plain: `[文件] ${payload.sendName}`,
            messageId,
          });
          memoryService?.appendSelf?.({
            conversationKey: binding.ownerKey,
            speakerName: agentName,
            text: `[文件] ${payload.sendName}`,
          });
        } catch {}

        return {
          ok: true,
          sent: true,
          status: 'confirmed',
          deliveryId: rec.deliveryId,
          mode: payload.mode,
          compressed: payload.compressed,
          sourceName: payload.sourceName,
          sourceBytes: payload.sourceBytes,
          sourceSha256: payload.sourceSha256,
          sendName: payload.sendName,
          sendBytes: payload.sendBytes,
          sendSha256: payload.sendSha256,
          receipt,
          ...(messageId ? { messageId } : {}),
        };
      } finally {
        await payload.cleanup();
      }
    });
  }

  function listDeliveries() {
    const data = loadLedger();
    return data.deliveries
      .slice()
      .sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0))
      .map(toPublicDelivery)
      .filter(Boolean);
  }

  function resolveDelivery(deliveryId, decision) {
    const id = String(deliveryId || '').trim();
    const nextStatus = String(decision || '').trim().toLowerCase();
    if (nextStatus !== 'confirmed' && nextStatus !== 'failed') {
      throw deliveryError('核对状态只允许 confirmed 或 failed', 'cabinet_bad_resolution');
    }
    const data = loadLedger();
    const rec = data.deliveries.find((d) => d.deliveryId === id);
    if (!rec) {
      throw deliveryError('未找到对应的文件投递记录', 'cabinet_delivery_not_found');
    }
    if (rec.status !== 'pending') {
      throw deliveryError('仅允许核对处于 pending 状态的投递记录', 'cabinet_delivery_not_pending');
    }
    const ts = now();
    rec.status = nextStatus;
    if (nextStatus === 'failed' && !rec.errorCode) rec.errorCode = 'manual_failed';
    if (nextStatus === 'confirmed') rec.errorCode = '';
    rec.resolvedAt = ts;
    rec.updatedAt = ts;
    saveLedger(data);
    return toPublicDelivery(rec);
  }

  return {
    ledgerFile,
    tempDir: resolvedTempDir,
    sendToOwner,
    listDeliveries,
    resolveDelivery,
  };
}
