import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import * as desktopEntry from './desktop-console-entry.mjs';

const {
  ROLES, ICON_PATH, JOURNAL_KIND, REPO_ROOT,
  sha256, buildUrlBytes, parseUrlShortcutBytes, resolveKnownFolderDesktop, samePathKey, readLnkMetadata,
} = desktopEntry;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(__dirname, 'desktop-console-entry.mjs');
const NODE = process.execPath;
const WINDIR = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
const PS_EXE = path.join(WINDIR, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const WSCRIPT = path.join(WINDIR, 'System32', 'wscript.exe');
const NOTEPAD = path.join(WINDIR, 'System32', 'notepad.exe');
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'stellar-console-entry-test-'));

const tests = [];
function test(name, fnOrOptions, maybeFn) {
  const options = typeof fnOrOptions === 'function' ? (maybeFn || {}) : fnOrOptions;
  const fn = typeof fnOrOptions === 'function' ? fnOrOptions : maybeFn;
  tests.push({ name, fn, needsCom: Boolean(options && options.needsCom) });
}

function psRun(script, extraEnv = {}) {
  const r = spawnSync(PS_EXE, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], {
    env: { ...process.env, ...extraEnv }, encoding: 'utf8', windowsHide: true, timeout: 30000, maxBuffer: 4 * 1024 * 1024,
  });
  if (r.error) throw new Error('PowerShell spawn failed: ' + r.error.message);
  return r;
}

function makeSandbox(label) {
  // WScript.Shell's legacy shortcut Save API rejects long paths even on systems
  // with long-path support. Keep spaces/Unicode, but do not duplicate the long
  // descriptive case label in nested directories (especially deep CI checkouts).
  const base = fs.mkdtempSync(path.join(TMP_ROOT, 'case 桌 面-'));
  const desktop = path.join(base, '模拟桌面 Desktop');
  const archiveRoot = path.join(base, '备份 archive');
  fs.mkdirSync(desktop, { recursive: true });
  return { base, desktop, archiveRoot };
}

function fileStat(p) {
  const st = fs.statSync(p);
  return { name: path.basename(p), isFile: st.isFile(), bytes: st.isFile() ? st.size : null, sha256: st.isFile() ? sha256(fs.readFileSync(p)) : null };
}

function snapshot(dir) {
  return fs.readdirSync(dir).sort().map((name) => fileStat(path.join(dir, name)));
}

function names(dir) { return fs.readdirSync(dir).sort(); }

function urlBytes(url, extraLines = []) {
  const lines = ['\uFEFF[InternetShortcut]', 'URL=' + url, ...extraLines];
  return Buffer.from(lines.join('\r\n') + '\r\n', 'utf8');
}

function writeFile(dir, name, data) { fs.writeFileSync(path.join(dir, name), data); }

function parseCli(r) {
  let report;
  try { report = JSON.parse(String(r.stdout || '').trim()); }
  catch (err) { throw new Error('CLI output was not JSON (status ' + String(r.status) + '): ' + String(r.stdout || '').slice(0, 600) + ' STDERR: ' + String(r.stderr || '').slice(0, 600)); }
  return { status: r.status, signal: r.signal, stdout: String(r.stdout || ''), stderr: String(r.stderr || ''), report };
}

function cli(scene, command, extraArgs = []) {
  const args = [SCRIPT, command, '--desktop', scene.desktop, '--archive-root', scene.archiveRoot, '--json', ...extraArgs];
  const r = spawnSync(NODE, args, { encoding: 'utf8', windowsHide: true, timeout: 45000, maxBuffer: 8 * 1024 * 1024, env: process.env });
  if (r.error) throw new Error('Installer spawn failed: ' + r.error.message);
  return parseCli(r);
}

function expectExit(result, code) {
  assert.equal(result.status, code, 'expected exit ' + code + ', got ' + String(result.status) + '; output=' + result.stdout.slice(0, 1800) + '; stderr=' + result.stderr.slice(0, 500));
  assert.equal(result.report.ok, code === 0, 'report.ok should match expected success for exit ' + code + ': ' + JSON.stringify(result.report).slice(0, 1000));
  return result.report;
}

function role(report, id) { return report.roles.find((r) => r.id === id); }

function archivePath(scene, rel) { return path.join(scene.archiveRoot, ...String(rel).split('/')); }

function createLnk(lnkPath, fields) {
  const script = [
    "$ErrorActionPreference='Stop'",
    "$ProgressPreference='SilentlyContinue'",
    "Remove-Item -LiteralPath $env:STELLAR_TEST_LNK -Force -ErrorAction SilentlyContinue",
    "$sh=New-Object -ComObject WScript.Shell",
    "$sc=$sh.CreateShortcut($env:STELLAR_TEST_LNK)",
    "$sc.TargetPath=$env:STELLAR_TEST_TARGET",
    "if($env:STELLAR_TEST_ARGS){$sc.Arguments=$env:STELLAR_TEST_ARGS}",
    "if($env:STELLAR_TEST_CWD){$sc.WorkingDirectory=$env:STELLAR_TEST_CWD}",
    "if($env:STELLAR_TEST_ICON){$sc.IconLocation=$env:STELLAR_TEST_ICON}",
    "if($env:STELLAR_TEST_DESC){$sc.Description=$env:STELLAR_TEST_DESC}",
    "$sc.Save()",
    "[Console]::Out.Write('ok')",
  ].join('\n');
  const r = psRun(script, {
    STELLAR_TEST_LNK: lnkPath,
    STELLAR_TEST_TARGET: fields.targetPath,
    STELLAR_TEST_ARGS: fields.arguments || '',
    STELLAR_TEST_CWD: fields.workingDirectory || '',
    STELLAR_TEST_ICON: fields.iconLocation || '',
    STELLAR_TEST_DESC: fields.description || '',
  });
  return r.status === 0 && fs.existsSync(lnkPath);
}

const COM_PROBE = path.join(TMP_ROOT, 'com-probe.lnk');
let comSkipReason = null;
try {
  if (!fs.existsSync(PS_EXE)) throw new Error('Windows PowerShell not found at ' + PS_EXE);
  const created = createLnk(COM_PROBE, { targetPath: NOTEPAD, arguments: 'probe', workingDirectory: TMP_ROOT, description: 'temporary metadata probe' });
  if (!created) throw new Error('CreateShortcut did not produce a file');
  const meta = readLnkMetadata(COM_PROBE);
  if (path.basename(meta.targetPath).toLowerCase() !== 'notepad.exe' || meta.arguments !== 'probe') throw new Error('metadata round-trip mismatch');
} catch (err) {
  comSkipReason = 'WScript.Shell COM unavailable: ' + String(err && err.message ? err.message : err);
}

// Query the Known Folder address only to check resolver consistency and the
// fail-closed simulation override. Never enumerate or hash real Desktop files.
// Reserved-name guard bytes live in a disjoint synthetic directory.
const REAL_DESKTOP = resolveKnownFolderDesktop();
const guardScene = makeSandbox('reserved-name sentinel');
for (const roleDef of ROLES) {
  writeFile(guardScene.desktop, roleDef.displayName + '.url', urlBytes('https://example.invalid/guard'));
  writeFile(guardScene.desktop, roleDef.displayName + '.txt', 'synthetic unrelated sentinel');
}
function syntheticReservedState() { return snapshot(guardScene.desktop); }
const guardBefore = syntheticReservedState();

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test('Known Folder resolver matches an independent Desktop Known Folder query', () => {
  assert.ok(path.isAbsolute(REAL_DESKTOP));
  assert.ok(fs.statSync(guardScene.desktop).isDirectory());
  const script = [
    "$ErrorActionPreference='Stop'",
    "$ProgressPreference='SilentlyContinue'",
    "[Console]::Out.Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([Environment]::GetFolderPath('Desktop'))))",
  ].join('; ');
  const r = psRun(script);
  assert.equal(r.status, 0);
  const expected = Buffer.from(String(r.stdout || '').trim(), 'base64').toString('utf8');
  assert.equal(samePathKey(REAL_DESKTOP), samePathKey(expected));
  assert.equal(samePathKey(REAL_DESKTOP + '\\'), samePathKey(expected));
  assert.equal(samePathKey(REAL_DESKTOP.toUpperCase()), samePathKey(expected));
});

test('fresh preview is read-only; apply installs exactly two fixed-loopback URLs; verify and repeat are idempotent', () => {
  const s = makeSandbox('fresh');
  writeFile(s.desktop, '普通 文档.txt', 'unrelated personal note');
  const baseline = snapshot(s.desktop);
  const expectedNames = ['Cetus 控制台.url', 'Vela 控制台.url', '普通 文档.txt'].sort();

  const pv = expectExit(cli(s, 'preview'), 0);
  assert.equal(pv.command, 'preview');
  assert.equal(pv.desktopSource, 'simulated-override');
  assert.equal(samePathKey(pv.desktopPath), samePathKey(s.desktop));
  assert.equal(pv.summary.toInstall, 2);
  assert.equal(pv.summary.conflicts, 0);
  assert.equal(pv.summary.changes, true);
  assert.deepEqual(pv.roles.map((r) => r.id), ['cetus', 'vela']);
  for (const r of pv.roles) {
    assert.equal(r.state, 'would-install');
    assert.equal(r.installed, false);
    assert.equal(r.iconFile, ICON_PATH);
    assert.equal(r.iconFileExists, true);
    assert.equal(r.actions.length, 1);
    assert.equal(r.actions[0].type, 'write');
    assert.equal(r.actions[0].name, r.targetName);
    assert.equal(r.actions[0].sha256, sha256(buildUrlBytes(r.id)));
  }
  assert.equal(fs.existsSync(s.archiveRoot), false, 'preview must not create archive root');
  assert.deepEqual(snapshot(s.desktop), baseline, 'preview must not touch desktop');

  const nv = expectExit(cli(s, 'verify'), 2);
  assert.deepEqual(nv.problems.map((p) => p.code), ['ROLE_NOT_INSTALLED', 'ROLE_NOT_INSTALLED']);
  assert.equal(nv.journal.exists, false);

  const ap = expectExit(cli(s, 'apply'), 0);
  assert.equal(ap.command, 'apply');
  assert.equal(ap.applied.changed, true);
  assert.equal(ap.applied.written.length, 2);
  assert.equal(ap.applied.archived.length, 0);
  assert.equal(role(ap, 'cetus').state, 'installed');
  assert.equal(role(ap, 'vela').state, 'installed');
  assert.deepEqual(names(s.desktop), expectedNames);
  assert.equal(fs.existsSync(path.join(s.desktop, 'Cetus 控制台.lnk')), false);
  assert.equal(fs.existsSync(path.join(s.desktop, 'Vela 控制台.lnk')), false);

  for (const roleDef of ROLES) {
    const urlPath = path.join(s.desktop, roleDef.displayName + '.url');
    const bytes = fs.readFileSync(urlPath);
    assert.deepEqual(bytes, buildUrlBytes(roleDef));
    const parsed = parseUrlShortcutBytes(bytes);
    assert.equal(parsed.url, roleDef.url);
    assert.equal(parsed.iconFile, ICON_PATH);
    assert.equal(parsed.iconIndex, '0');
    assert.ok(fs.statSync(ICON_PATH).isFile());
    assert.ok(bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf, 'UTF-8 BOM expected for Explorer URL recognition');
    const text = bytes.toString('utf8');
    for (const forbidden of ['token', 'password', 'cookie', 'ssh', 'wscript', 'open-cloud-console', 'start-tunnel', 'remoteurl']) {
      assert.equal(text.toLowerCase().includes(forbidden), false, 'canonical shortcut must not contain ' + forbidden);
    }
    for (const forbidden of ['?', '#', '@']) assert.equal(parsed.url.includes(forbidden), false);
    assert.equal(new URL(parsed.url).origin, new URL(roleDef.url).origin);
    assert.equal(new URL(parsed.url).pathname, '/');
    assert.equal(new URL(parsed.url).search, '');
    assert.equal(new URL(parsed.url).hash, '');
  }
  assert.equal(parseUrlShortcutBytes(fs.readFileSync(path.join(s.desktop, 'Cetus 控制台.url'))).url, 'http://127.0.0.1:3400/');
  assert.equal(parseUrlShortcutBytes(fs.readFileSync(path.join(s.desktop, 'Vela 控制台.url'))).url, 'http://127.0.0.1:3410/');

  const journalPath = path.join(s.archiveRoot, 'journal.json');
  assert.equal(fs.existsSync(journalPath), true);
  const journal = JSON.parse(fs.readFileSync(journalPath, 'utf8'));
  assert.equal(journal.kind, JOURNAL_KIND);
  assert.equal(journal.schema, 1);
  assert.equal(samePathKey(journal.desktopPath), samePathKey(s.desktop));
  assert.equal(journal.originals.length, 0);
  assert.equal(journal.installed.length, 2);
  assert.deepEqual(journal.installed.map((i) => i.name).sort(), ['Cetus 控制台.url', 'Vela 控制台.url'].sort());

  const vf = expectExit(cli(s, 'verify'), 0);
  assert.equal(vf.command, 'verify');
  assert.equal(vf.roles.length, 2);
  for (const r of vf.roles) { assert.equal(r.ok, true); assert.equal(r.installed, true); assert.equal(r.state, 'unchanged'); }
  assert.equal(vf.journal.exists, true);
  assert.equal(vf.journal.intact, true);
  assert.equal(vf.journal.originals, 0);
  assert.equal(vf.journal.installed, 2);
  assert.deepEqual(vf.problems, []);
  assert.deepEqual(vf.legacyRemaining, []);
  assert.equal(vf.summary.installedRoles, 2);

  const installedSnapshot = snapshot(s.desktop);
  const journalBytes = fs.readFileSync(journalPath);
  const mtime = (p) => fs.statSync(p, { bigint: true }).mtimeNs;
  const urlMtimes = ROLES.map((r) => mtime(path.join(s.desktop, r.displayName + '.url')));
  const journalMtime = mtime(journalPath);

  const ap2 = expectExit(cli(s, 'apply'), 0);
  assert.equal(ap2.applied.changed, false);
  assert.equal(ap2.applied.reason, 'already-up-to-date');
  assert.deepEqual(ap2.applied.written, []);
  assert.deepEqual(ap2.applied.archived, []);
  assert.equal(role(ap2, 'cetus').state, 'unchanged');
  assert.equal(role(ap2, 'vela').state, 'unchanged');
  assert.equal(ap2.summary.changes, false);
  assert.deepEqual(snapshot(s.desktop), installedSnapshot, 'repeat apply must not change any desktop byte');
  assert.deepEqual(fs.readFileSync(journalPath), journalBytes, 'repeat apply must not rewrite journal');
  assert.equal(mtime(journalPath), journalMtime);
  ROLES.forEach((r, i) => assert.equal(mtime(path.join(s.desktop, r.displayName + '.url')), urlMtimes[i]));
  expectExit(cli(s, 'verify'), 0);
});

test('legacy project-tunnel .url entries are archived/replaced, journaled, restored byte-exact; queries are redacted', () => {
  const s = makeSandbox('legacy urls');
  const queryMarker = 'OLD_QUERY_MARKER_9C1';
  const oldCetus = urlBytes('http://127.0.0.1:3401/?legacyProbe=' + queryMarker, ['IconFile=C:\\old\\icon.ico', 'IconIndex=0']);
  const oldVela = urlBytes('http://127.0.0.1:3411/');
  const oldBookmark = urlBytes('http://localhost:3401/old');
  const currentBookmark = urlBytes('http://127.0.0.1:3400/');
  const external = urlBytes('https://example.invalid/personal?keep=1');
  writeFile(s.desktop, 'Cetus 控制台.url', oldCetus);
  writeFile(s.desktop, 'Vela 控制台.url', oldVela);
  writeFile(s.desktop, '旧隧道书签.url', oldBookmark);
  writeFile(s.desktop, '我的 3400 书签.url', currentBookmark);
  writeFile(s.desktop, '外部 书签.url', external);
  writeFile(s.desktop, '普通 文件.txt', 'keep me');
  const baseline = snapshot(s.desktop);

  const pvResult = cli(s, 'preview');
  const pv = expectExit(pvResult, 0);
  assert.equal(pvResult.stdout.includes(queryMarker), false, 'preview output must not echo query values from legacy shortcuts');
  assert.equal(pv.summary.toInstall, 0);
  assert.equal(pv.summary.toReplace, 2);
  assert.equal(pv.summary.legacyCleanup, 1);
  assert.equal(pv.summary.conflicts, 0);
  assert.equal(pv.summary.changes, true);
  for (const [id, port] of [['cetus', '3401'], ['vela', '3411']]) {
    const r = role(pv, id);
    assert.equal(r.state, 'would-replace');
    const obs = r.observed.find((o) => o.name === r.targetName);
    assert.equal(obs.reason, 'project-loopback-url:' + port);
    assert.equal(obs.displayUrl, 'http://127.0.0.1:' + port + '/');
    assert.deepEqual(r.actions.map((a) => a.type), ['archive', 'write']);
  }
  assert.deepEqual(pv.legacyCleanup.map((x) => x.name), ['旧隧道书签.url']);
  assert.equal(pv.legacyCleanup[0].reason, 'retired-project-tunnel-url:3401');
  assert.equal(fs.existsSync(s.archiveRoot), false);
  assert.deepEqual(snapshot(s.desktop), baseline);

  const apResult = cli(s, 'apply');
  const ap = expectExit(apResult, 0);
  assert.equal(apResult.stdout.includes(queryMarker), false, 'apply output must not echo query values from archived shortcuts');
  assert.equal(ap.applied.changed, true);
  assert.equal(ap.applied.archived.length, 3);
  assert.equal(ap.applied.written.length, 2);
  assert.equal(role(ap, 'cetus').state, 'replaced');
  assert.equal(role(ap, 'vela').state, 'replaced');
  assert.deepEqual(ap.applied.archived.map((a) => a.name).sort(), ['Cetus 控制台.url', 'Vela 控制台.url', '旧隧道书签.url'].sort());
  for (const rec of ap.applied.archived) {
    assert.equal(rec.disposition, 'original');
    const archivedFile = archivePath(s, rec.archiveRel);
    assert.equal(fs.existsSync(archivedFile), true, 'archived original must exist at ' + rec.archiveRel);
    assert.equal(fs.statSync(archivedFile).size, rec.bytes);
    assert.equal(sha256(fs.readFileSync(archivedFile)), rec.sha256);
    assert.ok(rec.archiveRel.startsWith('archive/'));
  }
  for (const extra of ap.legacyCleanup) { assert.equal(extra.archived, true); assert.equal(sha256(fs.readFileSync(archivePath(s, extra.archiveRel))), sha256(oldBookmark)); }
  assert.deepEqual(names(s.desktop), ['Cetus 控制台.url', 'Vela 控制台.url', '我的 3400 书签.url', '普通 文件.txt', '外部 书签.url'].sort());
  assert.deepEqual(fs.readFileSync(path.join(s.desktop, 'Cetus 控制台.url')), buildUrlBytes('cetus'));
  assert.deepEqual(fs.readFileSync(path.join(s.desktop, 'Vela 控制台.url')), buildUrlBytes('vela'));
  assert.deepEqual(fs.readFileSync(path.join(s.desktop, '我的 3400 书签.url')), currentBookmark);
  assert.deepEqual(fs.readFileSync(path.join(s.desktop, '外部 书签.url')), external);
  assert.deepEqual(fs.readFileSync(path.join(s.desktop, '普通 文件.txt')), Buffer.from('keep me'));

  const journalPath = path.join(s.archiveRoot, 'journal.json');
  let journal = JSON.parse(fs.readFileSync(journalPath, 'utf8'));
  assert.equal(journal.originals.length, 3);
  assert.equal(journal.installed.length, 2);
  assert.equal(journal.laterArchived.length, 0);
  const origCetus = journal.originals.find((o) => o.name === 'Cetus 控制台.url');
  const origVela = journal.originals.find((o) => o.name === 'Vela 控制台.url');
  assert.equal(sha256(oldCetus), origCetus.sha256);
  assert.equal(origCetus.bytes, oldCetus.length);
  assert.equal(sha256(oldVela), origVela.sha256);

  const vf = expectExit(cli(s, 'verify'), 0);
  assert.equal(vf.journal.intact, true);
  assert.equal(vf.journal.originals, 3);
  assert.equal(vf.journal.installed, 2);
  assert.equal(vf.legacyRemaining.length, 0);

  const ap2 = expectExit(cli(s, 'apply'), 0);
  assert.equal(ap2.applied.changed, false);
  assert.equal(ap2.applied.reason, 'already-up-to-date');
  assert.equal(ap2.summary.legacyCleanup, 0);

  const rs = expectExit(cli(s, 'restore'), 0);
  assert.equal(rs.changed, true);
  assert.equal(rs.result, 'restored');
  assert.equal(rs.actions.filter((a) => a.type === 'removed-installed').length, 2);
  const restored = rs.actions.filter((a) => a.type === 'restored-original');
  assert.equal(restored.length, 3);
  assert.deepEqual(restored.map((a) => a.name).sort(), ['Cetus 控制台.url', 'Vela 控制台.url', '旧隧道书签.url'].sort());
  assert.deepEqual(snapshot(s.desktop), baseline, 'restore must return every original byte, including old shortcut bodies');

  const rs2 = expectExit(cli(s, 'restore'), 0);
  assert.equal(rs2.changed, false);
  assert.equal(rs2.result, 'already-restored');
  assert.ok(rs2.actions.every((a) => a.type === 'already-restored'));
  assert.deepEqual(snapshot(s.desktop), baseline);

  const vfAfter = expectExit(cli(s, 'verify'), 2);
  assert.equal(vfAfter.roles.every((r) => r.installed === false), true);
  assert.equal(vfAfter.problems.filter((p) => p.code === 'ROLE_NOT_INSTALLED').length, 2);
  assert.ok(vfAfter.problems.some((p) => p.code === 'LEGACY_SHORTCUTS_REMAIN'));
  assert.equal(vfAfter.journal.intact, true);
  assert.equal(vfAfter.journal.originals, 3);
});

test('apply -> restore -> apply -> restore cycle is repeatable and keeps first-seen originals intact', () => {
  const s = makeSandbox('repeat cycle');
  const oldCetus = urlBytes('http://127.0.0.1:3401/original');
  const oldVela = urlBytes('http://127.0.0.1:3411/original');
  writeFile(s.desktop, 'Cetus 控制台.url', oldCetus);
  writeFile(s.desktop, 'Vela 控制台.url', oldVela);
  const baseline = snapshot(s.desktop);
  const a1 = expectExit(cli(s, 'apply'), 0);
  assert.equal(a1.applied.changed, true);
  assert.deepEqual(a1.applied.archived.map((a) => a.disposition), ['original', 'original']);
  const journalPath = path.join(s.archiveRoot, 'journal.json');
  const j1 = JSON.parse(fs.readFileSync(journalPath, 'utf8'));
  const firstRel = j1.originals.find((o) => o.name === 'Cetus 控制台.url').archiveRel;
  assert.equal(j1.originals.length, 2);
  assert.equal(j1.laterArchived.length, 0);
  const r1 = expectExit(cli(s, 'restore'), 0);
  assert.equal(r1.result, 'restored');
  assert.deepEqual(snapshot(s.desktop), baseline);

  const a2 = expectExit(cli(s, 'apply'), 0);
  assert.equal(a2.applied.changed, true);
  assert.equal(role(a2, 'cetus').state, 'replaced');
  assert.equal(role(a2, 'vela').state, 'replaced');
  assert.deepEqual(a2.applied.archived.map((a) => a.disposition), ['later-archived', 'later-archived']);
  assert.equal(a2.applied.archived.some((a) => a.archiveRel === firstRel), false, 'second apply archives into a new transaction');
  const j2 = JSON.parse(fs.readFileSync(journalPath, 'utf8'));
  assert.equal(j2.originals.length, 2, 'originals remain the first-seen old shortcuts');
  assert.equal(j2.laterArchived.length, 2, 'second cycle archives are retained without overwriting first-seen originals');
  assert.equal(j2.installed.length, 2);
  assert.equal(j2.originals.find((o) => o.name === 'Cetus 控制台.url').archiveRel, firstRel);
  assert.deepEqual(fs.readFileSync(archivePath(s, firstRel)), oldCetus);
  assert.deepEqual(fs.readFileSync(path.join(s.desktop, 'Cetus 控制台.url')), buildUrlBytes('cetus'));
  const vf = expectExit(cli(s, 'verify'), 0);
  assert.equal(vf.journal.intact, true);
  assert.equal(vf.journal.originals, 2);
  assert.equal(vf.journal.laterArchived, 2);
  assert.equal(vf.journal.installed, 2);

  const r2 = expectExit(cli(s, 'restore'), 0);
  assert.equal(r2.result, 'restored');
  assert.deepEqual(snapshot(s.desktop), baseline, 'second restore still restores first-seen original bytes');
  const r3 = expectExit(cli(s, 'restore'), 0);
  assert.equal(r3.changed, false);
  assert.equal(r3.result, 'already-restored');
  assert.deepEqual(snapshot(s.desktop), baseline);
});

test('unrelated same-name non-shortcut is preserved while the other role installs; conflicts repeat as a no-op', () => {
  const s = makeSandbox('unrelated text');
  const notePath = path.join(s.desktop, 'Cetus 控制台.txt');
  fs.writeFileSync(notePath, Buffer.from('personal notes — 同名但不是快捷方式', 'utf8'));
  const baseline = snapshot(s.desktop);

  const pv = expectExit(cli(s, 'preview'), 2);
  assert.equal(pv.summary.conflicts, 1);
  assert.equal(pv.summary.toInstall, 1);
  assert.equal(pv.summary.changes, true);
  const c = role(pv, 'cetus');
  assert.equal(c.state, 'conflict');
  assert.deepEqual(c.actions, []);
  assert.equal(c.conflicts.length, 1);
  assert.equal(c.conflicts[0].name, 'Cetus 控制台.txt');
  assert.equal(c.conflicts[0].reason, 'not-a-shortcut');
  assert.equal(role(pv, 'vela').state, 'would-install');
  assert.equal(fs.existsSync(s.archiveRoot), false);
  assert.deepEqual(snapshot(s.desktop), baseline);

  const ap = expectExit(cli(s, 'apply'), 2);
  assert.equal(ap.ok, false);
  assert.equal(ap.applied.changed, true);
  assert.equal(role(ap, 'cetus').state, 'conflict');
  assert.equal(role(ap, 'vela').state, 'installed');
  assert.deepEqual(ap.applied.written.map((w) => w.name), ['Vela 控制台.url']);
  assert.deepEqual(ap.applied.archived, []);
  assert.deepEqual(names(s.desktop), ['Cetus 控制台.txt', 'Vela 控制台.url'].sort());
  assert.equal(fs.readFileSync(notePath, 'utf8'), 'personal notes — 同名但不是快捷方式');
  assert.equal(sha256(fs.readFileSync(notePath)), baseline.find((x) => x.name === 'Cetus 控制台.txt').sha256);
  assert.equal(fs.existsSync(path.join(s.desktop, 'Cetus 控制台.url')), false);
  const afterFirst = snapshot(s.desktop);
  const journalPath = path.join(s.archiveRoot, 'journal.json');
  const journalAfterFirst = fs.readFileSync(journalPath);
  const journal = JSON.parse(journalAfterFirst.toString('utf8'));
  assert.equal(journal.originals.length, 0);
  assert.deepEqual(journal.installed.map((i) => i.name), ['Vela 控制台.url']);

  const ap2 = expectExit(cli(s, 'apply'), 2);
  assert.equal(ap2.applied.changed, false);
  assert.equal(ap2.applied.reason, 'conflicts-only');
  assert.equal(ap2.applied.written.length, 0);
  assert.equal(role(ap2, 'cetus').state, 'conflict');
  assert.equal(role(ap2, 'vela').state, 'unchanged');
  assert.deepEqual(snapshot(s.desktop), afterFirst);
  assert.deepEqual(fs.readFileSync(journalPath), journalAfterFirst);

  const vf = expectExit(cli(s, 'verify'), 2);
  assert.deepEqual(vf.problems.map((p) => p.code), ['ROLE_CONFLICT']);
  assert.equal(vf.problems[0].role, 'cetus');
  assert.equal(role(vf, 'cetus').ok, false);
  assert.equal(role(vf, 'vela').ok, true);
  assert.equal(vf.journal.intact, true);

  const rs = expectExit(cli(s, 'restore'), 0);
  assert.equal(rs.result, 'restored');
  assert.deepEqual(rs.actions.map((a) => a.type + ':' + a.name), ['removed-installed:Vela 控制台.url']);
  assert.deepEqual(names(s.desktop), ['Cetus 控制台.txt']);
  assert.deepEqual(snapshot(s.desktop), baseline, 'unrelated same-name file must survive install and restore unchanged');
  const rs2 = expectExit(cli(s, 'restore'), 0);
  assert.equal(rs2.changed, false);
  assert.equal(rs2.result, 'already-restored');
  assert.deepEqual(snapshot(s.desktop), baseline);
});

test('unrelated same-name .url shortcuts (external or non-project port) are never adopted or overwritten', () => {
  const s = makeSandbox('unrelated urls');
  const extC = urlBytes('https://example.invalid/my-notes?keep=1', ['IconFile=C:\\my\\icon.ico']);
  const extV = urlBytes('http://127.0.0.1:9999/other-local-service');
  writeFile(s.desktop, 'Cetus 控制台.url', extC);
  writeFile(s.desktop, 'Vela 控制台.url', extV);
  writeFile(s.desktop, 'notes.txt', 'hello');
  const baseline = snapshot(s.desktop);

  const pv = expectExit(cli(s, 'preview'), 2);
  assert.equal(pv.summary.conflicts, 2);
  assert.equal(pv.summary.toInstall, 0);
  assert.equal(pv.summary.toReplace, 0);
  assert.equal(pv.summary.changes, false);
  for (const id of ['cetus', 'vela']) {
    const r = role(pv, id);
    assert.equal(r.state, 'conflict');
    assert.equal(r.installed, false);
    assert.equal(r.observed[0].owned, false);
    assert.equal(r.observed[0].reason, 'url-points-elsewhere');
    assert.deepEqual(r.actions, []);
  }
  assert.equal(role(pv, 'cetus').observed[0].displayUrl, 'https://example.invalid/');
  assert.equal(role(pv, 'cetus').observed[0].displayUrl.includes('keep'), false);

  const ap = expectExit(cli(s, 'apply'), 2);
  assert.equal(ap.applied.changed, false);
  assert.equal(ap.applied.reason, 'conflicts-only');
  assert.deepEqual(ap.applied.archived, []);
  assert.deepEqual(ap.applied.written, []);
  assert.equal(fs.existsSync(s.archiveRoot), false, 'conflict-only apply must not create archive state');
  assert.deepEqual(snapshot(s.desktop), baseline);
  assert.deepEqual(fs.readFileSync(path.join(s.desktop, 'Cetus 控制台.url')), extC);
  assert.deepEqual(fs.readFileSync(path.join(s.desktop, 'Vela 控制台.url')), extV);

  const vf = expectExit(cli(s, 'verify'), 2);
  assert.deepEqual(vf.problems.map((p) => p.code), ['ROLE_CONFLICT', 'ROLE_CONFLICT']);
  assert.deepEqual(vf.problems.map((p) => p.role), ['cetus', 'vela']);
  const rs = expectExit(cli(s, 'restore'), 0);
  assert.equal(rs.result, 'nothing-to-restore');
  assert.equal(rs.changed, false);
  assert.deepEqual(snapshot(s.desktop), baseline);
});

test('real legacy project .lnk is archived/replaced; other legacy project links cleaned; non-legacy project link untouched; restore is byte-exact', { needsCom: true }, () => {
  const s = makeSandbox('legacy lnk');
  const oldCetusLnk = path.join(s.desktop, 'Cetus 控制台.lnk');
  assert.equal(createLnk(oldCetusLnk, {
    targetPath: WSCRIPT,
    arguments: '"' + path.join(REPO_ROOT, 'scripts', 'open-cloud-console.vbs') + '"',
    workingDirectory: REPO_ROOT,
    iconLocation: ICON_PATH + ',0',
    description: '旧 Cetus 云端控制台（旧隧道）',
  }), true);
  const oldTunnelLnk = path.join(s.desktop, '旧 Cetus 隧道.lnk');
  assert.equal(createLnk(oldTunnelLnk, {
    targetPath: WSCRIPT,
    arguments: '"' + path.join(REPO_ROOT, 'scripts', 'start-tunnel.vbs') + '"',
    workingDirectory: REPO_ROOT,
    description: '旧隧道临时快捷方式',
  }), true);
  const statusLnk = path.join(s.desktop, 'Stellar 状态.lnk');
  assert.equal(createLnk(statusLnk, {
    targetPath: NODE,
    arguments: '"' + path.join(REPO_ROOT, 'scripts', 'service-ctl.mjs') + '" status --instance cetus',
    workingDirectory: REPO_ROOT,
    iconLocation: ICON_PATH + ',0',
    description: 'current read-only status helper (not a legacy console entry)',
  }), true);
  writeFile(s.desktop, '个人 文档.txt', 'hello—世界');
  const baseline = snapshot(s.desktop);
  const oldCetusBytes = fs.readFileSync(oldCetusLnk);
  const oldTunnelBytes = fs.readFileSync(oldTunnelLnk);
  const statusBefore = fs.readFileSync(statusLnk);
  assert.ok(oldCetusBytes.length > 100 && oldTunnelBytes.length > 100);

  const pv = expectExit(cli(s, 'preview'), 0);
  assert.equal(pv.summary.toReplace, 1);
  assert.equal(pv.summary.toInstall, 1);
  assert.equal(pv.summary.legacyCleanup, 1);
  const c = role(pv, 'cetus');
  assert.equal(c.state, 'would-replace');
  assert.equal(c.observed[0].name, 'Cetus 控制台.lnk');
  assert.equal(c.observed[0].owned, true);
  assert.equal(c.observed[0].reason, 'lnk-targets-project-path');
  assert.equal(c.observed[0].shortcut.targetPath.toLowerCase(), WSCRIPT.toLowerCase());
  assert.ok(c.observed[0].shortcut.arguments.toLowerCase().includes('open-cloud-console.vbs'));
  assert.equal(role(pv, 'vela').state, 'would-install');
  assert.deepEqual(pv.legacyCleanup.map((x) => x.name), ['旧 Cetus 隧道.lnk']);
  assert.equal(pv.legacyCleanup[0].reason, 'deprecated-project-console-launcher');
  assert.equal(pv.legacyCleanup[0].archived, undefined);
  assert.equal(fs.existsSync(s.archiveRoot), false);
  assert.deepEqual(snapshot(s.desktop), baseline);

  const ap = expectExit(cli(s, 'apply'), 0);
  assert.equal(ap.applied.changed, true);
  assert.deepEqual(ap.applied.archived.map((a) => a.name).sort(), ['Cetus 控制台.lnk', '旧 Cetus 隧道.lnk'].sort());
  assert.deepEqual(ap.applied.written.map((a) => a.name).sort(), ['Cetus 控制台.url', 'Vela 控制台.url'].sort());
  assert.equal(role(ap, 'cetus').state, 'replaced');
  assert.equal(role(ap, 'vela').state, 'installed');
  assert.equal(ap.legacyCleanup[0].archived, true);
  for (const rec of ap.applied.archived) assert.equal(sha256(fs.readFileSync(archivePath(s, rec.archiveRel))), rec.sha256);
  assert.deepEqual(names(s.desktop), ['Cetus 控制台.url', 'Stellar 状态.lnk', 'Vela 控制台.url', '个人 文档.txt'].sort());
  assert.equal(fs.existsSync(oldCetusLnk), false);
  assert.equal(fs.existsSync(oldTunnelLnk), false);
  assert.deepEqual(fs.readFileSync(statusLnk), statusBefore, 'non-legacy project shortcut must not be touched');
  assert.deepEqual(fs.readFileSync(path.join(s.desktop, 'Cetus 控制台.url')), buildUrlBytes('cetus'));
  const journalPath = path.join(s.archiveRoot, 'journal.json');
  let journal = JSON.parse(fs.readFileSync(journalPath, 'utf8'));
  assert.equal(journal.originals.length, 2);
  assert.equal(journal.installed.length, 2);
  assert.equal(journal.originals.find((o) => o.name === 'Cetus 控制台.lnk').sha256, sha256(oldCetusBytes));
  assert.equal(journal.originals.find((o) => o.name === '旧 Cetus 隧道.lnk').sha256, sha256(oldTunnelBytes));

  const vf = expectExit(cli(s, 'verify'), 0);
  assert.equal(vf.journal.intact, true);
  assert.equal(vf.journal.originals, 2);
  assert.equal(vf.journal.installed, 2);
  assert.deepEqual(vf.legacyRemaining, []);
  assert.ok(vf.roles.every((r) => r.ok));

  const ap2 = expectExit(cli(s, 'apply'), 0);
  assert.equal(ap2.applied.changed, false);
  assert.equal(ap2.applied.reason, 'already-up-to-date');
  assert.deepEqual(ap2.legacyCleanup, []);

  const rs = expectExit(cli(s, 'restore'), 0);
  assert.equal(rs.result, 'restored');
  assert.equal(rs.changed, true);
  assert.equal(rs.actions.filter((a) => a.type === 'removed-installed').length, 2);
  const restored = rs.actions.filter((a) => a.type === 'restored-original');
  assert.equal(restored.length, 2);
  assert.deepEqual(restored.map((a) => a.name).sort(), ['Cetus 控制台.lnk', '旧 Cetus 隧道.lnk'].sort());
  assert.deepEqual(snapshot(s.desktop), baseline, 'restored legacy .lnk bytes and all unrelated files must match original');
  assert.deepEqual(fs.readFileSync(oldCetusLnk), oldCetusBytes);
  assert.deepEqual(fs.readFileSync(oldTunnelLnk), oldTunnelBytes);
  assert.deepEqual(fs.readFileSync(statusLnk), statusBefore);
  assert.equal(readLnkMetadata(oldCetusLnk).targetPath.toLowerCase(), WSCRIPT.toLowerCase(), 'metadata read only; restored .lnk is never executed');

  const rs2 = expectExit(cli(s, 'restore'), 0);
  assert.equal(rs2.changed, false);
  assert.equal(rs2.result, 'already-restored');
  assert.ok(rs2.actions.every((a) => a.type === 'already-restored'));
  assert.deepEqual(snapshot(s.desktop), baseline);

  const vfAfter = expectExit(cli(s, 'verify'), 2);
  assert.equal(vfAfter.problems.filter((p) => p.code === 'ROLE_NOT_INSTALLED').length, 2);
  assert.ok(vfAfter.problems.some((p) => p.code === 'LEGACY_SHORTCUTS_REMAIN'));
  assert.equal(vfAfter.journal.intact, true);
});

test('unrelated same-name .lnk with project icon and cwd is preserved as a conflict', { needsCom: true }, () => {
  const s = makeSandbox('unrelated lnk');
  assert.equal(createLnk(path.join(s.desktop, 'Cetus 控制台.lnk'), {
    targetPath: NOTEPAD,
    arguments: '"C:\\Users\\Public\\Documents\\personal-notes.txt"',
    workingDirectory: REPO_ROOT,
    iconLocation: ICON_PATH + ',0',
    description: 'My own Cetus notes shortcut',
  }), true);
  assert.equal(createLnk(path.join(s.desktop, 'Vela 控制台.lnk'), {
    targetPath: NOTEPAD,
    arguments: '"C:\\Users\\Public\\Documents\\other.txt"',
    workingDirectory: REPO_ROOT,
    iconLocation: ICON_PATH + ',0',
    description: 'Unrelated Vela-named shortcut',
  }), true);
  const baseline = snapshot(s.desktop);

  const pv = expectExit(cli(s, 'preview'), 2);
  assert.equal(pv.summary.conflicts, 2);
  assert.equal(pv.summary.toInstall, 0);
  assert.equal(pv.summary.changes, false);
  for (const id of ['cetus', 'vela']) {
    const r = role(pv, id);
    assert.equal(r.state, 'conflict');
    assert.equal(r.observed.length, 1);
    assert.equal(r.observed[0].owned, false);
    assert.equal(r.observed[0].unknown, false);
    assert.equal(r.observed[0].reason, 'lnk-points-elsewhere');
    assert.equal(r.observed[0].shortcut.targetPath.toLowerCase(), NOTEPAD.toLowerCase());
    assert.ok(r.observed[0].shortcut.iconLocation.toLowerCase().includes('icon.ico'));
    assert.deepEqual(r.actions, []);
    assert.equal(r.conflicts[0].reason, 'lnk-points-elsewhere');
  }
  assert.deepEqual(pv.legacyCleanup, []);
  assert.equal(fs.existsSync(s.archiveRoot), false);

  const ap = expectExit(cli(s, 'apply'), 2);
  assert.equal(ap.applied.changed, false);
  assert.equal(ap.applied.reason, 'conflicts-only');
  assert.deepEqual(ap.applied.archived, []);
  assert.deepEqual(ap.applied.written, []);
  assert.deepEqual(snapshot(s.desktop), baseline);
  assert.deepEqual(names(s.desktop), ['Cetus 控制台.lnk', 'Vela 控制台.lnk']);
  assert.equal(fs.existsSync(path.join(s.desktop, 'Cetus 控制台.url')), false);

  const vf = expectExit(cli(s, 'verify'), 2);
  assert.deepEqual(vf.problems.map((p) => p.code), ['ROLE_CONFLICT', 'ROLE_CONFLICT']);
  const rs = expectExit(cli(s, 'restore'), 0);
  assert.equal(rs.result, 'nothing-to-restore');
  assert.deepEqual(snapshot(s.desktop), baseline);
});

test('pre-existing canonical .url is not rewritten when an old project .lnk duplicate is cleaned; restore returns the original pair', { needsCom: true }, () => {
  const s = makeSandbox('canonical plus old lnk');
  const canonicalCetus = buildUrlBytes('cetus');
  writeFile(s.desktop, 'Cetus 控制台.url', canonicalCetus);
  const oldCetusLnk = path.join(s.desktop, 'Cetus 控制台.lnk');
  assert.equal(createLnk(oldCetusLnk, {
    targetPath: WSCRIPT,
    arguments: '"' + path.join(REPO_ROOT, 'scripts', 'open-cloud-console.vbs') + '"',
    workingDirectory: REPO_ROOT,
    iconLocation: ICON_PATH + ',0',
  }), true);
  const baseline = snapshot(s.desktop);
  const oldLnkBytes = fs.readFileSync(oldCetusLnk);
  const mtime = (p) => fs.statSync(p, { bigint: true }).mtimeNs;
  const canonicalMtime = mtime(path.join(s.desktop, 'Cetus 控制台.url'));

  const pv = expectExit(cli(s, 'preview'), 0);
  assert.equal(role(pv, 'cetus').state, 'would-cleanup');
  assert.equal(role(pv, 'cetus').installed, true);
  assert.deepEqual(role(pv, 'cetus').actions.map((a) => a.type + ':' + a.name), ['archive:Cetus 控制台.lnk']);
  assert.equal(role(pv, 'vela').state, 'would-install');

  const ap = expectExit(cli(s, 'apply'), 0);
  assert.equal(role(ap, 'cetus').state, 'cleaned-up');
  assert.equal(role(ap, 'vela').state, 'installed');
  assert.deepEqual(ap.applied.archived.map((a) => a.name), ['Cetus 控制台.lnk']);
  assert.deepEqual(ap.applied.written.map((a) => a.name), ['Vela 控制台.url'], 'existing canonical .url must not be rewritten');
  const canonicalPath = path.join(s.desktop, 'Cetus 控制台.url');
  assert.deepEqual(fs.readFileSync(canonicalPath), canonicalCetus);
  assert.equal(mtime(canonicalPath), canonicalMtime, 'canonical mtime must remain unchanged');
  assert.deepEqual(names(s.desktop), ['Cetus 控制台.url', 'Vela 控制台.url'].sort());
  const journal = JSON.parse(fs.readFileSync(path.join(s.archiveRoot, 'journal.json'), 'utf8'));
  assert.deepEqual(journal.originals.map((o) => o.name), ['Cetus 控制台.lnk']);
  assert.deepEqual(journal.installed.map((i) => i.name), ['Vela 控制台.url'], 'pre-existing canonical file is not owned by this apply');

  const vf = expectExit(cli(s, 'verify'), 0);
  assert.equal(vf.journal.intact, true);
  assert.equal(role(vf, 'cetus').ok, true);
  assert.equal(role(vf, 'vela').ok, true);

  const ap2 = expectExit(cli(s, 'apply'), 0);
  assert.equal(ap2.applied.changed, false);
  assert.equal(ap2.applied.reason, 'already-up-to-date');
  assert.equal(mtime(canonicalPath), canonicalMtime);

  const rs = expectExit(cli(s, 'restore'), 0);
  assert.equal(rs.result, 'restored');
  assert.ok(rs.actions.some((a) => a.type === 'removed-installed' && a.name === 'Vela 控制台.url'));
  assert.ok(rs.actions.some((a) => a.type === 'restored-original' && a.name === 'Cetus 控制台.lnk'));
  assert.deepEqual(fs.readFileSync(path.join(s.desktop, 'Cetus 控制台.lnk')), oldLnkBytes);
  assert.deepEqual(fs.readFileSync(canonicalPath), canonicalCetus);
  assert.deepEqual(snapshot(s.desktop), baseline, 'restore only removes what it installed and restores the original .lnk alongside the pre-existing .url');
});

test('restore quarantines a user-modified installed shortcut instead of deleting it', () => {
  const s = makeSandbox('tampered installed');
  const ap = expectExit(cli(s, 'apply'), 0);
  assert.equal(ap.applied.changed, true);
  const cetusPath = path.join(s.desktop, 'Cetus 控制台.url');
  const tampered = Buffer.from('user edited this file after install — 保留数据', 'utf8');
  fs.writeFileSync(cetusPath, tampered);
  const modifiedSnapshot = snapshot(s.desktop);

  const pv = expectExit(cli(s, 'preview'), 2);
  assert.equal(role(pv, 'cetus').state, 'conflict');
  assert.equal(role(pv, 'cetus').observed[0].reason, 'url-points-elsewhere');
  assert.equal(role(pv, 'cetus').observed[0].owned, false);

  const rs = expectExit(cli(s, 'restore'), 0);
  assert.equal(rs.result, 'restored');
  assert.equal(rs.changed, true);
  const removed = rs.actions.filter((a) => a.type === 'removed-installed');
  assert.deepEqual(removed.map((a) => a.name), ['Vela 控制台.url']);
  const displaced = rs.actions.filter((a) => a.type === 'quarantined-displaced');
  assert.equal(displaced.length, 1);
  assert.equal(displaced[0].name, 'Cetus 控制台.url');
  assert.ok(displaced[0].archiveRel.startsWith('restore-displaced/'));
  const displacedFile = archivePath(s, displaced[0].archiveRel);
  assert.equal(fs.existsSync(displacedFile), true);
  assert.deepEqual(fs.readFileSync(displacedFile), tampered, 'modified bytes must survive in quarantine');
  assert.deepEqual(names(s.desktop), [], 'no installed shortcut or tampered file remains on desktop');
  assert.ok(modifiedSnapshot.some((x) => x.name === 'Cetus 控制台.url' && x.sha256 === sha256(tampered)));

  const rs2 = expectExit(cli(s, 'restore'), 0);
  assert.equal(rs2.changed, false);
  assert.equal(rs2.result, 'already-restored');
  assert.deepEqual(rs2.actions, []);
  assert.deepEqual(fs.readFileSync(displacedFile), tampered);
  assert.deepEqual(names(s.desktop), []);
});

test('verify detects a tampered archived original and restore refuses before touching desktop', () => {
  const s = makeSandbox('archive integrity');
  const oldCetus = urlBytes('http://127.0.0.1:3401/old');
  writeFile(s.desktop, 'Cetus 控制台.url', oldCetus);
  const ap = expectExit(cli(s, 'apply'), 0);
  assert.equal(ap.applied.archived.length, 1);
  const afterApply = snapshot(s.desktop);
  const archivedFile = archivePath(s, ap.applied.archived[0].archiveRel);
  fs.appendFileSync(archivedFile, 'tampered-archive');
  const tamperedArchive = fs.readFileSync(archivedFile);

  const vf = expectExit(cli(s, 'verify'), 2);
  assert.equal(vf.journal.intact, false);
  assert.ok(vf.problems.some((p) => p.code === 'ARCHIVED_ORIGINAL_MISMATCH' && p.name === 'Cetus 控制台.url'));
  assert.equal(role(vf, 'cetus').installed, true);

  const rsResult = cli(s, 'restore');
  assert.equal(rsResult.status, 1);
  assert.equal(rsResult.report.ok, false);
  assert.equal(rsResult.report.error.code, 'ARCHIVE_INTEGRITY');
  assert.deepEqual(snapshot(s.desktop), afterApply, 'failed preflight must leave installed shortcuts untouched');
  assert.deepEqual(fs.readFileSync(archivedFile), tamperedArchive, 'evidence archive copy is not deleted');
  assert.equal(fs.existsSync(archivedFile), true);
});

test('simulation guard refuses the real Desktop Known Folder and missing overrides fail closed', () => {
  const blockedArchive = path.join(TMP_ROOT, 'guard-should-not-create-archive');
  assert.equal(fs.existsSync(blockedArchive), false);
  const realArgs = [SCRIPT, 'preview', '--desktop', REAL_DESKTOP, '--archive-root', blockedArchive, '--json'];
  const r = spawnSync(NODE, realArgs, { encoding: 'utf8', windowsHide: true, timeout: 30000 });
  assert.equal(r.status, 1);
  const rep = parseCli(r).report;
  assert.equal(rep.ok, false);
  assert.equal(rep.error.code, 'SIMULATION_OVERRIDE_REJECTED');
  assert.equal(fs.existsSync(blockedArchive), false);
  assert.deepEqual(syntheticReservedState(), guardBefore, 'rejected guard path must not alter synthetic reserved-name sentinels');

  const missing = path.join(TMP_ROOT, 'does-not-exist-ExampleWorkspace');
  const r2 = spawnSync(NODE, [SCRIPT, 'preview', '--desktop', missing, '--archive-root', blockedArchive, '--json'], { encoding: 'utf8', windowsHide: true, timeout: 30000 });
  assert.equal(r2.status, 1);
  assert.equal(parseCli(r2).report.error.code, 'DESKTOP_NOT_FOUND');
  assert.equal(fs.existsSync(blockedArchive), false);
});

test('failed apply with an unwritable archive root is fatal, visible, and leaves desktop untouched', () => {
  const s = makeSandbox('blocked archive');
  const oldCetus = urlBytes('http://127.0.0.1:3401/old');
  const oldVela = urlBytes('http://127.0.0.1:3411/old');
  writeFile(s.desktop, 'Cetus 控制台.url', oldCetus);
  writeFile(s.desktop, 'Vela 控制台.url', oldVela);
  writeFile(s.desktop, 'note.txt', 'keep');
  fs.mkdirSync(path.dirname(s.archiveRoot), { recursive: true });
  fs.writeFileSync(s.archiveRoot, 'not a directory');
  const baseline = snapshot(s.desktop);

  const pv = expectExit(cli(s, 'preview'), 0);
  assert.equal(role(pv, 'cetus').state, 'would-replace');
  assert.equal(role(pv, 'vela').state, 'would-replace');
  const ap = cli(s, 'apply');
  assert.equal(ap.status, 1);
  assert.equal(ap.report.ok, false);
  assert.ok(ap.report.error && typeof ap.report.error.message === 'string' && ap.report.error.message.length > 0);
  assert.deepEqual(snapshot(s.desktop), baseline, 'failed apply must not lose old shortcuts or leave partial new files');
  assert.equal(fs.readFileSync(s.archiveRoot, 'utf8'), 'not a directory');
});

test('static safety: installer never fetches, opens a browser, invokes SSH/service control, or reads credentials', () => {
  const src = fs.readFileSync(SCRIPT, 'utf8');
  for (const forbidden of ['fetch(', 'http.request', 'https.request', 'node:net', 'node:dns', 'service-ctl', 'taskkill', 'console-token', 'panel-token', 'config.json', 'remoteUrl', 'ssh.exe', 'powershell.exe -Command']) {
    assert.equal(src.includes(forbidden), false, 'installer source must not contain ' + forbidden);
  }
  assert.equal((src.match(/\bspawnSync\s*\(/g) || []).length, 1, 'only the read-only PowerShell helper may spawn; no arbitrary execution');
  assert.equal(src.includes('execSync') || src.includes('execFileSync') || src.includes('execFile('), false);
  assert.equal(/shell\s*:\s*true/.test(src), false);
  const roles = JSON.stringify(ROLES);
  assert.ok(roles.includes('http://127.0.0.1:3400/') && roles.includes('http://127.0.0.1:3410/'));
  for (const r of ROLES) {
    const u = new URL(r.url);
    assert.equal(u.protocol, 'http:');
    assert.equal(u.hostname, '127.0.0.1');
    assert.equal(u.username, '');
    assert.equal(u.password, '');
    assert.equal(u.search, '');
    assert.equal(u.hash, '');
    assert.equal(u.pathname, '/');
    assert.equal(r.displayName, r.id === 'cetus' ? 'Cetus 控制台' : 'Vela 控制台');
    assert.equal(parseUrlShortcutBytes(buildUrlBytes(r)).url, r.url);
  }
});

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------
function cleanupTree(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 80 }); } catch { /* fallback below */ }
  if (fs.existsSync(dir)) {
    const script = "$ErrorActionPreference='SilentlyContinue'; $ProgressPreference='SilentlyContinue'; Remove-Item -LiteralPath $env:STELLAR_TEST_TMP -Recurse -Force -ErrorAction SilentlyContinue";
    psRun(script, { STELLAR_TEST_TMP: dir });
  }
  return !fs.existsSync(dir);
}

let passed = 0;
let failed = 0;
const skipped = [];
console.log('Desktop entry module tests — Windows temp: ' + (TMP_ROOT.split(path.sep).slice(-1)[0].startsWith('stellar-console-entry-test-') ? 'isolated temp directory (name redacted)' : 'unexpected'));
console.log('WScript.Shell COM: ' + (comSkipReason ? 'unavailable (' + comSkipReason + ')' : 'available'));
try {
  for (const t of tests) {
    if (t.needsCom && comSkipReason) {
      skipped.push(t.name + ' — ' + comSkipReason);
      console.log('[SKIP] ' + t.name);
      continue;
    }
    try {
      await t.fn();
      passed++;
      console.log('[PASS] ' + t.name);
    } catch (err) {
      failed++;
      console.log('[FAIL] ' + t.name);
      console.log('       ' + String(err && err.stack ? err.stack : err).split('\n').slice(0, 6).join('\n       '));
    }
  }
  const guardAfter = syntheticReservedState();
  if (JSON.stringify(guardBefore) !== JSON.stringify(guardAfter)) {
    failed++;
    console.log('[FAIL] synthetic reserved-name guard entries changed during tests');
  } else {
    console.log('[GUARD] synthetic reserved-name guard entries unchanged; no real Desktop shortcut reads');
  }
} finally {
  const cleaned = cleanupTree(TMP_ROOT);
  console.log('[CLEANUP] temp test tree removed: ' + String(cleaned));
  if (!cleaned) { failed++; console.log('[FAIL] could not remove temporary test tree'); }
}
console.log('\nRESULT: ' + passed + ' passed, ' + failed + ' failed, ' + skipped.length + ' skipped, total ' + tests.length);
if (skipped.length) for (const x of skipped) console.log('SKIPPED: ' + x);
process.exitCode = failed ? 1 : 0;
