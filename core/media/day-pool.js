import fs from 'node:fs';
import path from 'node:path';
import {atomicWriteJson} from '../config.js';
export const DAY_RE=/^\d{4}-\d{2}-\d{2}$/;
export const localDay=(now=new Date())=>now.toLocaleDateString('sv-SE');
const requireDay=day=>{if(typeof day!=='string'||!DAY_RE.test(day))throw Error('非法日期目录');return day};

export function createDayPool(poolRoot,cap){
  const dayDir=(paths,day)=>path.join(poolRoot(paths),requireDay(day));
  const indexPath=(paths,day)=>path.join(dayDir(paths,day),'index.json');
  function prunePool(paths,keepDay=localDay()){
    requireDay(keepDay);const root=path.resolve(poolRoot(paths));let entries=[];
    try{entries=fs.readdirSync(root,{withFileTypes:true})}catch{return 0}
    let removed=0;
    for(const e of entries){
      if(!e.isDirectory()||!DAY_RE.test(e.name)||e.name===keepDay)continue;
      const target=path.resolve(root,e.name);
      if(path.dirname(target)!==root)continue;
      try{if(fs.lstatSync(target).isDirectory()&&!fs.lstatSync(target).isSymbolicLink()){fs.rmSync(target,{recursive:true,force:true});removed++}}catch{}
    }
    return removed;
  }
  function readDay(paths,day=localDay()){
    if(typeof day!=='string'||!DAY_RE.test(day))return [];
    try{const x=JSON.parse(fs.readFileSync(indexPath(paths,day),'utf8'));return Array.isArray(x?.items)?x.items:[]}catch{return []}
  }
  function writeDay(paths,day,items){
    atomicWriteJson(indexPath(paths,day),{day,at:Date.now(),items});return items;
  }
  function upsert(paths,day,item,match){
    requireDay(day);
    if(day===localDay())prunePool(paths,day);
    const items=readDay(paths,day),prev=items.find(match)||{};
    const next={...prev,...item,day,at:Number(item.at)||prev.at||Date.now()};
    writeDay(paths,day,[next,...items.filter(x=>!match(x))].slice(0,cap));
    return next;
  }
  function patch(paths,day,match,update){
    requireDay(day);
    const items=readDay(paths,day),i=items.findIndex(match);
    if(i<0)return null;
    items[i]={...items[i],...update};writeDay(paths,day,items);return items[i];
  }
  return {dayDir,indexPath,prunePool,readDay,writeDay,upsert,patch};
}
