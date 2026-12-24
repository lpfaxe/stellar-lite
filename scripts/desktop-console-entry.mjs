#!/usr/bin/env node
// Stellar Lite desktop console entry installer (module A, local Windows finish).
//
// Writes ONLY two direct Internet Shortcut (.url) files on the current user's
// Windows Desktop Known Folder:
//   Cetus 控制台.url -> http://127.0.0.1:3400/
//   Vela 控制台.url  -> http://127.0.0.1:3410/
// It never opens a browser, reads tokens/config/state, touches SSH/tunnels,
// starts/stops services, changes ACLs/tasks, or executes an archived shortcut.
//
// Commands (all print UTF-8 JSON to stdout):
//   preview  read-only plan
//   apply    archive owned legacy shortcuts, then install/repair the two .url files
//   verify   read-only installed-state + backup-integrity check
//   restore  remove our installed files and copy back the first-seen originals
// Exit codes: 0 ok; 2 completed but conflicts / verify not satisfied; 1 fatal.
//
// Testing/simulation: --desktop <dir> overrides the Windows Known Folder. It is
// rejected when it resolves to the real Known Folder; real runs must omit it.
// --archive-root <dir> overrides the default backup archive (used by tests).
//
// Ownership rules for an entry whose visible base name is a reserved role name:
//   .url  -> owned only when its URL is http(s)://127.0.0.1|localhost on one of
//            the retired/current project console ports 3400/3410/3401/3411.
//   .lnk  -> owned only when its target/arguments reference a path inside this
//            project, or a project loopback console URL. Working dir/icon alone
//            never establish ownership.
//   anything else (including unreadable .lnk) -> unrelated, preserved; the role
//            is skipped and reported as a conflict (no same-name duplicates).
// Other desktop .lnk/.url files are considered only when they clearly invoke a
// deprecated project console/tunnel launcher; those are archived as well.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const ICON_PATH = path.join(REPO_ROOT, 'console', 'public', 'icon.ico');
export const DEFAULT_ARCHIVE_ROOT = path.join(REPO_ROOT, 'data', 'backups', 'code-backup-20261218-2034-local-finish', 'A', 'desktop-entry-archive');
export const JOURNAL_KIND = 'stellar-lite-desktop-console-entry-journal';

export const ROLES = Object.freeze([
  Object.freeze({ id: 'cetus', displayName: 'Cetus 控制台', url: 'http://127.0.0.1:3400/' }),
  Object.freeze({ id: 'vela', displayName: 'Vela 控制台', url: 'http://127.0.0.1:3410/' }),
]);
export const PROJECT_LOOPBACK_PORTS = Object.freeze(['3400', '3410', '3401', '3411']);
const RETIRED_PORTS = new Set(['3401', '3411']);
const RESERVED_NAMES = new Set(ROLES.map((r) => r.displayName.toLowerCase()));
const WRITTEN_STATES = new Set(['would-install', 'would-replace', 'would-cleanup']);

// Project-owned legacy console/tunnel launchers. Scripts stay in the repo; only
// desktop shortcuts that invoke them are archived (never executed).
const DEPRECATED_RELATIVE = [
  'scripts\\open-cloud-console.vbs',
  'scripts\\open-cloud-console.mjs',
  'scripts\\start-tunnel.vbs',
  'scripts\\tunnel-keepalive.mjs',
  'scripts\\tunnel.mjs',
  'scripts\\open-console.vbs',
  'scripts\\open-console.mjs',
  'scripts\\open-console.bat',
];
const LEGACY_RAW_KEYWORDS = ['open-cloud-console', 'start-tunnel', 'tunnel-keepalive', 'open-console', 'tunnel.mjs'];

function codedError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

export function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

export function buildUrlBytes(roleOrId) {
  const role = typeof roleOrId === 'string' ? ROLES.find((r) => r.id === roleOrId) : roleOrId;
  if (!role || !ROLES.includes(role)) throw codedError('UNKNOWN_ROLE', 'Unknown role: ' + String(roleOrId));
  const lines = [
    '[InternetShortcut]',
    'URL=' + role.url,
    'IconFile=' + ICON_PATH,
    'IconIndex=0',
    '',
  ];
  // UTF-8 BOM + CRLF: this shell parses it as an InternetShortcut and it keeps
  // the Unicode IconFile path portable across system ANSI code pages.
  return Buffer.from('\uFEFF' + lines.join('\r\n'), 'utf8');
}

function getPowerShellExe() {
  const root = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
  const full = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return fs.existsSync(full) ? full : 'powershell.exe';
}

function runPowerShell(script, extraEnv = {}) {
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  return spawnSync(getPowerShellExe(), ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
    env: { ...process.env, ...extraEnv },
    encoding: 'utf8',
    windowsHide: true,
    timeout: 20000,
    maxBuffer: 2 * 1024 * 1024,
  });
}

// Read-only Windows Known Folder lookup (per-user Desktop, including redirection).
export function resolveKnownFolderDesktop() {
  const script = [
    "$ErrorActionPreference='Stop'",
    "$ProgressPreference='SilentlyContinue'",
    "$p=[Environment]::GetFolderPath('Desktop')",
    "if([string]::IsNullOrWhiteSpace($p)){ throw 'Desktop Known Folder is empty' }",
    "[Console]::Out.Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($p.Trim())))",
  ].join('; ');
  let r;
  try {
    r = runPowerShell(script);
  } catch (err) {
    throw codedError('KNOWN_FOLDER_FAILED', 'Could not query Windows Known Folder Desktop: ' + (err?.message || String(err)));
  }
  if (r.error) throw codedError('KNOWN_FOLDER_FAILED', 'Could not query Windows Known Folder Desktop: ' + r.error.message);
  const b64 = String(r.stdout || '').trim();
  if (r.status !== 0 || !b64) throw codedError('KNOWN_FOLDER_FAILED', 'Windows Known Folder Desktop lookup failed (PowerShell exit ' + String(r.status) + ').');
  let decoded = '';
  try { decoded = Buffer.from(b64, 'base64').toString('utf8').trim(); } catch { /* handled below */ }
  if (!decoded || !path.isAbsolute(decoded)) throw codedError('KNOWN_FOLDER_FAILED', 'Windows Known Folder Desktop did not return an absolute path.');
  return decoded;
}

export function samePathKey(p) {
  let s = path.resolve(String(p));
  while (s.length > path.parse(s).root.length && /[\\/]$/.test(s)) s = s.slice(0, -1);
  return s.toLowerCase();
}

export function resolveDesktop({ desktopOverride } = {}) {
  let desktop;
  let source = 'windows-known-folder';
  if (desktopOverride !== undefined && desktopOverride !== null && desktopOverride !== '') {
    source = 'simulated-override';
    const candidate = path.resolve(String(desktopOverride));
    let known = null;
    try { known = resolveKnownFolderDesktop(); } catch { /* simulation still allowed when PowerShell is unavailable */ }
    if (known && samePathKey(known) === samePathKey(candidate)) {
      throw codedError('SIMULATION_OVERRIDE_REJECTED', '--desktop may only point at a simulated directory, not the real Desktop Known Folder. Omit it for real runs.');
    }
    desktop = candidate;
  } else {
    desktop = resolveKnownFolderDesktop();
  }
  let st;
  try { st = fs.statSync(desktop); } catch { throw codedError('DESKTOP_NOT_FOUND', 'Desktop directory does not exist: ' + desktop); }
  if (!st.isDirectory()) throw codedError('DESKTOP_NOT_DIRECTORY', 'Desktop path is not a directory: ' + desktop);
  try { return { path: fs.realpathSync.native(desktop), source }; } catch { return { path: desktop, source }; }
}

function sanitizeUrlForReport(raw) {
  try {
    const u = new URL(raw);
    return u.protocol + '//' + u.host + '/';
  } catch {
    return '(unparseable-url)';
  }
}

function sanitizeTextForReport(text) {
  const s = String(text || '');
  return s.replace(/https?:\/\/[^\s"']+/gi, (m) => {
    try { const u = new URL(m); return u.protocol + '//' + u.host + '/'; } catch { return '[url]'; }
  });
}

export function readLnkMetadata(lnkPath) {
  const script = [
    "$ErrorActionPreference='Stop'",
    "$ProgressPreference='SilentlyContinue'",
    "$sh=New-Object -ComObject WScript.Shell",
    "$sc=$sh.CreateShortcut($env:STELLAR_DESKTOP_LNK)",
    "$o=[ordered]@{ targetPath=[string]$sc.TargetPath; arguments=[string]$sc.Arguments; workingDirectory=[string]$sc.WorkingDirectory; iconLocation=[string]$sc.IconLocation; description=[string]$sc.Description }",
    "$json=$o | ConvertTo-Json -Compress",
    "[Console]::Out.Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($json)))",
  ].join('\n');
  let r;
  try { r = runPowerShell(script, { STELLAR_DESKTOP_LNK: lnkPath }); } catch (err) {
    throw codedError('LNK_READ_FAILED', 'Read-only .lnk inspection failed: ' + (err?.message || String(err)));
  }
  if (r.error || r.status !== 0) throw codedError('LNK_READ_FAILED', 'Read-only .lnk inspection failed (PowerShell COM exit ' + String(r.status) + ').');
  const raw = String(r.stdout || '').trim();
  if (!raw) throw codedError('LNK_READ_FAILED', 'Read-only .lnk inspection returned no data.');
  let meta;
  try { meta = JSON.parse(Buffer.from(raw, 'base64').toString('utf8')); } catch { throw codedError('LNK_READ_FAILED', 'Read-only .lnk inspection returned invalid data.'); }
  if (!meta || typeof meta !== 'object') throw codedError('LNK_READ_FAILED', 'Read-only .lnk inspection returned invalid metadata.');
  return {
    targetPath: String(meta.targetPath || ''),
    arguments: String(meta.arguments || ''),
    workingDirectory: String(meta.workingDirectory || ''),
    iconLocation: String(meta.iconLocation || ''),
    description: String(meta.description || ''),
  };
}

export function parseUrlShortcutBytes(buf) {
  let text;
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) text = buf.subarray(2).toString('utf16le');
  else if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) text = buf.subarray(3).toString('utf8');
  else text = buf.toString('utf8');
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const fields = new Map();
  let inSection = false;
  for (const rawLine of text.split(/\r?\n|\r/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith(';') || line.startsWith('#')) continue;
    if (line.startsWith('[') && line.endsWith(']')) {
      inSection = line.toLowerCase() === '[internetshortcut]';
      continue;
    }
    if (!inSection) continue;
    const idx = line.indexOf('=');
    if (idx <= 0) continue;
    let value = line.slice(idx + 1).trim();
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    fields.set(line.slice(0, idx).trim().toLowerCase(), value);
  }
  return { url: fields.get('url') || '', iconFile: fields.get('iconfile') || '', iconIndex: fields.get('iconindex') || '', fields };
}

function projectLoopbackPort(rawUrl) {
  let u;
  try { u = new URL(String(rawUrl || '')); } catch { return null; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  const host = u.hostname.toLowerCase();
  if (host !== '127.0.0.1' && host !== 'localhost') return null;
  const port = u.port || (u.protocol === 'https:' ? '443' : '80');
  return PROJECT_LOOPBACK_PORTS.includes(port) ? port : null;
}

function normalizePathText(s) {
  return String(s || '').replace(/\//g, '\\').replace(/\\\\/g, '\\').toLowerCase();
}

const ROOT_NORM = normalizePathText(REPO_ROOT).replace(/\\+$/, '');
const DEPRECATED_NORM = DEPRECATED_RELATIVE.map((rel) => normalizePathText(rel));

function lnkLoopbackPort(meta) {
  const raw = String(meta.targetPath || '') + ' ' + String(meta.arguments || '');
  const m = raw.match(/https?:\/\/(?:127\.0\.0\.1|localhost):(3400|3410|3401|3411)(?:[\/?#\s"']|$)/i);
  return m ? m[1] : null;
}

function lnkReferencesProject(meta) {
  const target = normalizePathText(meta.targetPath);
  const args = normalizePathText(meta.arguments);
  const command = target + ' ' + args;
  if (target === ROOT_NORM) return true;
  if (command.includes(ROOT_NORM + '\\')) return true;
  return false;
}

function lnkIsDeprecatedProjectLauncher(meta) {
  const target = normalizePathText(meta.targetPath);
  const args = normalizePathText(meta.arguments);
  const command = target + ' ' + args;
  if (!(target === ROOT_NORM || command.includes(ROOT_NORM + '\\'))) return false;
  for (const rel of DEPRECATED_NORM) {
    if (command.includes(ROOT_NORM + '\\' + rel)) return true;
  }
  return false;
}

function lnkMayReferenceLegacy(fullPath) {
  let buf;
  try { buf = fs.readFileSync(fullPath); } catch { return false; }
  const ascii = buf.toString('latin1').toLowerCase();
  const u0 = buf.toString('utf16le').toLowerCase();
  const u1 = buf.subarray(1).toString('utf16le').toLowerCase();
  return LEGACY_RAW_KEYWORDS.some((k) => ascii.includes(k) || u0.includes(k) || u1.includes(k));
}

function listDesktopEntries(desktopPath) {
  const out = [];
  for (const dirent of fs.readdirSync(desktopPath, { withFileTypes: true })) {
    const fullPath = path.join(desktopPath, dirent.name);
    let st = null;
    try { st = fs.lstatSync(fullPath); } catch { /* vanished; classify as non-file below */ }
    const ext = path.extname(dirent.name);
    out.push({
      name: dirent.name,
      fullPath,
      ext: ext.toLowerCase(),
      base: ext ? dirent.name.slice(0, -ext.length) : dirent.name,
      isFile: Boolean(st && st.isFile()),
      isDirectory: Boolean(st && st.isDirectory()),
      bytes: st ? st.size : null,
    });
  }
  return out;
}

function readRegularFile(fullPath) {
  let st;
  try { st = fs.lstatSync(fullPath); } catch (err) { if (err.code === 'ENOENT') return { exists: false, isFile: false }; throw err; }
  if (!st.isFile()) return { exists: true, isFile: false, stat: st };
  const buffer = fs.readFileSync(fullPath);
  return { exists: true, isFile: true, stat: st, buffer, bytes: buffer.length, sha256: sha256(buffer) };
}

function buildPlan({ desktopPath, archiveRoot, desktopSource }) {
  const entries = listDesktopEntries(desktopPath);
  const lnkCache = new Map();
  function getLnkMeta(entry) {
    if (!lnkCache.has(entry.fullPath)) {
      try { lnkCache.set(entry.fullPath, { ok: true, meta: readLnkMetadata(entry.fullPath) }); }
      catch (err) { lnkCache.set(entry.fullPath, { ok: false, error: err.message }); }
    }
    return lnkCache.get(entry.fullPath);
  }

  function classify(entry) {
    if (!entry.isFile) return { owned: false, unknown: false, kind: entry.isDirectory ? 'directory' : 'other', reason: 'not-a-regular-file' };
    if (entry.ext === '.url') {
      let buf;
      try { buf = fs.readFileSync(entry.fullPath); } catch { return { owned: false, unknown: true, kind: 'url', reason: 'url-unreadable' }; }
      const parsed = parseUrlShortcutBytes(buf);
      const port = projectLoopbackPort(parsed.url);
      return {
        owned: Boolean(port),
        unknown: false,
        kind: 'url',
        reason: port ? ('project-loopback-url:' + port) : 'url-points-elsewhere',
        displayUrl: parsed.url ? sanitizeUrlForReport(parsed.url) : null,
      };
    }
    if (entry.ext === '.lnk') {
      const res = getLnkMeta(entry);
      if (!res.ok) return { owned: false, unknown: true, kind: 'lnk', reason: 'lnk-unreadable', detail: res.error };
      const meta = res.meta;
      const shortcut = {
        targetPath: sanitizeTextForReport(meta.targetPath),
        arguments: sanitizeTextForReport(meta.arguments),
        workingDirectory: sanitizeTextForReport(meta.workingDirectory),
        iconLocation: sanitizeTextForReport(meta.iconLocation),
      };
      const urlPort = lnkLoopbackPort(meta);
      if (urlPort) return { owned: true, unknown: false, kind: 'lnk', reason: 'project-loopback-url:' + urlPort, shortcut };
      if (lnkReferencesProject(meta)) return { owned: true, unknown: false, kind: 'lnk', reason: 'lnk-targets-project-path', shortcut };
      return { owned: false, unknown: false, kind: 'lnk', reason: 'lnk-points-elsewhere', shortcut };
    }
    return { owned: false, unknown: false, kind: entry.ext ? entry.ext.slice(1) : 'file', reason: 'not-a-shortcut' };
  }

  const report = {
    ok: true,
    command: 'preview',
    desktopPath,
    desktopSource: desktopSource || null,
    archiveRoot,
    roles: [],
    legacyCleanup: [],
    summary: { roles: ROLES.length, unchanged: 0, toInstall: 0, toReplace: 0, conflicts: 0, legacyCleanup: 0, changes: false },
  };

  for (const role of ROLES) {
    const targetName = role.displayName + '.url';
    const desired = buildUrlBytes(role);
    const group = entries.filter((e) => e.base.toLowerCase() === role.displayName.toLowerCase()).sort((a, b) => a.name.localeCompare(b.name));
    const observed = group.map((e) => {
      const cls = classify(e);
      let digest = null;
      if (e.isFile && e.ext === '.url') { try { digest = sha256(fs.readFileSync(e.fullPath)); } catch { /* reported via classification */ } }
      else if (e.isFile && e.ext === '.lnk') { try { digest = sha256(fs.readFileSync(e.fullPath)); } catch { /* ignore */ } }
      return { name: e.name, kind: cls.kind, owned: cls.owned, unknown: cls.unknown || false, reason: cls.reason, detail: cls.detail, displayUrl: cls.displayUrl, shortcut: cls.shortcut, bytes: e.bytes, sha256: digest };
    });
    const canonicalEntry = group.find((e) => e.name === targetName && e.isFile);
    let canonicalPresent = false;
    if (canonicalEntry) { try { canonicalPresent = fs.readFileSync(canonicalEntry.fullPath).equals(desired); } catch { canonicalPresent = false; } }
    const unrelated = observed.filter((o) => !o.owned);
    const roleReport = {
      id: role.id,
      displayName: role.displayName,
      targetName,
      url: role.url,
      iconFile: ICON_PATH,
      iconFileExists: fs.existsSync(ICON_PATH),
      installed: canonicalPresent,
      state: 'unchanged',
      observed,
      actions: [],
      conflicts: [],
    };

    if (unrelated.length > 0) {
      roleReport.state = 'conflict';
      roleReport.conflicts = unrelated.map((o) => ({ name: o.name, reason: o.reason, detail: o.detail || null }));
    } else {
      const entriesToArchive = observed.filter((o) => !(canonicalPresent && o.name === targetName));
      for (const o of entriesToArchive) {
        roleReport.actions.push({ type: 'archive', name: o.name, kind: o.kind, reason: o.reason, bytes: o.bytes, sha256: o.sha256 });
      }
      if (canonicalPresent) {
        roleReport.state = entriesToArchive.length ? 'would-cleanup' : 'unchanged';
      } else {
        roleReport.actions.push({ type: 'write', name: targetName, bytes: desired.length, sha256: sha256(desired) });
        roleReport.state = entriesToArchive.length ? 'would-replace' : 'would-install';
      }
    }
    report.roles.push(roleReport);
  }

  // Extra old project entries with different names: archive only confirmed legacy
  // project launchers. Other project shortcuts (e.g. status tools) are untouched.
  for (const e of entries) {
    if (!e.isFile) continue;
    if (e.base.toLowerCase && RESERVED_NAMES.has(e.base.toLowerCase())) continue;
    if (e.ext === '.lnk') {
      if (!lnkMayReferenceLegacy(e.fullPath)) continue;
      const res = getLnkMeta(e);
      if (!res.ok) continue;
      if (!lnkIsDeprecatedProjectLauncher(res.meta)) continue;
      report.legacyCleanup.push({ name: e.name, kind: 'lnk', reason: 'deprecated-project-console-launcher', bytes: e.bytes, shortcut: { targetPath: sanitizeTextForReport(res.meta.targetPath), arguments: sanitizeTextForReport(res.meta.arguments) } });
    } else if (e.ext === '.url') {
      let parsed;
      try { parsed = parseUrlShortcutBytes(fs.readFileSync(e.fullPath)); } catch { continue; }
      let u;
      try { u = new URL(parsed.url); } catch { continue; }
      const host = u.hostname.toLowerCase();
      const port = u.port || (u.protocol === 'https:' ? '443' : '80');
      if ((u.protocol === 'http:' || u.protocol === 'https:') && (host === '127.0.0.1' || host === 'localhost') && RETIRED_PORTS.has(port)) {
        report.legacyCleanup.push({ name: e.name, kind: 'url', reason: 'retired-project-tunnel-url:' + port, bytes: e.bytes, displayUrl: sanitizeUrlForReport(parsed.url) });
      }
    }
  }
  report.legacyCleanup.sort((a, b) => a.name.localeCompare(b.name));

  const s = report.summary;
  for (const r of report.roles) {
    if (r.state === 'unchanged') s.unchanged++;
    else if (r.state === 'would-install') s.toInstall++;
    else if (r.state === 'would-replace' || r.state === 'would-cleanup') s.toReplace++;
    else if (r.state === 'conflict') s.conflicts++;
  }
  s.legacyCleanup = report.legacyCleanup.length;
  s.changes = report.roles.some((r) => r.actions.length > 0) || report.legacyCleanup.length > 0;
  report.ok = s.conflicts === 0;
  report.journal = { exists: fs.existsSync(path.join(archiveRoot, 'journal.json')), path: path.join(archiveRoot, 'journal.json') };
  return report;
}

// ---------------- filesystem/archive helpers ----------------

function ensureDir(dir) { fs.mkdirSync(dir, { recursive: true }); }

function stampNow(date) { return date.toISOString().replace(/[-:.]/g, ''); }

function moveFileSync(from, to) {
  ensureDir(path.dirname(to));
  if (fs.existsSync(to)) throw codedError('ARCHIVE_TARGET_EXISTS', 'Archive destination already exists: ' + to);
  try {
    fs.renameSync(from, to);
  } catch (err) {
    if (err.code !== 'EXDEV') throw err;
    fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL);
    const fromHash = sha256(fs.readFileSync(from));
    const toHash = sha256(fs.readFileSync(to));
    if (fromHash !== toHash) {
      try { fs.unlinkSync(to); } catch { /* best effort */ }
      throw codedError('MOVE_VERIFY_FAILED', 'Cross-volume archive copy hash mismatch for ' + path.basename(from));
    }
    try { fs.unlinkSync(from); } catch (unlinkErr) {
      try { fs.unlinkSync(to); } catch { /* best effort */ }
      throw unlinkErr;
    }
  }
}

function atomicWriteNew(target, bytes) {
  const dir = path.dirname(target);
  const tmp = path.join(dir, '.stellar-desktop-entry-' + process.pid + '-' + crypto.randomBytes(5).toString('hex') + '.tmp');
  fs.writeFileSync(tmp, bytes, { flag: 'wx', mode: 0o644 });
  try {
    if (fs.existsSync(target)) throw codedError('WRITE_TARGET_EXISTS', 'Refusing to overwrite unexpected existing path: ' + target);
    fs.renameSync(tmp, target);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* best effort */ }
    throw err;
  }
}

function archiveAbsPath(archiveRoot, archiveRel) {
  const rel = String(archiveRel || '');
  if (!rel || path.isAbsolute(rel)) throw codedError('JOURNAL_INVALID', 'Invalid archive path in journal.');
  const abs = path.resolve(archiveRoot, ...rel.split('/'));
  const rootAbs = path.resolve(archiveRoot);
  if (abs !== rootAbs && !abs.startsWith(rootAbs + path.sep)) throw codedError('JOURNAL_INVALID', 'Archive path escapes archive root.');
  return abs;
}

function loadJournalIfExists(archiveRoot, desktopPath) {
  const journalPath = path.join(archiveRoot, 'journal.json');
  if (!fs.existsSync(journalPath)) return null;
  let journal;
  try { journal = JSON.parse(fs.readFileSync(journalPath, 'utf8')); } catch { throw codedError('JOURNAL_INVALID', 'Archive journal is not valid JSON: ' + journalPath); }
  if (!journal || journal.schema !== 1 || journal.kind !== JOURNAL_KIND) throw codedError('JOURNAL_INVALID', 'Archive journal has an unexpected schema: ' + journalPath);
  if (!journal.desktopPath || !Array.isArray(journal.originals) || !Array.isArray(journal.installed)) throw codedError('JOURNAL_INVALID', 'Archive journal is missing required fields.');
  if (!Array.isArray(journal.laterArchived)) journal.laterArchived = [];
  if (samePathKey(journal.desktopPath) !== samePathKey(desktopPath)) throw codedError('JOURNAL_DESKTOP_MISMATCH', 'Archive journal belongs to a different Desktop path; refusing to touch this one.');
  return journal;
}

function writeJournal(journalPath, journal) {
  ensureDir(path.dirname(journalPath));
  const tmp = journalPath + '.tmp-' + process.pid + '-' + crypto.randomBytes(4).toString('hex');
  fs.writeFileSync(tmp, JSON.stringify(journal, null, 2) + '\n', 'utf8');
  try {
    fs.renameSync(tmp, journalPath);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* best effort */ }
    throw err;
  }
}

// ---------------- apply ----------------

function cmdApply(opts) {
  const plan = buildPlan(opts);
  const desktopPath = plan.desktopPath;
  const archiveRoot = plan.archiveRoot;
  const journalPath = path.join(archiveRoot, 'journal.json');
  plan.command = 'apply';
  const hasChanges = plan.roles.some((r) => r.actions.length > 0) || plan.legacyCleanup.length > 0;
  if (!hasChanges) {
    plan.applied = { changed: false, reason: plan.summary.conflicts ? 'conflicts-only' : 'already-up-to-date', archived: [], written: [], journalPath };
    return { report: plan, exitCode: plan.ok ? 0 : 2 };
  }

  let journal = loadJournalIfExists(archiveRoot, desktopPath);
  const now = new Date();
  const nowIso = now.toISOString();
  if (!journal) {
    journal = { schema: 1, kind: JOURNAL_KIND, createdAt: nowIso, updatedAt: nowIso, desktopPath, projectRoot: REPO_ROOT, originals: [], installed: [], laterArchived: [], repairs: [] };
  }
  const txnId = 'apply-' + stampNow(now) + '-' + crypto.randomBytes(3).toString('hex');
  const txnDir = path.join(archiveRoot, 'archive', txnId);
  const undo = [];
  const archivedNow = [];
  const writtenNow = [];

  function archiveOne(action) {
    const src = path.join(desktopPath, action.name);
    const before = readRegularFile(src);
    if (!before.exists || !before.isFile) throw codedError('ARCHIVE_SOURCE_MISSING', 'Archive source is missing or not a regular file: ' + action.name);
    const digest = before.sha256;
    const byteCount = before.bytes;
    const dest = path.join(txnDir, action.name);
    moveFileSync(src, dest);
    undo.push({ type: 'move-back', from: dest, to: src });
    const afterBuf = fs.readFileSync(dest);
    if (afterBuf.length !== byteCount || sha256(afterBuf) !== digest) throw codedError('ARCHIVE_VERIFY_FAILED', 'Archived file verification failed for ' + action.name);
    const rel = path.relative(archiveRoot, dest).split(path.sep).join('/');
    const rec = { name: action.name, archiveRel: rel, bytes: byteCount, sha256: digest, kind: action.kind || path.extname(action.name).slice(1).toLowerCase(), reason: action.reason || 'owned-project-entry', archivedAt: nowIso };
    const existingOriginal = journal.originals.find((o) => o.name.toLowerCase() === action.name.toLowerCase());
    let disposition;
    if (!existingOriginal) { journal.originals.push(rec); disposition = 'original'; }
    else { journal.laterArchived.push(rec); disposition = 'later-archived'; }
    const added = { name: action.name, archiveRel: rel, bytes: byteCount, sha256: digest, disposition };
    archivedNow.push(added);
    return added;
  }

  function writeOne(roleReport) {
    const roleDef = ROLES.find((r) => r.id === roleReport.id);
    const bytes = buildUrlBytes(roleDef);
    const target = path.join(desktopPath, roleReport.targetName);
    if (fs.existsSync(target)) throw codedError('WRITE_TARGET_EXISTS', 'Refusing to overwrite existing path during install: ' + roleReport.targetName);
    atomicWriteNew(target, bytes);
    undo.push({ type: 'delete-created', path: target });
    const afterBuf = fs.readFileSync(target);
    if (!afterBuf.equals(bytes)) throw codedError('WRITE_VERIFY_FAILED', 'Installed file verification failed for ' + roleReport.targetName);
    const digest = sha256(bytes);
    const rec = { name: roleReport.targetName, bytes: bytes.length, sha256: digest, installedAt: nowIso };
    const idx = journal.installed.findIndex((i) => i.name.toLowerCase() === roleReport.targetName.toLowerCase());
    if (idx >= 0) journal.installed[idx] = rec; else journal.installed.push(rec);
    const added = { name: roleReport.targetName, bytes: bytes.length, sha256: digest };
    writtenNow.push(added);
    return added;
  }

  try {
    for (const rp of plan.roles) {
      if (rp.state === 'conflict' || rp.actions.length === 0) continue;
      for (const a of rp.actions) if (a.type === 'archive') archiveOne(a);
      for (const a of rp.actions) if (a.type === 'write') writeOne(rp);
    }
    for (const extra of plan.legacyCleanup) {
      const added = archiveOne(extra);
      extra.archived = true;
      extra.archiveRel = added.archiveRel;
    }
    journal.updatedAt = nowIso;
    writeJournal(journalPath, journal);
  } catch (err) {
    for (const u of [...undo].reverse()) {
      try {
        if (u.type === 'delete-created') { if (fs.existsSync(u.path)) fs.unlinkSync(u.path); }
        else if (u.type === 'move-back') { if (fs.existsSync(u.from)) moveFileSync(u.from, u.to); }
      } catch (rbErr) {
        if (!err.rollbackErrors) err.rollbackErrors = [];
        err.rollbackErrors.push(String(rbErr?.message || rbErr));
      }
    }
    try { if (fs.existsSync(txnDir) && fs.readdirSync(txnDir).length === 0) fs.rmdirSync(txnDir); } catch { /* best effort */ }
    throw err;
  }

  const stateMap = { 'would-install': 'installed', 'would-replace': 'replaced', 'would-cleanup': 'cleaned-up' };
  for (const rp of plan.roles) { if (stateMap[rp.state]) rp.state = stateMap[rp.state]; }
  plan.applied = { changed: true, transactionId: txnId, archiveRoot, journalPath, archived: archivedNow, written: writtenNow };
  plan.journal = { exists: true, path: journalPath };
  return { report: plan, exitCode: plan.ok ? 0 : 2 };
}

// ---------------- verify ----------------

function cmdVerify(opts) {
  const plan = buildPlan(opts);
  const problems = [];
  const roles = plan.roles.map((r) => {
    const ok = r.state === 'unchanged';
    if (!ok) {
      if (r.state === 'conflict') problems.push({ code: 'ROLE_CONFLICT', role: r.id, conflicts: r.conflicts });
      else if (!r.installed) problems.push({ code: 'ROLE_NOT_INSTALLED', role: r.id, state: r.state });
      else problems.push({ code: 'ROLE_HAS_EXTRA_ENTRIES', role: r.id, state: r.state });
    }
    return { id: r.id, displayName: r.displayName, targetName: r.targetName, url: r.url, installed: r.installed, state: r.state, ok };
  });
  if (plan.legacyCleanup.length > 0) problems.push({ code: 'LEGACY_SHORTCUTS_REMAIN', names: plan.legacyCleanup.map((e) => e.name) });

  const journalPath = path.join(plan.archiveRoot, 'journal.json');
  const journalInfo = { exists: false, path: journalPath, intact: null, originals: 0, laterArchived: 0, installed: 0 };
  if (fs.existsSync(journalPath)) {
    journalInfo.exists = true;
    try {
      const journal = loadJournalIfExists(plan.archiveRoot, plan.desktopPath);
      journalInfo.originals = journal.originals.length;
      journalInfo.laterArchived = journal.laterArchived.length;
      journalInfo.installed = journal.installed.length;
      journalInfo.createdAt = journal.createdAt || null;
      journalInfo.updatedAt = journal.updatedAt || null;
      let intact = true;
      for (const orig of journal.originals) {
        try {
          const ap = archiveAbsPath(plan.archiveRoot, orig.archiveRel);
          const cur = readRegularFile(ap);
          if (!cur.exists || !cur.isFile || cur.bytes !== orig.bytes || cur.sha256 !== orig.sha256) {
            intact = false;
            problems.push({ code: 'ARCHIVED_ORIGINAL_MISMATCH', name: orig.name });
          }
        } catch {
          intact = false;
          problems.push({ code: 'ARCHIVED_ORIGINAL_UNREADABLE', name: orig.name });
        }
      }
      journalInfo.intact = intact;
    } catch (err) {
      journalInfo.intact = false;
      problems.push({ code: err.code || 'JOURNAL_INVALID', message: err.message });
    }
  }
  const report = {
    ok: problems.length === 0,
    command: 'verify',
    desktopPath: plan.desktopPath,
    desktopSource: plan.desktopSource,
    archiveRoot: plan.archiveRoot,
    roles,
    legacyRemaining: plan.legacyCleanup,
    journal: journalInfo,
    problems,
    summary: { installedRoles: roles.filter((r) => r.ok).length, problems: problems.length },
  };
  return { report, exitCode: report.ok ? 0 : 2 };
}

// ---------------- restore ----------------

function uniqueDest(dir, name) {
  ensureDir(dir);
  let dest = path.join(dir, name);
  if (!fs.existsSync(dest)) return dest;
  const ext = path.extname(name);
  const base = ext ? name.slice(0, -ext.length) : name;
  for (let i = 2; i < 1000; i++) {
    dest = path.join(dir, base + ' (' + i + ')' + ext);
    if (!fs.existsSync(dest)) return dest;
  }
  throw codedError('RESTORE_DISPLACED_NAME_COLLISION', 'Could not allocate a displaced-file archive name for ' + name);
}

function cmdRestore(opts) {
  const desktopPath = opts.desktopPath;
  const archiveRoot = opts.archiveRoot;
  const journalPath = path.join(archiveRoot, 'journal.json');
  const report = { ok: true, command: 'restore', desktopPath, desktopSource: opts.desktopSource, archiveRoot, journalPath, changed: false, result: 'nothing-to-restore', actions: [] };
  if (!fs.existsSync(journalPath)) return { report, exitCode: 0 };
  const journal = loadJournalIfExists(archiveRoot, desktopPath);

  // Preflight every archived original before touching the Desktop.
  const originalBytes = new Map();
  for (const orig of journal.originals) {
    const ap = archiveAbsPath(archiveRoot, orig.archiveRel);
    const cur = readRegularFile(ap);
    if (!cur.exists || !cur.isFile) throw codedError('ARCHIVE_INTEGRITY', 'Archived original is missing for ' + orig.name);
    if (cur.bytes !== orig.bytes || cur.sha256 !== orig.sha256) throw codedError('ARCHIVE_INTEGRITY', 'Archived original hash mismatch for ' + orig.name);
    originalBytes.set(orig.name.toLowerCase(), cur.buffer);
  }

  const now = new Date();
  const restoreId = 'restore-' + stampNow(now) + '-' + crypto.randomBytes(3).toString('hex');
  const displacedDir = path.join(archiveRoot, 'restore-displaced', restoreId);
  const actions = [];

  function quarantine(target, name) {
    const dest = uniqueDest(displacedDir, name);
    const before = readRegularFile(target);
    if (!before.exists || !before.isFile) throw codedError('RESTORE_UNEXPECTED_NONFILE', 'Cannot quarantine non-regular entry: ' + name);
    moveFileSync(target, dest);
    const after = fs.readFileSync(dest);
    if (sha256(after) !== before.sha256) throw codedError('RESTORE_QUARANTINE_VERIFY_FAILED', 'Quarantined file verification failed for ' + name);
    return path.relative(archiveRoot, dest).split(path.sep).join('/');
  }

  for (const inst of [...journal.installed].reverse()) {
    const target = path.join(desktopPath, inst.name);
    let st;
    try { st = fs.lstatSync(target); } catch (err) { if (err.code === 'ENOENT') continue; throw err; }
    if (!st.isFile()) throw codedError('RESTORE_UNEXPECTED_NONFILE', 'Installed entry path is no longer a regular file: ' + inst.name);
    const cur = fs.readFileSync(target);
    const digest = sha256(cur);
    const matchingOriginal = journal.originals.find((o) => o.name.toLowerCase() === inst.name.toLowerCase());
    if (matchingOriginal && cur.length === matchingOriginal.bytes && digest === matchingOriginal.sha256) {
      // Desktop already holds the restored original at this name (idempotent restore).
      continue;
    }
    const role = ROLES.find((r) => r.displayName + '.url' === inst.name);
    const isOurInstalled = digest === inst.sha256 || (role && cur.equals(buildUrlBytes(role)));
    if (isOurInstalled) {
      fs.unlinkSync(target);
      actions.push({ type: 'removed-installed', name: inst.name, sha256: digest });
    } else {
      const rel = quarantine(target, inst.name);
      actions.push({ type: 'quarantined-displaced', name: inst.name, archiveRel: rel });
    }
  }

  for (const orig of journal.originals) {
    const target = path.join(desktopPath, orig.name);
    const bytes = originalBytes.get(orig.name.toLowerCase());
    let st = null;
    try { st = fs.lstatSync(target); } catch (err) { if (err.code !== 'ENOENT') throw err; }
    if (st) {
      if (!st.isFile()) throw codedError('RESTORE_UNEXPECTED_NONFILE', 'Original restore target is not a regular file: ' + orig.name);
      const cur = fs.readFileSync(target);
      if (cur.length === orig.bytes && sha256(cur) === orig.sha256) {
        actions.push({ type: 'already-restored', name: orig.name, bytes: orig.bytes, sha256: orig.sha256 });
        continue;
      }
      const rel = quarantine(target, orig.name);
      actions.push({ type: 'quarantined-displaced', name: orig.name, archiveRel: rel });
    }
    atomicWriteNew(target, bytes);
    const check = fs.readFileSync(target);
    if (check.length !== orig.bytes || sha256(check) !== orig.sha256) throw codedError('RESTORE_VERIFY_FAILED', 'Restored original verification failed for ' + orig.name);
    actions.push({ type: 'restored-original', name: orig.name, bytes: orig.bytes, sha256: orig.sha256 });
  }

  report.actions = actions;
  report.changed = actions.some((a) => a.type !== 'already-restored');
  report.result = report.changed ? 'restored' : 'already-restored';
  report.journal = { originals: journal.originals.length, installed: journal.installed.length, laterArchived: journal.laterArchived.length };
  return { report, exitCode: 0 };
}

// ---------------- CLI ----------------

const HELP = [
  'Stellar Lite desktop console entry installer (module A)',
  '',
  'Usage: node scripts/desktop-console-entry.mjs <preview|apply|verify|restore> [options]',
  '',
  '  preview  Show the read-only plan (no files/directories written).',
  '  apply    Archive owned legacy shortcuts and install/repair Cetus + Vela .url files.',
  '  verify   Read-only check: both fixed-loopback .url files installed, unique, backups intact.',
  '  restore  Remove installed .url files and restore first-seen archived originals.',
  '',
  'Options:',
  '  --archive-root <dir>  Backup/journal directory. Default: ' + DEFAULT_ARCHIVE_ROOT,
  '  --desktop <dir>       TEST/SIMULATION ONLY: use a fake desktop. Rejected if it is the real Known Folder.',
  '  --json                Accepted for scripts; output is always JSON.',
  '  --help                Show this help.',
  '',
  'The real run resolves the per-user Windows Desktop Known Folder itself; never pass --desktop there.',
  'Exit codes: 0 ok, 2 conflicts or verify not satisfied, 1 fatal error.',
].join('\n');

function parseArgs(argv) {
  const parsed = { command: null, desktopOverride: null, archiveRoot: null, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') { parsed.help = true; continue; }
    if (a === '--json') continue;
    if (a === '--desktop') {
      if (i + 1 >= argv.length) throw codedError('USAGE', '--desktop requires a directory argument.');
      parsed.desktopOverride = argv[++i]; continue;
    }
    if (a === '--archive-root') {
      if (i + 1 >= argv.length) throw codedError('USAGE', '--archive-root requires a directory argument.');
      parsed.archiveRoot = argv[++i]; continue;
    }
    if (a.startsWith('-')) throw codedError('USAGE', 'Unknown option: ' + a);
    if (parsed.command) throw codedError('USAGE', 'Unexpected extra argument: ' + a);
    parsed.command = a;
  }
  return parsed;
}

function main() {
  let parsed = null;
  try {
    parsed = parseArgs(process.argv.slice(2));
    if (parsed.help || !parsed.command) { process.stdout.write(HELP + '\n'); process.exitCode = parsed.help ? 0 : 1; return; }
    if (!['preview', 'apply', 'verify', 'restore'].includes(parsed.command)) throw codedError('USAGE', 'Unknown command: ' + parsed.command);
    const archiveRoot = parsed.archiveRoot ? path.resolve(parsed.archiveRoot) : DEFAULT_ARCHIVE_ROOT;
    const resolvedDesktop = resolveDesktop({ desktopOverride: parsed.desktopOverride });
    const opts = { desktopPath: resolvedDesktop.path, desktopSource: resolvedDesktop.source, archiveRoot };
    let result;
    if (parsed.command === 'preview') {
      const report = buildPlan(opts);
      result = { report, exitCode: report.ok ? 0 : 2 };
    } else if (parsed.command === 'apply') {
      result = cmdApply(opts);
    } else if (parsed.command === 'verify') {
      result = cmdVerify(opts);
    } else {
      result = cmdRestore(opts);
    }
    process.stdout.write(JSON.stringify(result.report, null, 2) + '\n');
    process.exitCode = result.exitCode;
  } catch (err) {
    const report = { ok: false, command: parsed ? parsed.command : null, error: { code: err?.code || 'ERROR', message: err?.message || String(err) } };
    if (err && err.rollbackErrors) report.error.rollbackErrors = err.rollbackErrors;
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
    process.exitCode = 1;
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) main();
