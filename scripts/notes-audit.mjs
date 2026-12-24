// Offline inventory only. Never instantiate a store (some constructors recover pending writes).
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {summarizeNotes} from '../core/notes/audit-summary.js';

function type(p) {
  try {
    const st=fs.lstatSync(p);
    if(st.isSymbolicLink())return 'unsafe';
    if(st.isDirectory())return 'dir';
    return st.isFile()&&st.nlink===1?'file':'unsafe';
  } catch(e){ return e.code==='ENOENT'?'absent':'unsafe'; }
}
function json(p){
  if(type(p)!=='file'||fs.statSync(p).size>16*1024*1024)throw Error('invalid metadata');
  return JSON.parse(fs.readFileSync(p,'utf8').replace(/^\uFEFF/,''));
}
function usage(base){
  try {
    const org=path.join(base,'organizer');
    if(type(org)!=='dir')return null;
    const data=json(path.join(org,'usage.json'));
    const counters={};
    for(const k of ['calls','hits','promptChars','promptTokensEstimate']){
      const n=data?.retrieval?.[k];
      if(!Number.isSafeInteger(n)||n<0)return null;
      counters[k]=n;
    }
    return counters;
  }catch{return null}
}
const digest=x=>createHash('sha256').update(x).digest('hex');
const norm=x=>typeof x==='string'?x.normalize('NFC').trim().replace(/\s+/g,' ').toLowerCase():'';
function scan(root,kind,now){
  const main=kind==='notes';
  const base=path.join(root,main?'cetus-notes':'notepad');
  const dir=path.join(base,'notes');
  if(type(base)==='absent')return {status:'absent'};
  if(type(base)!=='dir')return {status:'unsafe'};
  const bodyDir=type(dir);
  if(!['dir','absent'].includes(bodyDir))return {status:'unsafe'};
  const physical=bodyDir==='dir'?fs.readdirSync(dir,{withFileTypes:true}).filter(e=>e.isFile()&&e.name.endsWith('.md')).length:0;
  const index=path.join(base,'index.json');
  if(type(index)==='absent')return {status:'missing_index',physical};
  const data=json(index);
  if(!Array.isArray(data?.notes))throw Error('invalid metadata');
  const rows=[],seen=new Set();
  let invalid=0,unhashed=0,budget=256*1024*1024;
  for(const n of data.notes){
    const id=n?.id;
    const re=main?/^cn-\d{8}-\d{6}-[a-z0-9]{4}$/:/^n-\d{8}-\d{6}-[a-z0-9]{4}$/;
    if(typeof id!=='string'||!re.test(id)||seen.has(id)){invalid++;continue}
    seen.add(id);
    const row={bytes:null,origin:main?n.origin:'unknown'};
    if(main){
      row.correctedBy=n.correctedBy;
      row.validUntil=n.validUntil==null?null:Number(n.validUntil);
      const person=norm(n.personKey),scope=norm(n.scope),value=norm(n.claim);
      if(['self','user'].includes(n.origin)&&person&&scope&&value&&!(Number(n.validFrom)>now)){
        row.conflictKey=digest(JSON.stringify([person,scope]));
        row.valueKey=digest(value);
      }
    }
    const body=path.join(dir,id+'.md');
    if((n.file==null||n.file===id+'.md')&&type(body)==='file'){
      try{
        const size=fs.statSync(body).size;
        row.bytes=size;
        if(size>budget||size>4*1024*1024)unhashed++;
        else if(size){
          budget-=size;
          const bytes=fs.readFileSync(body);
          if(bytes.length!==size)throw Error('changed');
          row.bodyKey=digest(bytes);
        }
      }catch{row.bytes=null}
    }
    rows.push(row);
  }
  const stats=summarizeNotes(rows,{kind,now});
  return {status:invalid||stats.missingBodies||unhashed?'partial':'ok',physical,invalid,unhashed,...stats,
    retrieval:main?usage(base):null};
}
export function auditNotes(root,role,now=Date.now()){
  if(!['cetus','vela'].includes(role)||!root||type(root)!=='dir')throw Error('invalid scope');
  const result={role};
  for(const kind of ['notes','notepad']){
    try{result[kind]=scan(root,kind,now)}catch{result[kind]={status:'unreadable'}}
  }
  return result;
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  try{
    const [role,root]=process.argv.slice(2);
    if(!root||!path.isAbsolute(root)||path.basename(root).toLowerCase()!==role)throw Error('scope');
    const report=auditNotes(root,role);
    console.log(JSON.stringify(report,null,2));
    if([report.notes,report.notepad].some(s=>!['ok','absent'].includes(s.status)))process.exitCode=2;
  }catch{console.error('Expected cetus or vela and its absolute data directory');process.exitCode=1}
}
