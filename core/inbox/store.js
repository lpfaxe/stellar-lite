import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteJson } from '../config.js';
import { localDayKey } from '../brain/usage-ledger.js';

export const INBOX_SOURCES = new Set(['qq', 'bili', 'qzone', 'town']);
export const INBOX_STATUSES = new Set(['pending', 'processing', 'done', 'skipped', 'logged', 'failed', 'needs_review']);
export const INBOX_AUDIENCES = new Set(['owner', 'private', 'group', 'public']);
export const INBOX_PRIORITIES = new Set(['urgent', 'normal', 'low']);
export const INBOX_NOTIFY_STATES = new Set(['none', 'notify_later', 'notify_now', 'notified']);

const SOURCE_LABELS = {
  qq: 'QQ',
  bili: 'B站',
  qzone: '空间',
  town: '小镇',
};

const STATUS_LABELS = {
  pending: '待处理',
  processing: '处理中',
  done: '已处理',
  skipped: '已忽略',
  logged: '已记录',
  failed: '失败',
  needs_review: '待复核',
};

function unlinkSafe(filePath) {
  try {
    fs.unlinkSync(filePath);
    return true;
  } catch (err) {
    if (err?.code === 'ENOENT') return false;
    throw err;
  }
}

function fmtHm(ts) {
  const d = new Date(Number(ts) || Date.now());
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function parseDayKeyMs(dayStr) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dayStr || ''));
  if (!m) return NaN;
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
}

export function isVisibleForAudience(item, { audience = 'group', conversationKey = '' } = {}) {
  if (!item) return false;
  if (audience === 'owner') return true;
  if (item.audience === 'public') return true;
  if (item.source === 'qq' && conversationKey && item.channelKey === conversationKey) return true;
  return false;
}

export class InboxStore {
  constructor({ inboxDir, logger = null, retentionDays = 30 } = {}) {
    if (!inboxDir) throw new Error('InboxStore 需要 inboxDir');
    this.dir = inboxDir;
    this.logger = logger;
    this.retentionDays = Math.max(3, Number(retentionDays) || 30);
    this.metaFile = path.join(this.dir, '_meta.json');
    this.dayCache = new Map();
    this.idToDay = new Map();
    fs.mkdirSync(this.dir, { recursive: true });
    this._recoverStaleProcessing();
  }

  _dayFile(day) {
    const safeDay = String(day || localDayKey()).replace(/[^0-9-]/g, '') || localDayKey();
    return path.join(this.dir, `${safeDay}.jsonl`);
  }

  _readMeta() {
    if (!fs.existsSync(this.metaFile)) return { archivedDays: {} };
    try {
      const data = JSON.parse(fs.readFileSync(this.metaFile, 'utf8'));
      return {
        archivedDays: data?.archivedDays && typeof data.archivedDays === 'object' ? data.archivedDays : {},
      };
    } catch {
      return { archivedDays: {} };
    }
  }

  _writeMeta(meta) {
    atomicWriteJson(this.metaFile, meta);
  }

  _loadDay(day) {
    const safeDay = String(day || localDayKey()).replace(/[^0-9-]/g, '') || localDayKey();
    if (this.dayCache.has(safeDay)) return this.dayCache.get(safeDay);

    const file = this._dayFile(safeDay);
    const itemsMap = new Map();
    const dedupMap = new Map();

    if (fs.existsSync(file)) {
      const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean);
      for (const line of lines) {
        let rec;
        try { rec = JSON.parse(line); } catch { continue; }
        if (!rec || !rec.id) continue;
        if (rec.op === 'add' || (!rec.op && rec.source)) {
          const { op: _op, ...rest } = rec;
          itemsMap.set(rec.id, rest);
          this.idToDay.set(rec.id, safeDay);
          if (rest.dedupKey) dedupMap.set(rest.dedupKey, rest.id);
        } else if (rec.op === 'patch') {
          const cur = itemsMap.get(rec.id);
          if (cur) {
            const { op: _op, ...patch } = rec;
            Object.assign(cur, patch);
          }
        }
      }
    }

    const bucket = { day: safeDay, itemsMap, dedupMap };
    this.dayCache.set(safeDay, bucket);
    return bucket;
  }

  _appendRecord(day, record) {
    fs.mkdirSync(this.dir, { recursive: true });
    fs.appendFileSync(this._dayFile(day), JSON.stringify(record) + '\n', 'utf8');
  }

  _recoverStaleProcessing(now = Date.now()) {
    const today = localDayKey(now);
    const yest = localDayKey(now - 86_400_000);
    for (const day of new Set([yest, today])) {
      if (!fs.existsSync(this._dayFile(day))) continue;
      const bucket = this._loadDay(day);
      for (const item of bucket.itemsMap.values()) {
        if (item.status === 'processing') {
          const patch = {
            status: 'needs_review',
            handledNote: '服务重启时处于处理中，已转为人工复核以防重复发送',
            updatedAt: now,
          };
          Object.assign(item, patch);
          this._appendRecord(day, { op: 'patch', id: item.id, ...patch });
          this.logger?.warn('inbox', 'inbox.recovered_processing', { id: item.id, day, source: item.source });
        }
      }
    }
  }

  listDays() {
    if (!fs.existsSync(this.dir)) return [];
    return fs.readdirSync(this.dir)
      .filter((f) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f))
      .map((f) => f.slice(0, 10))
      .sort((a, b) => (a < b ? 1 : -1));
  }

  ingest(entry = {}) {
    const ts = Number(entry.ts) > 0 ? Number(entry.ts) : Date.now();
    const day = localDayKey(ts);
    const bucket = this._loadDay(day);

    const source = INBOX_SOURCES.has(entry.source) ? entry.source : 'qq';
    const audience = INBOX_AUDIENCES.has(entry.audience) ? entry.audience : 'public';
    const priority = INBOX_PRIORITIES.has(entry.priority) ? entry.priority : 'normal';
    const status = INBOX_STATUSES.has(entry.status) ? entry.status : 'pending';
    const notifyOwner = INBOX_NOTIFY_STATES.has(entry.notifyOwner) ? entry.notifyOwner : 'none';
    const dedupKey = String(entry.dedupKey || '').trim().slice(0, 180);

    if (dedupKey && bucket.dedupMap.has(dedupKey)) {
      const existingId = bucket.dedupMap.get(dedupKey);
      const existing = bucket.itemsMap.get(existingId);
      if (existing) {
        if (entry.coalesce === true) {
          const delta = Math.max(1, Number(entry.countDelta) || 1);
          const nextCount = (Number(existing.count) || 1) + delta;
          const nextSummary = entry.summary
            ? String(entry.summary).trim().slice(0, 300)
            : `${existing.summary.replace(/（累计.*$/, '')}（累计 ${nextCount} 次）`;
          const patch = {
            count: nextCount,
            summary: nextSummary,
            ts,
            updatedAt: Date.now(),
          };
          if (entry.detail !== undefined) patch.detail = String(entry.detail || '').slice(0, 1200);
          Object.assign(existing, patch);
          this._appendRecord(day, { op: 'patch', id: existing.id, ...patch });
          return { item: { ...existing }, created: false, coalesced: true };
        }
        return { item: { ...existing }, created: false, deduplicated: true };
      }
    }

    const id = `inb_${ts.toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const item = {
      id,
      day,
      ts,
      updatedAt: ts,
      source,
      channelKey: String(entry.channelKey || '').slice(0, 120),
      kind: String(entry.kind || 'msg').slice(0, 40),
      senderId: String(entry.senderId || '').slice(0, 80),
      senderName: String(entry.senderName || entry.senderId || '未知').slice(0, 80),
      summary: String(entry.summary || '').trim().slice(0, 300),
      detail: String(entry.detail || '').trim().slice(0, 1200),
      ref: entry.ref && typeof entry.ref === 'object' ? entry.ref : {},
      audience,
      priority,
      status,
      notifyOwner,
      handledNote: String(entry.handledNote || '').slice(0, 300),
      dedupKey,
      count: Math.max(1, Number(entry.count) || 1),
    };

    bucket.itemsMap.set(id, item);
    if (dedupKey) bucket.dedupMap.set(dedupKey, id);
    this.idToDay.set(id, day);
    this._appendRecord(day, { op: 'add', ...item });
    return { item: { ...item }, created: true };
  }

  getById(id, { day = '' } = {}) {
    const targetId = String(id || '').trim();
    if (!targetId) return null;
    const hintDay = day || this.idToDay.get(targetId) || '';
    if (hintDay) {
      const bucket = this._loadDay(hintDay);
      const hit = bucket.itemsMap.get(targetId);
      if (hit) return { item: { ...hit }, day: hintDay };
    }
    for (const d of this.listDays()) {
      const bucket = this._loadDay(d);
      const hit = bucket.itemsMap.get(targetId);
      if (hit) return { item: { ...hit }, day: d };
    }
    return null;
  }

  update(id, patch = {}, { day = '' } = {}) {
    const targetId = String(id || '').trim();
    if (!targetId) throw new Error('收件箱更新缺少条目 id');
    const hintDay = day || this.idToDay.get(targetId) || '';
    const daysToScan = hintDay ? [hintDay, ...this.listDays().filter((d) => d !== hintDay)] : this.listDays();

    for (const d of daysToScan) {
      const bucket = this._loadDay(d);
      const item = bucket.itemsMap.get(targetId);
      if (!item) continue;
      const clean = { updatedAt: Date.now() };
      if (patch.status !== undefined) {
        if (!INBOX_STATUSES.has(patch.status)) {
          throw new Error(`非法收件箱状态：${patch.status}`);
        }
        clean.status = patch.status;
      }
      if (patch.notifyOwner !== undefined) {
        if (!INBOX_NOTIFY_STATES.has(patch.notifyOwner)) {
          throw new Error(`非法转告状态：${patch.notifyOwner}`);
        }
        clean.notifyOwner = patch.notifyOwner;
      }
      if (patch.priority !== undefined) {
        if (!INBOX_PRIORITIES.has(patch.priority)) {
          throw new Error(`非法优先级：${patch.priority}`);
        }
        clean.priority = patch.priority;
      }
      if (patch.handledNote !== undefined) {
        clean.handledNote = String(patch.handledNote || '').slice(0, 300);
      }
      if (patch.summary !== undefined) {
        clean.summary = String(patch.summary || '').slice(0, 300);
      }
      Object.assign(item, clean);
      this._appendRecord(d, { op: 'patch', id: targetId, ...clean });
      return { ok: true, item: { ...item } };
    }
    throw new Error(`未找到收件箱条目：${targetId}`);
  }

  claimPending({ limit = 5, sources = ['bili', 'qzone', 'town'], now = Date.now() } = {}) {
    const cap = Math.max(1, Math.min(20, Number(limit) || 5));
    const allowSrc = new Set(Array.isArray(sources) && sources.length ? sources : ['bili', 'qzone', 'town']);
    const today = localDayKey(now);
    const yest = localDayKey(now - 86_400_000);

    const candidates = [];
    for (const day of [yest, today]) {
      if (day === yest && !fs.existsSync(this._dayFile(yest))) continue;
      const bucket = this._loadDay(day);
      for (const item of bucket.itemsMap.values()) {
        if (item.status === 'pending' && allowSrc.has(item.source)) {
          candidates.push(item);
        }
      }
    }
    candidates.sort((a, b) => a.ts - b.ts);

    const claimed = [];
    for (const item of candidates.slice(0, cap)) {
      const res = this.update(item.id, { status: 'processing' }, { day: item.day });
      claimed.push(res.item);
    }
    return claimed;
  }

  list({
    day = localDayKey(),
    source = '',
    status = '',
    notifyOwner = '',
    audience = 'owner',
    conversationKey = '',
    limit = 80,
    sinceMs = 0,
  } = {}) {
    const targetDay = String(day || localDayKey());
    if (!fs.existsSync(this._dayFile(targetDay))) return [];
    const bucket = this._loadDay(targetDay);
    const cap = Math.max(1, Math.min(300, Number(limit) || 80));

    const out = [];
    for (const item of bucket.itemsMap.values()) {
      if (!isVisibleForAudience(item, { audience, conversationKey })) continue;
      if (source && item.source !== source) continue;
      if (status && item.status !== status) continue;
      if (notifyOwner && item.notifyOwner !== notifyOwner) continue;
      if (sinceMs > 0 && item.ts < sinceMs) continue;
      out.push({ ...item });
    }
    out.sort((a, b) => b.ts - a.ts);
    return out.slice(0, cap);
  }

  stats(day = localDayKey()) {
    const targetDay = String(day || localDayKey());
    const meta = this._readMeta();
    const bySource = { qq: 0, bili: 0, qzone: 0, town: 0 };
    const byStatus = { pending: 0, processing: 0, done: 0, skipped: 0, logged: 0, failed: 0, needs_review: 0 };
    let notifyLater = 0;
    let notifyNow = 0;

    if (fs.existsSync(this._dayFile(targetDay))) {
      const bucket = this._loadDay(targetDay);
      for (const item of bucket.itemsMap.values()) {
        bySource[item.source] = (bySource[item.source] || 0) + 1;
        byStatus[item.status] = (byStatus[item.status] || 0) + 1;
        if (item.notifyOwner === 'notify_later') notifyLater += 1;
        if (item.notifyOwner === 'notify_now') notifyNow += 1;
      }
    }

    const total = Object.values(byStatus).reduce((s, n) => s + n, 0);
    return {
      day: targetDay,
      total,
      pending: byStatus.pending,
      processing: byStatus.processing,
      done: byStatus.done,
      skipped: byStatus.skipped,
      logged: byStatus.logged,
      failed: byStatus.failed,
      needsReview: byStatus.needs_review,
      notifyLater,
      notifyNow,
      bySource,
      byStatus,
      archived: Boolean(meta.archivedDays?.[targetDay]),
    };
  }

  getSnapshot({
    now = Date.now(),
    windowMs = 10 * 60_000,
    audience = 'group',
    conversationKey = '',
    limit = 12,
    maxChars = 900,
  } = {}) {
    const today = localDayKey(now);
    const yest = localDayKey(now - 86_400_000);
    const cutoff = now - Math.max(60_000, Number(windowMs) || 10 * 60_000);

    const visibleRecent = [];
    const notifyItems = [];
    let pendingCount = 0;

    for (const day of new Set([yest, today])) {
      if (!fs.existsSync(this._dayFile(day))) continue;
      const bucket = this._loadDay(day);
      for (const item of bucket.itemsMap.values()) {
        if (!isVisibleForAudience(item, { audience, conversationKey })) continue;
        if (item.status === 'pending') pendingCount += 1;
        if (item.ts >= cutoff) visibleRecent.push({ ...item });
        if (audience === 'owner' && (item.notifyOwner === 'notify_later' || item.notifyOwner === 'notify_now')) {
          notifyItems.push({ ...item });
        }
      }
    }

    visibleRecent.sort((a, b) => a.ts - b.ts);
    const picked = visibleRecent.slice(-Math.max(1, Math.min(30, Number(limit) || 12)));
    notifyItems.sort((a, b) => a.ts - b.ts);
    const pickedNotify = notifyItems.slice(-5);

    if (!picked.length && !pickedNotify.length) {
      return { text: '', count: 0, pendingCount, notifyLaterCount: 0, items: [] };
    }

    const lines = [];
    const mins = Math.round((Number(windowMs) || 600_000) / 60_000);
    if (picked.length) {
      lines.push(`【近 ${mins} 分钟全端收件箱快照（展示 ${picked.length} 条；当天待处理 ${pendingCount} 条；更多可用 memory(action="inbox") 读取）】`);
      for (const it of picked) {
        const srcTag = SOURCE_LABELS[it.source] || it.source;
        const stTag = STATUS_LABELS[it.status] || it.status;
        const cleanSum = String(it.summary || '').replace(/\s+/g, ' ').slice(0, 95);
        lines.push(`- [${fmtHm(it.ts)} ${srcTag}·${stTag}] ${it.senderName}: ${cleanSum}`);
      }
    }
    if (pickedNotify.length) {
      lines.push('【待顺口转告主人（转告后可调 memory(action="inbox_ack", notifyOwner="notified") 消除）】');
      for (const it of pickedNotify) {
        const srcTag = SOURCE_LABELS[it.source] || it.source;
        lines.push(`- (${it.id}) [${fmtHm(it.ts)} ${srcTag}] ${it.senderName}: ${String(it.handledNote || it.summary || '').slice(0, 90)}`);
      }
    }

    let text = lines.join('\n');
    const cap = Math.max(200, Number(maxChars) || 900);
    if (text.length > cap) {
      text = `${text.slice(0, cap - 1).trimEnd()}…`;
    }

    return {
      text,
      count: picked.length,
      pendingCount,
      notifyLaterCount: pickedNotify.length,
      items: picked,
    };
  }

  async archiveDayToMemory({ day = localDayKey(), memoryService, ask = null, force = false } = {}) {
    const targetDay = String(day || localDayKey());
    if (!memoryService) {
      return { ok: false, error: 'memoryService 未装配', day: targetDay };
    }
    const meta = this._readMeta();
    if (meta.archivedDays?.[targetDay] && !force) {
      return { ok: true, skipped: 'already_archived', day: targetDay, ...meta.archivedDays[targetDay] };
    }
    if (!fs.existsSync(this._dayFile(targetDay))) {
      meta.archivedDays[targetDay] = { archivedAt: Date.now(), importedCount: 0, skippedQq: 0 };
      this._writeMeta(meta);
      return { ok: true, day: targetDay, importedCount: 0, skippedQq: 0 };
    }

    const bucket = this._loadDay(targetDay);
    const bySource = new Map();
    let skippedQq = 0;

    for (const item of bucket.itemsMap.values()) {
      // QQ 原话已在入站时由 qq-ws.js 写入 memoryService.appendMessage，避免重复写入
      if (item.source === 'qq' && item.notifyOwner === 'none' && !item.handledNote) {
        skippedQq += 1;
        continue;
      }
      if (!bySource.has(item.source)) bySource.set(item.source, []);
      bySource.get(item.source).push(item);
    }

    let importedCount = 0;
    for (const [source, list] of bySource.entries()) {
      list.sort((a, b) => a.ts - b.ts);
      const label = SOURCE_LABELS[source] || source;
      const lines = list.slice(0, 40).map((it) => {
        const note = it.handledNote ? ` => ${it.handledNote}` : '';
        return `[${fmtHm(it.ts)}] ${it.senderName}: ${it.summary}${note}`;
      });
      const digest = `[${targetDay} ${label}收件箱汇总 (${list.length}条)]\n${lines.join('\n')}`;
      const res = memoryService.appendMessage({
        conversationKey: `inbox:${source}`,
        speakerId: source,
        speakerName: `${label}动态`,
        role: 'user',
        text: digest.slice(0, 3500),
        at: list[list.length - 1]?.ts || Date.now(),
      });
      if (res && res.ok !== false) importedCount += list.length;

      if ((source === 'bili' || source === 'qzone') && memoryService) {
        try {
          const noteText = `${targetDay} 收件箱汇总：「` + lines.slice(0, 6).join('；').slice(0, 280) + '」';
          if (typeof memoryService.upsertDailyZoneNote === 'function') {
            memoryService.upsertDailyZoneNote({ zone: source, day: targetDay, source: 'inbox-archive', text: noteText });
          } else if (typeof memoryService.insertZoneNote === 'function') {
            memoryService.insertZoneNote({ zone: source, day: targetDay, source: 'inbox-archive', text: noteText });
          }
        } catch {}
      }
    }

    if (typeof ask === 'function' && importedCount > 0 && typeof memoryService.runMaintenance === 'function') {
      try {
        await memoryService.runMaintenance({ now: Date.now() });
      } catch {}
    }

    meta.archivedDays[targetDay] = {
      archivedAt: Date.now(),
      importedCount,
      skippedQq,
    };
    this._writeMeta(meta);
    this.logger?.info('inbox', 'inbox.archived', { day: targetDay, importedCount, skippedQq });
    return { ok: true, day: targetDay, importedCount, skippedQq };
  }

  pruneOldFiles({ now = Date.now(), keepDays = this.retentionDays } = {}) {
    const keep = Math.max(3, Number(keepDays) || 30);
    const meta = this._readMeta();
    const todayMs = parseDayKeyMs(localDayKey(now));
    if (!Number.isFinite(todayMs)) return { removed: 0 };

    let removed = 0;
    for (const day of this.listDays()) {
      const dayMs = parseDayKeyMs(day);
      if (!Number.isFinite(dayMs)) continue;
      const ageDays = Math.floor((todayMs - dayMs) / 86_400_000);
      const isArchived = Boolean(meta.archivedDays?.[day]);
      if ((ageDays > keep && isArchived) || ageDays > keep * 2) {
        if (unlinkSafe(this._dayFile(day))) {
          this.dayCache.delete(day);
          removed += 1;
        }
      }
    }
    return { removed };
  }
}
