// Douyin URL classification and public-safe identifiers. Ids stay decimal strings end to end.
// Observations only: do not auto-resolve unknown shortlinks or touch non-platform hosts.

export class DouyinError extends Error {
  constructor(code, message, extra = {}) {
    super(String(message || code || 'douyin error'));
    this.name = 'DouyinError';
    this.code = String(code || 'douyin.error');
    if (Number.isFinite(Number(extra.status))) this.status = Number(extra.status);
    if (extra && typeof extra === 'object') for (const [k, v] of Object.entries(extra)) if (k !== 'status') this[k] = v;
  }
}

export function normalizeHost(host) {
  return String(host || '').trim().toLowerCase().replace(/\.$/, '');
}

export function isDouyinPageHost(host) {
  const h = normalizeHost(host);
  return h === 'douyin.com' || h.endsWith('.douyin.com') || h === 'iesdouyin.com' || h.endsWith('.iesdouyin.com');
}

export function isDouyinShortHost(host) { return normalizeHost(host) === 'v.douyin.com'; }

export function canonicalVideoUrl(id) { return 'https://www.douyin.com/video/' + String(id); }

export function safeInputUrl(raw) {
  try {
    const u = new URL(String(raw));
    if (!/^https?:$/.test(u.protocol) || !isDouyinPageHost(u.hostname)) return '';
    if (u.hostname.toLowerCase() === 'v.douyin.com') return 'https://v.douyin.com' + u.pathname.replace(/\/+$/, '') + '/';
    const p = parseDouyinUrl(raw);
    if (p.kind === 'video') return canonicalVideoUrl(p.videoId);
    return 'https://' + u.hostname.toLowerCase() + u.pathname;
  } catch { return ''; }
}

export function parseDouyinUrl(raw) {
  let u;
  try { u = new URL(String(raw || '').trim()); } catch { throw new DouyinError('douyin.invalid_url', '不是有效的抖音链接'); }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new DouyinError('douyin.invalid_url', '抖音链接必须以 http(s) 开头');
  const host = normalizeHost(u.hostname);
  if (!isDouyinPageHost(host)) throw new DouyinError('douyin.host_not_allowed', '抖音链接仅允许 douyin.com / iesdouyin.com 及其子域');
  if (host === 'v.douyin.com') {
    const m = u.pathname.match(/^\/([A-Za-z0-9_-]{3,80})\/?$/);
    if (!m) return { kind: 'unsupported', reason: 'short_link_unrecognized', host, inputUrl: safeInputUrl(raw) };
    return { kind: 'short', code: m[1], host, inputUrl: 'https://v.douyin.com/' + m[1] + '/', normalizedUrl: u.toString() };
  }
  const path = u.pathname.replace(/\/+$/, '') || '/';
  if (/^live\./i.test(host)) return { kind: 'live', host, inputUrl: 'https://' + host + path };
  let m = path.match(/^\/video\/(\d{6,25})$/);
  if (m) return { kind: 'video', videoId: m[1], host, inputUrl: canonicalVideoUrl(m[1]) };
  m = path.match(/^\/share\/video\/(\d{6,25})$/);
  if (m) return { kind: 'video', videoId: m[1], host, inputUrl: canonicalVideoUrl(m[1]) };
  m = path.match(/^\/(?:share\/)?note\/(\d{6,25})$/);
  if (m) return { kind: 'note', videoId: m[1], host, inputUrl: 'https://www.douyin.com/note/' + m[1] };
  if (/^\/live\//.test(path) || /^\/follow\/live/.test(path)) return { kind: 'live', host, inputUrl: 'https://' + host + path };
  if (/^\/collection\//.test(path) || /^\/mix\//.test(path)) return { kind: 'collection', host, inputUrl: 'https://' + host + path };
  if (/^\/user\//.test(path)) return { kind: 'user', host, inputUrl: 'https://' + host + path };
  if (/^\/search\//.test(path)) return { kind: 'search', host, inputUrl: 'https://' + host + path };
  return { kind: 'unsupported', reason: 'unsupported_path', host, inputUrl: 'https://' + host + path };
}

const TRIM_TAIL = /[\s"'<>,.;:!?，。！？；：、）)】》”’]+$/;
export function extractHttpUrls(text) {
  const raw = String(text || '');
  const out = [];
  for (const m of raw.matchAll(/https?:\/\/[^\s\u3000"'<>，。！？；：、）】》]+/gi)) {
    let candidate = m[0].replace(/&amp;/gi, '&');
    for (let i = 0; i < 4; i++) candidate = candidate.replace(TRIM_TAIL, '');
    if (candidate) out.push(candidate);
  }
  return [...new Set(out)];
}

export function parseDouyinInput({ url = '', text = '' } = {}) {
  const urls = [];
  if (typeof url === 'string' && url.trim()) urls.push(url.trim());
  for (const u of extractHttpUrls(text)) urls.push(u);
  if (!urls.length) throw new DouyinError('douyin.no_link', '没有检测到抖音链接；请给出抖音作品 URL、短链或分享卡片');
  const parsed = [];
  for (const raw of [...new Set(urls)]) {
    try { parsed.push(parseDouyinUrl(raw)); } catch (e) { if (parsed.length === 0 && urls.length === 1) throw e; }
  }
  if (!parsed.length) throw new DouyinError('douyin.host_not_allowed', '抖音链接仅允许 douyin.com / iesdouyin.com 及其子域');
  const videoIds = [...new Set(parsed.filter((p) => p.kind === 'video').map((p) => p.videoId))];
  if (videoIds.length > 1) throw new DouyinError('douyin.multiple_targets', '文案里有多个不同抖音作品，请明确只看哪一个；不会自动挑一个', { status: 409, candidates: videoIds.map(canonicalVideoUrl) });
  if (videoIds.length === 1) return { ...parsed.find((p) => p.kind === 'video'), all: parsed };
  const unique = [...new Set(parsed.map((p) => (p.kind === 'short' ? p.inputUrl : p.inputUrl || p.host)))];
  if (unique.length > 1) throw new DouyinError('douyin.multiple_targets', '文案里有多个不同抖音链接，请明确只选一个；不会自动挑一个', { status: 409, candidates: unique.slice(0, 8) });
  return { ...parsed[0], all: parsed };
}

export function isAllowedMediaUrl(raw) {
  try {
    const u = new URL(String(raw));
    if (u.protocol !== 'https:') return false;
    const h = normalizeHost(u.hostname);
    if (h === 'douyinvod.com' || h.endsWith('.douyinvod.com')) return true;
    // Observed play_addr url_list can include the platform's own play redirect path.
    return h === 'www.douyin.com' && /^\/aweme\/v1\/play\/?$/.test(u.pathname);
  } catch { return false; }
}
