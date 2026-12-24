// 自主兴趣项目的纯规则：无 I/O、无模型调用。角色隔离、来源允许清单与隐私过滤先于入库。
import { createHash } from 'node:crypto';

export const PROJECT_STATUSES = ['candidate','active','waiting','paused','completed','abandoned'];
// “活跃”只计正式开始推进的 active；候选是可选灵感池，不占 3 个正式活跃名额，但总未结束项目仍受 5 个上限约束。
export const WORKING_STATUSES = new Set(['active']);
export const TERMINAL_STATUSES = new Set(['completed','abandoned']);
const LEGACY_TERMINAL = new Map([['done','completed'],['deleted','abandoned']]);
const PRIVATE_TEXT = /主人|群聊|群友|群消息|私聊|聊天记录|私信|提醒|待办|委托|派单|记事本|私人笔记|日记|病历|体检|诊断|身份证|银行卡|密码|口令|密钥|验证码|手机号|微信号|住址|token|cookie/i;
const EMAIL = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;
const DIGITS = /\d{6,}/;

export function sha16(value) { return createHash('sha256').update(String(value ?? '')).digest('hex').slice(0,16); }
export function cleanText(raw, max = 180) {
  return String(raw ?? '').normalize('NFKC').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}
export function normalizeTitle(raw) {
  return cleanText(raw, 60).replace(/^[\s\-*#>·•\d.、)）]+/u, '').replace(/^[「『“"'《]+|[」』”"'》]+$/gu, '').trim().slice(0, 60);
}
export function titleKey(raw) { return normalizeTitle(raw).toLocaleLowerCase().replace(/[\p{P}\p{S}\s]+/gu, ''); }
export function roleIdOf(value) { return String(value || 'default').replace(/[^a-zA-Z0-9_.-]/g, '').slice(0, 60) || 'default'; }
export function canonicalStatus(raw, fallback = 'active') {
  const s = String(raw ?? '').trim().toLowerCase();
  if (LEGACY_TERMINAL.has(s)) return LEGACY_TERMINAL.get(s);
  return PROJECT_STATUSES.includes(s) ? s : fallback;
}
export function hasPrivateContent(...values) {
  const text = values.map((x) => String(x ?? '')).join(' ');
  return PRIVATE_TEXT.test(text) || EMAIL.test(text) || DIGITS.test(text);
}
export function normalizeOriginMeta(value = {}, roleId = 'default') {
  const v = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  return {
    kind: ['public_explore','personal_create','manual','legacy'].includes(v.kind) ? v.kind : 'legacy',
    source: cleanText(v.source, 24).replace(/[^a-zA-Z0-9_.:-]/g, '') || 'unknown',
    sourceFingerprint: /^[a-f0-9]{16}$/.test(String(v.sourceFingerprint || '')) ? v.sourceFingerprint : '',
    seenAt: Number(v.seenAt) || 0,
    roleId: roleIdOf(v.roleId || roleId),
    visibility: 'private',
  };
}
export function projectKey(roleId, title, kind, source) { return [roleIdOf(roleId), titleKey(title), kind, source].join('|'); }
export function publicProjections(project) {
  const p = project && typeof project === 'object' ? project : {};
  return {
    id: String(p.id || ''), title: normalizeTitle(p.title), status: canonicalStatus(p.status), roleId: roleIdOf(p.roleId),
    question: cleanText(p.question, 120), nextStep: cleanText(p.nextStep || p.next, 120),
  };
}

// 只接受两类明确来源：自己看到的公开内容，或自己的创作念头；其余（私人会话、群、委托、提醒等）拒收。
export function normalizeProjectIdeas(raw, { roleId = 'default', at = Date.now(), publicContext = false } = {}) {
  const role = roleIdOf(roleId); const accepted = []; const rejected = []; const seen = new Set();
  const list = Array.isArray(raw) ? raw.slice(0, 12) : [];
  for (const item of list) {
    if (!item || typeof item !== 'object') { rejected.push('invalid'); continue; }
    const originRaw = typeof item.origin === 'object' ? item.origin : { kind: item.origin, source: item.source };
    const kind = String(originRaw.kind || '').trim().toLowerCase();
    const source = String(originRaw.source || '').trim().toLowerCase();
    if (!['public_explore','personal_create'].includes(kind)) { rejected.push('origin'); continue; }
    if (kind === 'public_explore' && !(publicContext && ['bili','public_feed'].includes(source))) { rejected.push('unclear_source'); continue; }
    if (kind === 'personal_create' && source !== 'self') { rejected.push('unclear_source'); continue; }
    const title = normalizeTitle(item.title); const question = cleanText(item.question, 120); const nextStep = cleanText(item.nextStep || item.next, 120);
    const sourceRef = cleanText(item.sourceRef, 100);
    if (kind === 'public_explore' && !sourceRef) { rejected.push('unclear_source'); continue; }
    if (title.length < 2 || titleKey(title).length < 2) { rejected.push('title'); continue; }
    if (hasPrivateContent(title, question, nextStep, sourceRef, item.sourceTitle)) { rejected.push('privacy'); continue; }
    const key = projectKey(role, title, kind, source); const titleK = titleKey(title);
    if (seen.has(key) || accepted.some((x) => x.origin.kind === kind && x.origin.source === source && titleKey(x.title) === titleK)) continue;
    const fingerprint = kind === 'public_explore'
      ? sha16(kind + '|' + source + '|' + (sourceRef || titleK))
      : sha16(kind + '|' + source + '|' + (sourceRef || (titleK + '|' + nextStep + '|' + question)));
    seen.add(key);
    if (accepted.length >= 3) { rejected.push('limit'); continue; }
    accepted.push({ title, question, nextStep: nextStep || '先做一个小尝试，再把真实的新发现记下来', strength: 3, status: 'candidate',
      origin: { kind, source, sourceFingerprint: fingerprint, seenAt: at, roleId: role, visibility: 'private' }, roleId: role, titleKey: titleK, key, at });
  }
  return { accepted, rejected: rejected.slice(0, 12) };
}

export function isStalledPaused(project) { return canonicalStatus(project?.status) === 'paused' && project?.blockedReason === 'no_progress'; }
export function canAutoRecover(project, now) { return isStalledPaused(project) && Number(project.nextEligibleAt || 0) > 0 && Number(project.nextEligibleAt) <= Number(now); }
export function isReadyProject(project, now) {
  const s = canonicalStatus(project?.status); const due = Number(project?.nextEligibleAt || 0);
  if (['active','candidate'].includes(s)) return !due || due <= Number(now);
  if (s === 'waiting') return due > 0 && due <= Number(now);
  return canAutoRecover(project, now);
}
export function compactTerminal(project, status, now) {
  const keepKeys = ['id','title','createdAt','updatedAt','strength','roleId','key','titleKey','origin','status','attempts','lastProgressAt','evidenceRefs','completedAt','retiredAt'];
  const out = {}; for (const k of keepKeys) if (project[k] !== undefined) out[k] = project[k];
  out.status = status; out.key = project.key || projectKey(project.roleId, project.title, project.origin?.kind || 'legacy', project.origin?.source || 'unknown');
  out.titleKey = project.titleKey || titleKey(project.title); out.origin = normalizeOriginMeta(project.origin, project.roleId);
  out.updates = []; out.progress = ''; out.question = ''; out.nextStep = ''; out.next = ''; out.blockedReason = ''; out.nextEligibleAt = 0;
  if (status === 'completed') out.completedAt = now; else out.retiredAt = now;
  return out;
}
