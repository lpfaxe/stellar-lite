import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDouyinBrowserTool, resolveDouyinPython } from '../tools/media/douyin/browser-browse.js';

const cfg = { selfName: 'Vela', console: { instanceId: 'vela' }, characterId: 'vela', ownerQQ: '10001' };
const owner = { isOwner: true, trusted: true, audience: 'owner', conversationKey: 'private:10001' };
const jpg = Buffer.from([255, 216, 255, 224, 0, 1, 0, 255, 217]).toString('base64');

let ready = false;
let calls = [];
let watchMode = 'full';
let feedOverride = null;

const runner = async (req) => {
  calls.push(req);
  if (req.mode === 'feed' || req.mode === 'search') {
    if (feedOverride) return feedOverride;
    return {
      ok: true,
      items: [
        { id: '123456789012345678', title: 'fixture', url: 'https://example.com/evil' },
        { id: 'bad!', title: 'bad' },
      ],
    };
  }
  assert.equal(req.mode,'attachment');
  assert.equal(req.buffer,owned);
  const grid=Array.from({length:8},(_,i)=>Math.round(19.8*i/7*1000)/1000);
  const sheets=[0,4].map(i=>({mime:'image/jpeg',base64:jpg,count:4,timestamps:grid.slice(i,i+4)}));
  if (watchMode==='full' || watchMode==='bad_grid' || watchMode==='bad_count') return {ok:true, complete:true, durationSec:20,requested:8,targetTimestamps:grid,timestamps:watchMode==='bad_grid'?[0,1,2,3,4,5,6,19.8]:grid,frames:watchMode==='bad_count'?sheets.slice(0,1):sheets};
  return {ok:true,complete:false,partialReason:'seek_failed',durationSec:20,requested:8,targetTimestamps:grid,timestamps:grid.slice(0,2),skippedTargets:grid.slice(2),frames:[{...sheets[0],count:2,timestamps:grid.slice(0,2)}]};
};

const ref='vfile:abcdef0123456789abcdef01';
const owned=Buffer.from('uploaded fixture');
let attachmentReads=0;
const getAttachmentBuffer=async (r,ctx)=>{ attachmentReads++; assert.equal(ctx,owner); return r===ref?{ok:true,buffer:owned}:{ok:false,code:'douyin.attachment_ref_invalid',error:'invalid'}; };
const getTool = () => createDouyinBrowserTool({ paths: { stateDir: 'fixture-only' }, getConfig: () => cfg, runner, getAttachmentBuffer, isReady: () => ready, now: () => 1234 });
let t = getTool();
let r = await t('douyin_browse', {}, owner);
assert.equal(r.ok, false);
assert.equal(calls.length, 0);

ready = true;
r = await t('douyin_browse', {}, owner);
assert.equal(r.ok, true);
assert.equal(r.items.length, 1);
assert.equal(r.items[0].url, 'https://www.douyin.com/video/123456789012345678');
assert.equal(calls.at(-1).mode, 'feed');

r = await t('douyin_browse', { query: '物理实验' }, owner);
assert.equal(r.ok, true);
assert.equal(calls.at(-1).mode, 'search');
assert.equal(calls.at(-1).query, '物理实验');

// Empty search result must report search_unavailable honestly
feedOverride = { ok: true, items: [] };
r = await t('douyin_browse', { query: '未知结构词' }, owner);
assert.equal(r.ok, false);
assert.equal(r.code, 'douyin.search_unavailable');
feedOverride = null;

// A canonical online ID must never run a media worker, even with a logged-in profile.
const beforeBlocked=calls.length;
for(const ctx of [owner,{autonomySelf:true,executionSource:'autonomy'}]) {
  r=await t('douyin_browser_watch',{id:'123456789012345678'},ctx);
  assert.equal(r.code,'douyin.visual_source_required'); assert.equal(calls.length,beforeBlocked);
}
// The only frame source is a trusted owner attachment; no login required for this path.
ready=false;
r=await t('douyin_browser_watch',{attachmentRef:ref},owner);
assert.equal(r.ok,true); assert.equal(r.coverage.complete,true); assert.equal(r.coverage.timestamps.length,8);
assert.equal(r.__visionImages.length,2); assert.equal(r.sourceKind,'user_file'); assert.equal(r.id,undefined);
for(const mode of ['bad_grid','bad_count']) {
  watchMode=mode; r=await t('douyin_browser_watch',{attachmentRef:ref},owner);
  assert.notEqual(r.coverage?.complete,true,mode);
}
watchMode='partial';
r=await t('douyin_browser_watch',{attachmentRef:ref},owner);
assert.equal(r.ok,true); assert.equal(r.coverage.complete,false); assert.equal(r.coverage.timestamps.length,2);assert.equal(r.coverage.skippedTargets.length,6);
watchMode='full'; ready=true;
const readBefore=attachmentReads;
for (const [args,ctx] of [[{attachmentRef:ref},{autonomySelf:true,executionSource:'autonomy'}],[{attachmentRef:ref,url:'https://www.douyin.com/video/123456'},owner],[{attachmentRef:'D:/private.mp4'},owner]]) {
  r=await t('douyin_browser_watch',args,ctx);assert.equal(r.ok,false);assert.equal(attachmentReads,readBefore);
}

// Strict args, role, permission, and query checks
const n = calls.length;
for (const [act, args, ctx] of [
  ['douyin_browse', { query: 'x' }, { isOwner: false, conversationKey: 'group:123' }],
  ['douyin_browse', { query: 'x'.repeat(81) }, owner],
  ['douyin_browse', { cookie: 'secret=1' }, owner],
  ['douyin_browse', { query: '10001' }, owner],
  ['douyin_browse', {}, { ...owner, executionPrincipal: 'scheduled' }],
  ['douyin_browse', {}, { ...owner, peerId: '20002' }],
  ['douyin_browser_watch', { url: 'https://evil.test/' }, owner],
  ['douyin_browser_watch', { id: '123456789012345678', withAudio: true }, owner],
  ['douyin_browser_watch', { id: '123456789012345679' }, { autonomySelf: true, executionSource: 'autonomy' }],
  ['douyin_browse', {}, { ...owner, workRunId: 'work1' }],
]) {
  r = await t(act, args, ctx);
  assert.equal(r.ok, false);
  assert.equal(calls.length, n);
}

cfg.console.instanceId = 'cetus';
cfg.characterId = 'vela';
r = await t('douyin_browse', {}, owner);
assert.equal(r.ok, false, 'mismatched instanceId and characterId must deny');
assert.equal(calls.length, n);

cfg.characterId = 'cetus';
r = await t('douyin_browse', {}, owner);
assert.equal(r.ok, false);
assert.equal(calls.length, n);

// Verify real localReady marker check accepts prepared:true only inside real stateDir
const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'sl-douyin-ready-test-'));
try {
  cfg.console.instanceId = 'vela';
  cfg.characterId = 'vela';
  const localTool = createDouyinBrowserTool({ paths: { stateDir: tmpState }, getConfig: () => cfg, runner, now: () => 1234 });
  assert.equal((await localTool('douyin_browse', {}, owner)).code, 'douyin.browser_login_required');
  fs.mkdirSync(path.join(tmpState, 'douyin-browser-profile'));
  fs.writeFileSync(path.join(tmpState, 'douyin-browser-ready.json'), JSON.stringify({ prepared: false }), 'utf8');
  assert.equal((await localTool('douyin_browse', {}, owner)).code, 'douyin.browser_login_required');
  fs.writeFileSync(path.join(tmpState, 'douyin-browser-ready.json'), JSON.stringify({ prepared: true, authenticated: false }), 'utf8');
  assert.equal((await localTool('douyin_browse', {}, owner)).ok, true);
} finally {
  fs.rmSync(tmpState, { recursive: true, force: true });
}

console.log('Douyin UI adapter: role/permissions/login/marker/feed/search/canonical ID blocked, authorized attachment grid/sheet counts PASS');

const {createMediaTool}=await import('../tools/media/index.js');
const {DouyinService}=await import('../tools/media/douyin/service.js');
const {videoAttachmentRegistry}=await import('../core/qq/video-attachments.js');
const {shareCardRoleKey}=await import('../core/qq/share-card-registry.js');
const {spawnSync}=await import('node:child_process');
const {fileURLToPath}=await import('node:url');
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'vela-attachment-e2e-'));
try {
  const file=path.join(tmp,'fixture.webm');
  const ff=spawnSync('ffmpeg',['-v','error','-f','lavfi','-i','testsrc=size=128x96:rate=12','-t','3','-c:v','libvpx','-pix_fmt','yuv420p','-an',file],{windowsHide:true});assert.equal(ff.status,0);
  const bytes=fs.readFileSync(file);
  const paths={root:fileURLToPath(new URL('../',import.meta.url)),dataDir:tmp,stateDir:path.join(tmp,'state'),mediaDir:path.join(tmp,'media'),filesDir:path.join(tmp,'files')};
  let reads=0;
  const ctx={...owner,category:'qq',peerId:'10001',requestMessageId:'fixturemsg'};
  const service=new DouyinService({paths,getConfig:()=>cfg,safeFetchResourceImpl:async(u)=>{assert.equal(u,'https://fixture.invalid/upload');reads++;return {statusCode:200,buffer:bytes};}});
  const [entry]=videoAttachmentRegistry.register({roleKey:shareCardRoleKey(paths,cfg),sessionKey:ctx.conversationKey,messageId:ctx.requestMessageId,files:[{name:'fixture.webm',size:bytes.length,resolveUrl:async()=>'https://fixture.invalid/upload'}]});
  const media=createMediaTool({paths,getConfig:()=>cfg,douyinService:service});
  const args={action:'douyin_browser_watch',attachmentRef:entry.ref};
  assert.equal((await media(args,{...ctx,requestMessageId:'different'})).ok,false); assert.equal(reads,0);
  const explicit=process.env.STELLAR_DOUYIN_PYTHON;
  if(!resolveDouyinPython(paths) && explicit) throw new Error('Explicit STELLAR_DOUYIN_PYTHON is invalid; configure an existing local absolute Python interpreter with Playwright');
  const result=await media(args,ctx); assert.equal(reads,1);
  if(!resolveDouyinPython(paths)){
    assert.equal(result.ok,false);assert.equal(result.code,'douyin.browser_missing');
    console.log('Actual media entry: wrong grant refused, missing optional interpreter fail-closed PASS; offline Edge sampling NOT RUN (set STELLAR_DOUYIN_PYTHON to enable)');
  }else{
    assert.equal(result.ok,true,JSON.stringify({code:result.code,error:result.error}));
    assert.equal(result.coverage.complete,true,JSON.stringify(result.coverage));
    assert.equal(result.coverage.timestamps.length,8);assert.equal(result.__visionImages.length,2);assert.equal(result.sourceKind,'user_file');assert.equal(result.platform,'local_video');
    console.log('Actual media entry + message-bound grant + offline Edge on uploaded synthetic video: 8/8 samples, 2 sheets; wrong grant refused PASS');
  }
} finally {fs.rmSync(tmp,{recursive:true,force:true});}
