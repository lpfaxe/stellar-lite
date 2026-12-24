import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteJson } from '../config.js';
import { looksLikeImageBuffer } from '../security/safe-fetch.js';

const MAX_VIEW = 4 * 1024 * 1024;
const MAX_SEND = 8 * 1024 * 1024;
const ALBUM_ID = /^al_[0-9a-f]{16}$/;
const MSG_ID = /^(?!0+$)(?!-)[A-Za-z0-9_.:-]{1,128}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const BACKGROUND = new Set(['autonomy', 'scheduled', 'proactive', 'work']);
const ALLOWED_ARGS = new Set(['action', 'id']);
const SENT_TTL_MS = 7 * 24 * 3600_000;
const PENDING_TTL_MS = 30 * 24 * 3600_000;
const MAX_RECORDS = 512;
const LEDGER_NAME = 'town-album-deliveries.json';
const INVALID_MSG_WORDS = new Set(['null', 'undefined', 'false', 'true', 'nan']);

const clean = (v) => String(v ?? '').trim();
const err = (code, error, extra = {}) => ({ ok: false, sent: false, code, error, ...extra });

function roleIdOf(cfg) {
  const inst = clean(cfg?.console?.instanceId).toLowerCase();
  const charId = clean(cfg?.characterId).toLowerCase();
  if (inst && charId && inst !== charId) return '';
  return inst || charId;
}

function ownerKey(cfg) {
  const id = clean(cfg?.ownerQQ);
  return /^\d{4,15}$/.test(id) ? 'private:' + id : '';
}

function background(ctx) {
  const src = clean(ctx?.executionSource).toLowerCase();
  const prin = clean(ctx?.executionPrincipal).toLowerCase();
  return (
    ctx?.autonomySelf === true
    || Boolean(clean(ctx?.workRunId))
    || ctx?.inboxTriage === true
    || BACKGROUND.has(src)
    || prin === 'autonomy'
    || prin === 'scheduled'
  );
}

function ownerPrivate(ctx, cfg) {
  const key = ownerKey(cfg);
  if (!key) return false;
  const peer = clean(ctx?.peerId);
  const cat = clean(ctx?.category).toLowerCase();
  const aud = clean(ctx?.audience).toLowerCase();
  return (
    ctx?.isOwner === true
    && ctx?.trusted === true
    && clean(ctx?.conversationKey) === key
    && (!peer || peer === key.slice(8))
    && (!cat || cat === 'qq')
    && (!aud || aud === 'owner')
    && !background(ctx)
  );
}

export function canInspectTownAlbum(ctx, cfg) {
  if (!roleIdOf(cfg)) return false;
  if (ownerPrivate(ctx, cfg)) return true;
  const aud = clean(ctx?.audience).toLowerCase();
  if (
    ownerKey(cfg)
    && ctx?.isOwner === true
    && ctx?.trusted === true
    && clean(ctx?.conversationKey) === 'owner:private'
    && (!aud || aud === 'owner')
    && !background(ctx)
  ) {
    return true;
  }
  const src = clean(ctx?.executionSource).toLowerCase();
  const prin = clean(ctx?.executionPrincipal).toLowerCase();
  return (
    ctx?.autonomySelf === true
    && src === 'autonomy'
    && (!prin || prin === 'autonomy')
    && !clean(ctx?.workRunId)
    && ctx?.inboxTriage !== true
    && (!clean(ctx?.conversationKey) || clean(ctx.conversationKey).startsWith('autonomy:'))
    && !['group','other','public'].includes(aud)
  );
}

// Use only original trusted QQ text, never a model-generated confirmation or tool argument.
function ownerRequestsPhoto(ctx) {
  if (ctx?.category !== 'qq' || ctx?.audience !== 'owner' || !ctx?.requestMessageId) return false;
  const raw = typeof ctx.lifeQuery === 'string' ? ctx.lifeQuery.trim() : '';
  if (!raw || raw.length > 120 || /[\r\n“”‘’"'「」:：；;，,]/u.test(raw)) return false;
  const q = raw.normalize('NFKC').replace(/\s+/gu,'').replace(/[。.!！?？]+$/u,'');
  if (/不|别|勿|禁止|取消|仅|只看|先看|暂缓|不用|无需|莫|如果|假如|以后|下次|改天|等会|假设|解释|举例|转述|模拟|群|朋友|别人|他|她|转发|发给(?!我)/u.test(q)) return false;
  const polite = '(?:(?:Vela|维拉)?(?:请|请你|麻烦|麻烦你|能否|可以|能|帮我|给我|你)?){0,3}';
  const object = '(?:你(?:的)?|自己(?:的)?|把|将|从|在|鱼缸|小镇|相册|里|中|的|那|这|最|新|近|刚|拍|保存|一|张|个|第|[0-9一二三四五六七八九十]|上|次|片|照|图){0,35}(?:照片|相片|图片|图|相册照)';
  const end = '(?:给我(?:本人)?)?(?:看看|看一下|看|一下)?(?:吧|吗|好嘛|好吗)?';
  const album = '(?:(?:从|在)(?:你(?:的)?|自己(?:的)?)?(?:鱼缸)?(?:小镇)?相册(?:里|中)?)?';
  return new RegExp('^'+polite+album+'(?:'+object+'(?:发|发送|传)(?:出来|过来|来)?(?:给我|给我本人|我)?|(?:给我)?(?:发|发送|传)(?:给我|我|来|一下|一张)?'+object+')'+end+'$','iu').test(q);
}

function hasDisallowedArgs(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return true;
  for (const k of Object.keys(args)) {
    if (!ALLOWED_ARGS.has(k)) return true;
  }
  return false;
}

function mimeOf(b) {
  if (b.length >= 4 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length >= 6) {
    const hdr = b.subarray(0, 6).toString('ascii');
    if (hdr === 'GIF87a' || hdr === 'GIF89a') return 'image/gif';
  }
  if (b.length >= 12 && b.subarray(0, 4).toString('ascii') === 'RIFF' && b.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  return null;
}

function validateImage(photo, max) {
  if (photo?.ok !== true || !Buffer.isBuffer(photo.buffer)) {
    return err('town_album_fetch_failed', '小镇相册图片请求未成功');
  }
  const b = photo.buffer;
  if (!b.length) return err('town_album_empty', '相册图片为空');
  if (b.length > max) return err('town_album_too_large', '相册图片超出大小上限');
  const mime = mimeOf(b);
  if (!mime || !looksLikeImageBuffer(b)) {
    return err('town_album_not_image', '小镇返回的数据不是受支持的图片');
  }
  return { ok: true, buffer: b, mime };
}

function validReceiptMessageId(receipt) {
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) return '';
  if (
    receipt.ok === false
    || (receipt.retcode != null && Number(receipt.retcode)!==0)
    || /^(?:failed|error|async|pending)$/i.test(clean(receipt.status))
    || receipt.simulated === true
    || receipt.dryRun === true
    || receipt.sent === false
    || receipt.deliveryPending === true
  ) {
    return '';
  }
  const mid = clean(receipt.message_id ?? receipt.messageId);
  if (!mid || !MSG_ID.test(mid) || INVALID_MSG_WORDS.has(mid.toLowerCase())) return '';
  return mid;
}

function hashDedupeKey(roleId, key, reqId, id) {
  return crypto.createHash('sha256').update(`${roleId}|${key}|${reqId}|${id}`, 'utf8').digest('hex');
}

function sanitizePersistedEntry(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const at = Number(v.at);
  const status = clean(v.status);
  if (!Number.isFinite(at) || at <= 0) return null;
  if (!['pending', 'sent', 'unknown', 'failed'].includes(status)) return null;
  const out = {
    at,
    status,
    ok: status === 'sent',
    sent: status === 'sent',
  };
  if (status === 'unknown' || status === 'pending') {
    out.code = 'town_album_delivery_unknown';
    out.deliveryPending = true;
  } else if (status === 'failed') {
    out.code = clean(v.code).slice(0, 64) || 'town_album_send_failed';
  }
  if (Number.isInteger(v.bytes) && v.bytes > 0) out.bytes = v.bytes;
  return out;
}

/**
 * Access only the current role's authenticated album manifest (`item_id`).
 * Album IDs are capability links, never probe guessed ones.
 * When `stateDir` (or `paths.stateDir`) is provided, deduplication records are
 * persisted atomically as SHA-256 keyed metadata only (no image bytes, no raw
 * QQ/message/album IDs, no absolute paths). Without `stateDir`, dedup is
 * process-memory only.
 */
export function createTownAlbumActions({ paths = null, stateDir = '', getConfig, townApi, onebot, governor, now = Date.now } = {}) {
  const effectiveStateDir = clean(stateDir || paths?.stateDir);
  const ledgerFile = effectiveStateDir ? path.join(path.resolve(effectiveStateDir), LEDGER_NAME) : '';
  const memoryCache = new Map(); // hash -> { entry, messageId? }

  function pruneEntries(entries, curNow) {
    for (const [k, v] of Object.entries(entries)) {
      const ttl = (v.status === 'pending' || v.status === 'unknown') ? PENDING_TTL_MS : SENT_TTL_MS;
      if (curNow - v.at > ttl) delete entries[k];
    }
  }

  function loadLedger(curNow) {
    if (!ledgerFile) {
      const entries = {};
      for (const [k, v] of memoryCache) {
        const ttl = (v.entry.status === 'pending' || v.entry.status === 'unknown') ? PENDING_TTL_MS : SENT_TTL_MS;
        if (curNow - v.entry.at > ttl) memoryCache.delete(k);
        else entries[k] = v.entry;
      }
      return { ok: true, entries, persistent: false };
    }
    try {
      const dirAbs = path.dirname(ledgerFile);
      if (!fs.existsSync(dirAbs)) return { ok: true, entries: {}, persistent: true };
      const dirStat = fs.lstatSync(dirAbs);
      if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) return { ok: false };
      if (!fs.existsSync(ledgerFile)) return { ok: true, entries: {}, persistent: true };
      const fileStat = fs.lstatSync(ledgerFile);
      if (!fileStat.isFile() || fileStat.isSymbolicLink() || fileStat.size > 2 * 1024 * 1024) return { ok: false };
      const raw = JSON.parse(fs.readFileSync(ledgerFile, 'utf8'));
      if (!raw || typeof raw !== 'object' || raw.version !== 1 || !raw.entries || typeof raw.entries !== 'object' || Array.isArray(raw.entries)) {
        return { ok: false };
      }
      const entries = {};
      for (const [k, v] of Object.entries(raw.entries)) {
        if (!SHA256_HEX.test(k)) return { ok: false };
        const cleanEntry = sanitizePersistedEntry(v);
        if (!cleanEntry) return { ok: false };
        entries[k] = cleanEntry;
      }
      pruneEntries(entries, curNow);
      return { ok: true, entries, persistent: true };
    } catch {
      return { ok: false };
    }
  }

  function saveLedger(entries) {
    if (!ledgerFile) return true;
    try {
      const dirAbs = path.dirname(ledgerFile);
      if (fs.existsSync(dirAbs)) {
        const dirStat = fs.lstatSync(dirAbs);
        if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) return false;
      }
      if (fs.existsSync(ledgerFile)) {
        const fileStat = fs.lstatSync(ledgerFile);
        if (!fileStat.isFile() || fileStat.isSymbolicLink()) return false;
      }
      atomicWriteJson(ledgerFile, { version: 1, entries });
      return true;
    } catch {
      return false;
    }
  }

  function formatDeduplicated(hash, entry, id, persistent) {
    const mem = memoryCache.get(hash);
    if (entry.status === 'pending') {
      return err(
        mem ? 'town_album_pending' : 'town_album_delivery_unknown',
        mem
          ? '该次相册照片发送正在处理，不能重复发送'
          : '上次相册照片发送已中断（待核对），重启后不自动重发',
        { deliveryPending: true, deduplicated: true },
      );
    }
    if (entry.status === 'unknown') {
      return err(
        'town_album_delivery_unknown',
        '上次相册照片发送结果未知（待核对），不自动重发',
        { deliveryPending: true, deduplicated: true },
      );
    }
    if (entry.status === 'sent') {
      return {
        ok: true,
        sent: true,
        id,
        ...(mem?.messageId ? { messageId: mem.messageId } : {}),
        ...(entry.bytes ? { bytes: entry.bytes } : {}),
        deduplicated: true,
        ...(persistent && !mem?.messageId ? { note: '重启后按持久化去重记录拦截，未重发（历史回执编号不落盘）' } : {}),
      };
    }
    return err(
      entry.code || 'town_album_send_failed',
      '该次相册照片发送请求此前已失败，未自动重发',
      { deduplicated: true },
    );
  }

  async function getPhoto(id, thumb, max) {
    let list;
    try {
      list = await townApi.call('album', { limit: 100 });
    } catch {
      return err('town_album_unavailable', '当前角色的相册列表读取失败');
    }
    if (!list || typeof list !== 'object' || list.ok === false || !Array.isArray(list.items)) {
      return err('town_album_unavailable', '当前角色的相册列表响应异常');
    }
    // Only accept exact `item_id` entries returned in the current role's authenticated album list.
    const owned = list.items.some((it) => it && typeof it === 'object' && typeof it.item_id === 'string' && it.item_id.trim() === id);
    if (!owned) {
      return err('town_album_not_owned', '仅可读取当前角色相册列表中实际存在的 item_id 照片编号');
    }
    try {
      return validateImage(await townApi.fetchAlbumFile(id, Boolean(thumb)), max);
    } catch {
      return err('town_album_fetch_failed', '小镇相册图片读取失败');
    }
  }

  return async function albumAction(act, args = {}, ctx = {}) {
    const cfg = getConfig() || {};
    if (cfg.town?.enabled !== true) {
      return err('town_disabled', '鱼缸小镇功能当前未开启');
    }
    const role = roleIdOf(cfg);
    if (role !== 'vela') {
      return err('town_album_role_invalid', '当前角色身份配置不一致或缺失，已拒绝访问相册');
    }
    if (hasDisallowedArgs(args)) {
      return err('town_album_bad_args', '仅接受相册列表中的 id，不能指定URL、路径、收件人或其他参数');
    }
    const id = clean(args.id);
    if (!ALBUM_ID.test(id)) {
      return err('town_album_bad_id', '仅接受相册列表中的合法 al_ 编号');
    }

    if (act === 'album_get') {
      if (!canInspectTownAlbum(ctx, cfg)) {
        return err('town_album_owner_only', '仅主人会话或当前角色受控自主回合可以查看自己的相册照片');
      }
      const initialOwner=ownerKey(cfg);
      let photo = await getPhoto(id, false, MAX_VIEW);
      let thumbnail = false;
      if (photo.code === 'town_album_too_large') {
        photo = await getPhoto(id, true, MAX_VIEW);
        thumbnail = true;
      }
      if (!photo.ok) return photo;
      const fresh=getConfig() || {};
      if (roleIdOf(fresh)!==role || ownerKey(fresh)!==initialOwner || fresh.town?.enabled!==true || !canInspectTownAlbum(ctx,fresh)) return err('town_album_owner_changed','取图期间角色或会话权限已改变，不返回照片。');
      return {
        ok: true,
        id,
        bytes: photo.buffer.length,
        thumbnail,
        visionAttached: 1,
        __visionImages: [{ mime: photo.mime, base64: photo.buffer.toString('base64'), label: '当前角色小镇相册照片' }],
        hint: '只有实际模型收到图片时才能描述画面；仅在主人当前QQ私聊明确要求时可用 album_send 发给主人本人。',
      };
    }

    if (act !== 'album_send') {
      return err('town_album_bad_action', '不支持的相册动作');
    }

    const reqId = clean(ctx?.requestMessageId);
    if (!ownerPrivate(ctx, cfg) || !reqId || !ownerRequestsPhoto(ctx)) {
      return err('town_album_owner_only', '仅主人明确的QQ私聊请求允许发相册照片');
    }
    if (!cfg.snowluma?.enabled || typeof onebot?.sendPrivateMsg !== 'function' || typeof governor?.runSend !== 'function') {
      return err('town_album_qq_unavailable', 'QQ通道或发送治理未就绪，未发送照片');
    }

    const key = ownerKey(cfg);
    const dedupeHash = hashDedupeKey(role, key, reqId, id);
    const curNow = now();
    const ledger = loadLedger(curNow);
    if (!ledger.ok) {
      return err('town_album_state_corrupt', '相册发送去重记录不可读或异常，为防止重复发送已暂停发送');
    }
    if (Object.hasOwn(ledger.entries, dedupeHash)) {
      return formatDeduplicated(dedupeHash, ledger.entries[dedupeHash], id, ledger.persistent);
    }
    if (Object.keys(ledger.entries).length >= MAX_RECORDS) {
      return err('town_album_delivery_busy', '待核对的相册发送记录过多，暂不发送');
    }

    const pendingEntry = { at: curNow, status: 'pending', ok: false, sent: false, code: 'town_album_delivery_unknown', deliveryPending: true };
    ledger.entries[dedupeHash] = pendingEntry;
    if (ledger.persistent && !saveLedger(ledger.entries)) {
      return err('town_album_state_write_failed', '无法持久化发送前占位记录，未发送照片');
    }
    memoryCache.set(dedupeHash, { entry: pendingEntry });

    const finish = (entry, result, messageId = '') => {
      const savedEntry = sanitizePersistedEntry(entry);
      if (savedEntry) {
        const latest = loadLedger(now());
        if (latest.ok) {
          latest.entries[dedupeHash] = savedEntry;
          const persisted = saveLedger(latest.entries);
          memoryCache.set(dedupeHash, { entry: savedEntry, ...(messageId ? { messageId } : {}) });
          if (ledger.persistent && !persisted && savedEntry.status === 'sent') {
            return { ...result, statePersistWarning: true };
          }
        } else {
          memoryCache.set(dedupeHash, { entry: savedEntry, ...(messageId ? { messageId } : {}) });
        }
      }
      return result;
    };

    const photo = await getPhoto(id, false, MAX_SEND);
    if (!photo.ok) {
      return finish({ at: now(), status: 'failed', code: photo.code }, photo);
    }

    // Re-verify role, owner, and channel switches after awaiting remote album fetch.
    const current = getConfig() || {};
    if (
      roleIdOf(current) !== role
      || ownerKey(current) !== key
      || !ownerPrivate(ctx, current)
      || !ownerRequestsPhoto(ctx)
      || current.snowluma?.enabled !== true
      || current.town?.enabled !== true
      || typeof onebot?.sendPrivateMsg !== 'function'
      || typeof governor?.runSend !== 'function'
    ) {
      const changed = err('town_album_owner_changed', '角色、主人或通道配置已变更，未发送');
      return finish({ at: now(), status: 'failed', code: changed.code }, changed);
    }

    try {
      const receipt = await governor.runSend(
        ctx,
        { kind: 'image', target: key },
        () => {
          const fresh=getConfig() || {};
          if (roleIdOf(fresh)!==role || ownerKey(fresh)!==key || fresh.town?.enabled!==true || fresh.snowluma?.enabled!==true || !ownerPrivate(ctx,fresh) || !ownerRequestsPhoto(ctx)) {
            throw Object.assign(new Error('角色或会话权限已变更，未发送'),{code:'governance_denied'});
          }
          return onebot.sendPrivateMsg(key.slice(8), [{ type: 'image', data: { file: 'base64://' + photo.buffer.toString('base64') } }]);
        },
      );
      const messageId = validReceiptMessageId(receipt);
      if (!messageId) {
        const unknown = err('town_album_delivery_unknown', '缺少有效图片消息回执，不能确认送达，不自动重发', { deliveryPending: true });
        return finish({ at: now(), status: 'unknown' }, unknown);
      }
      return finish(
        { at: now(), status: 'sent', bytes: photo.buffer.length },
        { ok: true, sent: true, id, messageId, bytes: photo.buffer.length },
        messageId,
      );
    } catch (e) {
      if (e?.code === 'governance_stopped' || e?.code === 'governance_denied') {
        const blocked = err(e.code, '发送治理已拒绝或系统已急停，未发送照片');
        return finish({ at: now(), status: 'failed', code: e.code }, blocked);
      }
      const unknown = err('town_album_delivery_unknown', 'QQ图片发送被拒绝或结果未知，不自动重发', { deliveryPending: true });
      return finish({ at: now(), status: 'unknown' }, unknown);
    }
  };
}
