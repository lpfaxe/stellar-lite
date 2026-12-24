import fs from 'node:fs';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {safeFetchResource} from '../../core/security/safe-fetch.js';
import {ensurePrivateTree,privateRoot} from '../../core/video/private-root.js';
import {probeLocalMedia} from '../../core/video/watch-flow.js';
import {fetchBiliPlayStreams} from './video-clip.js';

const exec = promisify(execFile);
const MB = 1024*1024;
const inFlight = new Map();
const digest = value => createHash('sha256').update(value).digest('hex');
async function hashFile(file) {
  const hash = createHash('sha256');
  for await(const part of fs.createReadStream(file)) hash.update(part);
  return hash.digest('hex');
}
async function fetchTrack(url, file, limit, fetchFn) {
  const reply = await fetchFn(url, {maxBytes:limit,timeoutMs:45000,headers:{referer:'https://www.bilibili.com/','accept-encoding':'identity'}});
  const buf = reply.buffer;
  if(reply.statusCode!==200 || !buf?.length || buf.length>limit || !['ftyp','styp'].includes(buf.toString('ascii',4,8))) throw new Error('invalid track');
  fs.writeFileSync(file,buf,{flag:'wx',mode:0o600});
}
const regular = p => { const s=fs.lstatSync(p,{throwIfNoEntry:false});return s?.isFile() && s.nlink===1 ? s : null; };

// Only this function can create a binding. There is no import-by-path API.
export async function acquirePart({target,home,cookieHeader,refresh=false,ffmpegBin='ffmpeg',
  streams=fetchBiliPlayStreams,fetchFn=safeFetchResource}) {
  const {bvid,cid,page,roleKey,duration} = target;
  if(!/^BV[0-9A-Za-z]{10}$/.test(bvid)||!/^\d+$/.test(cid)||!(page>0)||!roleKey||!(duration>0)||duration>3600) return null;
  const binding=JSON.stringify([1,roleKey,bvid,String(cid),Number(page),Number(duration)]);
  const key=digest(binding);
  const root=privateRoot(home);
  const id=path.join(root,key);
  if(inFlight.has(id)) return inFlight.get(id);
  const job=(async()=>{
    const dir=await ensurePrivateTree(path.join(root,'bili-sources'));
    const file=path.join(dir,key+'.mp4'), meta=path.join(dir,key+'.json');
    if(!refresh && regular(meta) && regular(file)) {
      try {
        const m=JSON.parse(fs.readFileSync(meta,'utf8'));
        if(m.binding===binding && m.size===regular(file).size && m.size<=160*MB &&
          Date.now()-m.at<86400000 && m.hash===await hashFile(file)) return {file,hash:m.hash,root};
      } catch {}
    }
    const disk=fs.statfsSync(dir);
    if(disk.bavail*disk.bsize<10*1024*MB+320*MB) return null;
    // Evict only expired, intact artifacts we created. Unrecognized or changed
    // files are never deleted, even under storage pressure.
    for(const name of fs.readdirSync(dir)) {
      if(!/^[0-9a-f]{64}\.json$/.test(name)) continue;
      const tag=name.slice(0,-5);
      if(inFlight.has(path.join(root,tag))) continue;
      const rec=path.join(dir,name), asset=path.join(dir,tag+'.mp4');
      try {
        if(!regular(rec)||regular(rec).size>8192||!regular(asset)) continue;
        const row=JSON.parse(fs.readFileSync(rec,'utf8'));
        if(!Number.isFinite(row.at)||Date.now()-row.at<86400000||digest(row.binding)!==tag||
            row.size!==regular(asset).size||row.size>160*MB||await hashFile(asset)!==row.hash) continue;
        if(inFlight.has(path.join(root,tag))) continue;
        fs.unlinkSync(asset); fs.unlinkSync(rec);
      } catch { /* keep anything we could not verify */ }
    }
    const used=fs.readdirSync(dir).reduce((n,name)=>n+(regular(path.join(dir,name))?.size||0),0);
    if(used>512*MB-160*MB) return null;
    const s=await streams({bvid,cid,cookieHeader});
    if(!s?.videoUrl) return null;
    const prefix=path.join(dir,randomUUID());
    const video=prefix+'.video.mp4',audio=prefix+'.audio.mp4',mux=prefix+'.mp4',record=prefix+'.json';
    try {
      await fetchTrack(s.videoUrl,video,128*MB,fetchFn);
      let source=video;
      if(s.audioUrl && s.audioUrl!==s.videoUrl){
        await fetchTrack(s.audioUrl,audio,32*MB,fetchFn);
        await exec(ffmpegBin,['-nostdin','-loglevel','error','-protocol_whitelist','file','-f','mov','-i',video,
          '-protocol_whitelist','file','-f','mov','-i',audio,'-map','0:v:0','-map','1:a:0','-c','copy','-n',mux],
          {windowsHide:true,timeout:45000});
        source=mux;
      }
      const media=await probeLocalMedia(source,{ffmpegBin});
      if(!media.hasVideo || !media.durationSec || Math.abs(media.durationSec-duration)>1.1) return null;
      const hash=await hashFile(source), size=regular(source).size;
      if(size>160*MB) return null;
      fs.writeFileSync(record,JSON.stringify({binding,hash,size,at:Date.now(),durationSec:media.durationSec}),{flag:'wx',mode:0o600});
      fs.renameSync(source,file);
      fs.renameSync(record,meta);
      return {file,hash,root};
    } finally {
      for(const tmp of [video,audio,mux,record]) try{fs.unlinkSync(tmp)}catch{}
    }
  })();
  inFlight.set(id,job);
  try{return await job}finally{inFlight.delete(id)}
}
