import fs from 'node:fs';
import path from 'node:path';
import { assertOutboundSafe, checkPermission, assertPathInside } from '../../core/security/guards.js';
import { validateFetchUrl, safeFetchBuffer, looksLikeImageBuffer } from '../../core/security/safe-fetch.js';
import { characterPaths } from '../../core/paths.js';
import { extractDocument } from '../media/doc-extract.js';
import { parseTodoDueAt } from './todo-time.js';
import {
  DEFAULT_VOICE_MAX_BYTES,
  audioExtOf,
  extractRecordTextResult,
  isAudioFileName,
  saveVoiceBuffer,
  transcribeAudio,
  voiceGatewayCandidates,
} from '../media/audio-transcribe.js';

function detectImageMime(buf) {
  if (!buf || buf.length < 12) return 'image/jpeg';
  if (buf[0] === 0x89 && buf[1] === 0x50) return 'image/png';
  if (buf[0] === 0x47 && buf[1] === 0x49) return 'image/gif';
  if (buf[0] === 0x52 && buf[1] === 0x49) return 'image/webp';
  return 'image/jpeg';
}
import { atomicWriteJson } from '../../core/config.js';
import { closeGate, assessConversationClosure, makeClosureRecord } from '../../core/social-v2/index.js';
import { normalizeAutonomyConfig } from '../../core/autonomy/store.js';
import { nowInfo } from '../../core/time-format.js';
import { ArtifactError } from '../../core/artifacts/store.js';

function readJsonList(file, fallback = []) {
  if (!fs.existsSync(file)) return fallback;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed;
  } catch {
    return fallback;
  }
}

export function createQqTool({ paths, getConfig, socialStore, waitQueue, stickers, slang, memoryService, onebot, outboxPush, spillStore = null, inboxStore = null, eventBus = null, getEventBus = null, autonomyStore = null, governor = null, artifacts = null }) {
  const contactsFile = path.join(paths.stateDir, 'contacts.json');
  const todosFile = path.join(paths.stateDir, 'todos.json');
  const askOwnerFile = path.join(paths.stateDir, 'owner-questions.json');

  function requireToken(st, token) {
    if (!token || String(token) !== String(st.agentToken)) {
      throw new Error('会话令牌无效或缺失：请传唤醒提示里【会话令牌】的值');
    }
  }

  function autonomyTargetAllowed(targetKey, cfg = {}) {
    const raw = String(targetKey || '');
    const idx = raw.indexOf(':');
    if (idx < 0) return false;
    const kind = raw.slice(0, idx);
    const id = raw.slice(idx + 1);
    const deny = new Set((Array.isArray(cfg.qq?.denyUsers) ? cfg.qq.denyUsers : []).map(String));
    if (deny.has(id)) return false;
    if (kind === 'group') return (Array.isArray(cfg.qq?.allowGroups) ? cfg.qq.allowGroups : []).map(String).includes(id);
    if (kind === 'private') {
      const list = [cfg.ownerQQ, ...(Array.isArray(cfg.qq?.allowPrivates) ? cfg.qq.allowPrivates : [])].filter(Boolean).map(String);
      return list.includes(id);
    }
    return false;
  }

  function normalizeConversationKey(raw) {
    const s = String(raw || '').trim();
    if (!s) return '';
    const fixed = s.replace(/^(group|private)_(\d{4,15})$/i, (_, p, id) => `${p.toLowerCase()}:${id}`);
    if (!/^(private|group):[A-Za-z0-9_-]{1,64}$/.test(fixed)) {
      throw new Error(`会话 key 格式无效（${s}）：必须为 "group:<群号>" 或 "private:<QQ号>"`);
    }
    return fixed;
  }

  function requireSessionAuth(targetKey, targetSt, token, ctx = {}) {
    const currentKey = String(ctx.conversationKey || '').trim();
    if (!currentKey && ctx.autonomySelf) {
      if (!autonomyTargetAllowed(targetKey, getConfig())) {
        throw new Error('自主活动只能联系白名单内的联系人/群');
      }
      return;
    }
    const isCross = Boolean(currentKey && targetKey !== currentKey);
    if (isCross) {
      if (!ctx.isOwner) {
        throw new Error('权限不足：非主人会话不允许跨会话操作其他群聊或私聊');
      }
      if (!token) return;
      if (String(token) === String(targetSt.agentToken)) return;
      const curSt = socialStore.get(currentKey);
      if (String(token) === String(curSt.agentToken)) return;
      throw new Error('会话令牌无效：跨会话发送时请传当前主人会话令牌或省略 token');
    }
    if (!currentKey && ctx.isOwner) {
      if (!token || String(token) === String(targetSt.agentToken)) return;
    }
    requireToken(targetSt, token);
  }

  function allowedSendImageDirs() {
    const curCfg = getConfig();
    const charImgDir = path.join(characterPaths(paths, curCfg.characterId || 'deepseek').dir, 'images');
    return [paths.mediaDir, paths.filesDir, charImgDir];
  }

  function outboundImageMaxBytes() {
    return 8 * 1024 * 1024;
  }

  async function loadOutboundImage(source) {
    const raw = String(source || '').trim();
    if (!raw) {
      throw new Error('send_image 需要图片来源：filePath=本地图片，url=http(s) 图片地址，也支持 base64:// 或 data:image/...;base64,...');
    }
    const maxBytes = outboundImageMaxBytes();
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

  function resolveStickerImageSeg(fileSpec) {
    const raw = String(fileSpec || '').trim();
    if (/^(?:base64:\/\/|https?:\/\/)/i.test(raw)) {
      return { type: 'image', data: { file: raw } };
    }
    try {
      const safePath = assertPathInside(raw, [paths.stateDir, paths.mediaDir, paths.filesDir]);
      if (fs.existsSync(safePath)) {
        const buf = fs.readFileSync(safePath);
        if (looksLikeImageBuffer(buf)) {
          return { type: 'image', data: { file: `base64://${buf.toString('base64')}` } };
        }
      }
    } catch {}
    return { type: 'image', data: { file: raw } };
  }

  function protectedIdsOf(cfg) {
    const ids = [];
    if (cfg.ownerQQ) ids.push(String(cfg.ownerQQ));
    return ids;
  }

  // 每次真正落到 OneBot 的消息/动作由宿主治理器计一次；simulated 不占额度，失败由治理器回滚。
  async function governedSend(ctx, meta, fn) {
    if (governor && typeof governor.runSend === 'function') return await governor.runSend(ctx || {}, meta, fn);
    return await fn();
  }

  async function dispatchTextOrSegments(key, text, { replyToMessageId = '', atUserId = '', extraSegments = [] } = {}, ctx = {}) {
    const cfg = getConfig();
    assertOutboundSafe(text, {
      protectedIds: protectedIdsOf(cfg),
      surface: 'QQ 消息',
      allowKnownIds: key === `private:${cfg.ownerQQ}`,
    });

    const segs = [];
    if (replyToMessageId) segs.push({ type: 'reply', data: { id: String(replyToMessageId) } });
    if (atUserId) segs.push({ type: 'at', data: { qq: String(atUserId) } });
    if (String(text || '').trim()) segs.push({ type: 'text', data: { text: String(text) } });
    for (const seg of Array.isArray(extraSegments) ? extraSegments : []) {
      if (seg && seg.type) segs.push(seg);
    }

    const isGroup = key.startsWith('group:');
    const targetId = key.replace(/^(group|private):/, '');
    if (!cfg.snowluma?.enabled) {
      return { simulated: true, key, text };
    }
    try {
      const res = await governedSend(ctx, { kind: 'message', target: key }, () => isGroup
        ? onebot.sendGroupMsg(targetId, segs)
        : onebot.sendPrivateMsg(targetId, segs));
      return { sent: true, key, messageId: res?.message_id || '' };
    } catch (err) {
      // 被额度/急停拒绝不是网络抖动：不能塞进 outbox 等定时器绕过治理。
      if (outboxPush && err?.code !== 'governance_denied' && err?.code !== 'governance_stopped') {
        outboxPush({ key, text, replyToMessageId, atUserId, error: err?.message ?? String(err), executionPrincipal: governor?.principalOf ? governor.principalOf(ctx) : 'owner' });
      }
      throw err;
    }
  }

  return async function executeQq(args = {}, ctx = {}) {
    const cfg = getConfig();
    const act = String(args.action || '').trim().toLowerCase();
    const explicitKeyRaw = String(
      args.key
      || (act !== 'todo' ? (args.target || '') : '')
      || (args.groupId || args.group_id ? `group:${String(args.groupId || args.group_id).trim()}` : ''),
    ).trim();
    let key = explicitKeyRaw
      ? normalizeConversationKey(explicitKeyRaw)
      : String(ctx.conversationKey || '').trim();
    if (!act) throw new Error('qq 工具缺少 action 参数（可用 tool_help(topic="qq") 查看）');
    // 自主任务没有当前对话会话；send_file 仅允许主人本人，省略 key 时也只能解析为主人私聊。
    if (!key && act === 'send_file' && ctx?.autonomySelf) {
      const autoDeliveryOwner = String(cfg.ownerQQ || '').trim();
      if (autoDeliveryOwner) key = `private:${autoDeliveryOwner}`;
    }

    if (act === 'contacts') {
      checkPermission(ctx, 'owner');
      const data = readJsonList(contactsFile, { contacts: [] });
      const list = Array.isArray(data) ? data : (data.contacts || []);
      return { total: list.length, contacts: list.slice(0, 50) };
    }

    if (act === 'todo') {
      const data = readJsonList(todosFile, { items: [] });
      const items = Array.isArray(data.items) ? data.items : (Array.isArray(data) ? data : []);
      const mode = String(args.actionMode || 'list').toLowerCase();
      if (mode === 'list') {
        const wantStatus = String(args.status || '').trim().toLowerCase();
        const filtered = wantStatus ? items.filter((x) => String(x.status || '').toLowerCase() === wantStatus) : items;
        return { items: filtered.slice(0, 30) };
      }
      if (mode === 'add') {
        checkPermission(ctx, 'trusted');
        const parsedDue = parseTodoDueAt(args.dueAt);
        if (!parsedDue.ok) {
          throw new Error(`${parsedDue.error}${parsedDue.hint ? `（${parsedDue.hint}）` : ''}`);
        }
        let targetKey = String(args.target || '').trim();
        if (/^\d{5,15}$/.test(targetKey)) targetKey = `private:${targetKey}`;
        if (targetKey && !/^(private|group):\d{5,15}$/.test(targetKey)) {
          throw new Error('待办提醒 target 必须为 private:<QQ> 或 group:<群号>');
        }
        const next = {
          id: 'td-' + Date.now().toString(36),
          text: String(args.text || '').slice(0, 200),
          dueAt: parsedDue.iso || '',
          dueLabel: parsedDue.label || '',
          target: targetKey || '',
          by: ctx.peerId || key,
          status: 'pending',
          createdAt: Date.now(),
        };
        if (!next.text) throw new Error('待办内容不能为空');
        items.unshift(next);
        atomicWriteJson(todosFile, { items });
        return { ok: true, added: next };
      }
      if (mode === 'done' || mode === 'cancel') {
        checkPermission(ctx, 'trusted');
        const idx = items.findIndex((x) => x.id === args.id);
        if (idx < 0) throw new Error('未找到该待办 id');
        items[idx].status = mode === 'cancel' ? 'cancelled' : 'done';
        items[idx][mode === 'cancel' ? 'cancelledAt' : 'doneAt'] = Date.now();
        atomicWriteJson(todosFile, { items });
        return { ok: true, item: items[idx] };
      }
      throw new Error('未知 todo actionMode（支持 list / add / done / cancel）');
    }

    if (act === 'ask_owner') {
      if (cfg.capabilities?.askOwner === false) throw new Error('「替人问主人」能力已被控制台关闭');
      const mode = String(args.actionMode || 'ask').toLowerCase();
      const data = readJsonList(askOwnerFile, { items: [] });
      const items = Array.isArray(data.items) ? data.items : [];
      if (mode === 'list') {
        checkPermission(ctx, 'owner');
        const wantStatus = String(args.status || '').trim().toLowerCase();
        return {
          items: items.filter((x) => !wantStatus || String(x.status || '') === wantStatus).slice(0, 30),
        };
      }
      if (mode === 'answer') {
        checkPermission(ctx, 'owner');
        const qid = String(args.questionId || args.id || '').trim();
        const ans = String(args.answer || args.text || '').trim();
        if (!qid || !ans) throw new Error('回复请示需要提供 questionId 与 answer');
        const idx = items.findIndex((x) => x.id === qid);
        if (idx < 0) throw new Error(`未找到请示编号 ${qid}`);
        items[idx].status = 'answered';
        items[idx].answer = ans.slice(0, 500);
        items[idx].answeredAt = Date.now();
        atomicWriteJson(askOwnerFile, { items: items.slice(0, 50) });
        const bus = (typeof getEventBus === 'function' ? getEventBus() : null) || eventBus;
        if (bus && items[idx].fromKey) {
          bus.enqueue({
            sessionKey: items[idx].fromKey === `private:${cfg.ownerQQ}` ? 'owner:private' : `qq:${items[idx].fromKey}`,
            conversationKey: items[idx].fromKey,
            category: 'qq',
            audience: items[idx].fromKey.startsWith('group:') ? 'group' : 'private',
            isOwner: items[idx].fromKey === `private:${cfg.ownerQQ}`,
            trusted: true,
            eventType: 'qq:ask_owner_answered',
            eventSummary: `主人回复了请示 #${qid}（原问题：${items[idx].question}）→ 主人答复：${items[idx].answer}。请用自然语气在当前会话转达答复。`,
            queryText: items[idx].answer,
          });
        }
        return { ok: true, item: items[idx], queuedBack: Boolean(bus && items[idx].fromKey) };
      }

      const question = String(args.question || args.text || '').trim();
      if (!question) throw new Error('提问内容不能为空');
      const rec = {
        id: 'q-' + Math.random().toString(36).slice(2, 7),
        fromKey: key,
        fromPeer: ctx.peerId || '',
        question: question.slice(0, 300),
        status: 'pending',
        createdAt: Date.now(),
      };
      items.unshift(rec);
      atomicWriteJson(askOwnerFile, { items: items.slice(0, 50) });
      inboxStore?.ingest?.({
        source: 'qq',
        channelKey: key || 'qq:ask_owner',
        kind: 'ask_owner',
        dedupKey: `ask_owner:${rec.id}`,
        senderId: String(ctx.peerId || ''),
        senderName: String(key || '非主人会话'),
        summary: `[替人问主人 #${rec.id}] ${rec.question}`,
        detail: `来自 ${key}，请回复「回复 ${rec.id} <你的答复>」或在控制台回复。`,
        ref: { questionId: rec.id, fromKey: key },
        audience: 'owner',
        priority: 'urgent',
        status: 'pending',
      });
      if (cfg.ownerQQ && cfg.snowluma?.enabled) {
        await dispatchTextOrSegments(`private:${cfg.ownerQQ}`, `[替人问主人 #${rec.id}]（来自 ${key}）：${rec.question}\n可直接私聊回复：「回复 ${rec.id} 你的答复」`, {}, ctx);
      }
      return { ok: true, questionId: rec.id, notifiedOwner: Boolean(cfg.ownerQQ) };
    }

    if (act === 'stickers_list') {
      const list = stickers.search({ q: args.query || args.q || '', emotion: args.emotion || '', limit: Number(args.limit) || 20 });
      return { count: list.length, stickers: list.map((s) => ({ id: s.id, emotion: s.emotion, remark: s.remark, content: s.content })) };
    }

    if (act === 'slang_query') {
      return { items: slang.query(args.query || args.term || '') };
    }

    if (act === 'slang_submit') {
      return slang.submit({ term: args.term, context: args.context, by: key });
    }

    if (act === 'status') {
      if (!cfg.snowluma?.enabled) return { ok: true, simulated: true, selfName: cfg.selfName || 'Cetus' };
      return await onebot.checkLoginStatus({ fresh: true });
    }

    if (act === 'now') {
      // 只读时钟：模型心算「现在几点 / 昨天几号 / 今天星期几」经常错，直接给准确的。
      // 不吃权限、不写数据、不发消息，任何会话都能问。
      return { ok: true, ...nowInfo(args.at ? Number(args.at) : undefined) };
    }

    if (act === 'list_groups') {
      checkPermission(ctx, 'owner');
      if (!cfg.snowluma?.enabled) return { simulated: true, groups: [] };
      const data = await onebot.call('get_group_list', {});
      const list = Array.isArray(data) ? data : (data?.data || []);
      return {
        count: list.length,
        groups: list.map((g) => ({ group_id: g.group_id, group_name: g.group_name, member_count: g.member_count })),
      };
    }

    if (!key) throw new Error('该 QQ 操作需要传入会话 key（格式如 group:<群号> 或 private:<QQ号>）');
    key = normalizeConversationKey(key);
    const st = socialStore.get(key);
    requireSessionAuth(key, st, args.token, ctx);

    if (act === 'send_file') {
      // 只交付受管产物：模型给产物编号，宿主从 ArtifactStore 取字节；不接受文件路径或外链。
      const ownerQQ = String(cfg.ownerQQ || '').trim();
      const ownerKey = ownerQQ ? `private:${ownerQQ}` : '';
      if (!ownerQQ || key !== ownerKey) throw new ArtifactError('send_file 只能把受管产物交付到主人本人私聊；其他目标不允许', 'artifact_delivery_owner_only');
      const pathFields = ['filePath', 'file_path', 'path', 'file', 'url', 'fileUrl', 'downloadPath', 'download_path', 'buffer', 'bytes', 'content', 'base64'];
      if (pathFields.some((k) => Object.prototype.hasOwnProperty.call(args, k))) throw new ArtifactError('send_file 只接受受管产物编号与版本，不接受本地或网络路径；请先通过 office 登记产物', 'artifact_path_not_allowed');
      if (!artifacts || typeof artifacts.readForDownload !== 'function' || typeof artifacts.beginDelivery !== 'function') throw new ArtifactError('受管产物库尚未启用，无法交付文件', 'artifact_store_unavailable');
      if (typeof onebot?.uploadPrivateFile !== 'function') throw new ArtifactError('当前 OneBot 适配器不支持文件上传，文件未发送', 'qq_file_delivery_unavailable');
      if (!cfg.snowluma?.enabled) return { ok: false, action: 'send_file', sent: false, simulated: true, code: 'delivery_simulated', error: 'QQ 通道未启用，文件未发送' };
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

    if (act === 'snapshot' || act === 'unread') {
      const afterSeq = Number(args.afterSeq) || 0;
      const compactMsg = (m) => ({
        seq: m.seq,
        messageId: m.messageId || '',
        at: m.at,
        sender: m.sender || m.userId || '',
        userId: m.userId || '',
        plain: String(m.plain || m.text || '').slice(0, 260),
        isSelf: Boolean(m.isSelf),
        hasMedia: Boolean(m.hasMedia || m.images?.length || m.files?.length || m.records?.length),
        imageCount: Array.isArray(m.images) ? m.images.length : 0,
        fileCount: Array.isArray(m.files) ? m.files.length : 0,
        recordCount: Array.isArray(m.records) ? m.records.length : 0,
        ...(Array.isArray(m.files) && m.files.length ? { files: m.files.map((f) => ({ name: f.name, size: f.size })) } : {}),
        ...(m.replyToMessageId ? { replyToMessageId: m.replyToMessageId } : {}),
      });
      const unread = (st.unread || []).filter((m) => m.seq > afterSeq).map(compactMsg);
      return {
        key,
        readThroughSeq: st.readThroughSeq,
        wakeConfig: st.wakeConfig,
        unread,
        recent: act === 'snapshot' ? (st.recentMessages || []).slice(-12).map(compactMsg) : undefined,
        activeMembers: act === 'snapshot' ? (st.activeMembers || []).slice(0, 15) : undefined,
      };
    }

    if (act === 'active_members') {
      return { key, activeMembers: st.activeMembers || [] };
    }

    if (act === 'detail') {
      const mid = String(args.messageId || '');
      const local = (st.recentMessages || []).find((m) => String(m.messageId) === mid);
      if (local) return { source: 'local', message: local };
      if (cfg.snowluma?.enabled && mid) {
        return { source: 'onebot', message: await onebot.getMsg(mid) };
      }
      throw new Error('未找到该 messageId');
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
        target = await onebot.getMsg(mid).catch(() => null);
      }
      if (!target) throw new Error('未找到包含图片的消息');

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

      await processCandidates(extractCands(target));
      if (visionImages.length === 0 && cfg.snowluma?.enabled && mid) {
        const freshTarget = await onebot.getMsg(mid).catch(() => null);
        if (freshTarget) {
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

    if (act === 'forward') {
      if (!args.forwardId) throw new Error('缺少 forwardId');
      if (!cfg.snowluma?.enabled) return { simulated: true, messages: [] };
      return await onebot.getForwardMsg(args.forwardId);
    }

    if (act === 'poke') {
      const targetUserId = args.targetUserId || (key.startsWith('private:') ? key.replace('private:', '') : '');
      if (!targetUserId) throw new Error('群聊拍一拍需要 targetUserId');
      if (!cfg.snowluma?.enabled) return { simulated: true, poked: targetUserId };
      const groupId = key.startsWith('group:') ? key.replace('group:', '') : '';
      return await governedSend(ctx, { kind: 'poke', target: key || `private:${targetUserId}` }, () => onebot.sendPoke(targetUserId, groupId));
    }

    if (act === 'sticker_send') {
      const sid = String(args.stickerId || '').trim();
      const found = stickers.list().find((s) => s.id === sid);
      if (!found) throw new Error('未找到编号为 ' + sid + ' 的收藏表情');
      if (!cfg.snowluma?.enabled) return { simulated: true, sticker: found.id };
      const seg = resolveStickerImageSeg(found.file);
      const targetId = key.replace(/^(group|private):/, '');
      return await governedSend(ctx, { kind: 'sticker', target: key }, () => key.startsWith('group:') ? onebot.sendGroupMsg(targetId, [seg]) : onebot.sendPrivateMsg(targetId, [seg]));
    }

    if (act === 'sticker_image') {
      const sid = String(args.stickerId || '').trim();
      const found = stickers.list().find((s) => s.id === sid);
      if (!found) throw new Error('未找到编号为 ' + sid + ' 的收藏表情');
      const safePath = assertPathInside(found.file, [paths.stateDir, paths.mediaDir]);
      const buf = fs.readFileSync(safePath);
      if (!looksLikeImageBuffer(buf)) throw new Error('表情文件不是有效图片');
      return {
        ok: true,
        sticker: { id: found.id, emotion: found.emotion, remark: found.remark, content: found.content },
        __visionImages: [{ mime: detectImageMime(buf), base64: buf.toString('base64'), label: `表情${found.id}` }],
      };
    }

    if (act === 'sticker_collect') {
      let safePath = '';
      if (args.filePath) {
        safePath = assertPathInside(args.filePath, [paths.mediaDir, paths.filesDir]);
      } else {
        let mid = String(args.messageId || '').trim();
        let target = mid ? (st.recentMessages || []).find((m) => String(m.messageId) === mid) : null;
        if (!target && !mid) {
          target = [...(st.recentMessages || [])].slice(-5).reverse().find((m) => !m.isSelf && Array.isArray(m.images) && m.images.length > 0) || null;
          if (target?.messageId) mid = String(target.messageId);
        }
        if (!target && cfg.snowluma?.enabled && mid) {
          target = await onebot.getMsg(mid).catch(() => null);
        }
        if (!target) throw new Error('sticker_collect 需要 filePath 或包含图片的 messageId');

        const extractUrls = (m) => {
          const list = [];
          if (Array.isArray(m?.images)) {
            for (const x of m.images) list.push(typeof x === 'string' ? x : (x?.url || x?.file || ''));
          }
          if (Array.isArray(m?.message)) {
            for (const seg of m.message) {
              if (seg && (seg.type === 'image' || seg.type === 'mface') && (seg.data?.url || seg.data?.file)) {
                list.push(String(seg.data.url || seg.data.file));
              }
            }
          }
          return [...new Set(list.filter(Boolean))];
        };

        let cands = extractUrls(target);
        let dlBuf = null;
        for (const c of cands) {
          if (/^https?:\/\//i.test(c)) {
            try { dlBuf = (await safeFetchBuffer(c, 4 * 1024 * 1024, { timeoutMs: 12000 })).buffer; break; } catch {}
          }
        }
        if (!dlBuf && cfg.snowluma?.enabled && mid) {
          const fresh = await onebot.getMsg(mid).catch(() => null);
          for (const c of extractUrls(fresh)) {
            if (/^https?:\/\//i.test(c)) {
              try { dlBuf = (await safeFetchBuffer(c, 4 * 1024 * 1024, { timeoutMs: 12000 })).buffer; break; } catch {}
            }
          }
        }
        if (!dlBuf) throw new Error('无法下载该消息里的图片（可能已过期或格式不支持）');
        const mime = detectImageMime(dlBuf);
        const ext = mime === 'image/png' ? 'png' : mime === 'image/gif' ? 'gif' : mime === 'image/webp' ? 'webp' : 'jpg';
        const stickersDir = path.join(paths.mediaDir, 'stickers');
        fs.mkdirSync(stickersDir, { recursive: true });
        safePath = path.join(stickersDir, `stk-${Date.now().toString(36)}.${ext}`);
        fs.writeFileSync(safePath, dlBuf);
      }

      const added = stickers.add({
        filePath: safePath,
        remark: args.remark || '',
        emotion: args.emotion || '',
        content: args.content || '',
      });
      return { ok: true, sticker: added };
    }

    if (act === 'send_image') {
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

      // QQ 语音段：优先请 SnowLuma 服务端直接转写（get_record_text），再尝试网关 WAV + HTTP ASR
      if (records.length || (!audioFiles.length && mid)) {
        if (cfg.snowluma?.enabled && mid) {
          try {
            const rt = await onebot.getRecordText(mid);
            const txt = extractRecordTextResult(rt);
            if (txt) {
              return {
                ok: true,
                messageId: mid,
                sourceKind: 'voice',
                provider: 'snowluma:get_record_text',
                text: txt,
                note: '不要把内部文件路径发给对方',
              };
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
        const tr = await transcribeAudio({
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
        return {
          ...tr,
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
      return {
        ...tr,
        messageId: mid,
        sourceKind: 'audio_file',
        fileName: af.name,
        note: '不要把内部文件路径发给对方',
      };
    }

    if (act === 'wait') {
      return await waitQueue.wait(key, st, {
        purpose: args.purpose || 'messages',
        timeoutMs: args.timeoutMs,
        quietMs: args.quietMs,
        preSleepWaitMs: Number(cfg.qq?.wake?.preSleepWaitMs) || 300000,
      });
    }

    if (act === 'mark_read') {
      return { ok: true, ...socialStore.markRead(key, args.throughSeq) };
    }

    if (act === 'wake_config') {
      const next = socialStore.setWakeConfig(key, args.config || {}, args.throughSeq);
      return { ok: true, wakeConfig: next, readThroughSeq: st.readThroughSeq };
    }

    if (act === 'close') {
      if (args.throughSeq !== undefined) {
        socialStore.markRead(key, args.throughSeq);
      }
      const assess = assessConversationClosure({
        key,
        kind: key.startsWith('private:') ? 'private' : 'group',
        messages: st.recentMessages || [],
        unread: st.unread || [],
        lastAiReplyAt: st.lastAiReplyAt || 0,
      });
      const gate = closeGate(assess);
      if (gate.blocked && !args.force) {
        return { ok: false, blocked: true, reason: gate.error || gate.reason || '对方可能在提问/等待回复，请先回应再结束' };
      }
      const rec = makeClosureRecord({
        reason: args.reason || 'natural',
        summary: args.summary || '',
        nextOpening: args.nextOpening || '',
      });
      socialStore.setClosure(key, rec, args.throughSeq);
      return { ok: true, closed: true, closure: rec };
    }

    if (act === 'share_card') {
      checkPermission(ctx, 'owner', { allowAutonomySelf: true });
      const share = args.share && typeof args.share === 'object' ? args.share : {};
      const title = String(share.title || args.title || '').trim();
      const url = String(share.url || args.url || '').trim();
      if (!title || !url) throw new Error('share_card 需要 title 与 url');
      if (!key) throw new Error('share_card 需要目标会话 key');
      const content = String(share.content || args.content || '').slice(0, 200);
      const image = String(share.image || args.image || '').trim();
      const cfgNow = getConfig();
      assertOutboundSafe([title, content].join(' '), {
        protectedIds: protectedIdsOf(cfgNow),
        surface: 'QQ 卡片',
        allowKnownIds: key === `private:${cfgNow.ownerQQ}`,
      });
      const mini = share.miniApp && typeof share.miniApp === 'object' ? share.miniApp : null;
      let segments;
      let mode = 'share';
      if (mini) {
        // Vela 同款：让 SnowLuma 生成小程序卡片（get_mini_app_ark），再以 json 段发出。
        // 自己拼 structmsg 会被 QQ 判「发送者版本过低」，上游生成的 ARK 不会。
        const ark = await onebot.call('get_mini_app_ark', {
          type: String(mini.type || 'bili'),
          title: String(mini.title || title).slice(0, 60),
          desc: String(mini.desc || content).slice(0, 120),
          pic_url: String(mini.picUrl || image || ''),
          jump_url: String(mini.jumpUrl || url),
        });
        const card = ark?.data ?? ark;
        if (!card || typeof card !== 'object') throw new Error('没拿到卡片数据（get_mini_app_ark 返回异常）');
        segments = [{ type: 'json', data: { data: JSON.stringify(card) } }];
        mode = 'miniApp';
      } else {
        segments = [{ type: 'share', data: { url, title, content, image } }];
      }
      const r = await dispatchTextOrSegments(key, '', { extraSegments: segments }, ctx);
      // 卡片后补一条可点链接（Vela 同款兜底：部分 QQ 会把小程序卡显示成「内测中」）
      const linkText = String(share.linkText || '').trim();
      if (linkText && r.sent) {
        try { await dispatchTextOrSegments(key, linkText, {}, ctx); } catch {}
      }
      return { ok: true, action: 'share_card', mode, key, title, url, sent: r.sent === true, simulated: r.simulated === true, messageId: r.messageId || '' };
    }

    if (act === 'send' || act === 'reply_and_finish') {
      const autonomyCfg = ctx.autonomySelf && autonomyStore ? normalizeAutonomyConfig(getConfig().autonomy) : null;
      if (autonomyCfg && !autonomyStore.canInitiate(key, { maxPerPersonPerDay: autonomyCfg.maxPerPersonPerDay, maxTotalPerDay: autonomyCfg.maxTotalPerDay }).allowed) {
        throw new Error('自主联系额度已用完（每人/全局每日上限），这次不发送');
      }
      const rawMsgs = args.messages !== undefined ? (Array.isArray(args.messages) ? args.messages : [args.messages]) : (args.text ? [args.text] : []);
      const list = rawMsgs.map((x) => String(x ?? '').trim()).filter(Boolean);
      const stickerId = String(args.stickerId || '').trim();
      if (!list.length && !stickerId) throw new Error('send 需要提供 messages/text 或 stickerId');
      const maxOutbound = Number(cfg.qq?.tokenGuard?.maxOutboundPerTurn) || 8;
      if (list.length > maxOutbound) {
        throw new Error(`单轮最多发送 ${maxOutbound} 条，当前 ${list.length} 条已拦截`);
      }

      // 私聊回最新 1-2 条消息时自动去掉引用，避免每句话都带「回复」气泡显得很怪
      let effectiveReplyTo = String(args.replyToMessageId || '').trim();
      if (effectiveReplyTo && key.startsWith('private:')) {
        const latestInboundIds = (st.recentMessages || [])
          .filter((m) => !m.isSelf && m.messageId)
          .slice(-2)
          .map((m) => String(m.messageId));
        if (latestInboundIds.includes(effectiveReplyTo)) {
          effectiveReplyTo = '';
        }
      }

      const results = [];
      for (let i = 0; i < list.length; i += 1) {
        const text = list[i].slice(0, 500);
        const r = await dispatchTextOrSegments(key, text, {
          replyToMessageId: i === 0 ? effectiveReplyTo : '',
          atUserId: i === 0 ? (args.atUserId || '') : '',
        }, ctx);
        socialStore.appendInbound(key, {
          isSelf: true,
          sender: cfg.selfName || 'Cetus',
          text,
          plain: text,
          messageId: r.messageId || '',
        });
        memoryService?.appendSelf({
          conversationKey: key,
          speakerName: cfg.selfName || 'Cetus',
          text,
        });
        results.push(r);
      }
      if (autonomyCfg) {
        autonomyStore.record({ targetKey: key, status: 'enqueued', reason: 'autonomy_free', count: true, now: Date.now() });
      }

      // 一步复合动作：可选顺手发送一张表情包
      let stickerSent = null;
      if (stickerId) {
        const found = stickers.list().find((s) => s.id === stickerId);
        if (!found) throw new Error('未找到编号为 ' + stickerId + ' 的收藏表情');
        if (!cfg.snowluma?.enabled) {
          stickerSent = { simulated: true, sticker: found.id };
        } else {
          const seg = resolveStickerImageSeg(found.file);
          const targetId = key.replace(/^(group|private):/, '');
          stickerSent = await governedSend(ctx, { kind: 'sticker', target: key }, () => key.startsWith('group:') ? onebot.sendGroupMsg(targetId, [seg]) : onebot.sendPrivateMsg(targetId, [seg]));
        }
      }

      const autoSeq = args.throughSeq ?? (st.unread?.[st.unread.length - 1]?.seq ?? st.readThroughSeq);
      const isCross = Boolean(ctx.conversationKey && key !== ctx.conversationKey);
      const shouldClose = (act === 'reply_and_finish' && !isCross) || args.close === true;
      if (shouldClose) {
        const rec = makeClosureRecord({
          reason: args.reason || 'natural',
          summary: args.summary || '',
          nextOpening: args.nextOpening || '',
        });
        socialStore.setClosure(key, rec, autoSeq);
        return { ok: true, sent: results.length, results, ...(stickerSent ? { stickerSent } : {}), closed: true };
      }

      socialStore.markRead(key, autoSeq);
      return {
        ok: true,
        sent: results.length,
        results,
        ...(stickerSent ? { stickerSent } : {}),
        readThroughSeq: st.readThroughSeq,
      };
    }

    throw new Error(`未知 qq 动作：${act}（请调 tool_help(topic="qq") 查看可用动作）`);
  };
}
