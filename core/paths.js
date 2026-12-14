import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const LITE_ROOT = path.resolve(__dirname, '..');

export function resolveDataDir(overrideDir = '') {
  const raw = String(overrideDir || process.env.STELLAR_LITE_HOME || '').trim();
  if (raw) return path.resolve(raw);
  return path.join(LITE_ROOT, 'data');
}

export function createPaths(dataDirOverride = '') {
  const root = LITE_ROOT;
  const dataDir = resolveDataDir(dataDirOverride);
  const paths = {
    root,
    dataDir,
    configFile: path.join(dataDir, 'config.json'),
    safetyFile: path.join(dataDir, 'safety-boundary.md'),
    charactersDir: path.join(dataDir, 'characters'),
    sessionsDir: path.join(dataDir, 'sessions'),
    inboxDir: path.join(dataDir, 'inbox'),
    stateDir: path.join(dataDir, 'state'),
    biliDir: path.join(dataDir, 'bili'),
    notepadDir: path.join(dataDir, 'notepad'),
    filesDir: path.join(dataDir, 'files'),
    mediaDir: path.join(dataDir, 'media'),
    artifactsDir: path.join(dataDir, 'artifacts'),
    logsDir: path.join(dataDir, 'logs'),
    backupsDir: path.join(dataDir, 'backups'),
    editBackupsDir: path.join(dataDir, 'backups', 'edits'),
    dbBackupsDir: path.join(dataDir, 'backups', 'snapshots'),
    publicDir: path.join(root, 'console', 'public'),
  };
  return paths;
}

export function ensureDataDirs(paths = createPaths()) {
  const dirs = [
    paths.dataDir,
    paths.charactersDir,
    paths.sessionsDir,
    paths.inboxDir,
    paths.stateDir,
    paths.biliDir,
    paths.notepadDir,
    paths.filesDir,
    paths.mediaDir,
    paths.artifactsDir,
    paths.logsDir,
    paths.backupsDir,
    paths.editBackupsDir,
    paths.dbBackupsDir,
  ];
  for (const d of dirs) {
    fs.mkdirSync(d, { recursive: true });
  }
  return paths;
}

export function characterPaths(paths, characterId = 'deepseek') {
  const safeId = String(characterId || 'deepseek').replace(/[^a-zA-Z0-9_-]/g, '_') || 'deepseek';
  const dir = path.join(paths.charactersDir, safeId);
  const memoryDir = path.join(dir, 'memory');
  return {
    id: safeId,
    dir,
    personaFile: path.join(dir, 'persona.md'),
    toneFile: path.join(dir, 'persona.tone.md'),
    dailyFile: path.join(dir, 'persona.daily.md'),
    scenesDir: path.join(dir, 'persona.scenes'),
    memoryDir,
    memoryDbFile: path.join(memoryDir, 'memory.db'),
  };
}
