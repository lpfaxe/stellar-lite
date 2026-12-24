import fs from 'node:fs';
import path from 'node:path';
import { assertOutboundSafe, checkPermission, assertPathInside } from '../../core/security/guards.js';
import { safeFetchBuffer, looksLikeImageBuffer } from '../../core/security/safe-fetch.js';
import { atomicWriteJson } from '../../core/config.js';
import { parseTodoDueAt } from './todo-time.js';
import { detectImageMime } from './media-actions.js';

export function readJsonList(file, fallback = []) {
  if (!fs.existsSync(file)) return fallback;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

export function resolveLocalStickerPath(paths, fileSpec) {
  const raw = String(fileSpec || '').trim();
  if (!raw) throw new Error('表情包文件路径为空');
  const candidate = path.isAbsolute(raw) ? raw : path.resolve(paths?.dataDir || '.', raw);
  return assertPathInside(candidate, [paths.stateDir, paths.mediaDir, paths.filesDir]);
}

export function resolveStickerImageSeg(paths, fileSpec, fallbackUrl = '') {
  const raw = String(fileSpec || '').trim();
  if (/^(?:base64:\/\/|https?:\/\/)/i.test(raw)) {
    return { type: 'image', data: { file: raw } };
  }
  try {
    const safePath = resolveLocalStickerPath(paths, raw);
    if (fs.existsSync(safePath)) {
      const buf = fs.readFileSync(safePath);
      if (looksLikeImageBuffer(buf)) {
        return { type: 'image', data: { file: `base64://${buf.toString('base64')}` } };
      }
    }
  } catch {}
  const fb = String(fallbackUrl || '').trim();
  if (/^https?:\/\//i.test(fb)) {
    return { type: 'image', data: { file: fb } };
  }
  throw new Error('表情包本地文件不存在或不是有效图片：' + raw);
}

export const PRE_AUTH_SOCIAL_ACTIONS = new Set([
  'contacts',
  'todo',
  'ask_owner',
  'stickers_list',
  'slang_query',
  'slang_submit',
]);

export const POST_AUTH_SOCIAL_ACTIONS = new Set([
  'forward',
  'poke',
  'sticker_send',
  'sticker_image',
  'sticker_collect',
  'share_card',
]);

export async function handleQqPreAuthSocialAction(act, args, ctx, { key, cfg, stickers, slang, inboxStore, eventBus, getEventBus, dispatchTextOrSegments, contactsFile, todosFile, askOwnerFile, reminderService = null }) {
  if (act === 'contacts') {
    checkPermission(ctx, 'owner');
    const data = readJsonList(contactsFile, { contacts: [] });
    const list = Array.isArray(data) ? data : (data.contacts || []);
    return { total: list.length, contacts: list.slice(0, 50) };
  }

  if (act === 'todo') {
    if (!reminderService) throw new Error('待办提醒服务不可用');
    const mode = String(args.actionMode || 'list').toLowerCase();
    if (mode === 'list') {
      const wantStatus = String(args.status || '').trim().toLowerCase();
      const res = reminderService.list({ includeDone: Boolean(wantStatus && wantStatus !== 'pending'), limit: 50 }, ctx);
      let items = Array.isArray(res.items) ? res.items : [];
      if (wantStatus) items = items.filter((x) => String(x.status || '').toLowerCase() === wantStatus);
      return { items: items.slice(0, 30), counts: res.counts };
    }
    if (mode === 'add') {
      const target = String(args.target || '').trim();
      const ownerKey = cfg.ownerQQ ? 'private:' + String(cfg.ownerQQ) : '';
      if (target && target !== 'owner' && target !== String(cfg.ownerQQ || '') && target !== ownerKey) throw new Error('待办提醒只发给主人私聊，不接受其他 target');
      const item = reminderService.create({ text: args.text, dueAt: args.dueAt, repeat: args.repeat }, ctx);
      return { ok: true, added: item };
    }
    if (mode === 'done' || mode === 'cancel') {
      const item = mode === 'done' ? reminderService.complete(args.id, ctx) : reminderService.cancel(args.id, ctx);
      return { ok: true, item };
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

  throw new Error(`未知 social 动作：${act}`);
}

export async function handleQqPostAuthSocialAction(act, args, ctx, { key, st, cfg, paths, getConfig, stickers, onebot, governedSend, dispatchTextOrSegments, protectedIdsOf }) {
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
    const seg = resolveStickerImageSeg(paths, found.file, found.url);
    const targetId = key.replace(/^(group|private):/, '');
    return await governedSend(ctx, { kind: 'sticker', target: key }, () => key.startsWith('group:') ? onebot.sendGroupMsg(targetId, [seg]) : onebot.sendPrivateMsg(targetId, [seg]));
  }

  if (act === 'sticker_image') {
    const sid = String(args.stickerId || '').trim();
    const found = stickers.list().find((s) => s.id === sid);
    if (!found) throw new Error('未找到编号为 ' + sid + ' 的收藏表情');
    let buf = null;
    const rawFile = String(found.file || '').trim();
    if (rawFile && !/^https?:\/\//i.test(rawFile)) {
      try {
        const safePath = resolveLocalStickerPath(paths, rawFile);
        if (fs.existsSync(safePath)) {
          const readBuf = fs.readFileSync(safePath);
          if (looksLikeImageBuffer(readBuf)) buf = readBuf;
        }
      } catch {}
    }
    if (!buf) {
      const remoteUrl = /^https?:\/\//i.test(rawFile)
        ? rawFile
        : (/^https?:\/\//i.test(String(found.url || '').trim()) ? String(found.url).trim() : '');
      if (remoteUrl) {
        const dl = await safeFetchBuffer(remoteUrl, 4 * 1024 * 1024, { timeoutMs: 12000 });
        if (looksLikeImageBuffer(dl.buffer)) buf = dl.buffer;
      }
    }
    if (!buf) throw new Error('表情文件不存在或不是有效图片');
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

      const cands = extractUrls(target);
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
    const linkText = String(share.linkText || '').trim();
    if (linkText && r.sent) {
      try { await dispatchTextOrSegments(key, linkText, {}, ctx); } catch {}
    }
    return { ok: true, action: 'share_card', mode, key, title, url, sent: r.sent === true, simulated: r.simulated === true, messageId: r.messageId || '' };
  }

  throw new Error(`未知 social 动作：${act}`);
}
