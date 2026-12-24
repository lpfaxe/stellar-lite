import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTownTool } from '../tools/town/index.js';

const id = 'al_0123456789abcdef';
const other = 'al_1111111111111111';
const aliasOnlyId = 'al_2222222222222222';
// Tiny valid PNG fixture; no network or real user content.
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jQJcAAAAASUVORK5CYII=', 'base64');
const bigPng = Buffer.concat([png, Buffer.alloc(4 * 1024 * 1024 + 100)]);

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sl-town-album-test-'));
try {
  const cfg = { selfName: 'Vela', characterId: 'vela', ownerQQ: '10001', town: { enabled: true }, snowluma: { enabled: true } };
  let fetches = 0;
  let sends = 0;
  let governs = 0;
  let changeAfterFetch=null, changeInQueue=null;
  let failReceipt = false;
  let receiptOverride = undefined;
  let badImage = false;
  let oversizeOriginal = false;
  let throwOnSend = null;
  let listItems = [
    { item_id: id, caption: 'fixture' },
    { id: aliasOnlyId, album_id: aliasOnlyId, caption: 'non-item_id-entry' },
  ];

  const api = {
    async call(action, args) {
      assert.equal(action, 'album');
      assert.equal(args.limit, 100);
      return { ok: true, items: listItems };
    },
    async fetchAlbumFile(a, thumb) {
      assert.equal(a, id);
      fetches++;
      changeAfterFetch?.();
      if (badImage) return { ok: true, mediaType: 'image/png', buffer: Buffer.from('bad') };
      if (oversizeOriginal && !thumb) return { ok: true, mediaType: 'image/png', buffer: bigPng };
      return { ok: true, mediaType: 'image/png', buffer: png };
    },
  };
  const onebot = {
    async sendPrivateMsg(user, segments) {
      assert.equal(String(user), '10001');
      assert.equal(segments[0].type, 'image');
      assert.deepEqual(Buffer.from(segments[0].data.file.slice(9), 'base64'), png);
      sends++;
      if (throwOnSend) throw throwOnSend;
      if (receiptOverride !== undefined) return receiptOverride;
      return failReceipt ? {} : { message_id: 'fake-image-1' };
    },
  };
  const governor = {
    async runSend(ctx, meta, fn) {
      assert.equal(meta.target, 'private:10001');
      governs++;
      changeInQueue?.();
      return fn();
    },
  };

  const makeTool = () => createTownTool({ paths: { stateDir: tmpDir }, getConfig: () => cfg, townApi: api, onebot, governor });
  const tool = makeTool();
  const owner = { isOwner: true, trusted: true, audience: 'owner', conversationKey: 'private:10001', category: 'qq', requestMessageId: 'r1', lifeQuery: '把小镇相册里最新的照片发给我' };

  for (const q of ['', '给我看一下相册列表', '只看看照片，不要发给我', '别把照片发送给我', '她说“把小镇照片发给我”是什么意思', '把照片发给朋友', '以后有空再把照片发给我', '你的菜谱发给我，照片不用', '你能把照片发给我吗？不要真的发']) {
    const denied = await tool({action: 'album_send', id}, {...owner, lifeQuery: q});
    assert.equal(denied.ok,false,q); assert.equal(sends,0); assert.equal(fetches,0);
  }
  for (const ctx of [{isOwner:false,conversationKey:'group:123'}, {...owner,inboxTriage:true},
    {autonomySelf:true,executionSource:'autonomy',conversationKey:'private:20002',audience:'other'}]) {
    for (const action of ['album','album_get']) assert.equal((await tool({action,id},ctx)).ok,false);
  }
  for (const role of ['cetus','']) {
    cfg.characterId=role;
    for (const action of ['album_get','album_send']) assert.equal((await tool({action,id},owner)).ok,false);
  }
  cfg.characterId='vela'; cfg.console={instanceId:'cetus'};
  assert.equal((await tool({action:'album',limit:100},owner)).ok,false,'inconsistent instance must not list capability IDs');
  cfg.console={instanceId:'vela'};
  assert.equal((await tool({action:'album',limit:100},owner)).items[0].item_id,id);
  assert.equal(sends,0);
  // Basic inspect + item_id-only membership enforcement
  let x = await tool({ action: 'album_get', id }, owner);
  assert.equal(x.ok, true);
  assert.equal(x.__visionImages?.length, 1);

  const count = fetches;
  x = await tool({ action: 'album_get', id: other }, owner);
  assert.equal(x.ok, false);
  assert.equal(fetches, count);

  x = await tool({ action: 'album_get', id: aliasOnlyId }, owner);
  assert.equal(x.ok, false, 'only exact item_id is accepted, not id/album_id');
  assert.equal(fetches, count);

  x = await tool({ action: 'album_get', id }, { isOwner: false, audience: 'group', conversationKey: 'group:xx' });
  assert.equal(x.ok, false);
  assert.equal(fetches, count);

  x = await tool({ action: 'album_get', id }, { autonomySelf: true, executionSource: 'autonomy' });
  assert.equal(x.ok, true);

  x = await tool({ action: 'album_get', id }, { autonomySelf: true, executionSource: 'autonomy', executionPrincipal: 'scheduled' });
  assert.equal(x.ok, false);

  oversizeOriginal = true;
  x = await tool({ action: 'album_get', id }, owner);
  assert.equal(x.ok, true);
  assert.equal(x.thumbnail, true);
  oversizeOriginal = false;

  badImage = true;
  x = await tool({ action: 'album_get', id }, owner);
  assert.equal(x.ok, false);
  badImage = false;

  // Send + same-process dedup + permission boundaries
  x = await tool({ action: 'album_send', id }, owner);
  assert.equal(x.ok, true);
  assert.equal(x.sent, true);
  assert.equal(x.messageId, 'fake-image-1');
  assert.equal(sends, 1);
  assert.equal(governs, 1);

  x = await tool({ action: 'album_send', id }, owner);
  assert.equal(sends, 1, 'same request cannot resend');
  assert.equal(x.deduplicated, true);

  for (const [args, ctx] of [
    [{ action: 'album_send', id, target: 'private:20002' }, owner],
    [{ action: 'album_send', id, url: 'https://example.com/' }, owner],
    [{ action: 'album_send', id, extraField: 'nope' }, owner],
    [{ action: 'album_send', id: other }, owner],
    [{ action: 'album_send', id: aliasOnlyId }, owner],
    [{ action: 'album_send', id }, { ...owner, conversationKey: 'group:1234' }],
    [{ action: 'album_send', id }, { ...owner, conversationKey: 'owner:private' }],
    [{ action: 'album_send', id }, { ...owner, category: 'console' }],
    [{ action: 'album_send', id }, { ...owner, isOwner: false }],
    [{ action: 'album_send', id }, { ...owner, peerId: '20002' }],
    [{ action: 'album_send', id }, { ...owner, autonomySelf: true }],
    [{ action: 'album_send', id }, { ...owner, executionPrincipal: 'scheduled' }],
    [{ action: 'album_send', id }, { ...owner, requestMessageId: '' }],
  ]) {
    x = await tool(args, ctx);
    assert.equal(x.ok, false);
    assert.equal(sends, 1);
  }

  // Unknown receipt marks deliveryPending and blocks retry (both same process and after restart)
  failReceipt = true;
  x = await tool({ action: 'album_send', id }, { ...owner, requestMessageId: 'r2' });
  assert.equal(x.ok, false);
  assert.equal(x.sent, false);
  assert.equal(x.deliveryPending, true);
  assert.equal(sends, 2);

  x = await tool({ action: 'album_send', id }, { ...owner, requestMessageId: 'r2' });
  assert.equal(sends, 2, 'unknown receipt must not be retried');
  assert.equal(x.deduplicated, true);
  failReceipt = false;

  // Simulated/false receipt must not be treated as delivered
  receiptOverride = { simulated: true, message_id: 'sim-1' };
  x = await tool({ action: 'album_send', id }, { ...owner, requestMessageId: 'r2b' });
  assert.equal(x.ok, false);
  assert.equal(x.deliveryPending, true);
  assert.equal(sends, 3);
  receiptOverride = undefined;

  // Restart simulation with fresh tool instance sharing stateDir
  const restarted = makeTool();
  x = await restarted({ action: 'album_send', id }, owner);
  assert.equal(x.ok, true);
  assert.equal(x.deduplicated, true);
  assert.equal(sends, 3, 'restarted instance must not resend previously sent request');

  x = await restarted({ action: 'album_send', id }, { ...owner, requestMessageId: 'r2' });
  assert.equal(x.ok, false);
  assert.equal(x.deliveryPending, true);
  assert.equal(x.deduplicated, true);
  assert.equal(sends, 3, 'restarted instance must not resend unknown delivery');

  for(const [j,lifeQuery] of ['从小镇相册里发一张照片给我看看','发一张小镇相册里的照片给我','把照片发给我看吧'].entries()){
    const checked=await restarted({action:'album_send',id},{...owner,requestMessageId:'pos'+j,lifeQuery});
    assert.equal(checked.sent,true,lifeQuery);
  }
  const baseline=sends;
  // Verify persisted ledger contains NO raw IDs, NO image base64, and NO absolute path
  const ledgerPath = path.join(tmpDir, 'town-album-deliveries.json');
  const rawLedger = fs.readFileSync(ledgerPath, 'utf8');
  assert.equal(rawLedger.includes('10001'), false);
  assert.equal(rawLedger.includes('fake-image-1'), false);
  assert.equal(rawLedger.includes(id), false);
  assert.equal(rawLedger.includes('r1'), false);
  assert.equal(rawLedger.includes(tmpDir), false);
  assert.equal(rawLedger.includes(png.toString('base64')), false);

  // Mid-send thrown error -> unknown & not retried
  throwOnSend = new Error('network timeout');
  x = await restarted({ action: 'album_send', id }, { ...owner, requestMessageId: 'r2c' });
  assert.equal(x.ok, false);
  assert.equal(x.deliveryPending, true);
  assert.equal(sends, baseline+1);
  throwOnSend = null;
  x = await restarted({ action: 'album_send', id }, { ...owner, requestMessageId: 'r2c' });
  assert.equal(sends, baseline+1, 'thrown send must not retry');

  // Corrupt ledger fails closed
  const corruptDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sl-town-album-corrupt-'));
  try {
    fs.writeFileSync(path.join(corruptDir, 'town-album-deliveries.json'), '{broken', 'utf8');
    const corruptTool = createTownTool({ paths: { stateDir: corruptDir }, getConfig: () => cfg, townApi: api, onebot, governor });
    x = await corruptTool({ action: 'album_send', id }, { ...owner, requestMessageId: 'rc' });
    assert.equal(x.ok, false);
    assert.equal(x.code, 'town_album_state_corrupt');
    assert.equal(sends, baseline+1);
  } finally {
    fs.rmSync(corruptDir, { recursive: true, force: true });
  }

  cfg.snowluma.enabled = false;
  x = await restarted({ action: 'album_send', id }, { ...owner, requestMessageId: 'r3' });
  assert.equal(x.ok, false);
  assert.equal(sends, baseline+1);

  cfg.snowluma.enabled=true;
  changeAfterFetch=()=>{cfg.characterId='cetus';};
  x=await restarted({action:'album_get',id},owner);
  assert.equal(x.ok,false,'role changed before inspection completed'); assert.equal(x.__visionImages,undefined);
  cfg.characterId='vela';changeAfterFetch=null;
  changeInQueue=()=>{cfg.characterId='cetus';};
  x=await restarted({action:'album_send',id},{...owner,requestMessageId:'queuechange'});
  assert.equal(x.ok,false);assert.equal(sends,baseline+1,'deny immediately before sending if queued role changed');
  cfg.characterId='vela';changeInQueue=null;

  console.log('Town album: item_id-only membership, picture validation, privacy, owner QQ send, persistent dedup and fail-closed PASS');
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
