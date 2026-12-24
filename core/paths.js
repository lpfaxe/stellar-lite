import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const LITE_ROOT = path.resolve(__dirname, '..');

const UNEXPANDED_ENV_RE = /%[A-Za-z_][A-Za-z0-9_]*%|\$\{[A-Za-z_][A-Za-z0-9_]*\}|\$[A-Za-z_][A-Za-z0-9_]*/;

export function assertValidDataDir(value, label = 'dataDir') {
  if (typeof value !== 'string') {
    const desc = value === undefined ? 'undefined' : value === null ? 'null' : `${typeof value} (${String(value).slice(0, 64)})`;
    throw new TypeError(`[paths] ${label} 必须是非空字符串，实际收到 ${desc}`);
  }
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error(`[paths] ${label} 不能为空字符串`);
  }
  if (trimmed.includes('[object ')) {
    throw new Error(`[paths] ${label} 非法（包含 "[object "，疑似传入了对象）：${trimmed.slice(0, 120)}`);
  }
  const noTrailSep = trimmed.replace(/[\\/]+$/, '');
  if (noTrailSep === 'undefined' || trimmed.endsWith('undefined') || noTrailSep.endsWith('undefined')) {
    throw new Error(`[paths] ${label} 非法（以 "undefined" 结尾）：${trimmed.slice(0, 120)}`);
  }
  if (UNEXPANDED_ENV_RE.test(trimmed)) {
    throw new Error(`[paths] ${label} 非法（包含未展开的环境变量）：${trimmed.slice(0, 120)}`);
  }
  return trimmed;
}

export function resolveDataDir(overrideDir) {
  if (arguments.length > 0) {
    return path.resolve(assertValidDataDir(overrideDir, 'overrideDir'));
  }
  const envRaw = process.env.STELLAR_LITE_HOME;
  if (envRaw !== undefined && envRaw !== '') {
    return path.resolve(assertValidDataDir(envRaw, 'STELLAR_LITE_HOME'));
  }
  return path.join(LITE_ROOT, 'data');
}

export function createPaths(dataDirOverride) {
  const root = LITE_ROOT;
  const dataDir = arguments.length > 0 ? resolveDataDir(dataDirOverride) : resolveDataDir();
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
  if (!paths || typeof paths !== 'object') {
    throw new TypeError(`[paths] ensureDataDirs 需要 paths 对象，实际收到 ${paths === null ? 'null' : typeof paths}`);
  }
  assertValidDataDir(paths.dataDir, 'paths.dataDir');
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
