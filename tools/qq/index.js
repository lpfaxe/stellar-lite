import path from 'node:path';
import { assertOutboundSafe, checkPermission } from '../../core/security/guards.js';
import { closeGate, assessConversationClosure, makeClosureRecord } from '../../core/social-v2/index.js';
import { normalizeAutonomyConfig } from '../../core/autonomy/store.js';
import { nowInfo } from '../../core/time-format.js';
import { createCabinetDeliveryService } from '../../core/media/cabinet-deliveries.js';
import { MEDIA_ACTIONS, handleQqMediaAction } from './media-actions.js';
import {
  PRE_AUTH_SOCIAL_ACTIONS,
  POST_AUTH_SOCIAL_ACTIONS,
  resolveStickerImageSeg,
  handleQqPreAuthSocialAction,
  handleQqPostAuthSocialAction,
} from './social-actions.js';

export function createQqTool({ paths, getConfig, socialStore, waitQueue, stickers, slang, memoryService, onebot, outboxPush, spillStore = null, inboxStore = null, eventBus = null, getEventBus = null, autonomyStore = null, governor = null, artifacts = null, reminderService = null, visualArtifacts = null, delegationService = null, cabinetDeliveryService = null }) {
  const contactsFile = path.join(paths.stateDir, 'contacts.json');
  const todosFile = path.join(paths.stateDir, 'todos.json');
  const askOwnerFile = path.join(paths.stateDir, 'owner-questions.json');
  let lazyCabinetDeliveryService = cabinetDeliveryService;
  const getCabinetDeliveryService = () => {
    if (lazyCabinetDeliveryService) return lazyCabinetDeliveryService;
    lazyCabinetDeliveryService = createCabinetDeliveryService({
      paths,
      getConfig,
      onebot,
      governor: { runSend: (sendCtx, meta, fn) => governedSend(sendCtx, meta, fn) },
      socialStore,
      memoryService,
    });
    return lazyCabinetDeliveryService;
  };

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

  async function dispatchTextOrSegments(key, text, { replyToMessageId = '', atUserId = '', extraSegments = [], skipOutbox = false } = {}, ctx = {}) {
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
      const msgId = res?.message_id ?? res?.messageId ?? '';
      if (String(msgId).trim() && String(msgId) !== '0') { try { ctx.observeQqText?.(key, 'receipt'); } catch { /* observation must not change delivery */ } }
      return { sent: true, key, messageId: msgId === '' ? '' : String(msgId) };
    } catch (err) {
      // 被额度/急停拒绝不是网络抖动：不能塞进 outbox 等定时器绕过治理；绑定委托交付也绝不入 outbox 自动重放。
      if (!skipOutbox && outboxPush && err?.code !== 'governance_denied' && err?.code !== 'governance_stopped') {
        const queued = outboxPush({ key, text, replyToMessageId, atUserId, error: err?.message ?? String(err), executionPrincipal: governor?.principalOf ? governor.principalOf(ctx) : 'owner' });
        if (queued?.id) { try { ctx.observeQqText?.(key, 'queued'); } catch { /* observation must not change delivery */ } }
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

    if (PRE_AUTH_SOCIAL_ACTIONS.has(act)) {
      return await handleQqPreAuthSocialAction(act, args, ctx, {
        key, cfg, stickers, slang, inboxStore, eventBus, getEventBus, dispatchTextOrSegments, contactsFile, todosFile, askOwnerFile, reminderService,
      });
    }

    if (act === 'status') {
      if (!cfg.snowluma?.enabled) return { ok: true, simulated: true, selfName: cfg.selfName || 'Cetus' };
      return await onebot.checkLoginStatus({ fresh: true });
    }

    if (act === 'now') {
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

    if (act === 'send_cabinet_file') {
      const execSource = String(ctx?.executionSource || '').trim().toLowerCase();
      const execPrincipal = String(ctx?.executionPrincipal || '').trim().toLowerCase();
      if (
        ctx?.autonomySelf === true
        || Boolean(String(ctx?.workRunId || '').trim())
        || ctx?.inboxTriage === true
        || ['autonomy', 'scheduled', 'proactive', 'work'].includes(execSource)
        || ['autonomy', 'scheduled'].includes(execPrincipal)
      ) {
        return { ok: false, action: 'send_cabinet_file', sent: false, code: 'cabinet_background_forbidden', error: '后台、自主、定时或收件箱任务禁止发送文件柜文件' };
      }
    }

    if (!key) throw new Error('该 QQ 操作需要传入会话 key（格式如 group:<群号> 或 private:<QQ号>）');
    key = normalizeConversationKey(key);
    const st = socialStore.get(key);
    requireSessionAuth(key, st, args.token, ctx);

    if (MEDIA_ACTIONS.has(act)) {
      return await handleQqMediaAction(act, args, ctx, {
        key, st, cfg, paths, getConfig, socialStore, memoryService, onebot, spillStore, governor, artifacts, governedSend, visualArtifacts, delegationService, cabinetDeliveryService, getCabinetDeliveryService,
      });
    }

    if (POST_AUTH_SOCIAL_ACTIONS.has(act)) {
      return await handleQqPostAuthSocialAction(act, args, ctx, {
        key, st, cfg, paths, getConfig, stickers, onebot, governedSend, dispatchTextOrSegments, protectedIdsOf,
      });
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

    if (act === 'send' || act === 'reply_and_finish') {
      const autonomyCfg = ctx.autonomySelf && autonomyStore ? normalizeAutonomyConfig(getConfig().autonomy) : null;
      if (autonomyCfg && !autonomyStore.canInitiate(key, { maxPerPersonPerDay: autonomyCfg.maxPerPersonPerDay, maxTotalPerDay: autonomyCfg.maxTotalPerDay }).allowed) {
        throw new Error('自主联系额度已用完（每人/全局每日上限），这次不发送');
      }

      const linkDeliveryId = String(args.deliveryId || '').trim();
      const linkDelegationId = String(args.delegationId || '').trim();
      const linkWorkItemId = String(args.workItemId || '').trim();
      const hasExplicitRv = args.resultVersion !== undefined && args.resultVersion !== null && args.resultVersion !== '';
      const hasExplicitIv = args.inputVersion !== undefined && args.inputVersion !== null && args.inputVersion !== '';
      const hasDeliveryLink = Boolean(linkDeliveryId || linkDelegationId || linkWorkItemId || hasExplicitRv || hasExplicitIv);
      const stickerId = String(args.stickerId || '').trim();

      if (hasDeliveryLink) {
        const curCfg = getConfig() || {};
        if (!delegationService || curCfg?.work?.delegation?.enabled !== true || delegationService.isEnabled?.() === false) {
          return { ok: false, sent: 0, code: 'delegation_disabled', status: 'disabled', deliveryId: linkDeliveryId };
        }
        const curOwnerQQ = String(curCfg.ownerQQ || '').trim();
        if (ctx?.isOwner !== true || ctx?.autonomySelf === true || !curOwnerQQ || key !== `private:${curOwnerQQ}`) {
          return { ok: false, sent: 0, code: 'recipient_mismatch', status: 'blocked', deliveryId: linkDeliveryId };
        }
        if (stickerId) {
          return { ok: false, sent: 0, code: 'delivery_content_mismatch', status: 'blocked', deliveryId: linkDeliveryId };
        }
        if (args.messages !== undefined && args.text !== undefined) {
          return { ok: false, sent: 0, code: 'delivery_content_mismatch', status: 'blocked', deliveryId: linkDeliveryId };
        }
        const rawInputs = args.messages !== undefined
          ? (Array.isArray(args.messages) ? args.messages : [args.messages])
          : (args.text !== undefined ? [args.text] : []);
        if (rawInputs.length !== 1 || typeof rawInputs[0] !== 'string' || !rawInputs[0].trim()) {
          return { ok: false, sent: 0, code: 'delivery_content_mismatch', status: 'blocked', deliveryId: linkDeliveryId };
        }
        const outboundText = rawInputs[0];
        if (!curCfg.snowluma?.enabled) {
          return { ok: false, sent: 0, simulated: true, code: 'delivery_simulated', status: 'pending', deliveryId: linkDeliveryId };
        }
        assertOutboundSafe(outboundText, {
          protectedIds: protectedIdsOf(curCfg),
          surface: 'QQ 消息',
          allowKnownIds: key === `private:${curOwnerQQ}`,
        });

        const extClaim = delegationService.beginExternalDelivery({
          deliveryId: linkDeliveryId,
          delegationId: linkDelegationId,
          workItemId: linkWorkItemId,
          resultVersion: hasExplicitRv ? args.resultVersion : undefined,
          inputVersion: hasExplicitIv ? args.inputVersion : undefined,
          partKind: 'text',
          conversationKey: key,
          contentText: outboundText,
        });
        if (extClaim?.alreadyConfirmed) {
          return { ok: true, sent: 0, deduplicated: true, status: 'confirmed', deliveryId: extClaim.delivery.deliveryId, receiptId: extClaim.delivery.receiptId };
        }
        if (!extClaim?.claimed) {
          return { ok: false, sent: 0, code: extClaim?.reason || 'delivery_blocked', status: extClaim?.delivery?.status || 'blocked', deliveryId: extClaim?.delivery?.deliveryId || linkDeliveryId };
        }

        const recheck = delegationService.verifyClaimBeforeSend(extClaim.delivery.deliveryId, extClaim.claimToken);
        if (!recheck?.ok) {
          return { ok: false, sent: 0, code: recheck?.reason || 'delivery_blocked', status: recheck?.temporary ? 'pending' : 'blocked', deliveryId: extClaim.delivery.deliveryId };
        }

        let effectiveReplyTo = String(args.replyToMessageId || '').trim();
        if (effectiveReplyTo && key.startsWith('private:')) {
          const latestInboundIds = (st.recentMessages || [])
            .filter((m) => !m.isSelf && m.messageId)
            .slice(-2)
            .map((m) => String(m.messageId));
          if (latestInboundIds.includes(effectiveReplyTo)) effectiveReplyTo = '';
        }

        let r;
        try {
          r = await dispatchTextOrSegments(key, outboundText, {
            replyToMessageId: effectiveReplyTo,
            atUserId: args.atUserId || '',
            skipOutbox: true,
          }, ctx);
        } catch (err) {
          if (err?.code === 'governance_stopped' || err?.code === 'governance_denied') {
            delegationService.releaseExternalDelivery(extClaim.delivery.deliveryId, extClaim.claimToken, { errorCode: err.code });
          } else {
            const explicitNotSent = err?.notSent === true;
            delegationService.failExternalDelivery(extClaim.delivery.deliveryId, extClaim.claimToken, {
              uncertain: !explicitNotSent,
              explicitNotSent,
              errorCode: err?.code || 'send_failed',
            });
          }
          throw err;
        }

        if (r?.simulated) {
          delegationService.releaseExternalDelivery(extClaim.delivery.deliveryId, extClaim.claimToken, { errorCode: 'delivery_simulated' });
          return { ok: false, sent: 0, simulated: true, code: 'delivery_simulated', status: 'pending', deliveryId: extClaim.delivery.deliveryId };
        }
        const receiptId = String(r?.messageId || '').trim();
        if (!r?.sent || !receiptId) {
          delegationService.failExternalDelivery(extClaim.delivery.deliveryId, extClaim.claimToken, {
            uncertain: true,
            explicitNotSent: false,
            errorCode: 'missing_receipt',
          });
          return { ok: false, sent: 0, deliveryPending: true, code: 'delivery_unknown', status: 'unknown_frozen', deliveryId: extClaim.delivery.deliveryId };
        }
        const comp = delegationService.completeExternalDelivery(extClaim.delivery.deliveryId, extClaim.claimToken, { receiptId });
        if (!comp?.ok) {
          return { ok: false, sent: 0, deliveryPending: true, code: comp?.reason || 'delivery_unknown', status: 'unknown_frozen', deliveryId: extClaim.delivery.deliveryId };
        }

        socialStore.appendInbound(key, {
          isSelf: true,
          sender: curCfg.selfName || 'Cetus',
          text: outboundText,
          plain: outboundText,
          messageId: receiptId,
        });
        memoryService?.appendSelf?.({
          conversationKey: key,
          speakerName: curCfg.selfName || 'Cetus',
          text: outboundText,
        });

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
          return { ok: true, sent: 1, status: 'confirmed', deliveryId: extClaim.delivery.deliveryId, receiptId, results: [r], closed: true };
        }
        socialStore.markRead(key, autoSeq);
        return { ok: true, sent: 1, status: 'confirmed', deliveryId: extClaim.delivery.deliveryId, receiptId, results: [r], readThroughSeq: st.readThroughSeq };
      }

      const rawMsgs = args.messages !== undefined ? (Array.isArray(args.messages) ? args.messages : [args.messages]) : (args.text ? [args.text] : []);
      const list = rawMsgs.map((x) => String(x ?? '').trim()).filter(Boolean);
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

      let stickerSent = null;
      if (stickerId) {
        const found = stickers.list().find((s) => s.id === stickerId);
        if (!found) throw new Error('未找到编号为 ' + stickerId + ' 的收藏表情');
        if (!cfg.snowluma?.enabled) {
          stickerSent = { simulated: true, sticker: found.id };
        } else {
          const seg = resolveStickerImageSeg(paths, found.file);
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
