// Isolated fixture server for real-browser console UI verification.
// Temporary home only; random loopback port; synthetic token; no production data.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = process.env.STELLAR_LITE_ROOT || path.resolve(here, '..');
const { startConsoleServer } = await import(pathToFileURL(path.join(root, 'console', 'server.mjs')).href);
const { NotesStore } = await import(pathToFileURL(path.join(root, 'core', 'notes', 'store.js')).href);

const mode = String(process.env.UI_REAL_MODE || 'enabled');
const enabled = mode !== 'disabled';
const applyEnabled = mode === 'enabled';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'stellar-console-ui-real-'));
const dataDir = path.join(tmp, 'data');
const stateDir = path.join(tmp, 'state');
const publicDir = path.join(root, 'console', 'public'); // real static frontend files
fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(stateDir, { recursive: true });
const syntheticPassphrase = crypto.randomBytes(24).toString('hex');
const passwordFile = path.join(tmp, 'synthetic-password.txt');
fs.writeFileSync(passwordFile, syntheticPassphrase + '\n', { mode: 0o600 });

const cfg = {
  characterId: 'cetus', selfName: 'Cetus', accent: '#3694e0',
  console: { instanceId: 'cetus', cookieName: 'sl_ui_real_session', host: '127.0.0.1', port: 0, passphrase: syntheticPassphrase },
  qq: { enabled: false }, snowluma: { enabled: false },
};
// disabled mode intentionally omits notesOrganize so the real default (off) is exercised.
if (enabled) cfg.notesOrganize = { enabled: true, applyEnabled, maxGroupsPerWeek: 5, staleDays: 90, summaryLimit: 3, summaryMaxChars: 800 };
const noop = () => {};
const app = {
  getConfig: () => cfg,
  paths: { root: tmp, dataDir, stateDir, publicDir },
  logger: { info: noop, warn: noop, error: noop, audit: noop },
  eventBus: { status: () => ({}) }, memoryService: { stats: () => ({ topics: 0 }) }, qqWs: { status: () => ({}) },
  onebot: { checkLoginStatus: async () => ({ ok: false, enabled: false, loggedIn: false }) },
};

// Synthetic notes in the real NotesStore layout. All prose/ids are fixtures.
const store = new NotesStore({ root: path.join(dataDir, 'cetus-notes') });
const now = Date.now(); const DAY = 86400000;
function age(id, createdAt, updatedAt) {
  const idx = store._readIndex(); const e = idx.notes.find(n => n.id === id); if (!e) throw new Error('fixture note missing');
  e.createdAt = createdAt; e.updatedAt = updatedAt; store._writeIndex(idx);
}
function saveFixture(fields) {
  const r = store.save({ origin: 'self', author: 'Cetus', kind: 'note', ...fields });
  if (!r.ok || !r.created) throw new Error('fixture seed failed: ' + JSON.stringify(r));
  return r.note.id;
}
const staleA = saveFixture({ title: '合成咖啡偏好', text: 'Cetus 的咖啡偏好记录：只喝美式咖啡，不加糖，通常下午三点左右喝。', sourceRefs: ['fixture:coffee-source-A'] });
const staleB = saveFixture({ title: '合成咖啡偏好', text: 'Cetus 的咖啡偏好记录：只喝美式咖啡，不加糖，通常下午三点左右喝。\n周末会换成低因美式。', sourceRefs: ['fixture:coffee-source-B', 'fixture:coffee-source-A'] });
age(staleA, now - 104 * DAY, now - 101 * DAY); age(staleB, now - 100 * DAY, now - 95 * DAY);
const dupBase = '合成整理记录：这是一段完全合成的重复副本，用来验证候选理由与可撤销归档。';
const dupA = saveFixture({ title: '合成整理记录 副本0', text: dupBase + ' ', sourceRefs: ['fixture:dedupe-source-A'] });
const dupB = saveFixture({ title: '合成整理记录 副本1', text: dupBase + '  ', sourceRefs: ['fixture:dedupe-source-B'] });
const fixture = { mode, enabled, applyEnabled, originalIds: [staleA, staleB, dupA, dupB], staleIds: [staleA, staleB], duplicateIds: [dupA, dupB], titles: ['合成咖啡偏好', '合成咖啡偏好', '合成整理记录 副本0', '合成整理记录 副本1'] };

const srv = await startConsoleServer(app, { portOverride: 0, hostOverride: '127.0.0.1' });
let closing = false;
async function shutdown() {
  if (closing) return; closing = true;
  try { await Promise.race([srv.close(), new Promise(r => setTimeout(r, 1500))]); } catch {}
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  process.exit(0);
}
process.on('SIGINT', shutdown); process.on('SIGTERM', shutdown);
process.stdin.resume();
process.stdin.on('data', (d) => { if (String(d).includes('stop')) void shutdown(); });
process.stdin.on('end', () => void shutdown());
process.stdout.write('UI_REAL_SERVER_READY ' + JSON.stringify({ url: srv.url, tmpDir: tmp, passwordFile, mode, fixture }) + '\n');
