/**
 * 今日「刷过的视频」池（照 Stellar 的 image-pool 思路）：
 *   data/bili/watch-pool/YYYY-MM-DD/index.json   ← 标题/作者/封面/BV/点赞评论状态
 *   data/bili/watch-pool/YYYY-MM-DD/covers/*.jpg ← 当日封面（Cetus 可以直接拿去发图）
 *
 * 规则：只留今天；写入时清理其它日期目录，查询只读（跨天自动清，不依赖定时器）。
 */
import fs from 'node:fs';
import {looksLikeImageBuffer} from '../../core/security/safe-fetch.js';
import path from 'node:path';

import {createDayPool,localDay,DAY_RE} from '../../core/media/day-pool.js';
export {localDay};
export function poolRoot(paths){return path.join(paths.biliDir,'watch-pool')}
const pool=createDayPool(poolRoot,60);
export const {dayDir,indexPath,prunePool,readDay,writeDay}=pool;

/** 把封面存进当天目录，返回绝对路径（Cetus 发图/配图直接用这个路径）。 */
export function saveCover(paths, day, bvid, buffer, mime = 'image/jpeg') {
  mime=coverType(buffer)||mime;
  const ext = /gif/i.test(mime)?'gif':/png/i.test(String(mime)) ? 'png' : /webp/i.test(String(mime)) ? 'webp' : 'jpg';
  const dir = path.join(dayDir(paths, day), 'covers');
  fs.mkdirSync(dir, { recursive: true });
  const name = String(bvid || 'cover').replace(/[^0-9A-Za-z_-]/g, '') || 'cover';
  const file = path.join(dir, name + '.' + ext);
  fs.writeFileSync(file, buffer);
  return file;
}

export function coverType(buf){
  if(!looksLikeImageBuffer(buf))return '';
  return ({137:'image/png',255:'image/jpeg',71:'image/gif',82:'image/webp'})[buf[0]]||'';
}

function cachedCover(paths,day,id){
  if(!/^BV[a-zA-Z0-9]{10}$/.test(id))return '';
  for(const ext of ['jpg','png','webp','gif']){
    const file=path.join(dayDir(paths,day),'covers',id+'.'+ext);
    if(fs.existsSync(file))return file;
  }
  return '';
}

/** 同一天同一个目标（BV+cid；旧无 cid 记录按 BV）只留一条，新数据覆盖旧数据，点赞/评论状态因此不会丢。 */
export function upsertItem(paths, item = {}, { day = localDay() } = {}) {
  const bvid=String(item.bvid||'').trim();if(!bvid)return null;
  const cid=String(item.cid??'').trim();
  const match=x=>String(x?.bvid||'')===bvid&&(cid?String(x?.cid??'')===cid:!String(x?.cid??'').trim());
  return pool.upsert(paths,day,{...item,bvid,...(cid?{cid}:{})},match);
}

export function patchItem(paths,bvid,patch={}, {day=localDay()}={}){
  return pool.patch(paths,day,x=>String(x.bvid)===String(bvid),patch);
}

/** 今天刷过的视频（封面只回真实存在的文件路径）。 */
export function listToday(paths, { day = localDay() } = {}) {
  if(!DAY_RE.test(day))return [];
  const rows=readDay(paths,day);
  // Older tool versions only left a timestamped index. Recover the index event, never infer playback.
  if(day===localDay()){
    const root=path.join(paths.biliDir,'video-index');
    const seen=new Set(rows.map(x=>x.bvid));
    let entries=[];
    try{entries=fs.readdirSync(root,{withFileTypes:true});}catch{}
    for(const dir of entries){
      if(!dir.isDirectory()||!/^BV[a-zA-Z0-9]{10}$/.test(dir.name)||seen.has(dir.name))continue;
      try{
        const file=path.join(root,dir.name,'manifest.json');
        const st=fs.lstatSync(file);
        if(!st.isFile()||st.size>8388608||localDay(st.mtime)!==day)continue;
        const m=JSON.parse(fs.readFileSync(file,'utf8'));
        if(m.bvid!==dir.name||!Number.isFinite(m.createdAt)||localDay(new Date(m.createdAt))!==day)continue;
        if(m.capabilities?.subtitles!=='ready'&&m.capabilities?.storyboard!=='ready')continue;
        rows.push({bvid:m.bvid,cover:m.cover,title:m.title,author:m.author,day,at:m.createdAt,action:'video_index'});
      }catch{}
    }
  }
  return rows.sort((a,b)=>b.at-a.at).slice(0,60).map((x) => {
    const coverFile = x.coverFile && fs.existsSync(x.coverFile) ? x.coverFile : cachedCover(paths,day,x.bvid);
    return { ...x, coverFile };
  });
}
