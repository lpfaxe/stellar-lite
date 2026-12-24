import net from 'node:net';
import {
  looksLikeImageBuffer,
  safeFetchRestrictedAttachment,
} from '../../security/safe-fetch.js';
import { sniffWalletPlatformFromBytes } from '../../work/finance/tabular-reader.js';
import {
  isFinancialMaterial,
  normalizeExt,
  safeFilenameDisplay,
  sha256Buf,
} from './shared.js';

export const DEFAULT_SUBBRAIN_QQ_ATTACHMENT_HOSTS = Object.freeze([
  'multimedia.nt.qq.com.cn',
  'gchat.qpic.cn',
  'c2cpicdw.qpic.cn',
  'ftn.qq.com',
  'download.ftn.qq.com',
  'gzc-download.ftn.qq.com',
  'sh-download.ftn.qq.com',
  'sz-download.ftn.qq.com',
  'tj-download.ftn.qq.com',
  'nj-download.ftn.qq.com',
]);

const DEFAULT_ALLOWED_SUFFIXES = Object.freeze([
  '.ftn.qq.com',
  '.nt.qq.com.cn',
  '.qpic.cn',
]);

const ZIP_BASED_EXTS = new Set(['.xlsx', '.docx', '.pptx', '.odt', '.ods']);
const TEXT_BASED_EXTS = new Set(['.csv', '.tsv', '.txt', '.md', '.rtf']);

export function isAllowedSubbrainQqAttachmentUrl(rawUrl, cfg = {}) {
  let urlObj;
  try {
    urlObj = rawUrl instanceof URL ? rawUrl : new URL(String(rawUrl || '').trim());
  } catch {
    return { ok: false, code: 'qq_attachment_url_invalid', error: 'QQ 附件地址无效。' };
  }
  if (urlObj.username || urlObj.password) {
    return { ok: false, code: 'qq_attachment_source_denied', error: 'QQ 附件地址不能包含凭据，已拒绝。' };
  }
  if (urlObj.protocol === 'http:') {
    return {
      ok: false,
      code: 'qq_attachment_http_not_allowed',
      error: '普通副脑附件取件仅支持受限 HTTPS 来源，当前 QQ 文件地址为 HTTP（未借用财务账本 HTTP 通道）。请将文件放入已授权的本地文件柜后按文件名让副脑处理。',
    };
  }
  if (urlObj.protocol !== 'https:') {
    return { ok: false, code: 'qq_attachment_source_denied', error: '普通副脑附件取件仅允许受限 HTTPS 地址。' };
  }
  if (urlObj.port && urlObj.port !== '443') {
    return { ok: false, code: 'qq_attachment_source_denied', error: '普通副脑附件取件拒绝非标准 HTTPS 端口。' };
  }

  const host = String(urlObj.hostname || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!host || net.isIP(host) !== 0) {
    return { ok: false, code: 'qq_attachment_source_denied', error: '普通副脑附件取件拒绝裸 IP 来源（不借用财务账本通道）；请改用已授权本地文件柜。' };
  }

  const configured = Array.isArray(cfg?.subbrains?.allowedAttachmentHosts)
    ? cfg.subbrains.allowedAttachmentHosts.map((x) => String(x || '').toLowerCase().trim()).filter(Boolean)
    : [];
  if (configured.length > 0) {
    const matched = configured.some((a) => host === a || host.endsWith('.' + a));
    if (!matched) {
      return { ok: false, code: 'qq_attachment_source_denied', error: `普通副脑拒绝非白名单附件来源：${host}` };
    }
    return { ok: true, url: urlObj };
  }

  const matchedDefault = DEFAULT_SUBBRAIN_QQ_ATTACHMENT_HOSTS.includes(host)
    || DEFAULT_ALLOWED_SUFFIXES.some((sfx) => host.endsWith(sfx));
  if (!matchedDefault) {
    return { ok: false, code: 'qq_attachment_source_denied', error: `普通副脑拒绝非受信任 QQ 附件来源：${host}` };
  }
  return { ok: true, url: urlObj };
}

export function validateAttachmentContent(fileName, headers = {}, buffer = null) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    return { ok: false, code: 'qq_attachment_empty', error: '下载到的 QQ 附件为空。' };
  }
  const cleanName = safeFilenameDisplay(fileName);
  const ext = normalizeExt(cleanName);
  const ctRaw = String(headers?.['content-type'] || headers?.['Content-Type'] || '').toLowerCase().split(';')[0].trim();

  // Reject error pages / wrong media types unless the file itself is HTML
  if (ext !== '.html' && ext !== '.htm') {
    if (ctRaw === 'text/html' || ctRaw === 'application/xhtml+xml' || ctRaw === 'application/json') {
      return { ok: false, code: 'qq_attachment_content_invalid', error: `附件「${cleanName}」返回了非文件响应类型（${ctRaw}），疑似失效或登录拦截页。` };
    }
    if (ctRaw.startsWith('image/') || ctRaw.startsWith('audio/') || ctRaw.startsWith('video/')) {
      return { ok: false, code: 'qq_attachment_content_invalid', error: `附件「${cleanName}」响应类型（${ctRaw}）与文档/表格格式不匹配。` };
    }
  }

  if (ext === '.pdf') {
    const head = buffer.subarray(0, 16).toString('latin1');
    if (!head.startsWith('%PDF-')) {
      return { ok: false, code: 'qq_attachment_content_invalid', error: `附件「${cleanName}」文件头不是有效 PDF（可能已损坏或为错误页）。` };
    }
  } else if (ZIP_BASED_EXTS.has(ext)) {
    const isZip = buffer.length >= 4 && buffer[0] === 0x50 && buffer[1] === 0x4b && (buffer[2] === 0x03 || buffer[2] === 0x05) && (buffer[3] === 0x04 || buffer[3] === 0x06);
    if (!isZip) {
      return { ok: false, code: 'qq_attachment_content_invalid', error: `附件「${cleanName}」不是有效的 Office/ZIP 封装格式（可能已损坏或被拦截）。` };
    }
  } else if (TEXT_BASED_EXTS.has(ext)) {
    if (looksLikeImageBuffer(buffer)) {
      return { ok: false, code: 'qq_attachment_content_invalid', error: `附件「${cleanName}」内容为图片字节，与文本/CSV 扩展名不符。` };
    }
    const hasUtf16Bom = buffer.length >= 2 && ((buffer[0] === 0xff && buffer[1] === 0xfe) || (buffer[0] === 0xfe && buffer[1] === 0xff));
    if (!hasUtf16Bom && buffer.subarray(0, 4096).includes(0x00)) {
      return { ok: false, code: 'qq_attachment_content_invalid', error: `附件「${cleanName}」包含非法二进制空字节，与文本/CSV 格式不符。` };
    }
    const probeText = buffer.subarray(0, 512).toString('utf8').trim().toLowerCase();
    if (/^<!doctype\s+html|^<html\b/.test(probeText)) {
      return { ok: false, code: 'qq_attachment_content_invalid', error: `附件「${cleanName}」实际为 HTML 错误/登录页，已拒绝。` };
    }
  }

  return { ok: true, contentType: ctRaw || 'application/octet-stream' };
}

function decodeTrustedBase64Payload(rawUrl, maxBytes) {
  let b64 = '';
  if (/^data:/i.test(rawUrl)) {
    const idx = rawUrl.indexOf(',');
    const head = idx > 0 ? rawUrl.slice(0, idx) : '';
    if (idx < 0 || !/;base64$/i.test(head)) {
      return { ok: false, code: 'qq_attachment_content_invalid', error: '附件 data URI 必须是 base64 编码。' };
    }
    b64 = rawUrl.slice(idx + 1).replace(/\s+/g, '');
  } else if (/^base64:\/\//i.test(rawUrl)) {
    b64 = rawUrl.slice(9).replace(/\s+/g, '');
  } else {
    return null;
  }
  if (!b64) return { ok: false, code: 'qq_attachment_empty', error: '附件 base64 内容为空。' };
  const maxEncoded = Math.ceil((maxBytes * 4) / 3) + 16;
  if (b64.length > maxEncoded) {
    return { ok: false, code: 'file_too_large', error: `附件超过 ${(maxBytes / 1048576).toFixed(1)} MB 上限。` };
  }
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(b64) || b64.length % 4 === 1) {
    return { ok: false, code: 'qq_attachment_content_invalid', error: '附件 base64 数据损坏。' };
  }
  const buf = Buffer.from(b64, 'base64');
  if (!buf.length) return { ok: false, code: 'qq_attachment_empty', error: '附件内容为空。' };
  if (buf.length > maxBytes) {
    return { ok: false, code: 'file_too_large', error: `附件超过 ${(maxBytes / 1048576).toFixed(1)} MB 上限。` };
  }
  return { ok: true, buffer: buf, headers: {} };
}

/**
 * Dedicated restricted QQ inbound attachment fetcher for ordinary subbrains (R3).
 * - Resolves fresh URL from trusted OneBot bound to ownerId + messageId + fileId/fileHash.
 * - Defaults to HTTPS ONLY with zero redirects and QQ attachment host allowlist.
 * - NEVER borrows financial ledger HTTP fallback permission.
 * - Validates Content-Type, magic bytes, byte limits, AbortSignal cancellation, and financial exclusion.
 */
export async function fetchSubbrainQqAttachment({
  ownerId,
  messageId,
  file,
  onebotClient = null,
  cfg = {},
  maxBytes = 32 * 1024 * 1024,
  timeoutMs = 20_000,
  signal = null,
  transport = null,
  resolveAddresses = null,
} = {}) {
  if (signal?.aborted) {
    return { ok: false, code: 'material_aborted', error: '读取附件前任务已取消。' };
  }
  const cleanName = safeFilenameDisplay(file?.name || 'file');
  const limit = Math.max(1024, Math.floor(Number(maxBytes) || 32 * 1024 * 1024));
  const declaredSize = Number(file?.size);
  if (Number.isFinite(declaredSize) && declaredSize > limit) {
    return {
      ok: false,
      code: 'file_too_large',
      error: `附件「${cleanName}」声明大小超限（${(declaredSize / 1048576).toFixed(1)} MB > ${(limit / 1048576).toFixed(1)} MB）。`,
    };
  }

  let buffer = null;
  let headers = {};

  if (Buffer.isBuffer(file?.bytes)) {
    if (!file.bytes.length) return { ok: false, code: 'qq_attachment_empty', error: `附件「${cleanName}」内容为空。` };
    if (file.bytes.length > limit) return { ok: false, code: 'file_too_large', error: `附件「${cleanName}」超过大小上限。` };
    buffer = file.bytes;
  } else {
    let url = '';
    let resolvedViaOnebot = false;
    const fileId = String(file?.fileId || '').trim();
    const fileHash = String(file?.fileHash || '').trim();

    if (fileId && onebotClient && typeof onebotClient.getPrivateFileUrl === 'function') {
      try {
        const got = await onebotClient.getPrivateFileUrl(ownerId, fileId, fileHash);
        if (signal?.aborted) return { ok: false, code: 'material_aborted', error: '解析附件地址时任务已取消。' };
        if (got && Buffer.isBuffer(got.bytes)) {
          buffer = got.bytes;
          resolvedViaOnebot = true;
        } else if (got && typeof got.url === 'string' && got.url.trim()) {
          url = got.url.trim();
          resolvedViaOnebot = true;
        }
      } catch {
        url = '';
      }
    }

    if (!buffer && !url && messageId && onebotClient && typeof onebotClient.getMsg === 'function') {
      try {
        const origMsg = await onebotClient.getMsg(messageId);
        if (signal?.aborted) return { ok: false, code: 'material_aborted', error: '回查消息附件时任务已取消。' };
        const segs = Array.isArray(origMsg?.message) ? origMsg.message : [];
        const match = segs.find((s) => s?.type === 'file' && s.data && (
          (fileId && String(s.data.file_id || s.data.id || '') === fileId)
          || (cleanName && safeFilenameDisplay(s.data.name || s.data.file || '') === cleanName)
        ));
        if (match?.data) {
          const freshId = String(match.data.file_id || match.data.id || '').trim();
          const freshHash = String(match.data.file_hash || fileHash || '').trim();
          if (freshId && typeof onebotClient.getPrivateFileUrl === 'function') {
            const got2 = await onebotClient.getPrivateFileUrl(ownerId, freshId, freshHash).catch(() => null);
            if (got2?.url) {
              url = String(got2.url).trim();
              resolvedViaOnebot = true;
            }
          }
          if (!url && match.data.url) {
            url = String(match.data.url).trim();
            resolvedViaOnebot = true;
          }
        }
      } catch {
        // ignore, handled below
      }
    }

    if (!buffer && !url && !fileId && typeof file?.url === 'string' && file.url.trim()) {
      url = file.url.trim();
    }

    if (!buffer) {
      if (!url) {
        return {
          ok: false,
          code: 'material_bytes_unavailable',
          error: `未能从可信 OneBot 获取附件「${cleanName}」的受限下载地址；请确认文件未过期，或存入已授权本地文件柜后再处理。`,
        };
      }

      if (/^(?:data:|base64:\/\/)/i.test(url)) {
        if (!resolvedViaOnebot) {
          return { ok: false, code: 'qq_attachment_source_denied', error: '拒绝未经可信 OneBot 解析的内联数据附件。' };
        }
        const dec = decodeTrustedBase64Payload(url, limit);
        if (!dec?.ok) return dec;
        buffer = dec.buffer;
        headers = dec.headers || {};
      } else {
        const policyCheck = isAllowedSubbrainQqAttachmentUrl(url, cfg);
        if (!policyCheck.ok) return policyCheck;

        const fetchTimeoutMs = Math.max(1000, Math.min(60_000, Number(cfg?.subbrains?.attachmentFetchTimeoutMs) || timeoutMs));
        try {
          const fetched = await safeFetchRestrictedAttachment(url, {
            maxBytes: limit,
            timeoutMs: fetchTimeoutMs,
            signal,
            urlPolicy: (u) => {
              const check = isAllowedSubbrainQqAttachmentUrl(u, cfg);
              return check.ok;
            },
            transport,
            resolveAddresses,
          });
          buffer = fetched.buffer;
          headers = fetched.headers || {};
        } catch (err) {
          if (signal?.aborted || err?.code === 'aborted') {
            return { ok: false, code: 'material_aborted', error: '附件下载已取消。' };
          }
          if (err?.code === 'redirect_denied') {
            return { ok: false, code: 'qq_attachment_redirect_denied', error: `普通副脑禁止附件下载重定向（HTTP ${err.statusCode || 302}），已拒绝读取「${cleanName}」。` };
          }
          if (err?.code === 'too_large') {
            return { ok: false, code: 'file_too_large', error: `附件「${cleanName}」超过 ${(limit / 1048576).toFixed(1)} MB 上限。` };
          }
          if (err?.code === 'url_policy_denied' || err?.code === 'ssrf_private_ip') {
            return { ok: false, code: 'qq_attachment_source_denied', error: `普通副脑拒绝非授权或内网来源下载「${cleanName}」。` };
          }
          return {
            ok: false,
            code: 'qq_attachment_fetch_failed',
            error: `QQ 附件「${cleanName}」受限 HTTPS 下载失败（${String(err?.message || err).slice(0, 100)}）。如当前 QQ 文件通道仅支持 HTTP 或连接不通，请将该文件存入已授权的本地文件柜后按文件名让副脑处理。`,
          };
        }
      }
    }
  }

  if (signal?.aborted) {
    return { ok: false, code: 'material_aborted', error: '附件校验时任务已取消。' };
  }
  if (!Buffer.isBuffer(buffer) || !buffer.length) {
    return { ok: false, code: 'qq_attachment_empty', error: `附件「${cleanName}」内容为空。` };
  }
  if (buffer.length > limit) {
    return { ok: false, code: 'file_too_large', error: `附件「${cleanName}」超过 ${(limit / 1048576).toFixed(1)} MB 上限。` };
  }

  const contentCheck = validateAttachmentContent(cleanName, headers, buffer);
  if (!contentCheck.ok) return contentCheck;

  if (isFinancialMaterial(cleanName, buffer.subarray(0, 16384)) || sniffWalletPlatformFromBytes(buffer)) {
    return {
      ok: false,
      code: 'financial_material_blocked',
      error: `检测到附件「${cleanName}」为财务/账单材料，已阻断普通副脑处理，请走专用账本流程。`,
    };
  }

  return {
    ok: true,
    buffer,
    bytes: buffer.length,
    contentType: contentCheck.contentType,
    contentSha256: sha256Buf(buffer),
  };
}
