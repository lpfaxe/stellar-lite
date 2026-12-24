import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import { memoryLinks } from '../core/memory/links.js';

export async function runMemoryLinksTests({ testCase, srv }) {
  await testCase('Memory links · 生命周期与纠错只读、隔离、去重与范围限制', async () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(fs.readFileSync(new URL('../core/memory/memory-db-schema.sql', import.meta.url), 'utf8'));
      db.exec('CREATE INDEX idx_topic_life ON topic(owner_id, life_state, activation DESC)');
      const topic = db.prepare(`INSERT INTO topic(id,owner_id,conversation_key,title,suppressed,superseded_by,life_state,started_at,ended_at,created_at,day_key)
        VALUES(?,?,?,?,?,?,?,1,2,3,'2026-12-17')`);
      topic.run('old','u','private:u','旧计划',0,'new','superseded');
      topic.run('new','u','private:u','新计划',0,'old','active');
      topic.run('cold','u','private:u','旅行计划',0,'','cold');
      topic.run('blocked','u','private:u','不能出现',1,'','active');
      topic.run('foreign','v','private:v','不能出现',0,'','active');
      topic.run('group','u','group:123','不能出现',0,'','active');
      db.exec(`INSERT INTO fact(id,owner_id,label,text,privacy,day_key,at,updated_at) VALUES
        (1,'u','计划','原文隐藏','private','d',1,1),(2,'u','不能出现','秘密','secret','d',1,1);
        INSERT INTO memory_claim_revision(claim_id,owner_id,slot_key,revision_no,kind,label,value_text,value_norm,privacy,status,created_at) VALUES
        (1,'u','k',1,'note','计划','旧版本','old','private','superseded',1),
        (1,'u','k',2,'note','计划','不能出现','redacted','secret','superseded',2),
        (1,'u','k',3,'note','计划','新版本','new','private','active',3)`);
      db.exec('PRAGMA query_only=ON');
      const t = memoryLinks(db,'u',{id:'old'});
      assert.deepEqual(t.chain.map(x=>x.id), ['old','new']);
      assert.equal(t.related[0].state, 'cold');
      for (const id of ['foreign','blocked','group']) assert.equal(memoryLinks(db,'u',{id}),null);
      const f = memoryLinks(db,'u',{type:'fact',id:'1'});
      assert.deepEqual(f.chain.map(x=>x.revision), [3,1]);
      assert.doesNotMatch(JSON.stringify(f), /不能出现|原文隐藏|private:u|evidence/);
      assert.equal(memoryLinks(db,'u',{type:'fact',id:'2'}), null);
      assert.equal(memoryLinks(db,'').unconfigured, true);
    } finally { db.close(); }
  });
  await testCase('Memory links · 控制台鉴权与只读隔离', async () => {
    const url = srv.url + '/api/memory/links';
    assert.equal((await fetch(url)).status,401);
    const login = await fetch(srv.url + '/api/login',{ method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({code:srv.auth.passphrase}) });
    const headers = { cookie: login.headers.get('set-cookie').split(';')[0] };
    const r = await fetch(url,{headers});
    assert.equal(r.status,200);
    assert.ok(Array.isArray((await r.json()).topics));
    assert.equal((await fetch(url+'?ownerId=else',{headers})).status,400);
    assert.equal((await fetch(url+'?type=unsupported',{headers})).status,400);
    assert.equal((await fetch(url,{headers,method:'POST'})).status,405);
  });
}
