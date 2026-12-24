import assert from 'node:assert/strict';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRvcLifecycle } from '../scripts/voice-worker/rvc-lifecycle.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function freePort() { return await new Promise((resolve, reject) => { const s = net.createServer(); s.on('error', reject); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); }); }
function fakeServerCode(port) {
  return "const http=require('node:http');const s=http.createServer((q,r)=>{if(q.url==='/health'){r.writeHead(200,{'content-type':'application/json'});r.end(JSON.stringify({ok:true,model_loaded:true}));}else{r.writeHead(404);r.end('no');}});s.listen(" + port + ",'127.0.0.1');process.on('SIGTERM',()=>{s.close(()=>process.exit(0));setTimeout(()=>process.exit(0),100);});";
}
async function healthy(port) { try { const r = await fetch('http://127.0.0.1:' + port + '/health', { signal: AbortSignal.timeout(400) }); return r.ok; } catch { return false; } }

export async function runVoiceRvcLifecycleTests({ testCase }) {
  await testCase('TestVoiceRvc1: RVC 生命周期 — 首次请求自动启动，并发共享一次启动，空闲自动停止，再请求可重启', async () => {
    const port = await freePort();
    assert.equal(await healthy(port), false);
    const config = { rvc: { baseUrl: 'http://127.0.0.1:' + port }, rvcLifecycle: { autoStart: true, idleShutdownMs: 250, startTimeoutMs: 8000, pollIntervalMs: 25, stopTimeoutMs: 1000, launch: { command: process.execPath, args: ['-e', fakeServerCode(port)] } } };
    const lc = createRvcLifecycle({ config, log: () => {} });
    try {
      const both = await Promise.all([lc.withServer(async () => 'a'), lc.withServer(async () => 'b')]);
      assert.deepEqual(both, ['a', 'b']);
      assert.equal(lc.status().spawnCount, 1); assert.equal(lc.status().running, true); assert.equal(lc.status().owned, true);
      assert.equal(await healthy(port), true);
      let stillAlive = true; await lc.withServer(async () => { await sleep(150); stillAlive = lc.status().running; });
      assert.equal(stillAlive, true);
      await sleep(450);
      assert.equal(lc.status().running, false); assert.equal(lc.status().owned, false); assert.equal(await healthy(port), false);
      assert.equal(await lc.withServer(async () => 'again'), 'again'); assert.equal(lc.status().spawnCount, 2);
    } finally { await lc.close(); }
  });

  await testCase('TestVoiceRvc2: RVC 生命周期 — autoStart 关闭时不拉起，启动失败可报错并可重试', async () => {
    const port = await freePort();
    const off = createRvcLifecycle({ config: { rvc: { baseUrl: 'http://127.0.0.1:' + port }, rvcLifecycle: { autoStart: false } }, log: () => {} });
    await assert.rejects(() => off.withServer(async () => 1), (e) => e.code === 'rvc_not_running');
    assert.equal(off.status().spawnCount, 0); await off.close();
    const config = { rvc: { baseUrl: 'http://127.0.0.1:' + port }, rvcLifecycle: { autoStart: true, idleShutdownMs: 250, startTimeoutMs: 1500, pollIntervalMs: 25, stopTimeoutMs: 500, launch: { command: process.execPath, args: ['-e', 'setTimeout(()=>{},5000)'] } } };
    const lc = createRvcLifecycle({ config, log: () => {} });
    try {
      await assert.rejects(() => lc.withServer(async () => 1), (e) => e.code === 'rvc_start_timeout');
      assert.equal(lc.status().running, false); assert.equal(String(lc.status().lastError).length > 0, true);
    } finally { await lc.close(); }
    const marker = path.join(os.tmpdir(), 'voice-rvc-lifecycle-' + process.pid + '-' + Date.now() + '.marker');
    const flaky = "const fs=require('node:fs');const http=require('node:http');const marker=" + JSON.stringify(marker) + ";if(!fs.existsSync(marker)){fs.writeFileSync(marker,'1');process.exit(1);}const s=http.createServer((q,r)=>{if(q.url==='/health'){r.writeHead(200,{'content-type':'application/json'});r.end(JSON.stringify({ok:true,model_loaded:true}));}else{r.writeHead(404);r.end('no');}});s.listen(" + port + ",'127.0.0.1');process.on('SIGTERM',()=>{s.close(()=>process.exit(0));setTimeout(()=>process.exit(0),100);});";
    const lc2 = createRvcLifecycle({ config: { rvc: { baseUrl: 'http://127.0.0.1:' + port }, rvcLifecycle: { autoStart: true, idleShutdownMs: 200, startTimeoutMs: 3000, pollIntervalMs: 25, stopTimeoutMs: 500, launch: { command: process.execPath, args: ['-e', flaky] } } }, log: () => {} });
    try {
      await assert.rejects(() => lc2.withServer(async () => 1), (e) => e.code === 'rvc_exited_early');
      assert.equal(await lc2.withServer(async () => 'recovered'), 'recovered');
      assert.equal(lc2.status().spawnCount, 2); assert.equal(lc2.status().running, true);
    } finally { await lc2.close(); try { fs.unlinkSync(marker); } catch {} }
  });
}
