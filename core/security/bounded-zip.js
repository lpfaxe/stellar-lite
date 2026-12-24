import zlib from 'node:zlib';

// One byte-only ZIP container boundary. Never extracts paths to disk or executes
// members; consumers retain their own XML/format/financial policies and caps.
export const crc32=buffer=>zlib.crc32(buffer)>>>0;
const fail=(code,msg)=>{throw Object.assign(new Error(code+': '+msg),{code})};
const corrupt=msg=>fail('zip_corrupted',msg);
const decoder=new TextDecoder('utf-8',{fatal:true});
function decodeName(bytes){try{return decoder.decode(bytes)}catch{corrupt('ZIP 条目名不是 UTF-8')}}
function safeName(name,{allowBackslash=false}={}){
  const normalized=allowBackslash?name.replace(/\\/g,'/'):name;
  const bare=normalized.endsWith('/')?normalized.slice(0,-1):normalized;
  if(!bare||name.length>1024||normalized.startsWith('/')||normalized.includes('\\')||/^[a-z]:/i.test(normalized)||/[\x00-\x1f\x7f]/.test(normalized)||bare.split('/').some(s=>!s||s==='.'||s==='..'))fail('zip_path_traversal','非法 ZIP 条目路径');
  return normalized;
}
export function scanZipDirectory(buf,{maxEntries=2048,allowEmpty=false,allowBackslash=false}={}){
  if(!Buffer.isBuffer(buf)||buf.length<22)corrupt('ZIP 文件长度不足');
  let end=-1;
  for(let i=buf.length-22;i>=Math.max(0,buf.length-65557);i--){if(buf.readUInt32LE(i)===0x06054b50&&i+22+buf.readUInt16LE(i+20)===buf.length){end=i;break}}
  if(end<0)corrupt('找不到完整 ZIP 中央目录');
  const n=buf.readUInt16LE(end+10),size=buf.readUInt32LE(end+12),start=buf.readUInt32LE(end+16),limit=start+size;
  if(buf.readUInt16LE(end+4)||buf.readUInt16LE(end+6)||buf.readUInt16LE(end+8)!==n)corrupt('不支持分卷 ZIP');
  if(n===0xffff||size===0xffffffff||start===0xffffffff)fail('zip_unsupported_zip64','不支持 ZIP64');
  if(n>maxEntries)fail('zip_too_many_entries','ZIP 条目数超过上限');
  if((!n&&!allowEmpty)||limit>end)corrupt('目录为空或越界');
  const entries=new Map(),offsets=new Set();let pos=start;
  for(let i=0;i<n;i++){
    if(pos+46>limit||buf.readUInt32LE(pos)!==0x02014b50)corrupt('中央目录截断或签名错误');
    const flags=buf.readUInt16LE(pos+8),method=buf.readUInt16LE(pos+10),crc=buf.readUInt32LE(pos+16),compSize=buf.readUInt32LE(pos+20),rawSize=buf.readUInt32LE(pos+24);
    const nameLen=buf.readUInt16LE(pos+28),extraLen=buf.readUInt16LE(pos+30),commentLen=buf.readUInt16LE(pos+32);
    const externalAttrs=buf.readUInt32LE(pos+38),localOff=buf.readUInt32LE(pos+42),versionMadeBy=buf.readUInt16LE(pos+4);
    const next=pos+46+nameLen+extraLen+commentLen;
    if(next>limit||buf.readUInt16LE(pos+34)!==0)corrupt('目录条目越界或跨卷');
    if([compSize,rawSize,localOff].includes(0xffffffff))fail('zip_unsupported_zip64','不支持 ZIP64 条目');
    const name=decodeName(buf.subarray(pos+46,pos+46+nameLen)),normName=safeName(name,{allowBackslash});
    if(entries.has(normName)||offsets.has(localOff))corrupt('ZIP 条目名或本地偏移重复');
    if((externalAttrs>>>16&0o170000)===0o120000)fail('zip_symlink_forbidden','ZIP 不允许符号链接');
    offsets.add(localOff);
    entries.set(normName,{name,normName,flags,method,crc,compSize,rawSize,localOff,externalAttrs,versionMadeBy,dataLimit:start});
    pos=next;
  }
  if(pos!==limit)corrupt('中央目录数量/长度不一致');
  const ordered=[...entries.values()].sort((a,b)=>a.localOff-b.localOff);
  for(let i=0;i<ordered.length-1;i++)ordered[i].dataLimit=Math.min(start,ordered[i+1].localOff);
  return entries;
}
export function validateZipEntry(entry,{maxEntryBytes,maxRatio=Infinity,ratioMinBytes=0}){
  if(entry.flags&1)fail('encrypted_zip_unsupported','ZIP 条目加密');
  if(![0,8].includes(entry.method))fail('zip_unsupported_method','不支持 ZIP 压缩方式');
  if(entry.rawSize>maxEntryBytes)fail('zip_uncompressed_limit_exceeded','ZIP 单条目解压超限');
  if(entry.rawSize>ratioMinBytes&&entry.rawSize/Math.max(1,entry.compSize)>maxRatio)fail('zip_compression_ratio_exceeded','ZIP 条目压缩比超限');
}
export function validateZipBudget(entries,policy){
  let total=0;
  for(const e of entries.values()){
    validateZipEntry(e,policy);total+=e.rawSize;
    if(total>policy.maxTotalBytes)fail('zip_total_size_exceeded','ZIP 声明累计体积超限');
  }
}
export function inflateBoundedZipEntry(buf,entry,policy,tracker){
  validateZipEntry(entry,policy);
  const lo=entry.localOff,limit=Math.min(buf.length,entry.dataLimit);
  if(lo+30>limit||buf.readUInt32LE(lo)!==0x04034b50)corrupt('ZIP 本地文件头异常');
  const flags=buf.readUInt16LE(lo+6),method=buf.readUInt16LE(lo+8),ln=buf.readUInt16LE(lo+26),le=buf.readUInt16LE(lo+28),start=lo+30+ln+le;
  if(flags&1)fail('encrypted_zip_unsupported','ZIP 本地条目加密');
  if(flags!==entry.flags||method!==entry.method||start+entry.compSize>limit||decodeName(buf.subarray(lo+30,lo+30+ln))!==entry.name)corrupt('ZIP 本地头/中央目录不一致或数据越界');
  // bit 3 permits sizes/CRC in a data descriptor instead of the local header.
  if(!(flags&8)&&(buf.readUInt32LE(lo+14)!==entry.crc||buf.readUInt32LE(lo+18)!==entry.compSize||buf.readUInt32LE(lo+22)!==entry.rawSize))corrupt('ZIP 本地声明不一致');
  if(entry.method===0&&entry.compSize!==entry.rawSize)corrupt('ZIP STORED 声明体积错误');
  const remaining=policy.maxTotalBytes-(tracker.totalBytes||0);
  if(entry.rawSize>remaining)fail('zip_total_size_exceeded','ZIP 累计解压体积超限');
  const input=buf.subarray(start,start+entry.compSize);let out;
  try{
    out=entry.method===0?Buffer.from(input):zlib.inflateRawSync(input,{maxOutputLength:Math.max(1,Math.min(policy.maxEntryBytes,remaining,entry.rawSize+1))});
  }catch(err){
    if(err?.code==='ERR_BUFFER_TOO_LARGE'){
      if(entry.rawSize>=remaining)fail('zip_total_size_exceeded','ZIP 累计实际解压超限');
      if(entry.rawSize>=policy.maxEntryBytes)fail('zip_uncompressed_limit_exceeded','ZIP 单条目实际解压超限');
    }
    corrupt('ZIP Deflate 无效或超出声明体积');
  }
  // Charge real bytes even if later integrity checks fail; no repeated reads can
  // sidestep the budget by supplying corrupt CRC or size metadata.
  tracker.totalBytes=(tracker.totalBytes||0)+out.length;
  if(out.length>policy.maxEntryBytes)fail('zip_uncompressed_limit_exceeded','ZIP 实际解压体积超限');
  if(tracker.totalBytes>policy.maxTotalBytes)fail('zip_total_size_exceeded','ZIP 累计实际解压超限');
  if(out.length!==entry.rawSize)corrupt('ZIP 声明体积与实际解压不符');
  if(crc32(out)!==entry.crc)fail('zip_crc_mismatch','ZIP 条目 CRC 校验失败');
  return out;
}
