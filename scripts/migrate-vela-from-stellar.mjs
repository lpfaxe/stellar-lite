#!/usr/bin/env node
/**
 * Read-only import of legacy Stellar's per-role storage into a new isolated Lite data directory.
 * Backups and SQLite integrity checks precede writes. Credentials are excluded and output
 * channels are disabled. Requires explicit source, destination, backup and private role plan.
 * CLI defaults to dry-run; --apply authorizes the migration into a new directory.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { DatabaseSync, backup as sqliteBackup } from 'node:sqlite';
import { LITE_ROOT, createPaths, ensureDataDirs, characterPaths } from '../core/paths.js';
import { atomicWriteJson, atomicWriteText, backupFileBeforeEdit, loadDefaultConfig } from '../core/config.js';
import { openDb, closeDb } from '../core/memory/memory-db-conn.js';
import { normalizeWakeConfig } from '../core/social-v2/store.js';
import { defaultMindState } from '../core/mind/store.js';
import { NotesStore } from '../core/notes/store.js';
import {
  readInstancesRegistry,
  saveInstancesRegistry,
  normalizeInstanceEntry,
} from '../core/instances/registry.js';

const EXCLUDED_DESC = [
  'bili/credentials.json (B站凭据)',
  'state/net-autoconnect.cred (网络凭据)',
  'state/panel-token* / panel-sessions* / console-token (控制台会话与令牌)',
  'characters/deepseek/snapshots/',
  'characters/deepseek/memory/memory-card-full.jsonl',
  'characters/deepseek/memory/vector-memory-index/',
  'characters/deepseek/bili/vlog/',
  'bin/',
  '*.log / context-telemetry-*.jsonl / *.tmp* (运行日志与遥测)',
];

function stampMinute() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  const buf = fs.readFileSync(filePath);
  hash.update(buf);
  return { sha256: hash.digest('hex'), bytes: buf.length };
}

function copyFileChecked(src, dst) {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
  const a = sha256File(src);
  const b = sha256File(dst);
  return {
    src,
    dst,
    bytes: a.bytes,
    dstBytes: b.bytes,
    sha256: a.sha256,
    dstSha256: b.sha256,
    match: a.bytes === b.bytes && a.sha256 === b.sha256,
  };
}

function listTablesAndCounts(db) {
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '%_fts%' ORDER BY name")
    .all()
    .map((r) => r.name);
  const counts = {};
  for (const t of tables) {
    counts[t] = Number(db.prepare(`SELECT COUNT(*) AS c FROM "${t}"`).get()?.c || 0);
  }
  return counts;
}

export async function snapshotSqliteReadOnly(srcDb, dstDb) {
  if (!fs.existsSync(srcDb)) throw new Error(`源 SQLite 文件不存在：${srcDb}`);
  fs.mkdirSync(path.dirname(dstDb), { recursive: true });
  for (const suf of ['', '-wal', '-shm']) {
    try { if (fs.existsSync(dstDb + suf)) fs.unlinkSync(dstDb + suf); } catch {}
  }

  const srcConn = new DatabaseSync(srcDb, { readOnly: true });
  let srcCounts = {};
  try {
    srcCounts = listTablesAndCounts(srcConn);
    let vacuumed = false;
    try {
      srcConn.exec(`VACUUM INTO '${dstDb.replace(/'/g, "''")}'`);
      vacuumed = true;
    } catch {
      vacuumed = false;
    }
    if (!vacuumed) {
      if (typeof sqliteBackup !== 'function') {
        throw new Error('VACUUM INTO 失败且当前 Node 不支持 node:sqlite backup()');
      }
      await sqliteBackup(srcConn, dstDb);
    }
  } finally {
    try { srcConn.close(); } catch {}
  }

  const dstConn = new DatabaseSync(dstDb, { readOnly: true });
  try {
    const chk = dstConn.prepare('PRAGMA integrity_check').get();
    const integrity = chk?.integrity_check || Object.values(chk || {})[0] || '';
    if (String(integrity).toLowerCase() !== 'ok') {
      throw new Error(`SQLite 快照完整性校验失败 (${dstDb}): ${integrity}`);
    }
    const dstCounts = listTablesAndCounts(dstConn);
    for (const [tbl, cnt] of Object.entries(srcCounts)) {
      if (dstCounts[tbl] !== cnt) {
        throw new Error(`SQLite 快照行数不一致 ${tbl}: src=${cnt}, dst=${dstCounts[tbl]}`);
      }
    }
    const digest = sha256File(dstDb);
    return {
      srcDb,
      dstDb,
      integrity: 'ok',
      bytes: digest.bytes,
      sha256: digest.sha256,
      tableCounts: dstCounts,
    };
  } finally {
    try { dstConn.close(); } catch {}
  }
}

function normPathCmp(p) {
  return path.resolve(String(p || '')).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

function isInsideOrEqual(target, base) {
  const t = normPathCmp(target);
  const b = normPathCmp(base);
  return t === b || t.startsWith(b + '/');
}

function assertSafePaths({ targetDataDir, sourceDshDir, sourceRepoDir, backupDir }) {
  const defaultLiteData = path.join(LITE_ROOT, 'data');
  if (!targetDataDir) throw new Error('targetDataDir 不能为空');
  if (normPathCmp(targetDataDir) === normPathCmp(defaultLiteData)) {
    throw new Error('禁止将角色迁移写入 默认 data/ 目录，请使用独立目录如 独立数据目录');
  }
  if (isInsideOrEqual(targetDataDir, sourceDshDir) || isInsideOrEqual(targetDataDir, sourceRepoDir)) {
    throw new Error('禁止将目标目录写入原版 Stellar 源目录内部');
  }
  if (isInsideOrEqual(backupDir, sourceDshDir) || isInsideOrEqual(backupDir, sourceRepoDir)) {
    throw new Error('禁止将备份目录写入原版 Stellar 源目录内部');
  }
}

function readJsonSafe(filePath, fallback = null) {
  if (!filePath || !fs.existsSync(filePath)) return fallback;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function isSensitiveOrJunkName(relPosix) {
  const low = relPosix.toLowerCase();
  if (/(?:^|\/)(?:credentials\.json|net-autoconnect\.cred|console-token|panel-token(?:\.txt)?|panel-sessions\.json|panel-login-codes\.json)$/.test(low)) {
    return true;
  }
  if (/(?:^|\/)(?:snapshots|vector-memory-index|vlog|bin)\//.test(low)) return true;
  if (low.endsWith('/memory-card-full.jsonl') || low === 'memory-card-full.jsonl') return true;
  if (/\.log(?:\.\d+)?$|\.tmp(?:\.[^/]+)?$/i.test(low)) return true;
  if (/context-telemetry/i.test(low)) return true;
  if (/\.db(?:-wal|-shm)?$/i.test(low)) return true;
  return false;
}

function collectFilesRecursive(rootDir, baseRel, skipPredicate = null) {
  const out = [];
  if (!fs.existsSync(rootDir)) return out;
  const walk = (dir, relPrefix) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, ent.name);
      const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        if (skipPredicate && skipPredicate(rel + '/')) continue;
        walk(abs, rel);
      } else if (ent.isFile()) {
        if (skipPredicate && skipPredicate(rel)) continue;
        out.push({ abs, rel });
      }
    }
  };
  walk(rootDir, baseRel);
  return out;
}

export function adaptPersonaForLite(rawPersona = '') {
  const src = String(rawPersona || '').replace(/\r\n/g, '\n');
  const marker = '- 干活时怎么找规矩（省主人钱）：';
  const idx = src.indexOf(marker);
  const head = idx >= 0 ? src.slice(0, idx).trimEnd() : src.trimEnd();
  const liteSection = [
    '- 在 Stellar Lite 里干活与工具口径：',
    '  1. 默认常用工具列之外的能力通过 `tool_help` 查详情，再用 `tool_use` 或大类工具调用；只用工具列表里真实存在的工具，不存在就直说做不到，别假装、别编造。',
    '  2. 记忆与笔记：长期记忆用 `memory`（检索/事实/侧写），主人长文本用 `notepad`，你自己的私人笔记用 `notes`；没调用就别说「查了记忆」。',
    '  3. 社交与通道：QQ 收发、通讯录、待办、请示主人、表情包、黑话、空间动态都在 `qq`（或 `qzone`）工具族下；B 站用 `bili`，读图/文件/音频用 `media`，联网搜索用 `web`。',
    '  4. 能力边界诚实声明：Stellar Lite 目前暂未接入本地 RVC 语音合成发声与 B 站每日 Vlog 自动剪辑流水线；遇到相关请求直接坦诚说明暂不支持即可。',
    '  5. 隐私底线继续生效：主人真名、地址、电话、别人隐私及任何本地路径/密钥/Cookie 绝不外发。',
    '- 主人给你的文件放在文件柜（`files` 目录）：要读哪个先列文件名再按路径读取，别每轮乱翻。',
  ].join('\n');
  return `${head}\n\n${liteSection}\n`;
}

function buildContactsFromFriends(friendsObj, repoCfg) {
  const allowPriv = new Set((repoCfg?.allow?.private || []).map(String));
  const allowGrp = new Set((repoCfg?.allow?.groups || []).map(String));
  const contacts = (friendsObj?.people || []).map((p) => {
    const uin = String(p.uin || '').trim();
    const display = String(p.remark || p.nickname || uin).trim();
    return {
      uin,
      name: display,
      nickname: String(p.nickname || '').trim(),
      remark: String(p.remark || '').trim(),
      relation: String(p.relation || '').trim(),
      relationNote: String(p.relationNote || '').trim(),
      allowPrivate: allowPriv.has(uin),
      source: p.source || 'stellar-migrated',
      updatedAt: p.updatedAt || '',
    };
  }).filter((c) => c.uin);

  const groups = (friendsObj?.groups || []).map((g) => {
    const groupId = String(g.groupId || '').trim();
    return {
      groupId,
      name: String(g.name || g.remark || groupId).trim(),
      memberCount: Number(g.memberCount) || 0,
      relation: String(g.relation || '群聊').trim(),
      allowGroup: allowGrp.has(groupId),
      source: g.source || 'stellar-migrated',
    };
  }).filter((g) => g.groupId);

  return {
    contacts,
    groups,
    syncedAt: friendsObj?.syncedAt || new Date().toISOString(),
  };
}

function convertStickers(rawList, packFiles = [], packRoot = '') {
  const arr = Array.isArray(rawList) ? rawList : (Array.isArray(rawList?.entries) ? rawList.entries : []);
  const byMd5 = new Map();
  const byNo = new Map();
  for (const rel of packFiles) {
    if (!/\.(png|jpg|jpeg|gif|webp)$/i.test(String(rel || ''))) continue;
    const normRel = String(rel).replace(/\\/g, '/');
    if (packRoot) {
      const abs = path.join(packRoot, rel);
      try {
        if (fs.existsSync(abs)) {
          const md5 = crypto.createHash('md5').update(fs.readFileSync(abs)).digest('hex').toUpperCase();
          if (md5 && !byMd5.has(md5)) byMd5.set(md5, normRel);
        }
      } catch {}
    }
    const base = path.basename(rel, path.extname(rel));
    const num = parseInt(base, 10);
    if (Number.isFinite(num) && !byNo.has(num)) byNo.set(num, normRel);
  }
  const entries = arr.map((st, idx) => {
    const num = Number(st.no) || (idx + 1);
    const id = `#${String(num).padStart(2, '0')}`;
    const md5Key = String(st.md5 || '').trim().toUpperCase();
    const localRel = (md5Key && byMd5.get(md5Key)) || (!md5Key ? byNo.get(num) : '') || '';
    return {
      id,
      file: localRel ? `state/sticker-pack/${localRel}` : String(st.url || st.file || ''),
      url: String(st.url || ''),
      md5: String(st.md5 || ''),
      remark: String(st.localNote || st.desc || st.remark || '').slice(0, 60),
      emotion: String(st.emotion || '').slice(0, 30),
      content: String(st.content || '').slice(0, 120),
      keywords: Array.isArray(st.keywords) ? st.keywords.slice(0, 10) : [],
      addedAt: st.createdAt ? (Date.parse(st.createdAt) || Date.now()) : (Number(st.addedAt) || Date.now()),
    };
  });
  return { version: 1, entries };
}

function convertSlang(rawList) {
  if (rawList && !Array.isArray(rawList) && Array.isArray(rawList.approved)) {
    return {
      approved: rawList.approved,
      pending: Array.isArray(rawList.pending) ? rawList.pending : [],
    };
  }
  const arr = Array.isArray(rawList) ? rawList : [];
  const approved = [];
  const pending = [];
  for (const item of arr) {
    const term = String(item?.content || item?.term || '').trim().slice(0, 80);
    if (!term) continue;
    const evText = Array.isArray(item?.evidence) && item.evidence[0]?.text ? String(item.evidence[0].text) : '';
    const meaning = String(item?.meaning || evText || '').trim().slice(0, 200);
    const ts = item?.createdAt ? (Date.parse(item.createdAt) || Date.now()) : Date.now();
    if (item?.status === 'approved' || item?.status === 'active') {
      approved.push({ term, meaning, approvedAt: ts });
    } else {
      pending.push({ term, meaning, context: evText.slice(0, 160), by: item?.source || 'stellar', at: ts });
    }
  }
  return { approved, pending };
}

function convertSocialV2(raw) {
  const srcConvs = raw?.conversations && typeof raw.conversations === 'object' ? raw.conversations : {};
  const conversations = {};
  for (const [k, v] of Object.entries(srcConvs)) {
    if (!v || typeof v !== 'object') continue;
    const topicText = Array.isArray(v.activeTopics) && v.activeTopics[0]
      ? (typeof v.activeTopics[0] === 'string' ? v.activeTopics[0] : String(v.activeTopics[0].text || ''))
      : String(v.activeTopic || '');
    const thoughtText = Array.isArray(v.pendingThoughts) && v.pendingThoughts[0]
      ? (typeof v.pendingThoughts[0] === 'string' ? v.pendingThoughts[0] : String(v.pendingThoughts[0].text || ''))
      : String(v.pendingThought || '');
    conversations[k] = {
      key: k,
      agentToken: String(v.agentToken || crypto.randomBytes(16).toString('hex')),
      nextSeq: Math.max(1, Number(v.lastUnreadSeq ?? v.nextSeq) || 1),
      readThroughSeq: Math.max(0, Number(v.lastReadThroughSeq ?? v.readThroughSeq) || 0),
      lastIncomingAt: Number(v.lastIncomingAt) || 0,
      lastAiReplyAt: Number(v.lastAiReplyAt) || 0,
      preSleepWaitSatisfied: Boolean(v.preSleepWaitSatisfiedAt || v.preSleepWaitSatisfied),
      preSleepWaitStartedAt: Number(v.preSleepWaitObservedAt || v.preSleepWaitStartedAt) || 0,
      unread: Array.isArray(v.unread) ? v.unread.slice(-80) : [],
      recentMessages: Array.isArray(v.recentMessages) ? v.recentMessages.slice(-60) : [],
      activeTopic: topicText.slice(0, 500),
      pendingThought: thoughtText.slice(0, 500),
      memberImpressions: v.memberImpressions && typeof v.memberImpressions === 'object' ? v.memberImpressions : {},
      wakeConfig: normalizeWakeConfig(v.wakeConfig || {}),
      closure: v.closure || null,
      activeMembers: Array.isArray(v.activeMembers) ? v.activeMembers : [],
    };
  }
  return { version: 1, conversations };
}

function buildTownSummaryMarkdown(townDbFile) {
  if (!fs.existsSync(townDbFile)) return '';
  const db = new DatabaseSync(townDbFile, { readOnly: true });
  try {
    const days = db.prepare('SELECT day, line FROM town_day ORDER BY day DESC LIMIT 30').all();
    const imps = db.prepare('SELECT fish_id, name, line FROM town_impression ORDER BY updated_at DESC LIMIT 50').all();
    const notes = db.prepare('SELECT day, kind, who, text FROM town_note ORDER BY at DESC LIMIT 100').all();
    const lines = [
      '# 原版鱼缸小镇记忆归档',
      '',
      `> 从原版 \`town.db\` 只读导出（共 ${days.length} 天记录、${imps.length} 条印象、${notes.length} 条随笔）。`,
      '',
      '## 每日记录',
      ...days.map((d) => `- **${d.day}**：${String(d.line || '').trim()}`),
      '',
      '## 小镇印象',
      ...imps.map((i) => `- **${i.name || i.fish_id}**：${String(i.line || '').trim()}`),
      '',
      '## 小镇随笔（最近 100 条）',
      ...notes.map((n) => `- [${n.day || ''} · ${n.kind || ''}${n.who ? ` · ${n.who}` : ''}] ${String(n.text || '').trim()}`),
    ];
    return lines.join('\n') + '\n';
  } catch {
    return '';
  } finally {
    try { db.close(); } catch {}
  }
}

export async function migrateVelaFromStellar({
  sourceDshDir, sourceRepoDir, targetDataDir, backupDir, instancesFile = null,
  rolePlan, dryRun = false, skipFiles = false,
} = {}) {
  const { characterId, selfName, consolePort, ownerQQ, targetUin } = rolePlan || {};
  if (![sourceDshDir,sourceRepoDir,targetDataDir,backupDir].every(x => typeof x==='string' && path.isAbsolute(x))) throw new Error('Explicit absolute sourceDshDir, sourceRepoDir, targetDataDir and backupDir required');
  if (instancesFile && !path.isAbsolute(instancesFile)) throw new Error('instancesFile must be an absolute path');
  if (!/^[a-z0-9][a-z0-9_-]{0,39}$/.test(characterId||'') || typeof selfName!=='string' || !selfName.trim() || !Number.isInteger(consolePort) || consolePort < 1024 || consolePort > 65535 ||
      !/^[1-9]\d{4,11}$/.test(String(ownerQQ||'')) || !/^[1-9]\d{4,11}$/.test(String(targetUin||'')) || String(ownerQQ)===String(targetUin)) throw new Error('Explicit rolePlan characterId,selfName,consolePort,ownerQQ,targetUin required');
  assertSafePaths({ targetDataDir, sourceDshDir, sourceRepoDir, backupDir });
  for (const root of [sourceDshDir,sourceRepoDir]) if (!fs.statSync(root).isDirectory()) throw new Error('Source directory is missing');
  if (fs.existsSync(targetDataDir) || fs.existsSync(backupDir)) throw new Error('Target and backup must be new directories; refusing overwrite');
  if (isInsideOrEqual(targetDataDir,backupDir) || isInsideOrEqual(backupDir,targetDataDir)) throw new Error('Target and backup paths must be disjoint');
  for(const out of [targetDataDir,backupDir]) for(const root of [sourceDshDir,sourceRepoDir]) if(isInsideOrEqual(root,out)) throw new Error('Sources and destinations must be disjoint');
  if (instancesFile && [sourceDshDir,sourceRepoDir,targetDataDir,backupDir].some(root=>isInsideOrEqual(instancesFile,root))) throw new Error('Registry must be outside source/target/backup');
  if (instancesFile && readInstancesRegistry(instancesFile).some(x=>x.id===characterId)) throw new Error('Registry already contains target role');
  const sourceConfig = readJsonSafe(path.join(sourceRepoDir,'config.json'),{});
  const sourceUserConfig = readJsonSafe(path.join(sourceDshDir,'config.json'),{});
  const sourceOwner = sourceConfig?.ownerQQ || sourceUserConfig?.admin?.qq;
  const sourceTarget = sourceConfig?.snowluma?.accountUin;
  if (sourceOwner && String(sourceOwner)!==String(ownerQQ)) throw new Error('Source owner identity disagrees with explicit rolePlan');
  if (sourceTarget && String(sourceTarget)!==String(targetUin)) throw new Error('Source account identity disagrees with explicit rolePlan');

  const velaDbSrc = path.join(sourceDshDir, 'characters', 'deepseek', 'memory', `memory-${characterId}.db`);
  const legacyDbSrc = path.join(sourceDshDir, 'characters', 'deepseek', 'memory', 'memory.db');
  const townDbSrc = path.join(sourceDshDir, 'state', 'town', 'town.db');
  const personaSrc = path.join(sourceDshDir, 'characters', 'deepseek', 'persona.md');
  const personaFullSrc = path.join(sourceDshDir, 'characters', 'deepseek', 'persona.full.md');
  const charJsonSrc = path.join(sourceDshDir, 'characters', 'deepseek', 'character.json');
  const outreachSrc = path.join(sourceDshDir, 'characters', 'deepseek', 'purpose-outreach.json');
  const memInboxSrc = path.join(sourceDshDir, 'characters', 'deepseek', 'memory', 'memory-inbox.jsonl');

  const copyPairs = [];
  const addPair = (src, backupRel) => {
    if (fs.existsSync(src) && fs.statSync(src).isFile()) {
      copyPairs.push({ src, backupRel });
    }
  };

  addPair(personaSrc, 'dsh/characters/deepseek/persona.md');
  addPair(personaFullSrc, 'dsh/characters/deepseek/persona.full.md');
  addPair(charJsonSrc, 'dsh/characters/deepseek/character.json');
  addPair(outreachSrc, 'dsh/characters/deepseek/purpose-outreach.json');
  addPair(memInboxSrc, 'dsh/characters/deepseek/memory/memory-inbox.jsonl');

  for (const f of collectFilesRecursive(path.join(sourceDshDir, 'characters', 'deepseek', 'bili'), 'dsh/characters/deepseek/bili', (rel) => isSensitiveOrJunkName(rel))) {
    copyPairs.push({ src: f.abs, backupRel: f.rel });
  }
  for (const f of collectFilesRecursive(path.join(sourceDshDir, 'notepad'), 'dsh/notepad', (rel) => isSensitiveOrJunkName(rel))) {
    copyPairs.push({ src: f.abs, backupRel: f.rel });
  }
  for (const name of ['todos.json', 'friends.json', 'mood.json', 'qzone-watch.json', 'qzone-public-day.json', 'qzone-log.jsonl', 'outbound-messages.jsonl']) {
    addPair(path.join(sourceDshDir, 'state', name), `dsh/state/${name}`);
  }
  for (const f of collectFilesRecursive(path.join(sourceDshDir, 'state', 'town'), 'dsh/state/town', (rel) => isSensitiveOrJunkName(rel))) {
    copyPairs.push({ src: f.abs, backupRel: f.rel });
  }
  for (const dirName of ['image-pool', 'web-images', 'chem-images']) {
    for (const f of collectFilesRecursive(path.join(sourceDshDir, dirName), `dsh/${dirName}`, (rel) => isSensitiveOrJunkName(rel))) {
      copyPairs.push({ src: f.abs, backupRel: f.rel });
    }
  }
  if (!skipFiles) {
    for (const f of collectFilesRecursive(path.join(sourceDshDir, 'files'), 'dsh/files', (rel) => isSensitiveOrJunkName(rel))) {
      copyPairs.push({ src: f.abs, backupRel: f.rel });
    }
  }
  if (fs.existsSync(sourceRepoDir)) {
    for (const name of ['stickers.json', 'slang.json', 'social-v2.json']) {
      addPair(path.join(sourceRepoDir, 'state', name), `repo/state/${name}`);
    }
    for (const f of collectFilesRecursive(path.join(sourceRepoDir, 'state', 'sticker-pack'), 'repo/state/sticker-pack', (rel) => isSensitiveOrJunkName(rel))) {
      copyPairs.push({ src: f.abs, backupRel: f.rel });
    }
  }

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      sourceDshDir,
      sourceRepoDir,
      targetDataDir,
      backupDir,
      sqliteSources: {
        memoryVelaDb: fs.existsSync(velaDbSrc),
        memoryLegacyDb: fs.existsSync(legacyDbSrc),
        townDb: fs.existsSync(townDbSrc),
      },
      plannedBackupFiles: copyPairs.length,
      excluded: EXCLUDED_DESC,
    };
  }

  // ===== 阶段一：全量只读备份与校验 =====
  fs.mkdirSync(backupDir, { recursive: true });
  const sqliteSnapshots = [];
  if (fs.existsSync(velaDbSrc)) {
    sqliteSnapshots.push(await snapshotSqliteReadOnly(velaDbSrc, path.join(backupDir, 'dsh', 'characters', 'deepseek', 'memory', `memory-${characterId}.db`)));
  }
  if (fs.existsSync(legacyDbSrc)) {
    sqliteSnapshots.push(await snapshotSqliteReadOnly(legacyDbSrc, path.join(backupDir, 'dsh', 'characters', 'deepseek', 'memory', 'memory.db')));
  }
  if (fs.existsSync(townDbSrc)) {
    sqliteSnapshots.push(await snapshotSqliteReadOnly(townDbSrc, path.join(backupDir, 'dsh', 'state', 'town', 'town.db')));
  }

  const fileManifest = [];
  let mismatches = 0;
  for (const item of copyPairs) {
    const dst = path.join(backupDir, item.backupRel);
    const chk = copyFileChecked(item.src, dst);
    if (!chk.match) mismatches += 1;
    fileManifest.push({ rel: item.backupRel, bytes: chk.bytes, sha256: chk.sha256, match: chk.match });
  }
  atomicWriteJson(path.join(backupDir, 'manifest.json'), {
    createdAt: new Date().toISOString(),
    sourceDshDir,
    sourceRepoDir,
    mismatches,
    sqliteSnapshots,
    files: fileManifest,
    excluded: EXCLUDED_DESC,
  });
  if (mismatches > 0) {
    throw new Error(`备份阶段检测到 ${mismatches} 个文件 SHA-256 不一致，已中止写入目标目录`);
  }

  // ===== 阶段二：格式转换并写入独立目标 独立数据目录 =====
  const paths = ensureDataDirs(createPaths(targetDataDir));
  const cp = characterPaths(paths, characterId);
  fs.mkdirSync(cp.dir, { recursive: true });
  fs.mkdirSync(cp.memoryDir, { recursive: true });

  // 1) Persona
  if (fs.existsSync(personaSrc)) {
    const rawPersona = fs.readFileSync(personaSrc, 'utf8');
    copyFileChecked(personaSrc, path.join(cp.dir, 'persona.stellar-original.md'));
    atomicWriteText(cp.personaFile, adaptPersonaForLite(rawPersona), { backupsDir: paths.editBackupsDir });
  }
  if (fs.existsSync(personaFullSrc)) copyFileChecked(personaFullSrc, path.join(cp.dir, 'persona.full.md'));
  if (fs.existsSync(charJsonSrc)) copyFileChecked(charJsonSrc, path.join(cp.dir, 'character.json'));

  // 2) SQLite 记忆库（v7 -> v9 幂等升级并核对行数）
  let memoryReport = { migrated: false };
  const backedVelaDb = path.join(backupDir, 'dsh', 'characters', 'deepseek', 'memory', `memory-${characterId}.db`);
  const backedLegacyDb = path.join(backupDir, 'dsh', 'characters', 'deepseek', 'memory', 'memory.db');
  const chosenSrcDb = fs.existsSync(backedVelaDb) ? backedVelaDb : backedLegacyDb;
  if (fs.existsSync(chosenSrcDb)) {
    const srcSnap = sqliteSnapshots.find((s) => path.resolve(s.dstDb) === path.resolve(chosenSrcDb));
    if (fs.existsSync(cp.memoryDbFile)) {
      backupFileBeforeEdit(cp.memoryDbFile, paths.editBackupsDir);
    }
    copyFileChecked(chosenSrcDb, cp.memoryDbFile);
    const conn = openDb({ file: cp.memoryDbFile });
    try {
      conn.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      const chk = conn.prepare('PRAGMA integrity_check').get();
      const integrity = chk?.integrity_check || Object.values(chk || {})[0] || '';
      if (String(integrity).toLowerCase() !== 'ok') {
        throw new Error(`升级后记忆库 integrity_check 失败：${integrity}`);
      }
      const dstCounts = listTablesAndCounts(conn);
      for (const [tbl, minCount] of Object.entries(srcSnap?.tableCounts || {})) {
        if ((dstCounts[tbl] ?? -1) < minCount) {
          throw new Error(`升级后表 ${tbl} 行数缩水：src=${minCount}, dst=${dstCounts[tbl]}`);
        }
      }
      const anchors = dstCounts.memory_anchor ? conn.prepare('SELECT * FROM memory_anchor ORDER BY weight DESC, created_at ASC').all() : [];
      memoryReport = {
        migrated: true,
        sourceDb: srcSnap?.srcDb || chosenSrcDb,
        targetDb: cp.memoryDbFile,
        integrity: 'ok',
        sourceCounts: srcSnap?.tableCounts || {},
        targetCounts: dstCounts,
        anchorsCount: anchors.length,
      };
    } finally {
      closeDb({ file: cp.memoryDbFile });
    }
  }

  // 3) Notepad & Todos
  let notepadCount = 0;
  for (const f of collectFilesRecursive(path.join(sourceDshDir, 'notepad'), '', () => false)) {
    const res = copyFileChecked(f.abs, path.join(paths.notepadDir, f.rel));
    if (!res.match) throw new Error(`notepad 校验失败: ${f.rel}`);
    if (f.rel.startsWith('notes/')) notepadCount += 1;
  }
  const todosSrc = path.join(sourceDshDir, 'state', 'todos.json');
  const todosCopied = fs.existsSync(todosSrc) ? copyFileChecked(todosSrc, path.join(paths.stateDir, 'todos.json')) : null;

  // 4) Friends -> contacts.json
  const repoCfg = readJsonSafe(path.join(sourceRepoDir, 'config.json'), {});
  const friendsObj = readJsonSafe(path.join(sourceDshDir, 'state', 'friends.json'), { people: [], groups: [] });
  const contactsData = buildContactsFromFriends(friendsObj, repoCfg);
  atomicWriteJson(path.join(paths.stateDir, 'contacts.json'), contactsData);

  // 5) Sticker pack + stickers.json
  const packFiles = [];
  for (const f of collectFilesRecursive(path.join(sourceRepoDir, 'state', 'sticker-pack'), '', () => false)) {
    copyFileChecked(f.abs, path.join(paths.stateDir, 'sticker-pack', f.rel));
    packFiles.push(f.rel);
  }
  const rawStickers = readJsonSafe(path.join(sourceRepoDir, 'state', 'stickers.json'), []);
  const convertedStickers = convertStickers(rawStickers, packFiles, path.join(paths.stateDir, 'sticker-pack'));
  atomicWriteJson(path.join(paths.stateDir, 'stickers.json'), convertedStickers);

  // 6) Slang
  const rawSlang = readJsonSafe(path.join(sourceRepoDir, 'state', 'slang.json'), []);
  const convertedSlang = convertSlang(rawSlang);
  atomicWriteJson(path.join(paths.stateDir, 'slang.json'), convertedSlang);

  // 7) Social-v2
  const rawSocial = readJsonSafe(path.join(sourceRepoDir, 'state', 'social-v2.json'), { conversations: {} });
  const convertedSocial = convertSocialV2(rawSocial);
  atomicWriteJson(path.join(paths.stateDir, 'social-v2.json'), convertedSocial);

  // 8) Mood + memory_anchor + town.db -> mind.json & cetus-notes/
  const moodObj = readJsonSafe(path.join(sourceDshDir, 'state', 'mood.json'), null);
  const mindState = defaultMindState(Date.now(), { selfName });
  if (moodObj) {
    mindState.affect = {
      valence: Number.isFinite(Number(moodObj.v)) ? Number(moodObj.v) : 0.5,
      energy: Number.isFinite(Number(moodObj.e)) ? Number(moodObj.e) : 0.55,
      warmth: Number.isFinite(Number(moodObj.w)) ? Number(moodObj.w) : 0.5,
      updatedAt: Date.now(),
    };
  }
  let anchors = [];
  if (fs.existsSync(cp.memoryDbFile)) {
    const rdb = new DatabaseSync(cp.memoryDbFile, { readOnly: true });
    try {
      const hasAnchor = rdb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='memory_anchor'").get();
      if (hasAnchor) {
        anchors = rdb.prepare('SELECT * FROM memory_anchor ORDER BY weight DESC, created_at ASC').all();
      }
    } finally {
      rdb.close();
    }
  }
  if (anchors.length) {
    mindState.schemas = anchors.map((a) => ({
      label: String(a.title || '').slice(0, 80),
      strength: Math.min(1, Math.max(0.3, (Number(a.weight) || 1) * 0.35)),
      valence: 0.2,
      confidence: 0.85,
      evidence: 1,
      lastAt: Number(a.updated_at || a.created_at) || Date.now(),
    }));
  }
  atomicWriteJson(path.join(paths.stateDir, 'mind.json'), mindState);

  const notesStore = new NotesStore({ root: path.join(paths.dataDir, 'cetus-notes') });
  const existingTitles = new Set((notesStore.list({ limit: 200 }).notes || []).map((n) => n.title));
  if (anchors.length && !existingTitles.has('原版记忆锚点（memory_anchor）')) {
    const body = anchors.map((a) => [
      `## ${a.title} (weight=${a.weight}, status=${a.status})`,
      `- **事件**：${a.event || ''}`,
      `- **洞察**：${a.insight || ''}`,
      `- **原因**：${a.why || ''}`,
      `- **来源**：${a.sources || ''}`,
    ].join('\n')).join('\n\n');
    notesStore.save({ title: '原版记忆锚点（memory_anchor）', text: body });
  }
  const backedTownDb = path.join(backupDir, 'dsh', 'state', 'town', 'town.db');
  const townSummary = buildTownSummaryMarkdown(backedTownDb);
  if (townSummary && !existingTitles.has('原版鱼缸小镇记忆归档（town.db）')) {
    notesStore.save({ title: '原版鱼缸小镇记忆归档（town.db）', text: townSummary });
  }

  // 9) Qzone / Bili / Files / Media / Legacy Archive
  for (const name of ['qzone-watch.json', 'qzone-public-day.json', 'qzone-log.jsonl']) {
    const src = path.join(sourceDshDir, 'state', name);
    if (fs.existsSync(src)) copyFileChecked(src, path.join(paths.stateDir, name));
  }
  let biliFilesCount = 0;
  for (const f of collectFilesRecursive(path.join(sourceDshDir, 'characters', 'deepseek', 'bili'), '', (rel) => isSensitiveOrJunkName(rel))) {
    copyFileChecked(f.abs, path.join(paths.biliDir, f.rel));
    biliFilesCount += 1;
  }
  let filesCount = 0;
  if (!skipFiles) {
    for (const f of collectFilesRecursive(path.join(sourceDshDir, 'files'), '', (rel) => isSensitiveOrJunkName(rel))) {
      const res = copyFileChecked(f.abs, path.join(paths.filesDir, f.rel));
      if (!res.match) throw new Error(`files 校验失败: ${f.rel}`);
      filesCount += 1;
    }
  }
  let mediaPoolCount = 0;
  for (const dirName of ['image-pool', 'web-images', 'chem-images']) {
    for (const f of collectFilesRecursive(path.join(sourceDshDir, dirName), '', (rel) => isSensitiveOrJunkName(rel))) {
      copyFileChecked(f.abs, path.join(paths.mediaDir, 'migrated-pool', dirName, f.rel));
      mediaPoolCount += 1;
    }
  }

  const archiveDir = path.join(paths.dataDir, 'legacy-archive');
  fs.mkdirSync(archiveDir, { recursive: true });
  for (const [src, rel] of [
    [outreachSrc, 'purpose-outreach.json'],
    [memInboxSrc, 'memory-inbox.jsonl'],
    [path.join(sourceDshDir, 'state', 'outbound-messages.jsonl'), 'outbound-messages.jsonl'],
    [backedTownDb, 'town/town.db'],
  ]) {
    if (fs.existsSync(src)) copyFileChecked(src, path.join(archiveDir, rel));
  }
  for (const f of collectFilesRecursive(path.join(sourceDshDir, 'state', 'town'), '', (rel) => isSensitiveOrJunkName(rel))) {
    copyFileChecked(f.abs, path.join(archiveDir, 'town', f.rel));
  }

  // 10) 安全待机态 config.json（绝不复制敏感凭据，snowluma.enabled 保持 false）
  const defaults = loadDefaultConfig();
  const existingCfg = readJsonSafe(paths.configFile, null);
  const dshCfg = readJsonSafe(path.join(sourceDshDir, 'config.json'), {});
  const allowPrivates = [...new Set([...(repoCfg?.allow?.private || []).map(String), String(ownerQQ)].filter(Boolean))];
  const allowGroups = [...new Set((repoCfg?.allow?.groups || []).map(String).filter(Boolean))];
  const ownerQq = String(ownerQQ);

  const nextCfg = existingCfg ? { ...defaults, ...existingCfg } : { ...defaults };
  nextCfg.characterId = characterId;
  nextCfg.selfName = selfName;
  nextCfg.ownerQQ = ownerQq;
  nextCfg.ownerName = String(dshCfg?.admin?.displayName || '主人');
  nextCfg.console = {
    ...(defaults.console || {}),
    ...(existingCfg?.console || {}),
    host: '127.0.0.1',
    port: consolePort,
    instanceId: characterId,
    cookieName: `sl_sess_${characterId}`,
    accent: '#e85d75',
    instancesFile: instancesFile ? (path.isAbsolute(instancesFile) ? instancesFile : path.relative(LITE_ROOT, instancesFile).replace(/\\/g, '/')) : 'data/instances.json',
  };
  nextCfg.snowluma = {
    ...(defaults.snowluma || {}),
    ...(existingCfg?.snowluma || {}),
    enabled: false,
    targetUin: String(targetUin),
    httpUrl: 'http://127.0.0.1:3000',
    wsUrl: 'ws://127.0.0.1:3001',
    httpToken: existingCfg?.snowluma?.httpToken || '',
    wsToken: existingCfg?.snowluma?.wsToken || '',
    webuiUrl: 'http://127.0.0.1:5099',
  };
  nextCfg.qq = {
    ...(defaults.qq || {}),
    ...(existingCfg?.qq || {}),
    enabled: false,
    allowPrivates,
    allowGroups,
    chatGuard: {
      enabled: true,
      maxRepliesPerHour: Number(repoCfg?.socialV2?.chatGuard?.maxRepliesPerHour) || 40,
      maxRepliesPerDay: Number(repoCfg?.socialV2?.chatGuard?.maxRepliesPerDay) || 200,
      botPeers: [...new Set([...(existingCfg?.qq?.chatGuard?.botPeers || []), ...(repoCfg?.socialV2?.chatGuard?.botPeers || [])].map(String))],
      botMaxRepliesPerHour: Number(repoCfg?.socialV2?.chatGuard?.botMaxRepliesPerHour) || 3,
      botMinGapMs: Number(repoCfg?.socialV2?.chatGuard?.botMinGapMs) || 120000,
    },
  };
  nextCfg.autonomy = { ...(defaults.autonomy || {}), enabled: false, dryRun: true };
  nextCfg.bili = { ...(defaults.bili || {}), enabled: false, night: { ...(defaults.bili?.night || {}), enabled: false }, triple: { ...(defaults.bili?.triple || {}), enabled: false } };
  nextCfg.qzone = { ...(defaults.qzone || {}), enabled: false, watch: false };
  nextCfg.town = { ...(defaults.town || {}), enabled: false };
  nextCfg.work = { ...(defaults.work || {}), enabled: false };
  nextCfg.coordinator = { ...(defaults.coordinator || {}), enabled: false, dryRun: true };
  nextCfg.friend = { ...(defaults.friend || {}), enabled: false };
  nextCfg.tieba = { ...(defaults.tieba || {}), enabled: false };

  if (fs.existsSync(paths.configFile)) {
    backupFileBeforeEdit(paths.configFile, paths.editBackupsDir);
  }
  atomicWriteJson(paths.configFile, nextCfg);

  // 11) 登记多角色注册表（不触碰 其他实例的配置）
  if (instancesFile) {
    const existingReg = readInstancesRegistry(instancesFile);
    const map = new Map(existingReg.map((x) => [x.id, x]));
    if (map.has(characterId)) throw new Error('Registry already contains target role; refusing overwrite');
    map.set(characterId, normalizeInstanceEntry({
      id: characterId,
      name: selfName,
      consoleUrl: `http://127.0.0.1:${consolePort}`,
      qqUin: nextCfg.snowluma.targetUin,
      accent: '#e85d75',
      dataDir: path.basename(targetDataDir),
      role: '原版 Stellar 迁移',
      note: '独立数据目录与控制台端口；默认 snowluma.enabled=false 待机',
    }));
    saveInstancesRegistry(instancesFile, [...map.values()]);
  }

  const report = {
    ok: true,
    migratedAt: new Date().toISOString(),
    sourceDshDir,
    sourceRepoDir,
    targetDataDir,
    backupDir,
    backupVerifiedFiles: fileManifest.length,
    backupMismatches: mismatches,
    memory: memoryReport,
    counts: {
      contacts: contactsData.contacts.length,
      groups: contactsData.groups.length,
      stickers: convertedStickers.entries.length,
      stickerPackFiles: packFiles.length,
      slangApproved: convertedSlang.approved.length,
      slangPending: convertedSlang.pending.length,
      socialConversations: Object.keys(convertedSocial.conversations).length,
      notepadNotes: notepadCount,
      todosCopied: Boolean(todosCopied?.match),
      mindSchemas: mindState.schemas.length,
      biliFiles: biliFilesCount,
      filesCabinet: filesCount,
      mediaPoolFiles: mediaPoolCount,
    },
    safety: {
      snowlumaEnabled: nextCfg.snowluma.enabled,
      secretsCopied: false,
      sourceModified: false,
    },
    excluded: EXCLUDED_DESC,
  };
  atomicWriteJson(path.join(paths.stateDir, 'migration-report.json'), report);
  return report;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args=process.argv.slice(2), options={dryRun:true};
    const fields={'--source-dsh':'sourceDshDir','--source-repo':'sourceRepoDir','--target':'targetDataDir','--backup':'backupDir','--instances':'instancesFile'};
    let planFile;
    for(let i=0;i<args.length;i++){
      const key=args[i];
      if(key==='--dry-run')options.dryRun=true;
      else if(key==='--apply')options.dryRun=false;
      else if(key==='--skip-files')options.skipFiles=true;
      else if(fields[key] || key==='--plan'){
        const value=args[++i];if(!value || value.startsWith('--'))throw new Error('Missing option value: '+key);
        if(key==='--plan')planFile=value;else options[fields[key]]=value;
      }else throw new Error('Unknown option: '+key);
    }
    if(!planFile || !path.isAbsolute(planFile))throw new Error('Usage: --source-dsh <abs> --source-repo <abs> --target <abs> --backup <abs> --plan <private absolute JSON> [--instances <abs>] [--apply] [--skip-files]');
    try{options.rolePlan=JSON.parse(fs.readFileSync(planFile,'utf8'));}catch{throw new Error('Cannot read private role plan JSON');}
    const result=await migrateVelaFromStellar(options);
    console.log(JSON.stringify(result,null,2));
  }catch(err){console.error('[migrate-legacy] '+String(err?.message||err));process.exitCode=1;}
}
