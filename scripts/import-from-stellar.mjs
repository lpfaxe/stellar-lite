import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPaths, ensureDataDirs, characterPaths, LITE_ROOT } from '../core/paths.js';
import { backupFileBeforeEdit, atomicWriteJson } from '../core/config.js';
import { readConfig, saveConfigPatch } from '../core/config.js';

function copyWithBackup(src, dst, backupsDir) {
  if (!fs.existsSync(src)) return false;
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  if (fs.existsSync(dst)) backupFileBeforeEdit(dst, backupsDir);
  fs.copyFileSync(src, dst);
  return true;
}

function defaultOldStellarRepo() {
  const candidates = [
    process.env.STELLAR_SOURCE_REPO,
    path.resolve(LITE_ROOT, '..', 'stellar'),
  ].filter(Boolean);
  return candidates.find((p) => fs.existsSync(p)) || candidates[0];
}

export function importFromOldStellar(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const {
    dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh'),
    oldStellarRepo = defaultOldStellarRepo(),
  } = opts;
  const paths = ensureDataDirs(Object.hasOwn(opts, 'targetDataDir') ? createPaths(opts.targetDataDir) : createPaths());
  const cfg = readConfig(paths);
  const charId = cfg.characterId || 'deepseek';
  const cp = characterPaths(paths, charId);
  const srcDshStellar = path.join(dshHome, 'stellar');
  const results = { imported: [], skipped: [] };

  // 1) 角色卡（只读复制）
  const candidatePersonas = [
    path.join(srcDshStellar, 'characters', charId, 'persona.md'),
    path.join(oldStellarRepo, 'roles', `${charId}.md`),
  ];
  const srcPersona = candidatePersonas.find((p) => fs.existsSync(p));
  if (srcPersona && copyWithBackup(srcPersona, cp.personaFile, paths.editBackupsDir)) {
    results.imported.push({ item: 'persona.md', from: srcPersona, to: cp.personaFile });
  } else {
    results.skipped.push('persona.md');
  }

  // 2) SQLite 记忆库副本（连同 WAL 若存在一并只读复制）
  const srcDb = path.join(srcDshStellar, 'characters', charId, 'memory', 'memory.db');
  if (fs.existsSync(srcDb)) {
    copyWithBackup(srcDb, cp.memoryDbFile, paths.editBackupsDir);
    for (const suf of ['-wal', '-shm']) {
      if (fs.existsSync(srcDb + suf)) {
        try { fs.copyFileSync(srcDb + suf, cp.memoryDbFile + suf); } catch {}
      }
    }
    results.imported.push({ item: 'memory.db', from: srcDb, to: cp.memoryDbFile });
  } else {
    results.skipped.push('memory.db');
  }

  // 3) 表情包 / 黑话 / 通讯录 / 待办（只读复制）
  const stateCopies = [
    [path.join(oldStellarRepo, 'state', 'stickers.json'), path.join(paths.stateDir, 'stickers.json'), 'stickers.json'],
    [path.join(oldStellarRepo, 'state', 'slang.json'), path.join(paths.stateDir, 'slang.json'), 'slang.json'],
    [path.join(srcDshStellar, 'contacts.json'), path.join(paths.stateDir, 'contacts.json'), 'contacts.json'],
    [path.join(srcDshStellar, 'state', 'todos.json'), path.join(paths.stateDir, 'todos.json'), 'todos.json'],
  ];
  for (const [src, dst, label] of stateCopies) {
    if (copyWithBackup(src, dst, paths.editBackupsDir)) {
      results.imported.push({ item: label, from: src, to: dst });
    } else {
      results.skipped.push(label);
    }
  }

  // 4) 基础非密钥配置字段（ownerQQ / selfName / snowluma.homeDir）
  const oldCfgFile = path.join(oldStellarRepo, 'config.json');
  if (fs.existsSync(oldCfgFile)) {
    try {
      const oldCfg = JSON.parse(fs.readFileSync(oldCfgFile, 'utf8'));
      const patch = {};
      if (oldCfg.ownerQQ) patch.ownerQQ = String(oldCfg.ownerQQ);
      if (oldCfg.snowluma?.homeDir) patch.snowluma = { homeDir: String(oldCfg.snowluma.homeDir) };
      if (Object.keys(patch).length) {
        saveConfigPatch(paths, patch);
        results.imported.push({ item: 'config(ownerQQ/snowluma.homeDir)', from: oldCfgFile, to: paths.configFile });
      }
    } catch {}
  }

  atomicWriteJson(path.join(paths.stateDir, 'last-import.json'), { at: Date.now(), ...results });
  return results;
}

if (process.argv[1] && path.basename(process.argv[1]) === 'import-from-stellar.mjs') {
  const res = importFromOldStellar();
  console.log(JSON.stringify(res, null, 2));
}
