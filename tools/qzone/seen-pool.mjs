/**
 * 今日「好友爱看」足迹池（和 B站 watch-pool 同一个思路）：
 *   data/qzone/seen-pool/YYYY-MM-DD/index.json   ← 说说正文/作者/图片/评论数/点赞评论状态
 *   data/qzone/seen-pool/YYYY-MM-DD/images/*.jpg ← 当日看到的图（最多每条 2 张）
 *
 * 只留今天；任何读写都顺手删掉别的日期目录（跨天自动清）。
 */
import fs from 'node:fs';
import path from 'node:path';

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

export function localDay(now = new Date()) {
  return now.toLocaleDateString('sv-SE');
}

export function poolRoot(paths) {
  return path.join(paths.dataDir || paths.stateDir || '.', 'qzone', 'seen-pool');
}

export function dayDir(paths, day) {
  return path.join(poolRoot(paths), day);
}

export function indexPath(paths, day) {
  return path.join(dayDir(paths, day), 'index.json');
}

export function prunePool(paths, keepDay = localDay()) {
  let removed = 0;
  let entries = [];
  try { entries = fs.readdirSync(poolRoot(paths), { withFileTypes: true }); } catch { return 0; }
  for (const entry of entries) {
    if (!entry.isDirectory() || !DAY_RE.test(entry.name) || entry.name === keepDay) continue;
    try { fs.rmSync(path.join(poolRoot(paths), entry.name), { recursive: true, force: true }); removed += 1; } catch {}
  }
  return removed;
}

export function readDay(paths, day = localDay()) {
  try {
    const parsed = JSON.parse(fs.readFileSync(indexPath(paths, day), 'utf8'));
    return Array.isArray(parsed?.items) ? parsed.items : [];
  } catch { return []; }
}

export function writeDay(paths, day, items) {
  fs.mkdirSync(dayDir(paths, day), { recursive: true });
  const file = indexPath(paths, day);
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify({ day, at: Date.now(), items }, null, 2), 'utf8');
  fs.renameSync(tmp, file);
  return items;
}

export function saveImage(paths, day, tid, index, buffer, mime = 'image/jpeg') {
  const ext = /png/i.test(String(mime)) ? 'png' : /webp/i.test(String(mime)) ? 'webp' : 'jpg';
  const dir = path.join(dayDir(paths, day), 'images');
  fs.mkdirSync(dir, { recursive: true });
  const name = (String(tid || 'post').replace(/[^0-9A-Za-z_-]/g, '') || 'post') + '-' + index;
  const file = path.join(dir, name + '.' + ext);
  fs.writeFileSync(file, buffer);
  return file;
}

/** 同一条说说（tid）只留一条，新数据覆盖旧数据（点赞/评论状态因此不丢）。 */
export function upsertItem(paths, item = {}, { day = localDay() } = {}) {
  prunePool(paths, day);
  const tid = String(item.tid || '').trim();
  if (!tid) return null;
  const items = readDay(paths, day);
  const prev = items.find((x) => String(x.tid) === tid) || {};
  const next = { ...prev, ...item, tid, day, at: Number(item.at) || prev.at || Date.now() };
  writeDay(paths, day, [next, ...items.filter((x) => String(x.tid) !== tid)].slice(0, 80));
  return next;
}

export function patchItem(paths, tid, patch = {}, { day = localDay() } = {}) {
  const items = readDay(paths, day);
  const idx = items.findIndex((x) => String(x.tid) === String(tid));
  if (idx < 0) return null;
  items[idx] = { ...items[idx], ...patch };
  writeDay(paths, day, items);
  return items[idx];
}

export function listToday(paths, { day = localDay() } = {}) {
  prunePool(paths, day);
  return readDay(paths, day).map((x) => ({
    ...x,
    images: (Array.isArray(x.images) ? x.images : []).filter((f) => f && fs.existsSync(f)),
  }));
}
