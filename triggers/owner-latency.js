// Only ordinary Vela owner text may bypass the full fragment collection window.
export function ownerDelay(cfg, msg, base) {
  const text = String(msg.plain || '').trim();
  if (cfg.characterId !== 'vela' || !cfg.ownerQQ || String(msg.userId) !== String(cfg.ownerQQ)
    || msg.key !== 'private:' + cfg.ownerQQ || !text || msg.isPoke || msg.replyToMessageId
    || [msg.files,msg.records,msg.images,msg.forwardIds,msg.cards].some(x => x?.length)
    || /(?:[，、：,…]|\.{2,}|还有|比如|例如|等一下|我想说|然后|但是|就是)$/.test(text)
    || /账单|流水|账本|对账|纠正重复/.test(text)) return base;
  return Math.min(base, 650);
}

const notices = {
  clip: '我正在截取视频片段，处理完就把结果发给你。',
  video: '我还在分析视频，整理好就回复你。',
  pdf: '我还在读取 PDF，整理好就回复你。',
};

// An interim update never closes the turn, clears inbox entries or enters the retry outbox.
export function createMediaNotice(task, { getConfig, isStopped, send, logger, delay = 8000 }) {
  let closed = false;
  const timers = new Map();
  const eligible = () => {
    const cfg = getConfig();
    return !closed && !isStopped() && !task.workRunId && !task.inboxTriage && (!task.executionPrincipal || task.executionPrincipal === 'owner') && cfg.characterId === 'vela' && cfg.ownerQQ
      && cfg.qq?.enabled !== false && cfg.qq?.mediaProgress !== false && cfg.snowluma?.enabled
      && task.ownerChat === true && task.isOwner === true && task.trusted === true
      && !task.autonomySelf && !task.executionSource && task.sessionKey === 'owner:private'
      && task.category === 'qq' && task.eventType?.startsWith('qq:') && !!task.requestMessageId
      && String(task.peerId) === String(cfg.ownerQQ) && task.conversationKey === 'private:' + cfg.ownerQQ;
  };
  const close = () => {
    closed = true;
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
  };
  return {
    close, replied: close,
    end(id) { clearTimeout(timers.get(id)); timers.delete(id); },
    start(id, kind) {
      if (!Object.hasOwn(notices, kind) || !eligible() || timers.has(id)) return;
      const timer = setTimeout(async () => {
        try {
          if (!timers.has(id) || !eligible()) return;
          close();
          const result = await send(task.peerId, notices[kind]);
          const confirmed = !!String(result?.message_id ?? result?.messageId ?? '').replace(/^0$/, '').trim();
          logger?.info('brain','qq.media_notice',{kind,confirmed});
        } catch {
          logger?.warn('brain','qq.media_notice_unconfirmed',{kind});
        }
      }, delay);
      timer.unref?.();
      timers.set(id,timer);
    },
  };
}
