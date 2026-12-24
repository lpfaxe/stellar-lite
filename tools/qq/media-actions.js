import fs from 'node:fs';
import path from 'node:path';
import { assertPathInside } from '../../core/security/guards.js';
import { validateFetchUrl, safeFetchBuffer, looksLikeImageBuffer } from '../../core/security/safe-fetch.js';
import { characterPaths } from '../../core/paths.js';
import { extractDocument } from '../media/doc-extract.js';
import {
  DEFAULT_VOICE_MAX_BYTES,
  audioExtOf,
  extractRecordTextResult,
  isAudioFileName,
  saveVoiceBuffer,
  transcribeAudio,
  voiceGatewayCandidates,
} from '../media/audio-transcribe.js';
import { analyzeAudioEvents } from '../media/audio-events.js';
import { ArtifactError } from '../../core/artifacts/store.js';
import { VisualArtifactStore } from '../media/diagram/artifacts.js';

export function detectImageMime(buf) {
  if (!buf || buf.length < 12) return 'image/jpeg';
  if (buf[0] === 0x89 && buf[1] === 0x50) return 'image/png';
  if (buf[0] === 0x47 && buf[1] === 0x49) return 'image/gif';
  if (buf[0] === 0x52 && buf[1] === 0x49) return 'image/webp';
  return 'image/jpeg';
}

export const MEDIA_ACTIONS = new Set(['send_file', 'send_cabinet_file', 'images', 'send_image', 'read_file', 'transcribe_audio']);

function looksUncertainSendError(err) {
  if (!err) return false;
  const code = String(err.code || err.name || '');
  const msg = String(err.message || '');
  return /TIMEOUT|ETIMEDOUT|ABORT|ECONNRESET|ECONNABORTED|NETWORK|SOCKET_HANG/i.test(code + ' ' + msg) || /timed?\s*out|timeout|超时|网络.*(中断|异常)|连接.*(重置|中断)|aborted/i.test(msg);
}

export async function handleQqMediaAction(act, args, ctx, { key, st, cfg, paths, getConfig, socialStore, memoryService, onebot, spillStore, governor, artifacts, governedSend, visualArtifacts = null, delegationService = null, cabinetDeliveryService = null, getCabinetDeliveryService = null }) {
  function allowedSendImageDirs() {
    const curCfg = getConfig();
    const charImgDir = path.join(characterPaths(paths, curCfg.characterId || 'deepseek').dir, 'images');
    return [paths.mediaDir, paths.filesDir, charImgDir];
  }

  async function loadOutboundImage(source) {
    const raw = String(source || '').trim();
    if (!raw) {
      throw new Error('send_image 需要图片来源：filePath=本地图片，url=http(s) 图片地址，也支持 base64:// 或 data:image/...;base64,...');
    }
    const maxBytes = 8 * 1024 * 1024;
    const checked = (buf, from) => {
      if (!buf || !buf.length) throw new Error('图片内容为空：' + from);
      if (buf.length > maxBytes) throw new Error('图片约 ' + (buf.length / 1048576).toFixed(1) + 'MB，超过上限 ' + Math.round(maxBytes / 1048576) + 'MB');
      if (!looksLikeImageBuffer(buf)) throw new Error('目标不是有效图片（只支持 PNG/JPEG/GIF/WebP）：' + from);
      return { buffer: buf, from };
    };
    if (raw.startsWith('base64://') || raw.startsWith('data:image/')) {
      let b64 = '';
      if (raw.startsWith('base64://')) {
        b64 = raw.slice('base64://'.length);
      } else {
        const comma = raw.indexOf(',');
        const head = comma > 0 ? raw.slice(0, comma) : '';
        if (comma < 0 || !head.includes(';base64')) throw new Error('data URI 需为 data:image/...;base64,... 格式');
        b64 = raw.slice(comma + 1);
      }
      const buf = Buffer.from(b64, 'base64');
      return checked(buf, 'base64');
    }
    if (raw.startsWith('http://') || raw.startsWith('https://')) {
      try {
        const res = await safeFetchBuffer(raw, maxBytes, { timeoutMs: 15000 });
        return checked(res && res.buffer, raw);
      } catch (err) {
        throw new Error('图片地址抓取失败：' + (err && err.message ? err.message : String(err)));
      }
    }
    const safePath = assertPathInside(raw, allowedSendImageDirs());
    return checked(fs.readFileSync(safePath), safePath);
  }

  if (act === 'send_cabinet_file') {
    const svc = cabinetDeliveryService || (typeof getCabinetDeliveryService === 'function' ? getCabinetDeliveryService() : null);
    if (!svc || typeof svc.sendToOwner !== 'function') {
      return { ok: false, action: 'send_cabinet_file', sent: false, code: 'cabinet_delivery_unavailable', error: '文件柜发送服务尚未装配，文件未发送' };
    }
    const res = await svc.sendToOwner({ name: args.name, args, ctx, key });
    return { action: 'send_cabinet_file', ...res };
  }

  if (act === 'send_file') {
    const curCfg = getConfig() || cfg || {};
    const ownerQQ = String(curCfg.ownerQQ || '').trim();
    const ownerKey = ownerQQ ? `private:${ownerQQ}` : '';
    if (!ownerQQ || key !== ownerKey) throw new ArtifactError('send_file 只能把受管产物交付到主人本人私聊；其他目标不允许', 'artifact_delivery_owner_only');
    const pathFields = ['filePath', 'file_path', 'path', 'file', 'url', 'fileUrl', 'downloadPath', 'download_path', 'buffer', 'bytes', 'content', 'base64'];
    if (pathFields.some((k) => Object.prototype.hasOwnProperty.call(args, k))) throw new ArtifactError('send_file 只接受受管产物编号与版本，不接受本地或网络路径；请先通过 office 登记产物', 'artifact_path_not_allowed');
    if (typeof onebot?.uploadPrivateFile !== 'function') throw new ArtifactError('当前 OneBot 适配器不支持文件上传，文件未发送', 'qq_file_delivery_unavailable');
    if (!curCfg.snowluma?.enabled) return { ok: false, action: 'send_file', sent: false, simulated: true, code: 'delivery_simulated', error: 'QQ 通道未启用，文件未发送' };

    const linkDeliveryId = String(args.deliveryId || '').trim();
    const linkDelegationId = String(args.delegationId || '').trim();
    const linkWorkItemId = String(args.workItemId || '').trim();
    const hasExplicitRv = args.resultVersion !== undefined && args.resultVersion !== null && args.resultVersion !== '';
    const hasExplicitIv = args.inputVersion !== undefined && args.inputVersion !== null && args.inputVersion !== '';
    const hasDeliveryLink = Boolean(linkDeliveryId || linkDelegationId || linkWorkItemId || hasExplicitRv || hasExplicitIv);

    if (hasDeliveryLink) {
      if (!delegationService || curCfg?.work?.delegation?.enabled !== true || delegationService.isEnabled?.() === false) {
        return { ok: false, action: 'send_file', sent: false, code: 'delegation_disabled', status: 'disabled', deliveryId: linkDeliveryId };
      }
      if (ctx?.isOwner !== true || ctx?.autonomySelf === true) {
        return { ok: false, action: 'send_file', sent: false, code: 'recipient_mismatch', status: 'blocked', deliveryId: linkDeliveryId };
      }
      if (args.artifactId || args.artifact_id) {
        return { ok: false, action: 'send_file', sent: false, code: 'delivery_identity_mismatch', status: 'blocked', deliveryId: linkDeliveryId };
      }
      const ext = delegationService.beginExternalDelivery({
        deliveryId: linkDeliveryId,
        delegationId: linkDelegationId,
        workItemId: linkWorkItemId,
        resultVersion: hasExplicitRv ? args.resultVersion : undefined,
        inputVersion: hasExplicitIv ? args.inputVersion : undefined,
        partKind: 'table_file',
        conversationKey: key,
      });
      if (ext?.alreadyConfirmed) {
        return { ok: true, action: 'send_file', sent: 0, deduplicated: true, status: 'confirmed', deliveryId: ext.delivery.deliveryId, receipt: { file_id: ext.delivery.receiptId } };
      }
      if (!ext?.claimed) {
        return { ok: false, action: 'send_file', sent: false, code: ext?.reason || 'delivery_blocked', status: ext?.delivery?.status || 'blocked', deliveryId: ext?.delivery?.deliveryId || linkDeliveryId };
      }

      const recheck = delegationService.verifyClaimBeforeSend(ext.delivery.deliveryId, ext.claimToken);
      if (!recheck?.ok) {
        return { ok: false, action: 'send_file', sent: false, code: recheck?.reason || 'delivery_blocked', status: recheck?.temporary ? 'pending' : 'blocked', deliveryId: ext.delivery.deliveryId };
      }

      const fname = String(ext.payload?.filename || 'result.csv');
      let raw;
      try {
        raw = await governedSend(ctx, { kind: 'file', target: key }, () => onebot.uploadPrivateFile(recheck.ownerQQ, { file: `base64://${ext.fileBytes.toString('base64')}`, name: fname }));
      } catch (err) {
        if (err?.code === 'governance_stopped' || err?.code === 'governance_denied') {
          delegationService.releaseExternalDelivery(ext.delivery.deliveryId, ext.claimToken, { errorCode: err.code });
        } else {
          const explicitNotSent = err?.notSent === true;
          delegationService.failExternalDelivery(ext.delivery.deliveryId, ext.claimToken, { uncertain: !explicitNotSent, explicitNotSent, errorCode: err?.code || 'delivery_failed' });
        }
        throw err;
      }
      const fileId = String(raw?.file_id || raw?.fileId || raw?.message_id || '').trim();
      if (!fileId) {
        delegationService.failExternalDelivery(ext.delivery.deliveryId, ext.claimToken, { uncertain: true, explicitNotSent: false, errorCode: 'missing_receipt' });
        return { ok: false, action: 'send_file', sent: false, deliveryPending: true, code: 'delivery_unknown', status: 'unknown_frozen', deliveryId: ext.delivery.deliveryId };
      }
      const comp = delegationService.completeExternalDelivery(ext.delivery.deliveryId, ext.claimToken, { receiptId: fileId });
      if (!comp?.ok) {
        return { ok: false, action: 'send_file', sent: false, deliveryPending: true, code: comp?.reason || 'delivery_unknown', status: 'unknown_frozen', deliveryId: ext.delivery.deliveryId };
      }
      const agentName = curCfg.selfName || 'Cetus';
      try {
        socialStore?.appendInbound?.(key, { isSelf: true, sender: agentName, text: `[文件] ${fname}`, plain: `[文件] ${fname}`, messageId: String(raw?.message_id || '') });
        memoryService?.appendSelf?.({ conversationKey: key, speakerName: agentName, text: `[文件] ${fname}` });
      } catch {}
      return { ok: true, action: 'send_file', sent: true, status: 'confirmed', deliveryId: ext.delivery.deliveryId, filename: fname, receipt: { file_id: fileId, ...(raw?.message_id ? { message_id: String(raw.message_id) } : {}) } };
    }

    if (!artifacts || typeof artifacts.readForDownload !== 'function' || typeof artifacts.beginDelivery !== 'function') throw new ArtifactError('受管产物库尚未启用，无法交付文件', 'artifact_store_unavailable');
    const artifactId = String(args.artifactId || args.artifact_id || '').trim();
    if (!artifactId) throw new ArtifactError('send_file 需要受管产物 artifactId（可选 version）', 'invalid_artifact_id');
    const requested = args.version === undefined || args.version === null || args.version === '' ? undefined : args.version;
    const record = await artifacts.readForDownload(artifactId, requested);
    const artifact = record.artifact;
    const agentName = cfg.selfName || 'Cetus';
    const delivery = await artifacts.beginDelivery({ artifact_id: artifact.artifact_id, version: artifact.version, target: 'owner', principal: governor?.principalOf ? governor.principalOf(ctx) : 'owner' });
    const base = { action: 'send_file', deliveryId: delivery.delivery_id, artifactId: artifact.artifact_id, version: artifact.version, filename: artifact.filename, bytes: artifact.bytes, sha256: artifact.sha256, mimeType: artifact.mime_type };
    const uncertainText = (err) => ['TimeoutError', 'AbortError'].includes(err?.name) || /timeout|timed out|超时|abort|fetch failed|network|ECONN|EPIPE|ENOTFOUND|socket|terminated|bad gateway|service unavailable|HTTP 5\d\d/i.test(String(err?.message || err || ''));
    let finalResult = null;
    try {
      finalResult = await governedSend(ctx, { kind: 'file', target: key }, async () => {
        let raw;
        try {
          raw = await onebot.uploadPrivateFile(ownerQQ, { file: `base64://${record.bytes.toString('base64')}`, name: artifact.filename });
        } catch (err) {
          const uncertain = uncertainText(err);
          const code = uncertain ? 'delivery_unknown' : 'delivery_failed';
          const detail = String(err?.message || err || 'unknown').replace(/base64:\/\/[A-Za-z0-9+/=]+/g, '[redacted]').slice(0, 200);
          let saved;
          try { saved = await artifacts.failDelivery(delivery.delivery_id, { uncertain, errorCode: code, errorSummary: uncertain ? '文件上传出现网络或回执异常，无法确认送达；需人工核对，不自动重发' : `文件上传明确失败：${detail}` }); } catch {}
          if (uncertain) return { ok: false, sent: false, deliveryPending: true, code: 'delivery_unknown', status: 'pending', deliveryId: delivery.delivery_id, error: '文件发送结果未知，需核对主人是否收到；不会自动重发' };
          return { ok: false, sent: false, code: 'delivery_failed', status: saved?.status || 'failed', deliveryId: delivery.delivery_id, error: '文件投递失败：' + detail };
        }
        const fileId = String(raw?.file_id || raw?.fileId || '').trim();
        if (!fileId) {
          try { await artifacts.failDelivery(delivery.delivery_id, { uncertain: true, errorCode: 'delivery_unknown', errorSummary: 'OneBot 上传回执缺少 file_id，无法确认是否送达，不自动重发' }); } catch {}
          return { ok: false, sent: false, deliveryPending: true, code: 'delivery_unknown', status: 'pending', deliveryId: delivery.delivery_id, error: '发送结果未知：OneBot 回执缺少 file_id，需核对后由主人决定是否重试' };
        }
        try {
          const stored = await artifacts.completeDelivery(delivery.delivery_id, { file_id: fileId, ...(raw?.message_id ? { message_id: String(raw.message_id) } : {}) });
          return { ok: true, sent: true, action: 'send_file', status: 'confirmed', deliveryId: delivery.delivery_id, artifactId: artifact.artifact_id, version: artifact.version, filename: artifact.filename, mimeType: artifact.mime_type, bytes: artifact.bytes, size: artifact.bytes, sha256: artifact.sha256, receipt: stored.receipt || { file_id: fileId }, messageId: stored.receipt?.message_id || '' };
        } catch (err) {
          try { await artifacts.failDelivery(delivery.delivery_id, { uncertain: true, errorCode: 'receipt_persist_failed', errorSummary: '上传已有回执，但本地投递状态写入失败；需核对，不自动重发' }); } catch {}
          return { ok: false, sent: false, deliveryPending: true, code: 'delivery_unknown', status: 'pending', deliveryId: delivery.delivery_id, error: '上传已有回执但状态保存异常，请核对文件是否收到；不会自动重发' };
        }
      });
    } catch (err) {
      if (err?.code === 'governance_denied' || err?.code === 'governance_stopped') {
        try { await artifacts.failDelivery(delivery.delivery_id, { uncertain: false, errorCode: err.code, errorSummary: '执行治理拒绝，文件未发送' }); } catch {}
      }
      throw err;
    }
    if (!finalResult || finalResult.deliveryPending) return { ...base, ...(finalResult || {}), ok: false, sent: false, status: 'pending', deliveryPending: true, code: finalResult?.code || 'delivery_unknown', error: finalResult?.error || '文件发送结果未知，需主人核对，不自动重发' };
    if (finalResult.ok !== true) return { ...base, ...finalResult, ok: false, sent: false };
    try {
      socialStore?.appendInbound?.(key, { isSelf: true, sender: agentName, text: `[文件] ${artifact.filename}`, plain: `[文件] ${artifact.filename}`, messageId: finalResult.receipt?.message_id || '' });
      memoryService?.appendSelf?.({ conversationKey: key, speakerName: agentName, text: `[文件] ${artifact.filename}` });
    } catch {}
    return { ...base, ...finalResult, ok: true, sent: true, status: 'confirmed', receipt: finalResult.receipt };
  }

  if (act === 'images') {
    const extractCands = (msgObj) => {
      const list = [];
      if (Array.isArray(msgObj?.images)) {
        for (const img of msgObj.images) {
          const c = typeof img === 'string' ? img : (img?.url || img?.file || '');
          if (c) list.push(c);
        }
      }
      if (Array.isArray(msgObj?.message)) {
        for (const seg of msgObj.message) {
          if (seg && (seg.type === 'image' || seg.type === 'mface') && (seg.data?.url || seg.data?.file)) {
            list.push(String(seg.data.url || seg.data.file));
          }
        }
      }
      return [...new Set(list)];
    };

    let mid = String(args.messageId || '').trim();
    let target = mid ? (st.recentMessages || []).find((m) => String(m.messageId) === mid) : null;
    if (!target && !mid) {
      target = [...(st.recentMessages || [])].slice(-5).reverse().find((m) => !m.isSelf && Array.isArray(m.images) && m.images.length > 0) || null;
      if (target?.messageId) mid = String(target.messageId);
    }
    if (!target && cfg.snowluma?.enabled && mid) {
      target=await onebot.getMsg(mid).catch(()=>null);
      const groupId=String(target?.group_id||''),sender=String(target?.sender?.user_id||target?.user_id||'');
      if(target&&((key.startsWith('group:')&&groupId!==key.slice(6))||(key.startsWith('private:')&&(groupId||sender!==key.slice(8)))))target=null;
    }
    if (!target) throw new Error('未找到包含图片的消息');

    // Only one image from a stored, same-conversation inbound message can be written
    // back as a derived caption. External/fallback/media-tool results lack that identity.
    const localSource=(st.recentMessages||[]).find(m=>String(m.messageId)===mid&&!m.isSelf);
    const source=localSource&&Array.isArray(localSource.images)&&localSource.images.length===1&&localSource.userId&&mid
      ? {conversationKey:key,messageId:mid,speakerId:String(localSource.userId),sourceRole:String(cfg.characterId||''),attachmentIds:['qq:'+String(localSource.userId)+':'+mid+':image:0']} : null;
    const safeImages = [];
    const visionImages = [];
    const errors = [];
    const fetchMedia = args.inspect !== false;

    const processCandidates = async (cands) => {
      for (const cand of cands.slice(0, 3)) {
        if (/^https?:\/\//i.test(cand)) {
          try {
            await validateFetchUrl(cand);
            safeImages.push({ type: 'url', url: cand });
            if (fetchMedia) {
              const dl = await safeFetchBuffer(cand, 4 * 1024 * 1024, { timeoutMs: 12000 });
              visionImages.push({
                mime: detectImageMime(dl.buffer),
                base64: dl.buffer.toString('base64'),
                label: `QQ图(${mid || target.seq || 'img'})`,
              });
            }
          } catch (err) {
            errors.push(err?.message ?? String(err));
          }
        } else {
          try {
            const safePath = assertPathInside(cand, [paths.mediaDir, paths.filesDir]);
            safeImages.push({ type: 'file', path: safePath });
            if (fetchMedia) {
              const buf = fs.readFileSync(safePath);
              if (buf.length <= 4 * 1024 * 1024 && looksLikeImageBuffer(buf)) {
                visionImages.push({
                  mime: detectImageMime(buf),
                  base64: buf.toString('base64'),
                  label: path.basename(safePath),
                });
              }
            }
          } catch (err) {
            errors.push(err?.message ?? String(err));
          }
        }
      }
    };

    const directCandidates=extractCands(target);
    await processCandidates(directCandidates);
    if(source&&target===localSource&&directCandidates.length===1&&visionImages.length===1)visionImages[0].memorySource=source;
    if (visionImages.length === 0 && cfg.snowluma?.enabled && mid) {
      const freshTarget = await onebot.getMsg(mid).catch(() => null);
      if(freshTarget&&((key.startsWith('group:')&&String(freshTarget.group_id||'')===key.slice(6))||(key.startsWith('private:')&&!freshTarget.group_id&&String(freshTarget.sender?.user_id||freshTarget.user_id||'')===key.slice(8)))){
        const freshCands = extractCands(freshTarget);
        if (freshCands.length) await processCandidates(freshCands);
      }
    }

    return {
      messageId: mid,
      count: safeImages.length,
      images: safeImages,
      visionAttached: visionImages.length,
      ...(errors.length && visionImages.length === 0 ? { errors } : {}),
      ...(visionImages.length ? { __visionImages: visionImages } : {}),
    };
  }

  async function sendVisualArtifact() {
    const legacyFields = ['filePath', 'file_path', 'path', 'file', 'url', 'fileUrl', 'image', 'imageUrl', 'base64', 'data'];
    if (legacyFields.some((k) => Object.prototype.hasOwnProperty.call(args, k) && args[k] !== undefined && args[k] !== null && args[k] !== '')) {
      return { ok: false, code: 'INVALID_IMAGE_SOURCE', sent: 0, hint: 'artifactId 与 filePath/url/base64 等旧图片来源互斥，只能选择一种。' };
    }
    if (!cfg.qqVisuals?.enabled) return { ok: false, code: 'VISUALS_DISABLED', sent: 0, hint: 'QQ 可视化新功能尚未开启；旧 send_image 不受影响。' };
    if (!visualArtifacts || typeof visualArtifacts.withDeliveryLock !== 'function') return { ok: false, code: 'VISUAL_STORE_UNAVAILABLE', sent: 0, hint: '可视化作品库未装配。' };
    const artifactId = String(args.artifactId ?? args.artifact_id ?? '').trim();
    if (!/^vis_[a-z0-9]{8,48}$/.test(artifactId)) return { ok: false, code: 'NO_ACCESS', sent: 0, hint: '作品不可用。' };
    if (ctx?.autonomySelf || ctx?.workRunId || ctx?.executionSource === 'autonomy' || ctx?.executionSource === 'work' || ctx?.inboxTriage) {
      return { ok: false, code: 'NO_ACCESS', sent: 0, hint: '后台/自主任务只能保存作品，不能主动外发；请在同会话里由主人明确请求后发送。' };
    }
    const currentKey = String(ctx?.conversationKey || '').trim();
    if (!currentKey || currentKey !== key) return { ok: false, code: 'NO_ACCESS', sent: 0, hint: '只能把作品发到当前会话；不能跨角色或跨会话取图。' };
    let revision = args.revision;
    if (revision !== undefined && revision !== null) {
      revision = Number(revision);
      if (!Number.isInteger(revision) || revision < 1) return { ok: false, code: 'NO_ACCESS', sent: 0, hint: '作品不可用。' };
    } else revision = undefined;
    const page = args.page === undefined || args.page === null ? 1 : Number(args.page);
    if (page !== 1) return { ok: false, code: 'INVALID_PAGE', sent: 0, hint: '第一版作品只有第 1 页，不自动拆页外发。' };
    const requestId = String(ctx?.requestMessageId || ctx?.messageId || ctx?.sourceMessageId || '').trim();
    if (!requestId) return { ok: false, code: 'MISSING_REQUEST_ID', sent: 0, hint: '当前调用缺少宿主请求消息ID，无法安全幂等发送；未发送图片。' };
    const role = visualArtifacts.roleOf(ctx, cfg);
    return await visualArtifacts.withDeliveryLock(async () => {
      let resolved;
      try { resolved = visualArtifacts.resolveForSend({ role, conversation: key, artifactId, revision }); }
      catch (err) { return { ok: false, code: (err && err.code) || 'NO_ACCESS', sent: 0, hint: (err && err.hint) || '作品不可用。' }; }
      const meta = resolved.revision;
      const idemKey = VisualArtifactStore.makeDeliveryKey({ role, conversation: key, requestId, artifactId, revision: meta.revision, page: 1, contentHash: meta.contentHash });
      const now = Date.now();
      const prev = visualArtifacts.readDelivery(role, idemKey);
      if (prev) {
        if (prev.state === 'confirmed') return { ok: true, sent: 0, deduplicated: true, status: 'confirmed', messageId: prev.receiptId || '', artifactId, revision: meta.revision };
        if (prev.state === 'pending') return { ok: false, code: 'SEND_IN_PROGRESS', sent: 0, status: 'pending', artifactId, revision: meta.revision, hint: '同一请求正在发送，不会重复发；请稍后以真实回执为准。' };
        if (prev.state === 'unknown') return { ok: false, code: 'SEND_OUTCOME_UNKNOWN', sent: 0, status: 'unknown', artifactId, revision: meta.revision, hint: '上一次发送结果未知（超时/网络/缺回执），不会自动补发；请以实际聊天为准。' };
        if (prev.state === 'failed') return { ok: false, code: prev.errorCode || 'SEND_FAILED', sent: 0, status: 'failed', deduplicated: true, artifactId, revision: meta.revision, hint: '同一请求上次发送失败，不会自动重发；确认后再发起新的请求。' };
        if (prev.state === 'simulated') return { ok: true, simulated: true, sent: 0, deduplicated: true, status: 'simulated', artifactId, revision: meta.revision };
      }
      const baseRec = { artifactId, revision: meta.revision, contentHash: meta.contentHash, page: 1, createdAt: now, updatedAt: now };
      if (!cfg.snowluma?.enabled) {
        // 与原 send_image 的模拟语义一致：不算门禁/额度，不标已送达/不写假回执。
        visualArtifacts.writeDelivery(role, idemKey, { ...baseRec, state: 'simulated' });
        return { ok: true, simulated: true, sent: 0, status: 'simulated', artifactId, revision: meta.revision, width: meta.width, height: meta.height };
      }
      const pending = { ...baseRec, state: 'pending' };
      visualArtifacts.writeDelivery(role, idemKey, pending);
      const seg = { type: 'image', data: { file: 'base64://' + resolved.buffer.toString('base64') } };
      const targetId = key.replace(/^(group|private):/, '');
      let res;
      try {
        res = await governedSend(ctx, { kind: 'image', target: key }, () => key.startsWith('group:') ? onebot.sendGroupMsg(targetId, [seg]) : onebot.sendPrivateMsg(targetId, [seg]));
      } catch (err) {
        const uncertain = looksUncertainSendError(err);
        const state = uncertain ? 'unknown' : 'failed';
        const errorCode = uncertain ? 'SEND_OUTCOME_UNKNOWN' : String((err && err.code) || 'SEND_FAILED').slice(0, 64);
        visualArtifacts.writeDelivery(role, idemKey, { ...pending, state, updatedAt: Date.now(), errorCode });
        return { ok: false, code: errorCode, sent: 0, status: state, artifactId, revision: meta.revision, error: String((err && err.message) || err).slice(0, 160), hint: uncertain ? '发送结果未知（超时/网络中断），不会自动补发；请以实际聊天为准。' : '发送失败，未标记为已送达；同一请求不会自动重发。' };
      }
      if (res && res.simulated === true) {
        visualArtifacts.writeDelivery(role, idemKey, { ...pending, state: 'simulated', updatedAt: Date.now() });
        return { ok: true, simulated: true, sent: 0, status: 'simulated', artifactId, revision: meta.revision };
      }
      const receiptId = res && (typeof res.message_id === 'string' || typeof res.message_id === 'number') ? String(res.message_id).trim() : '';
      if (!receiptId) {
        visualArtifacts.writeDelivery(role, idemKey, { ...pending, state: 'unknown', updatedAt: Date.now(), errorCode: 'RECEIPT_MISSING' });
        return { ok: false, code: 'RECEIPT_MISSING', sent: 0, status: 'unknown', artifactId, revision: meta.revision, hint: '发送接口返回缺少有效消息回执，不能标成已送达；不会自动补发。' };
      }
      visualArtifacts.writeDelivery(role, idemKey, { ...pending, state: 'confirmed', updatedAt: Date.now(), receiptId });
      try {
        socialStore.appendInbound(key, { isSelf: true, sender: cfg.selfName || 'Cetus', text: '[图片]', plain: '[图片]', messageId: receiptId });
        memoryService?.appendSelf({ conversationKey: key, speakerName: cfg.selfName || 'Cetus', text: '[图片]' });
      } catch {}
      return { ok: true, sent: 1, status: 'confirmed', deduplicated: false, messageId: receiptId, artifactId, revision: meta.revision, width: meta.width, height: meta.height };
    });
  }

  if (act === 'send_image') {
    const hasArtifactArg = (args.artifactId !== undefined && args.artifactId !== null) || (args.artifact_id !== undefined && args.artifact_id !== null);
    if (hasArtifactArg) return await sendVisualArtifact();
    const imageSource = String(args.filePath || args.url || args.image || args.imageUrl || args.path || args.base64 || '').trim();
    const loaded = await loadOutboundImage(imageSource);
    const buf = loaded.buffer;
    if (!cfg.snowluma?.enabled) return { ok: true, simulated: true, filePath: loaded.from, source: loaded.from };
    const seg = { type: 'image', data: { file: `base64://${buf.toString('base64')}` } };
    const targetId = key.replace(/^(group|private):/, '');
    const res = await governedSend(ctx, { kind: 'image', target: key }, () => key.startsWith('group:') ? onebot.sendGroupMsg(targetId, [seg]) : onebot.sendPrivateMsg(targetId, [seg]));
    socialStore.appendInbound(key, {
      isSelf: true,
      sender: cfg.selfName || 'Cetus',
      text: '[图片]',
      plain: '[图片]',
      messageId: res?.message_id || '',
    });
    memoryService?.appendSelf({
      conversationKey: key,
      speakerName: cfg.selfName || 'Cetus',
      text: '[图片]',
    });
    return { ok: true, sent: 1, messageId: res?.message_id || '', source: loaded.from };
  }

  if (act === 'read_file') {
    let mid = String(args.messageId || '').trim();
    let target = mid ? (st.recentMessages || []).find((m) => String(m.messageId) === mid) : null;
    if (!target && !mid) {
      target = [...(st.recentMessages || [])].slice(-5).reverse().find((m) => !m.isSelf && Array.isArray(m.files) && m.files.length > 0) || null;
      if (target?.messageId) mid = String(target.messageId);
    }
    if (!target && cfg.snowluma?.enabled && mid) {
      target = await onebot.getMsg(mid).catch(() => null);
    }
    const extractFiles = (m) => {
      const out = [];
      if (Array.isArray(m?.files)) out.push(...m.files);
      if (Array.isArray(m?.message)) {
        for (const seg of m.message) {
          if (seg?.type === 'file' && seg.data) {
            out.push({
              name: String(seg.data.name || seg.data.file || '未命名文件'),
              size: Number(seg.data.file_size || seg.data.size || 0) || 0,
              fileId: String(seg.data.file_id || seg.data.id || ''),
              url: String(seg.data.url || seg.data.file_url || ''),
              busid: seg.data.busid ?? '',
              fileHash: String(seg.data.file_hash || ''),
            });
          }
        }
      }
      return out;
    };
    let files = extractFiles(target);
    if ((!files.length || !files[0]?.url) && cfg.snowluma?.enabled && mid) {
      const fresh = await onebot.getMsg(mid).catch(() => null);
      const freshFiles = extractFiles(fresh);
      if (freshFiles.length) files = freshFiles;
    }
    if (!files.length) throw new Error('未找到包含文件附件的消息');
    const f = files[0];
    let fileUrl = String(f.url || '').trim();
    if (!fileUrl && f.fileId && cfg.snowluma?.enabled) {
      const isGroup = key.startsWith('group:');
      const urlRes = isGroup
        ? await onebot.getGroupFileUrl(key.replace('group:', ''), f.fileId, f.busid).catch(() => null)
        : await onebot.getPrivateFileUrl(key.replace('private:', ''), f.fileId, f.fileHash).catch(() => null);
      if (urlRes?.url) fileUrl = String(urlRes.url);
    }
    let docBuf;
    if (/^base64:\/\//i.test(fileUrl)) {
      docBuf = Buffer.from(fileUrl.slice(9), 'base64');
    } else if (/^https?:\/\//i.test(fileUrl)) {
      const dl = await safeFetchBuffer(fileUrl, 32 * 1024 * 1024, { allowNonImage: true, timeoutMs: 25000 });
      docBuf = dl.buffer;
    } else if (fileUrl) {
      const safePath = assertPathInside(fileUrl, [paths.mediaDir, paths.filesDir]);
      docBuf = fs.readFileSync(safePath);
    } else {
      throw new Error(`找不到文件「${f.name}」的下载地址`);
    }
    if (isAudioFileName(f.name)) {
      const maxBytes = Number(cfg.audio?.maxBytes) || DEFAULT_VOICE_MAX_BYTES;
      const maxKeep = Number(cfg.audio?.maxKeepFiles) || 80;
      const ext = audioExtOf(f.name) || '.mp3';
      const saved = saveVoiceBuffer(paths, docBuf, { prefix: 'file', ext, maxBytes, maxKeep });
      const tr = await transcribeAudio({
        buffer: docBuf,
        filePath: saved.file,
        fileName: f.name,
        cfg,
        paths,
        language: args.language || '',
      });
      return {
        ...tr,
        messageId: mid,
        sourceKind: 'audio_file',
        fileName: f.name,
        kind: 'audio',
        kindLabel: `音频文件（${ext.slice(1)}）`,
        note: '不要把内部文件路径发给对方',
      };
    }
    const parsed = await extractDocument({
      buffer: docBuf,
      fileName: f.name,
      maxChars: Number(args.maxChars) || 12000,
      maxPages: Number(args.maxPages) || 15,
      maxRows: Number(args.maxRows) || 250,
      startPage: args.startPage,
      endPage: args.endPage,
    });
    if (!parsed.ok) {
      if (parsed.suspectScan) {
        return {
          ok: false,
          messageId: mid,
          fileName: f.name,
          kind: parsed.kind,
          kindLabel: parsed.kindLabel,
          suspectScan: true,
          meta: parsed.meta,
          error: parsed.error,
          hint: parsed.hint,
        };
      }
      throw new Error(parsed.error || `无法解析文件 ${f.name}`);
    }
    let spillMeta = {};
    if (parsed.clipped && spillStore && parsed.fullText) {
      const sp = spillStore.write(parsed.fullText, { tool: 'qq', action: 'read_file', file: f.name });
      spillMeta = {
        spillId: sp.id,
        spillHint: `全文共 ${sp.totalChars} 字已落盘，可调 media(action="spill_read", id="${sp.id}", offset=${parsed.text.length}, maxChars=8000) 分段续读。`,
      };
    }
    return {
      ok: true,
      messageId: mid,
      fileName: f.name,
      kind: parsed.kind,
      kindLabel: parsed.kindLabel,
      chars: parsed.chars,
      clipped: parsed.clipped,
      ...spillMeta,
      meta: parsed.meta,
      ...(parsed.suspectScan ? { suspectScan: true, warning: parsed.warning, hint: parsed.hint } : {}),
      text: parsed.text,
    };
  }

  if (act === 'transcribe_audio') {
    const extractRecords = (m) => {
      const out = [];
      if (Array.isArray(m?.records)) out.push(...m.records);
      if (Array.isArray(m?.message)) {
        for (const seg of m.message) {
          if (seg?.type === 'record' && seg.data) {
            out.push({
              file: String(seg.data.file || ''),
              fileId: String(seg.data.file_id || seg.data.id || ''),
              url: String(seg.data.url || seg.data.file_url || ''),
            });
          }
        }
      }
      return out;
    };
    const extractAudioFiles = (m) => {
      const out = [];
      if (Array.isArray(m?.files)) {
        for (const f of m.files) {
          if (isAudioFileName(f?.name)) out.push(f);
        }
      }
      if (Array.isArray(m?.message)) {
        for (const seg of m.message) {
          if (seg?.type === 'file' && seg.data) {
            const name = String(seg.data.name || seg.data.file || '');
            if (isAudioFileName(name)) {
              out.push({
                name,
                size: Number(seg.data.file_size || seg.data.size || 0) || 0,
                fileId: String(seg.data.file_id || seg.data.id || ''),
                url: String(seg.data.url || seg.data.file_url || ''),
                busid: seg.data.busid ?? '',
                fileHash: String(seg.data.file_hash || ''),
              });
            }
          }
        }
      }
      return out;
    };

    let mid = String(args.messageId || '').trim();
    let target = mid ? (st.recentMessages || []).find((m) => String(m.messageId) === mid) : null;
    if (!target && !mid) {
      target = [...(st.recentMessages || [])].slice(-5).reverse().find((m) => (
        !m.isSelf && ((Array.isArray(m.records) && m.records.length > 0) || extractAudioFiles(m).length > 0)
      )) || null;
      if (target?.messageId) mid = String(target.messageId);
    }
    if (!target && cfg.snowluma?.enabled && mid) {
      target = await onebot.getMsg(mid).catch(() => null);
    }
    if (!target && !mid) {
      throw new Error('未找到包含语音或音频文件的消息');
    }

    let records = extractRecords(target);
    let audioFiles = extractAudioFiles(target);
    if (!records.length && !audioFiles.length && cfg.snowluma?.enabled && mid) {
      const fresh = await onebot.getMsg(mid).catch(() => null);
      records = extractRecords(fresh);
      audioFiles = extractAudioFiles(fresh);
    }

    const maxBytes = Number(cfg.audio?.maxBytes) || DEFAULT_VOICE_MAX_BYTES;
    const maxKeep = Number(cfg.audio?.maxKeepFiles) || 80;
    const wantEvents = args.withEvents === true;

    if (records.length || (!audioFiles.length && mid)) {
      let recordText = '';
      if (cfg.snowluma?.enabled && mid) {
        try {
          const rt = await onebot.getRecordText(mid);
          const txt = extractRecordTextResult(rt);
          if (txt) {
            recordText = txt;
            if (!wantEvents) {
              return {
                ok: true,
                messageId: mid,
                sourceKind: 'voice',
                provider: 'snowluma:get_record_text',
                text: txt,
                note: '不要把内部文件路径发给对方',
              };
            }
          }
        } catch {}
      }

      const rec = records[0] || {};
      const candidates = voiceGatewayCandidates(rec);
      let buf = null;
      let resolvedName = 'qq.wav';
      let ext = '.wav';

      if (cfg.snowluma?.enabled && candidates.length) {
        for (const cand of candidates) {
          try {
            const gw = await onebot.getRecord(cand, 'wav');
            const b64 = String(gw?.base64 || gw?.data?.base64 || '').trim();
            if (b64) {
              buf = Buffer.from(b64.replace(/^data:[^,]+,/, ''), 'base64');
              resolvedName = `${cand}.wav`;
              ext = '.wav';
              break;
            }
          } catch {}
        }
      }
      if (!buf) {
        const url = String(rec.url || '').trim();
        const fileSpec = String(rec.file || '').trim();
        if (/^https?:\/\//i.test(url)) {
          const dl = await safeFetchBuffer(url, maxBytes, { allowNonImage: true, timeoutMs: 25000 });
          buf = dl.buffer;
          ext = audioExtOf(url) || '.amr';
          resolvedName = `qq${ext}`;
        } else if (/^https?:\/\//i.test(fileSpec)) {
          const dl = await safeFetchBuffer(fileSpec, maxBytes, { allowNonImage: true, timeoutMs: 25000 });
          buf = dl.buffer;
          ext = audioExtOf(fileSpec) || '.amr';
          resolvedName = `qq${ext}`;
        } else if (fileSpec.startsWith('base64://')) {
          buf = Buffer.from(fileSpec.slice(9), 'base64');
          ext = '.amr';
          resolvedName = 'qq.amr';
        }
      }
      if (!buf || !buf.length) {
        if (recordText) {
          return {
            ok: true,
            messageId: mid,
            sourceKind: 'voice',
            provider: 'snowluma:get_record_text',
            text: recordText,
            audioEvents: { ok: false, code: 'audio.voice_fetch_failed', error: '未能取到语音音频波形用于音效分析' },
            note: '不要把内部文件路径发给对方',
          };
        }
        return {
          ok: false,
          messageId: mid,
          sourceKind: 'voice',
          code: 'audio.voice_fetch_failed',
          error: '没能取到可转写的语音数据',
          hint: '可以让对方重发一条语音，或直接打字说明。',
        };
      }
      const saved = saveVoiceBuffer(paths, buf, { prefix: 'qq', ext, maxBytes, maxKeep });
      const tr = recordText
        ? {
            ok: true,
            provider: 'snowluma:get_record_text',
            text: recordText,
            savedFile: saved.file,
            format: ext.replace(/^\./, ''),
            bytes: buf.length,
          }
        : await transcribeAudio({
            buffer: buf,
            filePath: saved.file,
            fileName: resolvedName,
            cfg,
            paths,
            language: args.language || '',
            onebot: cfg.snowluma?.enabled ? onebot : null,
            messageId: mid,
            isRecord: true,
            voiceCandidates: candidates,
          });
      const audioEvents = wantEvents
        ? await analyzeAudioEvents({
            buffer: buf,
            filePath: saved.file,
            fileName: resolvedName,
            cfg,
            prompt: String(args.prompt || ''),
          })
        : undefined;
      return {
        ...tr,
        ...(audioEvents ? { audioEvents } : {}),
        messageId: mid,
        sourceKind: 'voice',
        note: '不要把内部文件路径发给对方',
      };
    }

    if (!audioFiles.length) {
      throw new Error('未找到可转写的语音或音频文件');
    }

    const af = audioFiles[0];
    let audioUrl = String(af.url || '').trim();
    if (!audioUrl && af.fileId && cfg.snowluma?.enabled) {
      const isGroup = key.startsWith('group:');
      const urlRes = isGroup
        ? await onebot.getGroupFileUrl(key.replace('group:', ''), af.fileId, af.busid).catch(() => null)
        : await onebot.getPrivateFileUrl(key.replace('private:', ''), af.fileId, af.fileHash).catch(() => null);
      if (urlRes?.url) audioUrl = String(urlRes.url);
    }
    if (!audioUrl && /^https?:\/\//i.test(String(af.file || ''))) {
      audioUrl = String(af.file).trim();
    }
    let audioBuf = null;
    if (/^base64:\/\//i.test(audioUrl)) {
      audioBuf = Buffer.from(audioUrl.slice(9), 'base64');
    } else if (/^https?:\/\//i.test(audioUrl)) {
      const dl = await safeFetchBuffer(audioUrl, maxBytes, { allowNonImage: true, timeoutMs: 25000 });
      audioBuf = dl.buffer;
    } else if (audioUrl) {
      const safePath = assertPathInside(audioUrl, [paths.mediaDir, paths.filesDir]);
      audioBuf = fs.readFileSync(safePath);
    }
    if (!audioBuf || !audioBuf.length) {
      return {
        ok: false,
        messageId: mid,
        sourceKind: 'audio_file',
        fileName: af.name,
        code: 'audio.file_fetch_failed',
        error: `没能取到音频文件「${af.name}」的内容`,
        hint: '确认文件未过期，或请对方重新发送一次。',
      };
    }
    const ext = audioExtOf(af.name) || '.mp3';
    const saved = saveVoiceBuffer(paths, audioBuf, { prefix: 'file', ext, maxBytes, maxKeep });
    const tr = await transcribeAudio({
      buffer: audioBuf,
      filePath: saved.file,
      fileName: af.name,
      cfg,
      paths,
      language: args.language || '',
    });
    const audioEvents = wantEvents
      ? await analyzeAudioEvents({
          buffer: audioBuf,
          filePath: saved.file,
          fileName: af.name,
          cfg,
          prompt: String(args.prompt || ''),
        })
      : undefined;
    return {
      ...tr,
      ...(audioEvents ? { audioEvents } : {}),
      messageId: mid,
      sourceKind: 'audio_file',
      fileName: af.name,
      note: '不要把内部文件路径发给对方',
    };
  }

  throw new Error(`未知 media 动作：${act}`);
}
