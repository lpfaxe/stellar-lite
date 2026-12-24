import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { assertValidDataDir, createPaths } from '../core/paths.js';
import { resolveInstanceIdentity } from '../core/instances/registry.js';
import { readLocalRegistry } from './local-runtime.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const ROLE_PLANS = Object.freeze({
  cetus: { id: 'cetus', name: 'Cetus', port: 3400, snowlumaWsPort: 3003 },
  vela: { id: 'vela', name: 'Vela', port: 3410, snowlumaWsPort: 3001 },
});
// Provide only the two QQ identities from a private local JSON file; the template itself has no account IDs.
export function resolveRolePlans(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw fail('ROLE_PLANS_REQUIRED', 'provide a private role-plans JSON with cetus.qqUin and vela.qqUin');
  const plans = Object.fromEntries(Object.entries(ROLE_PLANS).map(([id, plan]) => {
    const qqUin = input[id]?.qqUin;
    if (typeof qqUin !== 'string' || !/^[1-9]\d{4,11}$/.test(qqUin)) throw fail('ROLE_PLANS_INVALID', 'invalid QQ identity for role ' + id);
    return [id, Object.freeze({ ...plan, qqUin })];
  }));
  if (plans.cetus.qqUin === plans.vela.qqUin) throw fail('ROLE_PLANS_INVALID', 'role QQ identities must be distinct');
  return Object.freeze(plans);
}
const TRANSIENT_CONSOLE_STATE = ['console-token', 'panel-token.txt', 'panel-sessions.json', 'panel-login-codes.json', 'remote-allow.json'];
const ALLOWED_CONFIG_DIFF = [
  /^\/console\/(host|port|trustProxy|cookieName|instanceId|remoteUrl|instancesFile|passphrase)$/,
  /^\/tieba\/(pythonPath|browserPath)$/,
  /^\/town\/bridge\/pluginLib$/,
];
function fail(code, message) { const err = new Error(message); err.code = code; return err; }
function isInside(parent, child) { const rel = path.relative(path.resolve(parent), path.resolve(child)); return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel)); }
export function sha256File(file) { return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'); }
function readJson(file) { return JSON.parse(fs.readFileSync(file, 'utf8')); }
function atomicJson(file, value) { fs.mkdirSync(path.dirname(file), { recursive: true }); const tmp = file + '.tmp-' + process.pid; fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', 'utf8'); fs.renameSync(tmp, file); }
export function runtimeDependencies(repoRoot = ROOT) {
  const pythonExe = path.join(repoRoot, 'data', 'state', 'tieba', 'venv', 'Scripts', 'python.exe');
  const edgeCandidates = [
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  ];
  const edgeExe = edgeCandidates.find((p) => fs.existsSync(p)) || '';
  const pluginLib = path.join(repoRoot, 'vendor', 'fishbowl-town', 'lib');
  return { pythonExe, edgeExe, pluginLib };
}
function assertRuntimeDependencies(deps) {
  for (const [label, file] of [['Tieba Python venv', deps.pythonExe], ['Edge browser', deps.edgeExe], ['Town town-client.js', path.join(deps.pluginLib, 'town-client.js')]]) {
    if (!file || !fs.existsSync(file)) throw fail('DEPENDENCY_MISSING', label + ' missing: ' + (file || '(not found)'));
  }
}
export function treeManifest(root) {
  const rows = [];
  function walk(dir) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const abs = path.join(dir, ent.name); const stat = fs.lstatSync(abs);
      if (stat.isSymbolicLink()) throw fail('SYMLINK_UNSUPPORTED', 'snapshot contains a symlink/alias: ' + path.relative(root, abs));
      if (stat.isDirectory()) walk(abs);
      else if (stat.isFile()) rows.push({ rel: path.relative(root, abs).replace(/\\/g, '/'), bytes: stat.size });
      else throw fail('UNEXPECTED_FILE_TYPE', 'unsupported file type: ' + path.relative(root, abs));
    }
  }
  walk(root);
  return { files: rows.length, bytes: rows.reduce((n, x) => n + x.bytes, 0), entriesSha256: crypto.createHash('sha256').update(rows.map((x) => x.rel + '\0' + x.bytes).join('\n')).digest('hex') };
}
function diffPaths(a, b, prefix = '') {
  if (a && b && typeof a === 'object' && typeof b === 'object' && !Array.isArray(a) && !Array.isArray(b)) {
    const out = [];
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
      const p = prefix + '/' + String(key).replace(/~/g, '~0').replace(/\//g, '~1');
      if (!(key in a) || !(key in b)) out.push(p); else out.push(...diffPaths(a[key], b[key], p));
    }
    return out;
  }
  return JSON.stringify(a) === JSON.stringify(b) ? [] : [prefix || '/'];
}
function stringsWithLinuxRoots(value, where = '') {
  const hits = [];
  if (typeof value === 'string') { if (/\/(?:var\/lib\/stellar-lite|opt\/stellar-lite)(?:\/|\b)/.test(value)) hits.push(where); }
  else if (value && typeof value === 'object') for (const [k, v] of Object.entries(value)) hits.push(...stringsWithLinuxRoots(v, where + '/' + k));
  return hits;
}
function runtimeRefEligible(rel) {
  return rel === 'state/stickers.json'
    || /^bili\/video-index\/[^/]+\/manifest\.json$/.test(rel)
    || /^bili\/watch-pool\/[^/]+\/index\.json$/.test(rel)
    || /^qzone\/seen-pool\/[^/]+\/index\.json$/.test(rel)
    || /^sessions\/[^/]+\.json(?:l)?$/.test(rel);
}
function adaptRuntimeReferences(root, { role, oldRoot, newHome, apply }) {
  const files = [];
  (function walk(dir, relBase) { for (const ent of fs.readdirSync(dir, { withFileTypes: true })) { const rel = relBase ? relBase + '/' + ent.name : ent.name; const abs = path.join(dir, ent.name); if (ent.isDirectory()) walk(abs, rel); else if (ent.isFile() && runtimeRefEligible(rel)) files.push({ abs, rel }); } })(root, '');
  const pattern = new RegExp(oldRoot.replace(/[.*+?^$()|[\]{}\\]/g, '\\$&') + '(?=[\\\\/]|$)', 'g');
  const result = [];
  for (const { abs, rel } of files.sort((a, b) => a.rel.localeCompare(b.rel))) {
    const raw = fs.readFileSync(abs, 'utf8'); let count = 0;
    const visit = (value) => {
      if (typeof value === 'string') { const next = value.replace(pattern, () => newHome); if (next !== value) count++; return next; }
      if (Array.isArray(value)) return value.map(visit);
      if (value && typeof value === 'object') { const out = {}; for (const [k, v] of Object.entries(value)) out[k] = visit(v); return out; }
      return value;
    };
    if (rel.endsWith('.jsonl')) {
      const lines = raw.split(/\r?\n/).map((line) => { if (!line.trim()) return line; const obj = JSON.parse(line); return JSON.stringify(visit(obj)); });
      if (count && apply) fs.writeFileSync(abs, lines.join('\n'), 'utf8');
    } else {
      const obj = JSON.parse(raw); const next = visit(obj);
      if (count && apply) fs.writeFileSync(abs, JSON.stringify(next, null, 2) + '\n', 'utf8');
    }
    if (count) result.push({ file: rel, stringsRewritten: count, fromRoleRoot: oldRoot });
  }
  return result;
}
export function auditSqlite(root) {
  const results = [];
  const files = [];
  (function walk(dir) { for (const ent of fs.readdirSync(dir, { withFileTypes: true })) { const abs = path.join(dir, ent.name); if (ent.isDirectory()) walk(abs); else if (ent.isFile()) files.push(abs); } })(root);
  for (const file of files.sort()) {
    const fd = fs.openSync(file, 'r'); const header = Buffer.alloc(16); let n = 0; try { n = fs.readSync(fd, header, 0, 16, 0); } finally { fs.closeSync(fd); }
    if (n !== 16 || header.toString('utf8') !== 'SQLite format 3\0') continue;
    let db;
    try {
      db = new DatabaseSync(file, { readOnly: true });
      db.exec('PRAGMA query_only = ON');
      const check = db.prepare('PRAGMA integrity_check').all().map((row) => Object.values(row)[0]);
      if (check.length !== 1 || check[0] !== 'ok') throw new Error('integrity_check returned ' + JSON.stringify(check));
      const tables = {};
      for (const row of db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()) {
        const name = row.name; tables[name] = Number(db.prepare('SELECT COUNT(*) AS n FROM "' + name.replace(/"/g, '""') + '"').get().n);
      }
      results.push({ file: path.relative(root, file).replace(/\\/g, '/'), sha256: sha256File(file), integrity: 'ok', tables });
    } catch (err) { throw fail('SQLITE_CHECK_FAILED', path.relative(root, file) + ': ' + String(err.message || err)); }
    finally { try { db?.close(); } catch {} }
  }
  return results;
}
function instanceRegistryEntries(home, now, plans) {
  return Object.values(plans).map((plan) => ({
    id: plan.id, name: plan.name, consoleUrl: 'http://127.0.0.1:' + plan.port, probeUrl: plan.port,
    qqUin: plan.qqUin, dataDir: path.join(path.dirname(home), plan.id),
    role: plan.id === 'cetus' ? '本地主实例' : '原版迁移本地实例',
    note: '直连本机 SnowLuma ' + (plan.snowlumaWsPort - 1) + '/' + plan.snowlumaWsPort, updatedAt: now,
  }));
}
function plannedLocalRegistry(home, existing, plans) {
  const ports = { cetus: plans.cetus.port, vela: plans.vela.port };
  const rows = Object.values(plans).map((plan) => ({ id: plan.id, name: plan.name, home: path.join(path.dirname(home), plan.id), port: ports[plan.id], qqUin: plan.qqUin, autostart: false }));
  if (existing) {
    if (!existing || !Array.isArray(existing.instances)) throw fail('LOCAL_REGISTRY_INVALID', 'existing local registry has no instances array');
    for (const want of rows) {
      const found = existing.instances.find((row) => row.id === want.id);
      if (!found) existing.instances.push(want);
      else if (path.resolve(String(found.home || '')) !== want.home || Number(found.port) !== want.port || String(found.qqUin) !== want.qqUin) throw fail('LOCAL_REGISTRY_CONFLICT', 'existing local registry does not match role ' + want.id);
    }
    return existing;
  }
  return { version: 1, instances: rows, updatedAt: Date.now() };
}
export function prepareRole({ role, source, home, repoRoot = ROOT, registryFile = path.join(repoRoot, 'local-instances.json'), apply = false, deps = runtimeDependencies(repoRoot), rolePlans }) {
  const plans = resolveRolePlans(rolePlans);
  const plan = plans[String(role || '').toLowerCase()];
  if (!plan) throw fail('ROLE_REQUIRED', 'role must be cetus or vela');
  source = path.resolve(assertValidDataDir(source, 'source')); home = path.resolve(assertValidDataDir(home, 'home'));
  if (!fs.existsSync(source) || !fs.statSync(source).isDirectory()) throw fail('SOURCE_MISSING', 'source data root does not exist: ' + source);
  if (path.basename(home).toLowerCase() !== plan.id) throw fail('HOME_NAME_INVALID', 'home basename must equal the role id: ' + home);
  if (isInside(repoRoot, home)) throw fail('HOME_INSIDE_REPO', 'live home must be outside repo, never historical data/data-vela: ' + home);
  if (isInside(home, source) || isInside(source, home)) throw fail('HOME_NESTED', 'source and home must be disjoint');
  if (fs.existsSync(home)) throw fail('HOME_EXISTS', 'target already exists; refusing to overwrite live local data: ' + home);
  assertRuntimeDependencies(deps);
  const configFile = path.join(source, 'config.json');
  if (!fs.existsSync(configFile)) throw fail('CONFIG_MISSING', 'snapshot missing config.json: ' + source);
  const before = readJson(configFile);
  if (String(before.characterId || '').toLowerCase() !== plan.id) throw fail('ROLE_MISMATCH', 'snapshot characterId does not match requested role');
  if (String(before.selfName || '').toLowerCase() !== plan.id) throw fail('ROLE_MISMATCH', 'snapshot selfName does not match requested role');
  const cfg = structuredClone(before);
  cfg.console = { ...(cfg.console || {}), host: '127.0.0.1', port: plan.port, trustProxy: false, instanceId: plan.id, cookieName: 'sl_sess_' + plan.id, passphrase: '', instancesFile: '', remoteUrl: '' };
  if (cfg.tieba && cfg.tieba.enabled !== false) cfg.tieba = { ...cfg.tieba, pythonPath: deps.pythonExe, browserPath: deps.edgeExe };
  if (!cfg.town?.bridge) throw fail('TOWN_CONFIG_MISSING', 'snapshot missing town.bridge config');
  cfg.town.bridge.pluginLib = deps.pluginLib;
  const changedConfigPaths = diffPaths(before, cfg);
  const unexpected = changedConfigPaths.filter((p) => !ALLOWED_CONFIG_DIFF.some((re) => re.test(p)));
  if (unexpected.length) throw fail('CONFIG_UNEXPECTED_DIFF', 'refusing unexpected config edits: ' + unexpected.join(', '));
  const leftoverLinux = stringsWithLinuxRoots(cfg);
  if (leftoverLinux.length) throw fail('LINUX_PATH_REMAINS', 'config still references Linux paths: ' + leftoverLinux.join(', '));
  const identity = resolveInstanceIdentity(cfg, createPaths(home), plan.port);
  if (identity.id !== plan.id || identity.characterId !== plan.id || identity.port !== plan.port || identity.cookieName !== 'sl_sess_' + plan.id) throw fail('IDENTITY_MISMATCH', 'resolved identity/port/cookie mismatch for ' + plan.id);
  if (cfg.snowluma?.enabled && String(cfg.snowluma.targetUin || '') !== plan.qqUin) throw fail('SNOWLUMA_ID_MISMATCH', 'snowluma targetUin does not match role ' + plan.id);
  const removed = TRANSIENT_CONSOLE_STATE.filter((name) => fs.existsSync(path.join(source, 'state', name)));
  const now = new Date().toISOString();
  const instances = { version: 1, updatedAt: now, instances: instanceRegistryEntries(home, now, plans) };
  let existingLocal = null;
  if (fs.existsSync(registryFile)) existingLocal = readJson(registryFile);
  const localRegistry = plannedLocalRegistry(home, existingLocal, plans);
  const beforeTree = treeManifest(source);
  const beforeDb = auditSqlite(source);
  const oldRoot = plan.id === 'cetus' ? '/var/lib/stellar-lite' : '/var/lib/stellar-lite-vela';
  const runtimeReferences = adaptRuntimeReferences(source, { role: plan.id, oldRoot, newHome: home, apply });
  const report = { schema: 1, role: plan.id, adaptedAt: now, sourceConfigSha256: sha256File(configFile), changedConfigPaths, removedTransientStateFiles: removed, rewrittenRuntimeReferences: runtimeReferences, beforeTree, sqliteChecked: beforeDb.length, preservedSections: Object.keys(before).filter((k) => !['console', 'tieba', 'town'].includes(k)) };
  if (!apply) return { ok: true, dryRun: true, role: plan.id, source, home, planned: report, registryFile, sqlite: beforeDb };
  atomicJson(configFile, cfg); // staged copy only; raw cold snapshot remains unchanged
  for (const name of removed) fs.rmSync(path.join(source, 'state', name), { force: true });
  atomicJson(path.join(source, 'instances.json'), instances);
  atomicJson(path.join(source, 'state', 'local-migration-adapter.json'), report);
  atomicJson(registryFile, localRegistry);
  const afterDb = auditSqlite(source);
  if (JSON.stringify(beforeDb) !== JSON.stringify(afterDb)) throw fail('SQLITE_CHANGED_BY_ADAPTER', 'SQLite snapshots changed during config adaptation');
  fs.mkdirSync(path.dirname(home), { recursive: true });
  if (fs.existsSync(home)) throw fail('HOME_EXISTS', 'target appeared during staging; refusing to overwrite: ' + home);
  fs.renameSync(source, home);
  const check = readLocalRegistry(registryFile);
  const found = check.instances.find((x) => x.id === plan.id);
  if (!found || found.home !== home || !fs.existsSync(path.join(home, 'config.json'))) throw fail('PROMOTION_CHECK_FAILED', 'prepared registry/home does not verify after promotion');
  const afterIdentity = resolveInstanceIdentity(readJson(path.join(home, 'config.json')), createPaths(home), plan.port);
  if (afterIdentity.id !== plan.id || afterIdentity.characterId !== plan.id || afterIdentity.port !== plan.port) throw fail('PROMOTION_IDENTITY_MISMATCH', 'identity failed after promotion');
  return { ok: true, dryRun: false, role: plan.id, home, registryFile, prepared: report, sqlite: afterDb, identity: { id: afterIdentity.id, characterId: afterIdentity.characterId, selfName: afterIdentity.selfName, port: afterIdentity.port, cookieName: afterIdentity.cookieName } };
}
export function parseArgs(argv) {
  const args = { apply: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--apply') args.apply = true;
    else if (['--role', '--source', '--home', '--registry', '--plans'].includes(a)) { if (!argv[i + 1]) throw fail('ARG_MISSING', a + ' needs a value'); args[a.slice(2)] = argv[++i]; }
    else throw fail('ARG_UNKNOWN', 'unknown argument: ' + a);
  }
  return args;
}
async function main() {
  const rawArgs = process.argv.slice(2);
  const args = parseArgs(rawArgs[0] === 'prepare' ? rawArgs.slice(1) : rawArgs);
  if (!args.role || !args.source || !args.home || !args.plans) throw fail('USAGE', 'prepare --role cetus|vela --source <extracted staged data root> --home <new live dir> --plans <private-local-json> [--apply] [--registry <file>]');
  let rolePlans;
  try { rolePlans = readJson(path.resolve(args.plans)); } catch { throw fail('ROLE_PLANS_INVALID', 'could not read private role-plans JSON'); }
  const out = prepareRole({ rolePlans, role: args.role, source: args.source, home: args.home, registryFile: args.registry || path.join(ROOT, 'local-instances.json'), apply: args.apply });
  console.log(JSON.stringify(out, null, 2));
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch((err) => { console.error('[' + (err.code || 'MIGRATE_FAILED') + '] ' + String(err.message || err)); process.exitCode = 1; });
