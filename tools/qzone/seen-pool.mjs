/**
 * 今日「好友爱看」足迹池（和 B站 watch-pool 同一个思路）：
 *   data/qzone/seen-pool/YYYY-MM-DD/index.json   ← 说说正文/作者/图片/评论数/点赞评论状态
 *   data/qzone/seen-pool/YYYY-MM-DD/images/*.jpg ← 当日看到的图（最多每条 2 张）
 *
 * 当日写入清理旧日；查询与迟到历史写入不会删除其它日期。
 */
import fs from 'node:fs';
import path from 'node:path';

import {createDayPool,localDay} from '../../core/media/day-pool.js';
export {localDay};
export function poolRoot(paths){return path.join(paths.dataDir||paths.stateDir||'.','qzone','seen-pool')}
const pool=createDayPool(poolRoot,80);
export const {dayDir,indexPath,prunePool,readDay,writeDay}=pool;

export function saveImage(paths, day, tid, index, buffer, mime = 'image/jpeg') {
  const ext = /png/i.test(String(mime)) ? 'png' : /webp/i.test(String(mime)) ? 'webp' : 'jpg';
  const dir = path.join(dayDir(paths, day), 'images');
  fs.mkdirSync(dir, { recursive: true });
  if(!Number.isInteger(Number(index))||Number(index)<0||Number(index)>10000)throw Error('图片编号无效');
  const name = (String(tid || 'post').replace(/[^0-9A-Za-z_-]/g, '') || 'post') + '-' + Number(index);
  const file = path.join(dir, name + '.' + ext);
  fs.writeFileSync(file, buffer);
  return file;
}

/** 同一条说说（tid）只留一条，新数据覆盖旧数据（点赞/评论状态因此不丢）。 */
export function upsertItem(paths, item = {}, { day = localDay() } = {}) {
  const tid=String(item.tid||'').trim();if(!tid)return null;
  return pool.upsert(paths,day,{...item,tid},x=>String(x.tid)===tid);
}

export function patchItem(paths,tid,patch={}, {day=localDay()}={}){
  return pool.patch(paths,day,x=>String(x.tid)===String(tid),patch);
}

export function listToday(paths, { day = localDay() } = {}) {
  return readDay(paths, day).map((x) => ({
    ...x,
    images: (Array.isArray(x.images) ? x.images : []).filter((f) => f && fs.existsSync(f)),
  }));
}
