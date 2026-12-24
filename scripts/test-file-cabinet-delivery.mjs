import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { SocialV2Store } from '../core/social-v2/index.js';
import { createQqTool } from '../tools/qq/index.js';

const MIB = 1024 * 1024;
const EXPECTED_DIRECT_LIMIT = 128 * MIB;
const EXPECTED_CABINET_MAX = 512 * MIB;

const REQUIRED_CABINET_EXPORTS = [
  'resolveCabinetEntry',
  'readCabinetPreview',
  'renameCabinetFile',
  'trashCabinetFile',
  'restoreCabinetFile',
];

const FORBIDDEN_PERMANENT_DELETE_EXPORTS = [
  'deleteCabinetFile',
  'permanentDeleteCabinetFile',
  'purgeCabinetFile',
  'purgeCabinetTrash',
  'emptyCabinetTrash',
  'emptyTrash',
];

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

function makeTempRoot(prefix = 'stellar-cabinet-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function removeDirSafe(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {}
}

function makeRoleEnv(root, roleId, ownerQQ = '10001') {
  const dataDir = path.join(root, roleId);
  const paths = {
    root,
    dataDir,
    filesDir: path.join(dataDir, 'files'),
    stateDir: path.join(dataDir, 'state'),
    mediaDir: path.join(dataDir, 'media'),
    charactersDir: path.join(dataDir, 'characters'),
  };
  for (const d of [paths.filesDir, paths.stateDir, paths.mediaDir, paths.charactersDir]) {
    fs.mkdirSync(d, { recursive: true });
  }
  const tempDir = path.join(paths.stateDir, 'cabinet-delivery-tmp');
  fs.mkdirSync(tempDir, { recursive: true });
  const cfg = {
    characterId: roleId,
    selfName: roleId === 'vela' ? 'Vela' : 'Cetus',
    ownerQQ,
    console: { instanceId: roleId },
    snowluma: { enabled: true },
  };
  return { paths, tempDir, cfg, getConfig: () => cfg };
}

function ownerCtx(ownerQQ = '10001', overrides = {}) {
  return {
    sessionKey: 'owner:private',
    conversationKey: `private:${ownerQQ}`,
    category: 'qq',
    audience: 'owner',
    isOwner: true,
    trusted: true,
    ownerChat: true,
    autonomySelf: false,
    inboxTriage: false,
    executionSource: '',
    workItemId: '',
    workRunId: '',
    peerId: ownerQQ,
    requestMessageId: 'req-default-1',
    ...overrides,
  };
}

function makeMockOneBot(handler = null) {
  const uploads = [];
  const onebot = {
    uploads,
    async uploadPrivateFile(userId, payload = {}) {
      const entry = {
        userId: String(userId),
        name: String(payload.name || ''),
        file: String(payload.file || ''),
      };
      uploads.push(entry);
      if (typeof handler === 'function') {
        return await handler(entry, uploads.length);
      }
      return { file_id: `fid_${uploads.length}`, message_id: `mid_${uploads.length}` };
    },
  };
  return onebot;
}

function unzipSingleEntry(zipBuf) {
  assert.ok(Buffer.isBuffer(zipBuf) && zipBuf.length >= 22, '临时 zip 体积过小，不是合法 ZIP');
  assert.equal(zipBuf.readUInt32LE(0), 0x04034b50, '临时 zip 缺少 Local File Header 签名');
  const minPos = Math.max(0, zipBuf.length - 65557);
  let eocdOffset = -1;
  for (let i = zipBuf.length - 22; i >= minPos; i -= 1) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  assert.ok(eocdOffset >= 0, '临时 zip 缺少 EOCD 尾记录');
  const totalEntries = zipBuf.readUInt16LE(eocdOffset + 10);
  const cdSize = zipBuf.readUInt32LE(eocdOffset + 12);
  const cdOffset = zipBuf.readUInt32LE(eocdOffset + 16);
  assert.equal(totalEntries, 1, '临时 zip 应只包含 1 个文件成员');
  assert.ok(cdOffset + cdSize <= zipBuf.length, '临时 zip 中央目录越界');
  assert.equal(zipBuf.readUInt32LE(cdOffset), 0x02014b50, '临时 zip 缺少中央目录签名');

  const method = zipBuf.readUInt16LE(cdOffset + 10);
  const compSize = zipBuf.readUInt32LE(cdOffset + 20);
  const uncompSize = zipBuf.readUInt32LE(cdOffset + 24);
  const nameLen = zipBuf.readUInt16LE(cdOffset + 28);
  const localHeaderOffset = zipBuf.readUInt32LE(cdOffset + 42);
  const entryName = zipBuf.subarray(cdOffset + 46, cdOffset + 46 + nameLen).toString('utf8');

  assert.equal(zipBuf.readUInt32LE(localHeaderOffset), 0x04034b50, '本地文件头偏移无效');
  const localNameLen = zipBuf.readUInt16LE(localHeaderOffset + 26);
  const localExtraLen = zipBuf.readUInt16LE(localHeaderOffset + 28);
  const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
  const compData = zipBuf.subarray(dataStart, dataStart + compSize);
  assert.equal(compData.length, compSize, '压缩数据被截断');

  let content;
  if (method === 0) {
    content = Buffer.from(compData);
  } else if (method === 8) {
    content = zlib.inflateRawSync(compData);
  } else {
    throw new Error(`不支持的 zip 压缩方法: ${method}`);
  }
  assert.equal(content.length, uncompSize, '解压字节数与中央目录声明不一致');
  return { name: entryName, method, content };
}

function makeCompressibleChineseBuffer(targetBytes) {
  const unit = Buffer.from('这是用于无损临时压缩测试的中文文本行，包含编号与重复结构 0123456789。\n', 'utf8');
  const copies = Math.ceil(targetBytes / unit.length);
  return Buffer.concat(Array.from({ length: copies }, () => unit)).subarray(0, targetBytes);
}

async function loadCabinetModule() {
  const mod = await import('../tools/media/file-cabinet.js');
  const missing = REQUIRED_CABINET_EXPORTS.filter((name) => typeof mod[name] !== 'function');
  if (missing.length) {
    throw new Error(`tools/media/file-cabinet.js 缺少导出函数：${missing.join(', ')}`);
  }
  return mod;
}

async function loadDeliveryModule() {
  const mod = await import('../core/media/cabinet-deliveries.js');
  const required = ['prepareCabinetPayload', 'createCabinetDeliveryService'];
  const missing = required.filter((name) => typeof mod[name] !== 'function');
  if (missing.length) {
    throw new Error(`core/media/cabinet-deliveries.js 缺少导出函数：${missing.join(', ')}`);
  }
  return mod;
}

function assertRejectedError(fn, expectedCodes = null, label = '') {
  let err = null;
  try {
    fn();
  } catch (e) {
    err = e;
  }
  assert.ok(err, `${label || '操作'} 应被拒绝，但实际成功`);
  if (expectedCodes && expectedCodes.length) {
    assert.ok(
      expectedCodes.includes(err.code),
      `${label || '操作'} 错误码不符：期望 ${expectedCodes.join('/')}，实际 ${String(err.code)} (${err.message})`,
    );
  }
  return err;
}

async function assertRejectedOutcome(fn, label = '') {
  let res;
  let err = null;
  try {
    res = await fn();
  } catch (e) {
    err = e;
  }
  if (err) return { kind: 'throw', err };
  assert.equal(
    res && res.ok === false && !res.sent,
    true,
    `${label || '操作'} 应被拒绝或返回 ok:false，实际返回：${JSON.stringify(res)}`,
  );
  return { kind: 'return', res };
}

function listFilesSafe(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir);
}

export async function runFileCabinetDeliveryTests({ testCase } = {}) {
  const localResults = [];
  const runCase = typeof testCase === 'function'
    ? testCase
    : async (name, fn) => {
      try {
        await fn();
        localResults.push({ name, ok: true });
        console.log(`✅ [PASS] ${name}`);
      } catch (err) {
        localResults.push({ name, ok: false, error: err?.stack || err?.message || String(err) });
        console.error(`❌ [FAIL] ${name}\n${err?.stack || err}`);
      }
    };

  await runCase('Cabinet1: 统一导出契约与 Cetus/Vela 双角色文件柜隔离', async () => {
    const cab = await loadCabinetModule();
    const deliv = await loadDeliveryModule();
    const root = makeTempRoot();
    try {
      const cetus = makeRoleEnv(root, 'cetus', '10001');
      const vela = makeRoleEnv(root, 'vela', '10001');

      const savedC = cab.saveToCabinet(cetus.paths.filesDir, 'cetus-only.txt', Buffer.from('Cetus 独享内容', 'utf8'));
      const savedV = cab.saveToCabinet(vela.paths.filesDir, 'vela-only.txt', Buffer.from('Vela 独享内容', 'utf8'));
      assert.equal(savedC.ok, true);
      assert.equal(savedV.ok, true);

      assert.deepEqual(cab.listCabinetNames(cetus.paths.filesDir).map((x) => x.name), ['cetus-only.txt']);
      assert.deepEqual(cab.listCabinetNames(vela.paths.filesDir).map((x) => x.name), ['vela-only.txt']);

      assert.equal(cab.resolveCabinetEntry(cetus.paths.filesDir, 'cetus-only.txt').name, 'cetus-only.txt');
      assertRejectedError(() => cab.resolveCabinetEntry(cetus.paths.filesDir, 'vela-only.txt'), ['cabinet_not_found'], 'Cetus 读取 Vela 文件');
      assertRejectedError(() => cab.readCabinetPreview(vela.paths.filesDir, 'cetus-only.txt'), ['cabinet_not_found'], 'Vela 预览 Cetus 文件');
      assertRejectedError(() => cab.renameCabinetFile(cetus.paths.filesDir, 'vela-only.txt', 'steal.txt'), ['cabinet_not_found'], 'Cetus 改名 Vela 文件');
      assertRejectedError(() => cab.trashCabinetFile(vela.paths.filesDir, 'cetus-only.txt'), ['cabinet_not_found'], 'Vela 回收 Cetus 文件');

      const onebotC = makeMockOneBot();
      const onebotV = makeMockOneBot();
      const svcC = deliv.createCabinetDeliveryService({ paths: cetus.paths, getConfig: cetus.getConfig, onebot: onebotC, tempDir: cetus.tempDir });
      const svcV = deliv.createCabinetDeliveryService({ paths: vela.paths, getConfig: vela.getConfig, onebot: onebotV, tempDir: vela.tempDir });

      const rC = await svcC.sendToOwner({ name: 'cetus-only.txt', ctx: ownerCtx('10001', { requestMessageId: 'iso-1' }) });
      assert.equal(rC.ok, true);
      assert.equal(rC.sent, true);
      assert.equal(svcC.listDeliveries().length, 1);
      assert.equal(svcV.listDeliveries().length, 0, 'Vela 台账不得看到 Cetus 投递');

      const rCross = await svcV.sendToOwner({ name: 'cetus-only.txt', ctx: ownerCtx('10001', { requestMessageId: 'iso-2' }) });
      assert.equal(rCross.ok, false);
      assert.equal(onebotV.uploads.length, 0, 'Vela 不得发送 Cetus 的文件');
    } finally {
      removeDirSafe(root);
    }
  });

  await runCase('Cabinet2: 非法路径、隐藏文件、索引、敏感文件与越界一律拒绝', async () => {
    const cab = await loadCabinetModule();
    const root = makeTempRoot();
    try {
      const env = makeRoleEnv(root, 'cetus');
      const outside = path.join(root, 'outside.txt');
      fs.writeFileSync(outside, 'secret-outside', 'utf8');

      // 实际落在柜子目录里的敏感/隐藏/索引/子目录，均须拒绝并从列表隐藏
      fs.writeFileSync(path.join(env.paths.filesDir, '.env'), 'SECRET=1', 'utf8');
      fs.writeFileSync(path.join(env.paths.filesDir, '.hidden.txt'), 'hidden', 'utf8');
      fs.writeFileSync(path.join(env.paths.filesDir, 'index.jsonl'), '{"kind":"add"}\n', 'utf8');
      fs.writeFileSync(path.join(env.paths.filesDir, 'config.json'), '{"apiKey":"x"}', 'utf8');
      fs.writeFileSync(path.join(env.paths.filesDir, 'panel-token.txt'), 'tok', 'utf8');
      fs.writeFileSync(path.join(env.paths.filesDir, 'memory.db'), 'sqlite', 'utf8');
      fs.writeFileSync(path.join(env.paths.filesDir, 'memory.db-wal'), 'wal', 'utf8');
      fs.writeFileSync(path.join(env.paths.filesDir, 'server.key'), 'key', 'utf8');
      fs.mkdirSync(path.join(env.paths.filesDir, 'nested'), { recursive: true });
      fs.writeFileSync(path.join(env.paths.filesDir, 'nested', 'inner.txt'), 'inner', 'utf8');
      fs.writeFileSync(path.join(env.paths.filesDir, 'ok-file.txt'), 'hello', 'utf8');

      const visible = cab.listCabinetNames(env.paths.filesDir).map((x) => x.name);
      assert.deepEqual(visible, ['ok-file.txt'], '列表不得包含隐藏、索引、敏感或子目录条目');

      const badNames = [
        '',
        '   ',
        '.',
        '..',
        '../outside.txt',
        '..\\outside.txt',
        'nested/inner.txt',
        'nested\\inner.txt',
        outside,
        'C:\\Windows\\win.ini',
        '.env',
        '.hidden.txt',
        '.trash',
        'index.jsonl',
        'INDEX.JSONL',
        'config.json',
        'panel-token.txt',
        'console-token',
        'bili-credentials.json',
        'memory.db',
        'memory.db-wal',
        'server.key',
        'id_rsa',
        'a\0b.txt',
        'CON.txt',
        'nul',
        'ok-file.txt ',
        'ok-file.txt.',
        'ok:stream.txt',
        'x'.repeat(121) + '.txt',
        'nested',
      ];
      for (const bad of badNames) {
        assertRejectedError(() => cab.resolveCabinetEntry(env.paths.filesDir, bad), null, `resolve(${JSON.stringify(bad)})`);
      }
      assert.equal(cab.resolveCabinetEntry(env.paths.filesDir, 'ok-file.txt').name, 'ok-file.txt');
    } finally {
      removeDirSafe(root);
    }
  });

  await runCase('Cabinet3: 目录联接与符号链接拒绝并从列表隐藏', async () => {
    const cab = await loadCabinetModule();
    const deliv = await loadDeliveryModule();
    const root = makeTempRoot();
    try {
      const env = makeRoleEnv(root, 'cetus');
      const outsideDir = path.join(root, 'outside-dir');
      fs.mkdirSync(outsideDir, { recursive: true });
      const outsideFile = path.join(outsideDir, 'secret.txt');
      fs.writeFileSync(outsideFile, 'do-not-leak', 'utf8');
      fs.writeFileSync(path.join(env.paths.filesDir, 'legit.txt'), 'legit', 'utf8');

      // 目录联接（Windows 非提权通常可用）
      const junctionPath = path.join(env.paths.filesDir, 'linked-dir');
      let junctionCreated = false;
      try {
        fs.symlinkSync(outsideDir, junctionPath, process.platform === 'win32' ? 'junction' : 'dir');
        junctionCreated = true;
      } catch {}
      if (junctionCreated) {
        assertRejectedError(() => cab.resolveCabinetEntry(env.paths.filesDir, 'linked-dir'), ['cabinet_symlink_denied', 'cabinet_not_regular_file'], '目录联接');
        assertRejectedError(() => cab.resolveCabinetEntry(env.paths.filesDir, 'linked-dir/secret.txt'), null, '穿越目录联接');
        assert.equal(cab.listCabinetNames(env.paths.filesDir).some((x) => x.name === 'linked-dir'), false);
      }

      // 文件符号链接（视操作系统权限）
      const extLink = path.join(env.paths.filesDir, 'escape-link.txt');
      const intLink = path.join(env.paths.filesDir, 'inside-link.txt');
      let fileSymlinkCreated = false;
      let skipReason = '';
      try {
        fs.symlinkSync(outsideFile, extLink, 'file');
        fs.symlinkSync(path.join(env.paths.filesDir, 'legit.txt'), intLink, 'file');
        fileSymlinkCreated = true;
      } catch (err) {
        if (err && (err.code === 'EPERM' || err.code === 'EACCES')) {
          skipReason = err.code;
        } else {
          throw err;
        }
      }

      if (fileSymlinkCreated) {
        const names = cab.listCabinetNames(env.paths.filesDir).map((x) => x.name);
        assert.equal(names.includes('escape-link.txt'), false, '外部文件符号链接不得出现在列表中');
        assert.equal(names.includes('inside-link.txt'), false, '内部文件符号链接也不得出现在列表中');
        for (const linkName of ['escape-link.txt', 'inside-link.txt']) {
          assertRejectedError(() => cab.resolveCabinetEntry(env.paths.filesDir, linkName), ['cabinet_symlink_denied'], `resolve(${linkName})`);
          assertRejectedError(() => cab.readCabinetPreview(env.paths.filesDir, linkName), ['cabinet_symlink_denied'], `preview(${linkName})`);
          assertRejectedError(() => cab.renameCabinetFile(env.paths.filesDir, linkName, 'renamed.txt'), ['cabinet_symlink_denied'], `rename(${linkName})`);
          assertRejectedError(() => cab.trashCabinetFile(env.paths.filesDir, linkName), ['cabinet_symlink_denied'], `trash(${linkName})`);
          await assert.rejects(
            () => deliv.prepareCabinetPayload({ dir: env.paths.filesDir, name: linkName, tempDir: env.tempDir }),
            (e) => e && e.code === 'cabinet_symlink_denied',
          );
        }
      } else {
        console.log(`ℹ️ [NOTE] 当前 OS 不允许非提权创建文件符号链接 (${skipReason})；已验证目录联接=${junctionCreated} 与路径越界拒绝。`);
      }
    } finally {
      removeDirSafe(root);
    }
  });

  await runCase('Cabinet4: 完整文本预览（>64KiB 不截断）与二进制文件拒绝', async () => {
    const cab = await loadCabinetModule();
    const root = makeTempRoot();
    try {
      const env = makeRoleEnv(root, 'cetus');
      const longText = makeCompressibleChineseBuffer(80 * 1024).toString('utf8');
      const longBuf = Buffer.from(longText, 'utf8');
      assert.ok(longBuf.length > 64 * 1024);
      fs.writeFileSync(path.join(env.paths.filesDir, 'long-note.md'), longBuf);

      const preview = cab.readCabinetPreview(env.paths.filesDir, 'long-note.md');
      assert.equal(preview.ok, true);
      assert.equal(preview.truncated, false, '控制台文本预览应完整返回，不得沿用 64KiB 截断');
      assert.equal(preview.text, longText);
      assert.equal(preview.bytes, longBuf.length);
      assert.equal(preview.sha256, sha256(longBuf));

      assertRejectedError(
        () => cab.readCabinetPreview(env.paths.filesDir, 'long-note.md', { maxBytes: 1024 }),
        ['cabinet_preview_too_large'],
        '超出预览上限应显式报错而非静默截断',
      );

      // PNG 魔数与含 NUL/非法 UTF-8 的二进制文件均须拒绝文本预览
      const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
      const rawBin = Buffer.from([0xff, 0xfe, 0x00, 0x01, 0x80, 0x81, 0x82]);
      fs.writeFileSync(path.join(env.paths.filesDir, 'image.png'), pngBytes);
      fs.writeFileSync(path.join(env.paths.filesDir, 'blob.bin'), rawBin);
      fs.writeFileSync(path.join(env.paths.filesDir, 'fake.txt'), rawBin);

      for (const binName of ['image.png', 'blob.bin', 'fake.txt']) {
        assertRejectedError(() => cab.readCabinetPreview(env.paths.filesDir, binName), ['cabinet_binary_file'], `binary(${binName})`);
      }
    } finally {
      removeDirSafe(root);
    }
  });

  await runCase('Cabinet5: 改名防覆盖（含中文名、冲突保护与非法目标名拒绝）', async () => {
    const cab = await loadCabinetModule();
    const root = makeTempRoot();
    try {
      const env = makeRoleEnv(root, 'cetus');
      fs.writeFileSync(path.join(env.paths.filesDir, 'draft.txt'), 'DRAFT-BODY', 'utf8');
      fs.writeFileSync(path.join(env.paths.filesDir, 'existing.txt'), 'EXISTING-BODY', 'utf8');

      const renamed = cab.renameCabinetFile(env.paths.filesDir, 'draft.txt', '正式稿.txt', { by: 'owner' });
      assert.equal(renamed.ok, true);
      assert.equal(renamed.to, '正式稿.txt');
      assert.equal(fs.existsSync(path.join(env.paths.filesDir, 'draft.txt')), false);
      assert.equal(fs.readFileSync(path.join(env.paths.filesDir, '正式稿.txt'), 'utf8'), 'DRAFT-BODY');

      // 目标已存在必须拒绝且不得覆盖
      assertRejectedError(() => cab.renameCabinetFile(env.paths.filesDir, '正式稿.txt', 'existing.txt'), ['cabinet_target_exists'], '改名覆盖冲突');
      assert.equal(fs.readFileSync(path.join(env.paths.filesDir, '正式稿.txt'), 'utf8'), 'DRAFT-BODY');
      assert.equal(fs.readFileSync(path.join(env.paths.filesDir, 'existing.txt'), 'utf8'), 'EXISTING-BODY');

      for (const badTarget of ['../escape.txt', '.hidden', 'index.jsonl', 'config.json', 'CON.txt', '']) {
        assertRejectedError(() => cab.renameCabinetFile(env.paths.filesDir, '正式稿.txt', badTarget), null, `非法改名目标 ${badTarget}`);
      }
      assert.equal(fs.existsSync(path.join(env.paths.filesDir, '正式稿.txt')), true);

      const indexLines = fs.readFileSync(path.join(env.paths.filesDir, cab.CABINET_INDEX), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      assert.ok(indexLines.some((x) => x.kind === 'rename' && x.from === 'draft.txt' && x.to === '正式稿.txt'));
    } finally {
      removeDirSafe(root);
    }
  });

  await runCase('Cabinet6: 可恢复回收站（无永久删除、冲突恢复不覆盖、非法 ID 拒绝）', async () => {
    const cab = await loadCabinetModule();
    for (const forbidden of FORBIDDEN_PERMANENT_DELETE_EXPORTS) {
      assert.equal(Object.hasOwn(cab, forbidden), false, `禁止导出永久删除接口：${forbidden}`);
    }
    const root = makeTempRoot();
    try {
      const env = makeRoleEnv(root, 'cetus');
      const reportPath = path.join(env.paths.filesDir, 'report.txt');
      fs.writeFileSync(reportPath, 'ORIGINAL-REPORT', 'utf8');

      const trashed = cab.trashCabinetFile(env.paths.filesDir, 'report.txt', { by: 'owner' });
      assert.equal(trashed.ok, true);
      assert.ok(trashed.id);
      assert.equal(fs.existsSync(reportPath), false);
      assert.equal(cab.listCabinetNames(env.paths.filesDir).length, 0);
      assertRejectedError(() => cab.resolveCabinetEntry(env.paths.filesDir, 'report.txt'), ['cabinet_not_found'], '已回收文件不得再被直接解析');
      assertRejectedError(() => cab.resolveCabinetEntry(env.paths.filesDir, '.trash'), ['cabinet_hidden_denied', 'cabinet_path_denied'], '回收站隐藏目录不得被直接解析');

      const restored = cab.restoreCabinetFile(env.paths.filesDir, trashed.id, { by: 'owner' });
      assert.equal(restored.ok, true);
      assert.equal(restored.name, 'report.txt');
      assert.equal(restored.renamed, false);
      assert.equal(fs.readFileSync(reportPath, 'utf8'), 'ORIGINAL-REPORT');

      // 同名冲突恢复：现存文件不得被覆盖，回收站原件应以新文件名安全恢复
      const trashed2 = cab.trashCabinetFile(env.paths.filesDir, 'report.txt', { by: 'owner' });
      fs.writeFileSync(reportPath, 'NEW-REPORT', 'utf8');
      const restored2 = cab.restoreCabinetFile(env.paths.filesDir, trashed2.id, { by: 'owner' });
      assert.equal(restored2.ok, true);
      assert.equal(restored2.renamed, true);
      assert.notEqual(restored2.name, 'report.txt');
      assert.equal(fs.readFileSync(reportPath, 'utf8'), 'NEW-REPORT', '冲突恢复绝不得覆盖现有文件');
      assert.equal(fs.readFileSync(path.join(env.paths.filesDir, restored2.name), 'utf8'), 'ORIGINAL-REPORT', '恢复出的文件应保留完整原始内容');

      for (const badId of ['', '../x', '../../etc/passwd', 'tr_bad', 'tr_0000000000000000']) {
        assertRejectedError(() => cab.restoreCabinetFile(env.paths.filesDir, badId), null, `restore(${badId})`);
      }
    } finally {
      removeDirSafe(root);
    }
  });

  await runCase('Cabinet7: 128MiB 发送阈值与 512MiB 上限（小阈值模拟无损临时 zip 与清理）', async () => {
    const deliv = await loadDeliveryModule();
    const root = makeTempRoot();
    try {
      const env = makeRoleEnv(root, 'cetus');
      const maxDirectBytes = 1024;
      const maxCabinetBytes = 4096;

      // 0 字节
      fs.writeFileSync(path.join(env.paths.filesDir, 'empty.txt'), Buffer.alloc(0));
      await assert.rejects(
        () => deliv.prepareCabinetPayload({ dir: env.paths.filesDir, name: 'empty.txt', maxDirectBytes, maxCabinetBytes, tempDir: env.tempDir }),
        (e) => e && e.code === 'cabinet_file_empty',
      );

      // 恰好等于直发阈值：直发原件，不生成临时 zip
      const exactBuf = crypto.randomBytes(maxDirectBytes);
      fs.writeFileSync(path.join(env.paths.filesDir, 'exact.bin'), exactBuf);
      const rawPayload = await deliv.prepareCabinetPayload({
        dir: env.paths.filesDir,
        name: 'exact.bin',
        maxDirectBytes,
        maxCabinetBytes,
        tempDir: env.tempDir,
      });
      assert.equal(rawPayload.mode, 'raw');
      assert.equal(rawPayload.compressed, false);
      assert.equal(rawPayload.sendName, 'exact.bin');
      assert.equal(rawPayload.sendBytes, maxDirectBytes);
      assert.equal(rawPayload.tempFile, null);
      assert.equal(rawPayload.sourceSha256, sha256(exactBuf));
      assert.equal(listFilesSafe(env.tempDir).length, 0);
      await rawPayload.cleanup();

      // 超过直发阈值且可压缩：生成无损临时 zip，且压缩后 <= maxDirectBytes，原件不变，临时目录位于 filesDir 外
      const compBuf = makeCompressibleChineseBuffer(2400);
      const compPath = path.join(env.paths.filesDir, '中文报告.txt');
      fs.writeFileSync(compPath, compBuf);
      const zipPayload = await deliv.prepareCabinetPayload({
        dir: env.paths.filesDir,
        name: '中文报告.txt',
        maxDirectBytes,
        maxCabinetBytes,
        tempDir: env.tempDir,
      });
      assert.equal(zipPayload.mode, 'zip');
      assert.equal(zipPayload.compressed, true);
      assert.ok(zipPayload.sendName.endsWith('.zip'));
      assert.ok(zipPayload.sendBytes <= maxDirectBytes, `压缩后应 <= ${maxDirectBytes}B，实际 ${zipPayload.sendBytes}B`);
      assert.ok(zipPayload.tempFile && fs.existsSync(zipPayload.tempFile));
      assert.equal(path.dirname(path.resolve(zipPayload.tempFile)) === path.resolve(env.paths.filesDir), false, '临时 zip 不得写入柜子目录');
      assert.equal(sha256(fs.readFileSync(compPath)), sha256(compBuf), '原件不得被压缩过程改动');

      const unzipped = unzipSingleEntry(fs.readFileSync(zipPayload.tempFile));
      assert.equal(unzipped.method, 8, '临时 zip 应使用无损 DEFLATE');
      assert.equal(unzipped.name, '中文报告.txt');
      assert.equal(sha256(unzipped.content), sha256(compBuf), '临时 zip 解压后须与原件逐字节一致');

      await zipPayload.cleanup();
      assert.equal(fs.existsSync(zipPayload.tempFile), false, 'cleanup 应删除临时 zip');

      // 超过直发阈值但压缩后仍超限：报错、清理临时 zip、原件不变
      const randomBuf = crypto.randomBytes(2400);
      const randomPath = path.join(env.paths.filesDir, 'noise.bin');
      fs.writeFileSync(randomPath, randomBuf);
      await assert.rejects(
        () => deliv.prepareCabinetPayload({
          dir: env.paths.filesDir,
          name: 'noise.bin',
          maxDirectBytes,
          maxCabinetBytes,
          tempDir: env.tempDir,
        }),
        (e) => e && e.code === 'cabinet_compressed_too_large',
      );
      assert.equal(listFilesSafe(env.tempDir).length, 0, '超限失败后应清理临时 zip');
      assert.equal(sha256(fs.readFileSync(randomPath)), sha256(randomBuf));

      // 超过 512MiB 柜子上限（小阈值模拟）：直接拒绝，不创建临时 zip
      fs.writeFileSync(path.join(env.paths.filesDir, 'huge.bin'), Buffer.alloc(maxCabinetBytes + 1, 0x41));
      await assert.rejects(
        () => deliv.prepareCabinetPayload({
          dir: env.paths.filesDir,
          name: 'huge.bin',
          maxDirectBytes,
          maxCabinetBytes,
          tempDir: env.tempDir,
        }),
        (e) => e && e.code === 'cabinet_file_too_large',
      );
      assert.equal(listFilesSafe(env.tempDir).length, 0);
    } finally {
      removeDirSafe(root);
    }
  });

  await runCase('Cabinet8: 可信 file_id 回执、缺回执/超时/崩溃恢复未知不重发、并发去重与清理', async () => {
    const deliv = await loadDeliveryModule();
    const root = makeTempRoot();
    try {
      const env = makeRoleEnv(root, 'cetus', '10001');
      const compBuf = makeCompressibleChineseBuffer(2200);
      fs.writeFileSync(path.join(env.paths.filesDir, 'big-text.txt'), compBuf);
      fs.writeFileSync(path.join(env.paths.filesDir, 'small.txt'), 'SMALL-FILE', 'utf8');

      // 8a. 正常 file_id 回执 + 顺序重复请求去重 + 临时 zip 已清理
      const onebotOk = makeMockOneBot(async () => ({ file_id: 'fid_confirmed_1', message_id: 'mid_1' }));
      const svcOk = deliv.createCabinetDeliveryService({
        paths: env.paths,
        getConfig: env.getConfig,
        onebot: onebotOk,
        tempDir: env.tempDir,
        maxDirectBytes: 1024,
        maxCabinetBytes: 4096,
      });
      const sent1 = await svcOk.sendToOwner({ name: 'big-text.txt', ctx: ownerCtx('10001', { requestMessageId: 'r-ok-1' }) });
      assert.equal(sent1.ok, true);
      assert.equal(sent1.sent, true);
      assert.equal(sent1.status, 'confirmed');
      assert.equal(sent1.mode, 'zip');
      assert.equal(sent1.receipt?.file_id, 'fid_confirmed_1');
      assert.equal(onebotOk.uploads.length, 1);
      assert.equal(onebotOk.uploads[0].userId, '10001');
      assert.ok(onebotOk.uploads[0].file.startsWith('base64://'));
      assert.equal(listFilesSafe(env.tempDir).length, 0, '发送确认后临时 zip 必须清理');

      const sent1Dup = await svcOk.sendToOwner({ name: 'big-text.txt', ctx: ownerCtx('10001', { requestMessageId: 'r-ok-1' }) });
      assert.equal(sent1Dup.ok, true);
      assert.equal(sent1Dup.sent, false);
      assert.equal(sent1Dup.deduplicated, true);
      assert.equal(sent1Dup.receipt?.file_id, 'fid_confirmed_1');
      assert.equal(onebotOk.uploads.length, 1, '已确认的同一请求不得重复上传');

      // 8b. 并发重复请求只上传一次
      let releaseSlow;
      const slowGate = new Promise((resolve) => { releaseSlow = resolve; });
      const onebotConc = makeMockOneBot(async () => {
        await slowGate;
        return { file_id: 'fid_conc_1' };
      });
      const svcConc = deliv.createCabinetDeliveryService({ paths: env.paths, getConfig: env.getConfig, onebot: onebotConc, tempDir: env.tempDir });
      const p1 = svcConc.sendToOwner({ name: 'small.txt', ctx: ownerCtx('10001', { requestMessageId: 'r-conc-1' }) });
      const p2 = svcConc.sendToOwner({ name: 'small.txt', ctx: ownerCtx('10001', { requestMessageId: 'r-conc-1' }) });
      releaseSlow();
      const [c1, c2] = await Promise.all([p1, p2]);
      assert.equal(onebotConc.uploads.length, 1, '并发重复请求只能上传一次');
      assert.equal([c1, c2].filter((r) => r.sent === true).length, 1);
      assert.equal([c1, c2].filter((r) => r.deduplicated === true).length, 1);

      // 8c. 只返回 message_id 但缺 file_id：必须视为结果未知并阻止重发
      const onebotNoFid = makeMockOneBot(async () => ({ message_id: 'mid_only_no_fid' }));
      const svcNoFid = deliv.createCabinetDeliveryService({ paths: env.paths, getConfig: env.getConfig, onebot: onebotNoFid, tempDir: env.tempDir });
      const noFid = await svcNoFid.sendToOwner({ name: 'small.txt', ctx: ownerCtx('10001', { requestMessageId: 'r-nofid-1' }) });
      assert.equal(noFid.ok, false);
      assert.equal(noFid.sent, false);
      assert.equal(noFid.deliveryPending, true);
      assert.equal(noFid.status, 'pending');
      assert.equal(noFid.code, 'delivery_unknown');
      const noFidAgain = await svcNoFid.sendToOwner({ name: 'small.txt', ctx: ownerCtx('10001', { requestMessageId: 'r-nofid-1' }) });
      assert.equal(noFidAgain.sent, false);
      assert.equal(noFidAgain.deliveryPending, true);
      assert.equal(onebotNoFid.uploads.length, 1, '缺 file_id 的未知请求严禁自动重发');

      // 8d. 网络超时：未知不重发，人工 resolveDelivery(failed) 后仍不自动重发
      const onebotTimeout = makeMockOneBot(async () => {
        const err = new Error('upload timed out');
        err.code = 'ETIMEDOUT';
        throw err;
      });
      const svcTimeout = deliv.createCabinetDeliveryService({
        paths: env.paths,
        getConfig: env.getConfig,
        onebot: onebotTimeout,
        tempDir: env.tempDir,
        maxDirectBytes: 1024,
        maxCabinetBytes: 4096,
      });
      const t1 = await svcTimeout.sendToOwner({ name: 'big-text.txt', ctx: ownerCtx('10001', { requestMessageId: 'r-timeout-1' }) });
      assert.equal(t1.ok, false);
      assert.equal(t1.status, 'pending');
      assert.equal(t1.code, 'delivery_unknown');
      assert.equal(listFilesSafe(env.tempDir).length, 0, '超时失败后临时 zip 必须清理');
      const t2 = await svcTimeout.sendToOwner({ name: 'big-text.txt', ctx: ownerCtx('10001', { requestMessageId: 'r-timeout-1' }) });
      assert.equal(t2.sent, false);
      assert.equal(onebotTimeout.uploads.length, 1);

      const resolved = svcTimeout.resolveDelivery(t1.deliveryId, 'failed');
      assert.equal(resolved.status, 'failed');
      const t3 = await svcTimeout.sendToOwner({ name: 'big-text.txt', ctx: ownerCtx('10001', { requestMessageId: 'r-timeout-1' }) });
      assert.equal(t3.sent, false);
      assert.equal(t3.deduplicated, true);
      assert.equal(onebotTimeout.uploads.length, 1);

      // 8e. 崩溃恢复：遗留 sending 状态重启后转 pending 且拒绝重发
      const ledgerFile = path.join(env.paths.stateDir, 'cabinet-deliveries.json');
      const curLedger = JSON.parse(fs.readFileSync(ledgerFile, 'utf8'));
      const crashKey = crypto.createHash('sha256').update('cetus|private:10001|r-crash-1|small.txt').digest('hex');
      curLedger.deliveries.push({
        deliveryId: 'cdl_crash0000000001',
        idempotencyKey: crashKey,
        roleId: 'cetus',
        conversationKey: 'private:10001',
        requestMessageId: 'r-crash-1',
        sourceName: 'small.txt',
        sendName: 'small.txt',
        status: 'sending',
        receipt: null,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
      fs.writeFileSync(ledgerFile, JSON.stringify(curLedger, null, 2), 'utf8');
      const onebotCrash = makeMockOneBot();
      const svcCrash = deliv.createCabinetDeliveryService({ paths: env.paths, getConfig: env.getConfig, onebot: onebotCrash, tempDir: env.tempDir });
      const recovered = svcCrash.listDeliveries().find((d) => d.deliveryId === 'cdl_crash0000000001');
      assert.equal(recovered?.status, 'pending');
      assert.equal(recovered?.errorCode, 'delivery_interrupted');
      const crashRetry = await svcCrash.sendToOwner({ name: 'small.txt', ctx: ownerCtx('10001', { requestMessageId: 'r-crash-1' }) });
      assert.equal(crashRetry.sent, false);
      assert.equal(onebotCrash.uploads.length, 0);

      // 8f. 通道关闭（simulated）与治理拒绝
      const envSim = makeRoleEnv(root, 'cetus-sim', '10001');
      fs.writeFileSync(path.join(envSim.paths.filesDir, 'small.txt'), 'SIM', 'utf8');
      envSim.cfg.snowluma.enabled = false;
      const onebotSim = makeMockOneBot();
      const svcSim = deliv.createCabinetDeliveryService({ paths: envSim.paths, getConfig: envSim.getConfig, onebot: onebotSim, tempDir: envSim.tempDir });
      const simRes = await svcSim.sendToOwner({ name: 'small.txt', ctx: ownerCtx('10001', { requestMessageId: 'r-sim-1' }) });
      assert.equal(simRes.ok, false);
      assert.equal(simRes.simulated, true);
      assert.equal(simRes.sent, false);
      assert.equal(onebotSim.uploads.length, 0);

      const envGov = makeRoleEnv(root, 'cetus-gov', '10001');
      fs.writeFileSync(path.join(envGov.paths.filesDir, 'small.txt'), 'GOV', 'utf8');
      const onebotGov = makeMockOneBot();
      const denyGovernor = {
        async runSend() {
          const e = new Error('stopped');
          e.code = 'governance_stopped';
          throw e;
        },
      };
      const svcGov = deliv.createCabinetDeliveryService({
        paths: envGov.paths,
        getConfig: envGov.getConfig,
        onebot: onebotGov,
        governor: denyGovernor,
        tempDir: envGov.tempDir,
      });
      const govRes = await svcGov.sendToOwner({ name: 'small.txt', ctx: ownerCtx('10001', { requestMessageId: 'r-gov-1' }) });
      assert.equal(govRes.ok, false);
      assert.equal(govRes.sent, false);
      assert.equal(govRes.code, 'governance_stopped');
      assert.equal(onebotGov.uploads.length, 0);
    } finally {
      removeDirSafe(root);
    }
  });

  await runCase('Cabinet9: 主人私聊绑定与后台/群聊/他目标/路径全拦截（createQqTool 集成）', async () => {
    const deliv = await loadDeliveryModule();
    const root = makeTempRoot();
    try {
      const env = makeRoleEnv(root, 'cetus', '10001');
      fs.writeFileSync(path.join(env.paths.filesDir, 'owner-doc.txt'), '主人文档内容', 'utf8');
      fs.writeFileSync(path.join(env.paths.filesDir, '.env'), 'SECRET=1', 'utf8');
      fs.writeFileSync(path.join(env.paths.filesDir, 'index.jsonl'), '{}\n', 'utf8');
      fs.writeFileSync(path.join(env.paths.filesDir, 'config.json'), '{}\n', 'utf8');

      const socialStore = new SocialV2Store(env.paths.stateDir);
      const ownerToken = socialStore.get('private:10001').agentToken;
      const otherToken = socialStore.get('private:20002').agentToken;
      const groupToken = socialStore.get('group:888888').agentToken;

      const onebot = makeMockOneBot(async () => ({ file_id: `fid_${onebot.uploads.length}` }));
      const cabinetDeliveryService = deliv.createCabinetDeliveryService({
        paths: env.paths,
        getConfig: env.getConfig,
        onebot,
        socialStore,
        tempDir: env.tempDir,
      });

      const qqTool = createQqTool({
        paths: env.paths,
        getConfig: env.getConfig,
        socialStore,
        waitQueue: { async wait() { return { ok: true }; } },
        stickers: { list: () => [] },
        slang: { query: () => [] },
        memoryService: null,
        onebot,
        outboxPush: null,
        cabinetDeliveryService,
      });

      // 正例：主人本人私聊明确请求
      const okRes = await qqTool(
        { action: 'send_cabinet_file', name: 'owner-doc.txt', token: ownerToken },
        ownerCtx('10001', { requestMessageId: 'qq-ok-1' }),
      );
      assert.equal(okRes.ok, true);
      assert.equal(okRes.sent, true);
      assert.equal(okRes.status, 'confirmed');
      assert.equal(okRes.receipt?.file_id, 'fid_1');
      assert.equal(onebot.uploads.length, 1);

      // 反例矩阵：任何一条都不得触发 OneBot 上传
      const blockedCases = [
        ['非主人私聊', { action: 'send_cabinet_file', name: 'owner-doc.txt', token: otherToken }, ownerCtx('10001', { isOwner: false, trusted: false, audience: 'public', conversationKey: 'private:20002', peerId: '20002', requestMessageId: 'blk-1' })],
        ['主人跨会话发他人私聊', { action: 'send_cabinet_file', name: 'owner-doc.txt', key: 'private:20002', token: ownerToken }, ownerCtx('10001', { requestMessageId: 'blk-2' })],
        ['主人跨会话发群聊', { action: 'send_cabinet_file', name: 'owner-doc.txt', key: 'group:888888', token: ownerToken }, ownerCtx('10001', { requestMessageId: 'blk-3' })],
        ['群聊会话调用', { action: 'send_cabinet_file', name: 'owner-doc.txt', token: groupToken }, ownerCtx('10001', { isOwner: true, audience: 'group', conversationKey: 'group:888888', peerId: '888888', requestMessageId: 'blk-4' })],
        ['autonomySelf 后台调用', { action: 'send_cabinet_file', name: 'owner-doc.txt' }, ownerCtx('10001', { conversationKey: '', autonomySelf: true, executionSource: 'autonomy', requestMessageId: 'blk-5' })],
        ['workRunId 工作运行调用', { action: 'send_cabinet_file', name: 'owner-doc.txt', token: ownerToken }, ownerCtx('10001', { workRunId: 'run-1', executionSource: 'autonomy', requestMessageId: 'blk-6' })],
        ['scheduled 定时任务调用', { action: 'send_cabinet_file', name: 'owner-doc.txt', token: ownerToken }, ownerCtx('10001', { executionSource: 'scheduled', requestMessageId: 'blk-7' })],
        ['inboxTriage 收件箱整理调用', { action: 'send_cabinet_file', name: 'owner-doc.txt', token: ownerToken }, ownerCtx('10001', { inboxTriage: true, requestMessageId: 'blk-8' })],
        ['缺失 requestMessageId', { action: 'send_cabinet_file', name: 'owner-doc.txt', token: ownerToken }, ownerCtx('10001', { requestMessageId: '' })],
        ['传 filePath 路径', { action: 'send_cabinet_file', name: 'owner-doc.txt', filePath: path.join(env.paths.filesDir, 'owner-doc.txt'), token: ownerToken }, ownerCtx('10001', { requestMessageId: 'blk-10' })],
        ['传 path 路径', { action: 'send_cabinet_file', name: 'owner-doc.txt', path: 'owner-doc.txt', token: ownerToken }, ownerCtx('10001', { requestMessageId: 'blk-11' })],
        ['传 url 参数', { action: 'send_cabinet_file', name: 'owner-doc.txt', url: 'https://example.com/a.txt', token: ownerToken }, ownerCtx('10001', { requestMessageId: 'blk-12' })],
        ['传 base64 参数', { action: 'send_cabinet_file', name: 'owner-doc.txt', base64: 'YWJj', token: ownerToken }, ownerCtx('10001', { requestMessageId: 'blk-13' })],
        ['传 artifactId 参数', { action: 'send_cabinet_file', name: 'owner-doc.txt', artifactId: 'art_0123456789abcdef', token: ownerToken }, ownerCtx('10001', { requestMessageId: 'blk-14' })],
        ['传 target 参数', { action: 'send_cabinet_file', name: 'owner-doc.txt', target: 'private:20002', token: ownerToken }, ownerCtx('10001', { requestMessageId: 'blk-15' })],
        ['传 groupId 参数', { action: 'send_cabinet_file', name: 'owner-doc.txt', groupId: '888888', token: ownerToken }, ownerCtx('10001', { requestMessageId: 'blk-16' })],
        ['name 含目录穿越', { action: 'send_cabinet_file', name: '../owner-doc.txt', token: ownerToken }, ownerCtx('10001', { requestMessageId: 'blk-17' })],
        ['name 指向隐藏文件', { action: 'send_cabinet_file', name: '.env', token: ownerToken }, ownerCtx('10001', { requestMessageId: 'blk-18' })],
        ['name 指向索引文件', { action: 'send_cabinet_file', name: 'index.jsonl', token: ownerToken }, ownerCtx('10001', { requestMessageId: 'blk-19' })],
        ['name 指向敏感配置', { action: 'send_cabinet_file', name: 'config.json', token: ownerToken }, ownerCtx('10001', { requestMessageId: 'blk-20' })],
      ];

      for (const [label, args, ctx] of blockedCases) {
        const before = onebot.uploads.length;
        await assertRejectedOutcome(() => qqTool(args, ctx), label);
        assert.equal(onebot.uploads.length, before, `${label} 绝不得调用 onebot.uploadPrivateFile`);
      }
    } finally {
      removeDirSafe(root);
    }
  });

  await runCase('Cabinet10: 默认容量上限常量为 128MiB / 512MiB', async () => {
    const cab = await loadCabinetModule();
    const deliv = await loadDeliveryModule();
    assert.equal(cab.CABINET_MAX_BYTES, EXPECTED_CABINET_MAX, '文件柜上限应保持 512 MiB');
    assert.equal(deliv.CABINET_DIRECT_SEND_LIMIT, EXPECTED_DIRECT_LIMIT, 'QQ 文件直发及压缩后上限应为 128 MiB');
  });

  return localResults;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]).toLowerCase() === path.resolve(fileURLToPath(import.meta.url)).toLowerCase();
if (isMain) {
  const results = await runFileCabinetDeliveryTests();
  const passed = results.filter((r) => r.ok).length;
  console.log(`\nSummary: ${passed}/${results.length} passed`);
  if (passed !== results.length) {
    process.exitCode = 1;
  }
}
