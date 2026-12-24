import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {createHash,randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';

const SCALE=100000000, LIMIT=5*SCALE, FRESH_MS=15*60000, MAX_BYTES=12*1024*1024;
const source='DSH 小鲸鱼 · 官方账户余额观测', hash=s=>createHash('sha256').update(s).digest('hex');
const unknown=(reason='unavailable')=>({status:'unknown',reason,currency:null,amountText:null,observedAt:null,low:null,source});
const publicView=({accountKey:_private,...visible})=>visible;
function money(units){
  const abs=Math.abs(units);let dec=String(abs%SCALE).padStart(8,'0').replace(/0+$/,'').padEnd(2,'0');
  return (units<0?'-':'')+Math.trunc(abs/SCALE)+'.'+dec;
}

// No provider call, credentials file, DSH configuration or key. Project only the active book's
// currency, last observed amount and provider timestamp in ephemeral SQLite; never return the ledger,
// per-model/per-turn history, account tag, credit components or records of other accounts.
export function readWhaleBalance({dir=path.join(os.homedir(),'.dsh'),now=Date.now}={}){
  const file=path.join(dir,'.dshw-usage.json');
  let fd,sql;
  try {
    if (!fs.lstatSync(file).isFile())return unknown('invalid_source');
    fd=fs.openSync(file,'r');const stat=fs.fstatSync(fd);
    if(!stat.isFile()||stat.size<2||stat.size>MAX_BYTES)return unknown('invalid_source');
    const buf=Buffer.alloc(stat.size);let off=0;
    while(off<buf.length){const n=fs.readSync(fd,buf,off,buf.length-off,off);if(!n)return unknown('incomplete');off+=n;}
    if(fs.fstatSync(fd).size!==buf.length)return unknown('changed');
    sql=new DatabaseSync(':memory:');const doc=buf.toString('utf8');
    const meta=sql.prepare("SELECT json_extract(?, '$.accounting.version') v, json_extract(?, '$.accounting.active') active, json_extract(?, '$.date') day").get(doc,doc,doc);
    if(meta.v!==1||typeof meta.active!=='string'||!/^[A-Za-z0-9_-]{1,84}$/.test(meta.active)||typeof meta.day!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(meta.day))return unknown('unverified');
    const book='$.accounting.books."'+meta.active+'"',row=book+'.days."'+meta.day+'"';
    const s=sql.prepare('WITH src(j) AS (VALUES (?)) SELECT json_extract(j,?) c,json_extract(j,?) last,json_extract(j,?) at,json_extract(j,?) units,json_type(j,?) ut FROM src')
      .get(doc,book+'.currency',book+'.lastAt',row+'.lastAt',row+'.lastUnits',row+'.lastUnits');
    if(s.c!=='CNY')return unknown('not_cny');
    const t=now();
    if(!Number.isSafeInteger(s.at)||s.at<=0||s.at!==s.last||s.at>t||new Date(s.at+8*3600000).toISOString().slice(0,10)!==meta.day||s.ut!=='integer'||!Number.isSafeInteger(s.units))return unknown('invalid_observation');
    const fresh=t-s.at<=FRESH_MS;
    return {status:fresh?'fresh':'stale',currency:'CNY',amountText:money(s.units),observedAt:s.at,
      low:fresh?s.units<LIMIT:null,source,accountKey:hash(meta.active)};
  }catch{return unknown('unavailable');}finally{sql?.close();if(fd!==undefined)fs.closeSync(fd);}
}

export function createDeepseekBalanceService({getConfig,sharedDir,readSnapshot,now=Date.now}={}){
  const cfg=()=>getConfig?.()||{};
  const scoped=(ownerId,role=cfg().characterId)=>!!ownerId && /^\d{5,15}$/.test(String(ownerId)) && String(ownerId)===String(cfg().ownerQQ||'') &&
    ['vela','cetus'].includes(role) && role===cfg().characterId;
  const directory=sharedDir||path.join(os.homedir(),'.stellar-lite','owner-alerts');
  let cached,readAt=0;
  function snap(){
    const t=now();
    if(readSnapshot)return readSnapshot();
    if(!cached||t<readAt||t-readAt>=15000||(cached.status==='fresh'&&t-cached.observedAt>FRESH_MS)){
      cached=readWhaleBalance({now});readAt=t;
    }
    return cached;
  }
  function transact(fn){
    fs.mkdirSync(directory,{recursive:true,mode:0o700});const db=new DatabaseSync(path.join(directory,'deepseek-low.sqlite'));
    try{db.exec("PRAGMA busy_timeout=3000;CREATE TABLE IF NOT EXISTS alarms(k TEXT PRIMARY KEY, owner_key TEXT NOT NULL, observed INTEGER NOT NULL, low INTEGER NOT NULL, phase TEXT NOT NULL,claim TEXT,role TEXT,retry_at INTEGER NOT NULL DEFAULT 0,attempts INTEGER NOT NULL DEFAULT 0); BEGIN IMMEDIATE");
      try{const result=fn(db);db.exec('COMMIT');return result;}catch(e){db.exec('ROLLBACK');throw e;}
    }finally{db.close();}
  }
  function processObservation(db,s,ownerId,role,reserve){
    const key=hash(String(ownerId)+'/'+s.accountKey),r=db.prepare('SELECT * FROM alarms WHERE k=?').get(key),low=s.low?1:0;
    if(r&&(r.observed>s.observedAt||(r.observed===s.observedAt&&r.low!==low)))return null;
    if(!r||(!low&&r.low)){db.prepare("INSERT INTO alarms(k,owner_key,observed,low,phase) VALUES(?,?,?,?,'ready') ON CONFLICT(k) DO UPDATE SET observed=excluded.observed,low=excluded.low,phase='ready',claim=NULL,role=NULL,retry_at=0,attempts=0").run(key,hash(String(ownerId)),s.observedAt,low);}
    else if(r.observed!==s.observedAt)db.prepare('UPDATE alarms SET observed=?,low=? WHERE k=?').run(s.observedAt,low,key);
    if(!reserve){const p=db.prepare('SELECT phase,retry_at,attempts FROM alarms WHERE k=?').get(key);return Boolean(low && p.phase==='ready' && p.retry_at<=now() && p.attempts<3);}
    if(!low)return null;
    const claimId=randomUUID();
    const changed=db.prepare("UPDATE alarms SET phase='inflight',claim=?,role=?,attempts=attempts+1 WHERE k=? AND phase='ready' AND retry_at<=? AND attempts<3").run(claimId,role,key,now());
    return changed.changes===1?{claimId,text:'DeepSeek 总余额低于 5 元（DSH 最近观测）。你可以在控制台查看金额和更新时间。'}:null;
  }
  const service={
    config:cfg,
    status(){return publicView(snap());},
    observe({ownerId}={}){
      if(!scoped(ownerId))return unknown('unauthorized');
      const s=snap();const alertEligible=s.status==='fresh' && transact(db=>processObservation(db,s,ownerId,cfg().characterId,false))===true;return {...publicView(s),alertEligible};
    },
    reserveAlert({ownerId,role}={}){
      if(!role||!scoped(ownerId,role))return null;
      const s=snap();return s.status==='fresh'?transact(db=>processObservation(db,s,ownerId,role,true)):null;
    },
    finishAlert({ownerId,role,claimId,outcome}={}){
      if(!scoped(ownerId,role)||typeof claimId!=='string'||!['confirmed','failed','unknown'].includes(outcome))return false;
      return transact(db=>{
        const row=db.prepare("SELECT * FROM alarms WHERE claim=? AND role=? AND phase='inflight'").get(claimId,role);
        if(!row)return false;
        // The claim belongs to the configured owner. A different owner/config rotation must not settle it.
        if(row.owner_key!==hash(String(ownerId)))return false;
        const phase=outcome==='failed'?'ready':outcome;
        return db.prepare("UPDATE alarms SET phase=?,retry_at=? WHERE claim=? AND role=? AND phase='inflight'").run(phase,now()+30*60000,claimId,role).changes===1;
      });
    }
  };
  return service;
}

export function registerDeepseekBalanceTool(registry,service){
  return registry.registerTool({name:'deepseek_balance',category:'system',subLabel:'主人账户余额',actions:['read'],
    overview:'仅限主人私聊明确询问 DeepSeek 余额；返回只读观测和采样时间。',
    description:'仅可在主人本人私聊时查看其 DeepSeek 人民币总余额。不在群聊、空间、动态、后台或其他收件人使用。过期观测不代表实时余额。',
    example:'{"action":"read"}',parameters:{type:'object',properties:{action:{type:'string',enum:['read']}},required:['action'],additionalProperties:false}},
    (args,ctx={})=>{
      const {ownerQQ,characterId}=service.config(),owner=String(ownerQQ||''),e=ctx.claimSource;
      if(args.action!=='read'||!owner||!['cetus','vela'].includes(characterId)||!ctx.trusted||!ctx.isOwner||
        ctx.audience!=='owner'||ctx.autonomySelf||ctx.inboxTriage||ctx.workRunId||ctx.executionSource||
        ctx.sessionKey!=='owner:private'||ctx.conversationKey!=='private:'+owner||
        !['qq','other'].includes(ctx.category)||(ctx.category==='qq'&&String(ctx.peerId)!==owner)||
        !e?.trusted||e.ownerId!==owner||e.roleKey!==characterId||e.sessionKey!==ctx.sessionKey||e.conversationKey!==ctx.conversationKey||
        !/余额|还[有剩].{0,6}[元钱]|balance/i.test(e.text||''))return {ok:false,code:'owner_balance_private'};
      return {ok:true,...service.status()};
    });
}
