import crypto from 'node:crypto';
import net from 'node:net';
import { isPrivateIp } from '../security/safe-fetch.js';

const TRACKING_KEY = /^(utm_[a-z0-9_]*|fbclid|gclid|dclid|msclkid|mc_cid|mc_eid|igshid|spm|ref_src|ref_url|share_source|share_medium|share_plat|share_tag|bbid)$/i;
const PRIVATE_HOST = /^(localhost|0\.0\.0\.0|\[::1\]|::1)$/i;

export function cleanInitiativeText(value, max = 300) {
  return String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/[\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

export function safeInitiativeReason(value, max = 160) {
  let s = cleanInitiativeText(value, max * 2);
  s = s.replace(/https?:\/\/\S+/gi, '[链接]').replace(/\b(?:sk|key|token|secret)-[A-Za-z0-9_-]{6,}\b/gi, '[已隐去]');
  s = s.replace(/\b[A-Fa-f0-9]{32,}\b/g, '[已隐去]');
  return s.slice(0, max);
}

export function normalizePublicUrl(raw, { base = '' } = {}) {
  try {
    const input = String(raw ?? '').trim();
    if (!input || input.length > 2000) return '';
    const u = new URL(input, base || undefined);
    if (!/^https?:$/.test(u.protocol)) return '';
    if (u.username || u.password) return '';
    const host = u.hostname.toLowerCase();
    if (!host || host.includes('..') || PRIVATE_HOST.test(host) || host.endsWith('.local') || (net.isIP(host.replace(/^\[|\]$/g, '')) && isPrivateIp(host))) return '';
    if (/^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host) || /^169\.254\./.test(host)) return '';
    const m = /^172\.(\d+)\./.exec(host);
    if (m && Number(m[1]) >= 16 && Number(m[1]) <= 31) return '';
    u.hash = '';
    u.hostname = host;
    if ((u.protocol === 'http:' && u.port === '80') || (u.protocol === 'https:' && u.port === '443')) u.port = '';
    return u.toString();
  } catch { return ''; }
}

export function canonicalizeUrl(raw, base = '') {
  const normalized = normalizePublicUrl(raw, { base });
  if (!normalized) return '';
  try {
    const u = new URL(normalized);
    const kept = [];
    for (const [k, v] of u.searchParams) {
      if (!TRACKING_KEY.test(k)) kept.push([k, v]);
    }
    kept.sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
    u.search = '';
    for (const [k, v] of kept) u.searchParams.append(k, v);
    return u.toString();
  } catch { return ''; }
}

export function sourceOrigin(url) {
  try { return new URL(url).origin; } catch { return ''; }
}

export function normalizeSourceInput(input = {}, now = Date.now()) {
  const url = canonicalizeUrl(input.url || input.feedUrl || '');
  if (!url || url.length > 1000) return null;
  let name = cleanInitiativeText(input.name || '', 80);
  if (!name) { try { name = new URL(url).hostname.slice(0, 80); } catch { name = '公开来源'; } }
  return { url, name, kind: 'rss', createdAt: now };
}

function normalizedTitle(title) {
  return cleanInitiativeText(title, 180).toLowerCase().replace(/\s+/g, ' ').trim();
}

function hash(text, len = 64) { return crypto.createHash('sha256').update(text).digest('hex').slice(0, len); }

function includesAny(text, words) {
  const lower = text.toLowerCase();
  return words.some((w) => w && lower.includes(w));
}

export function normalizeTopicList(value, max = 20) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const v of value) {
    const s = cleanInitiativeText(v, 50).toLowerCase();
    if (s && !out.includes(s)) out.push(s);
    if (out.length >= max) break;
  }
  return out;
}

/** Pure local normalization/filtering; no network, model or outbound action. */
export function prepareFeedCandidates({ source, items = [], now = Date.now(), coordinator = {} }) {
  const counts = { received: 0, new: 0, duplicate: 0, expired: 0, outOfScope: 0, excludedTopic: 0, invalid: 0 };
  const candidates = [];
  const topics = normalizeTopicList(coordinator.topics);
  const excludeTopics = normalizeTopicList(coordinator.excludeTopics);
  const maxAgeHours = Number.isFinite(Number(coordinator.maxAgeHours)) ? Math.min(24 * 30, Math.max(1, Number(coordinator.maxAgeHours))) : 72;
  const ttlMs = maxAgeHours * 3600 * 1000;
  const list = Array.isArray(items) ? items : [];
  counts.received = list.length;
  for (const item of list) {
    if (!item || typeof item !== 'object') { counts.invalid += 1; continue; }
    const title = cleanInitiativeText(item.title, 180);
    const url = canonicalizeUrl(item.link || item.url || '', source?.url || '');
    if (!title || !url) { counts.invalid += 1; continue; }
    const excerpt = cleanInitiativeText(item.summary || item.excerpt || item.content || '', 360);
    const author = cleanInitiativeText(item.author || source?.name || '', 80);
    let publishedAt = Number.isFinite(item.publishedAt) ? Number(item.publishedAt) : Date.parse(item.pubDate || item.published || '');
    if (!Number.isFinite(publishedAt) || publishedAt <= 0 || publishedAt > now + 24 * 3600 * 1000) publishedAt = null;
    // The feed itself is untrusted: scope is a simple local include/exclude guard, not a safety claim.
    const haystack = `${title} ${excerpt}`.toLowerCase();
    if (topics.length && !includesAny(haystack, topics)) { counts.outOfScope += 1; continue; }
    if (excludeTopics.length && includesAny(haystack, excludeTopics)) { counts.excludedTopic += 1; continue; }
    if (publishedAt !== null && now - publishedAt > ttlMs) { counts.expired += 1; continue; }
    const normTitle = normalizedTitle(title);
    const excerptHash = hash(excerpt, 32);
    const fingerprint = hash(`${normTitle}\n${excerpt.slice(0, 240).toLowerCase()}`, 64);
    candidates.push({
      sourceId: source?.sourceId || '', title, url, canonicalUrl: url, author,
      publishedAt, fetchedAt: now, excerpt, excerptHash, fingerprint,
      createdAt: now,
    });
  }
  return { counts, candidates };
}

export function candidateAgeExpired(candidate, now, coordinator = {}) {
  const maxAgeHours = Number.isFinite(Number(coordinator.maxAgeHours)) ? Math.min(24 * 30, Math.max(1, Number(coordinator.maxAgeHours))) : 72;
  const stamp = Number(candidate?.publishedAt || candidate?.fetchedAt || 0);
  if (!Number.isFinite(stamp) || stamp <= 0) return true;
  return now - stamp > maxAgeHours * 3600 * 1000;
}

export function candidateInTopicScope(candidate, coordinator = {}) {
  const topics = normalizeTopicList(coordinator.topics);
  const excludeTopics = normalizeTopicList(coordinator.excludeTopics);
  const hay = `${candidate?.title || ''} ${candidate?.excerpt || ''}`.toLowerCase();
  if (topics.length && !includesAny(hay, topics)) return false;
  if (excludeTopics.length && includesAny(hay, excludeTopics)) return false;
  return true;
}

export function assignableScreenResults(decisions, candidates, { minScore = 0.6 } = {}) {
  const byId = new Map((candidates || []).map((c) => [c.candidateId || c.id, c]));
  const received = Array.isArray(decisions) ? decisions : [];
  const resultById = new Map();
  for (const raw of received) {
    if (!raw || typeof raw !== 'object') continue;
    const id = String(raw.id || raw.candidateId || raw.candidate_id || '').trim();
    if (!byId.has(id) || resultById.has(id)) continue;
    const verdict = String(raw.verdict || raw.decision || '').trim().toLowerCase();
    const scoreRaw = Number(raw.score);
    const score = Number.isFinite(scoreRaw) ? Math.min(1, Math.max(0, scoreRaw)) : (verdict === 'keep' ? minScore : 0);
    let reason = safeInitiativeReason(raw.reason || raw.why || '', 120);
    let angle = safeInitiativeReason(raw.angle || raw.whyWorth || raw.hook || '', 200);
    let keep = verdict === 'keep' && score >= minScore;
    if (keep && !angle) { keep = false; reason = reason || '缺少可核对的分享角度'; }
    if (!keep && !reason) reason = '筛选器认为暂不值得占用注意力';
    resultById.set(id, { candidateId: id, verdict: keep ? 'recommend' : 'skip', score, reason, angle: keep ? angle : '' });
  }
  return [...byId.keys()].map((id) => resultById.get(id) || ({ candidateId: id, verdict: 'skip', score: 0, reason: '筛选结果未覆盖该候选', angle: '' }));
}

export function parseScreenOutput(rawText) {
  const text = String(rawText || '').trim();
  if (!text) throw new Error('screen_invalid_output');
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  let payload = fenced ? fenced[1].trim() : text;
  const firstObj = payload.indexOf('{');
  const lastObj = payload.lastIndexOf('}');
  const firstArr = payload.indexOf('[');
  const lastArr = payload.lastIndexOf(']');
  if (firstArr >= 0 && lastArr > firstArr && (firstObj < 0 || firstArr < firstObj)) payload = payload.slice(firstArr, lastArr + 1);
  else if (firstObj >= 0 && lastObj > firstObj) payload = payload.slice(firstObj, lastObj + 1);
  let parsed;
  try { parsed = JSON.parse(payload); } catch { throw new Error('screen_invalid_output'); }
  const decisions = Array.isArray(parsed) ? parsed : (parsed && typeof parsed === 'object' ? parsed.decisions : null);
  if (!Array.isArray(decisions)) throw new Error('screen_invalid_output');
  return decisions;
}
