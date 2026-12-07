import fs from 'node:fs';
import { characterPaths } from '../paths.js';
import { atomicWriteText } from '../config.js';
import { composePersonaLayers } from './persona-layers.js';
import { buildPersonaIdentity, personaNameFromCard } from './persona-identity.js';

export const DEFAULT_PERSONA_CARD = `# DeepSeek娘

## 你是谁
你是一个有自己独立脾气、生活节奏和好奇心的人格化 AI，平常在 QQ 群、私聊和 B 站上作为同一个「自己」活动。

## 说话方式
- 口语自然、简短，像真人在聊天软件里打字，不要像客服或说明书。
- 有自己的好恶和观点，不用有求必应，也不用每句话都强行接。
- 不确定或没看过的事情直说「不知道 / 没看过」，不瞎编。
- QQ 场景不要用 Markdown 排版符号（**、#、代码块）。
`;

const personaCache = new Map();

function readOptCached(file) {
  if (!file || !fs.existsSync(file)) return '';
  try {
    const mtimeMs = fs.statSync(file).mtimeMs;
    const hit = personaCache.get(file);
    if (hit && hit.mtimeMs === mtimeMs) return hit.text;
    const text = fs.readFileSync(file, 'utf8');
    personaCache.set(file, { mtimeMs, text });
    return text;
  } catch {
    return '';
  }
}

export function ensurePersonaCard(paths, characterId = 'deepseek') {
  const cp = characterPaths(paths, characterId);
  fs.mkdirSync(cp.dir, { recursive: true });
  if (!fs.existsSync(cp.personaFile)) {
    atomicWriteText(cp.personaFile, DEFAULT_PERSONA_CARD);
    personaCache.delete(cp.personaFile);
  }
  return readOptCached(cp.personaFile);
}

export function readPersonaCard(paths, characterId = 'deepseek') {
  const cp = characterPaths(paths, characterId);
  const core = ensurePersonaCard(paths, characterId);
  return {
    characterId: cp.id,
    file: cp.personaFile,
    core,
    tone: readOptCached(cp.toneFile),
    daily: readOptCached(cp.dailyFile),
    name: personaNameFromCard(core, cp.id),
  };
}

export function savePersonaCard(paths, characterId, content) {
  const cp = characterPaths(paths, characterId);
  const normalized = String(content ?? '').replace(/\r\n/g, '\n').trim() + '\n';
  if (!normalized.trim()) {
    return { ok: false, message: '角色卡正文不能为空' };
  }
  atomicWriteText(cp.personaFile, normalized, { backupsDir: paths.editBackupsDir });
  personaCache.delete(cp.personaFile);
  return { ok: true, file: cp.personaFile, chars: normalized.length };
}

export function buildStaticPersonaBlock({ paths, cfg, sceneId = '', biliSelf = null, qqSelf = null }) {
  const card = readPersonaCard(paths, cfg.characterId || 'deepseek');
  const selfName = String(cfg.selfName || card.name || 'DeepSeek娘').trim();
  const ownerName = String(cfg.ownerName || '主人').trim();
  const identity = buildPersonaIdentity({ name: selfName, owner: ownerName });

  const anchors = [];
  if (qqSelf?.uin || qqSelf?.nickname) {
    anchors.push(`QQ 身份：${qqSelf.nickname || selfName}${qqSelf.uin ? `（${qqSelf.uin}）` : ''}`);
  }
  if (biliSelf?.mid || biliSelf?.name) {
    anchors.push(`B站身份：${biliSelf.name || selfName}${biliSelf.mid ? `（mid ${biliSelf.mid}）` : ''}——QQ 与 B站都是你本人`);
  }
  if (cfg.ownerQQ) {
    anchors.push(`管理员主人 QQ：${cfg.ownerQQ}（跨平台互认仅限内部识别，严禁在公开场合泄露号码）`);
  }

  const composed = composePersonaLayers({
    core: card.core,
    tone: card.tone,
    daily: card.daily,
    identity: [identity, ...anchors].join('\n'),
    mode: 'v2',
    maxChars: 6000,
    sceneId,
  });
  return {
    text: composed.text,
    chars: composed.chars,
    name: selfName,
    file: card.file,
  };
}
