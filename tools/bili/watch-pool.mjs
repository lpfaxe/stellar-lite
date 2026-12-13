/**
 * 今日「刷过的视频」池（照 Stellar 的 image-pool 思路）：
 *   data/bili/watch-pool/YYYY-MM-DD/index.json   ← 标题/作者/封面/BV/点赞评论状态
 *   data/bili/watch-pool/YYYY-MM-DD/covers/*.jpg ← 当日封面（Cetus 可以直接拿去发图）
 *
 * 规则：只留今天；任何一次读取/写入都顺手删掉其它日期目录（跨天自动清，不依赖定时器）。
 */
import fs from 'node:fs';
import path from 'node:path';

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

export function localDay(now = new Date()) {
  return now.toLocaleDateString('sv-SE');
}

export function poolRoot(paths) {
  return path.join(paths.biliDir, 'watch-pool');
}

export function dayDir(paths, day) {
  return path.join(poolRoot(paths), day);
}

export function indexPath(paths, day) {
  return path.join(dayDir(paths, day), 'index.json');
}

/** 删掉不是今天的日期目录；返回删掉几个。 */
export function prunePool(paths, keepDay = localDay()) {
  let removed = 0;
  let entries = [];
  try { entries = fs.readdirSync(poolRoot(paths), { withFileTypes: true }); } catch { return 0; }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (!DAY_RE.test(entry.name) || entry.name === keepDay) continue;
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
  const dir = dayDir(paths, day);
  fs.mkdirSync(dir, { recursive: true });
  const file = indexPath(paths, day);
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify({ day, at: Date.now(), items }, null, 2), 'utf8');
  fs.renameSync(tmp, file);
  return items;
}

/** 把封面存进当天目录，返回绝对路径（Cetus 发图/配图直接用这个路径）。 */
export function saveCover(paths, day, bvid, buffer, mime = 'image/jpeg') {
  const ext = /png/i.test(String(mime)) ? 'png' : /webp/i.test(String(mime)) ? 'webp' : 'jpg';
  const dir = path.join(dayDir(paths, day), 'covers');
  fs.mkdirSync(dir, { recursive: true });
  const name = String(bvid || 'cover').replace(/[^0-9A-Za-z_-]/g, '') || 'cover';
  const file = path.join(dir, name + '.' + ext);
  fs.writeFileSync(file, buffer);
  return file;
}

/** 同一天同一个 BV 只留一条（新数据覆盖旧数据，点赞/评论状态因此不会丢）。 */
export function upsertItem(paths, item = {}, { day = localDay() } = {}) {
  prunePool(paths, day);
  const bvid = String(item.bvid || '').trim();
  if (!bvid) return null;
  const items = readDay(paths, day);
  const prev = items.find((x) => x.bvid === bvid) || {};
  const next = { ...prev, ...item, bvid, day, at: Number(item.at) || prev.at || Date.now() };
  writeDay(paths, day, [next, ...items.filter((x) => x.bvid !== bvid)].slice(0, 60));
  return next;
}

/** 看完/点赞/评论后回填状态；找不到就返回 null（不凭空造条目）。 */
export function patchItem(paths, bvid, patch = {}, { day = localDay() } = {}) {
  const items = readDay(paths, day);
  const idx = items.findIndex((x) => String(x.bvid) === String(bvid));
  if (idx < 0) return null;
  items[idx] = { ...items[idx], ...patch };
  writeDay(paths, day, items);
  return items[idx];
}

/** 今天刷过的视频（封面只回真实存在的文件路径）。 */
export function listToday(paths, { day = localDay() } = {}) {
  prunePool(paths, day);
  return readDay(paths, day).map((x) => {
    const coverFile = x.coverFile && fs.existsSync(x.coverFile) ? x.coverFile : '';
    return { ...x, coverFile };
  });
}
