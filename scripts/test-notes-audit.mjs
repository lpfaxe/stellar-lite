import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import {summarizeNotes} from '../core/notes/audit-summary.js';
import {auditNotes} from './notes-audit.mjs';

const opts={kind:'notes',now:10};
assert.throws(()=>summarizeNotes([],{...opts,kind:'invalid'}),TypeError);
assert.throws(()=>summarizeNotes([],{...opts,now:Infinity}),TypeError);
const rows=Object.freeze([
 {origin:'user',bodyKey:'a',bytes:8,conflictKey:'b',valueKey:'1'},
 {origin:'self',bodyKey:'a',bytes:8,conflictKey:'b',valueKey:'2'},
 {origin:'external',bodyKey:'a',bytes:8,validUntil:10,correctedBy:['id']},
 {origin:'__proto__',bodyKey:'a',bytes:null},
].map(Object.freeze));
const r=summarizeNotes(rows,opts);
assert.deepEqual([r.total,r.visible,r.corrected,r.expired,r.knownBytes,r.missingBodies,r.duplicateGroups,r.duplicateExtras,r.conflictGroups],[4,3,1,1,24,1,1,1,1]);
assert.deepEqual(r.bytesByOrigin,{user:8,self:8,external:8,unknown:0});
assert.equal(r.byOrigin.unknown,1);
const pad=summarizeNotes(rows,{...opts,kind:'notepad'});
assert.deepEqual([pad.visible,pad.duplicateExtras,pad.conflictGroups],[4,2,0]);
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'sl-audit-'));
try{
 for(const role of ['vela','cetus']){
  const root=path.join(tmp,role);
  const store=path.join(root,'cetus-notes'),body=path.join(store,'notes');
  fs.mkdirSync(body,{recursive:true});
  const id=i=>'cn-20260101-100000-000'+i;
  const notes=[1,2,3,4].map(i=>({id:id(i),origin:'user',title:'PRIVATE',claim:'value'+i,personKey:'PRIVATE',scope:'s'}));
  notes[2].file='../SECRET.md';notes[2].validFrom=20;notes[3].validUntil=9;
  fs.writeFileSync(path.join(root,'SECRET.md'),'PRIVATE');
  fs.writeFileSync(path.join(store,'index.json'),JSON.stringify({notes}));
  for(const i of [1,2,4])fs.writeFileSync(path.join(body,id(i)+'.md'),'账');
  fs.mkdirSync(path.join(store,'organizer'));
  fs.writeFileSync(path.join(store,'organizer','usage.json'),JSON.stringify({retrieval:{calls:2,hits:5,promptChars:20,promptTokensEstimate:11,raw:'PRIVATE'}}));
  const before=fs.readdirSync(root,{recursive:true});
  const result=auditNotes(root,role,10);
  assert.deepEqual(fs.readdirSync(root,{recursive:true}),before);
  assert.equal(result.role,role);assert.equal(result.notepad.status,'absent');
  const x=result.notes;
  assert.deepEqual([x.total,x.physical,x.visible,x.missingBodies,x.duplicateGroups,x.knownBytes,x.conflictGroups,x.retrieval.hits],[4,3,3,1,1,9,1,5]);
  assert.equal(x.status,'partial');assert.ok(!JSON.stringify(result).includes('PRIVATE'));
  const p=path.join(root,'notepad');
  fs.mkdirSync(p);assert.equal(auditNotes(root,role).notepad.status,'missing_index');
  fs.writeFileSync(path.join(p,'index.json'),'{');assert.equal(auditNotes(root,role).notepad.status,'unreadable');
  fs.mkdirSync(path.join(p,'notes'));
  fs.writeFileSync(path.join(p,'index.json'),JSON.stringify({notes:[{id:id(1).slice(1),origin:'user',validUntil:1}]}));
  fs.writeFileSync(path.join(p,'notes',id(1).slice(1)+'.md'),'账');
  const b=auditNotes(root,role).notepad;
  assert.deepEqual([b.total,b.visible,b.knownBytes,b.byOrigin.unknown,b.duplicateGroups],[1,1,3,1,0]);
 }
}finally{fs.rmSync(tmp,{recursive:true,force:true})}
console.log('NOTES_AUDIT_OK roles=2');
