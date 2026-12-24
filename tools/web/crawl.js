// 受限同源整站抓取：BFS、页数/深度/时间预算、robots.txt、同域限速、去重与逐页失败记录。
import { safeFetchResource } from '../../core/security/safe-fetch.js';
import { decodeBody } from './extract.js';

const TRACKING_PARAM = /^(utm_.*|fbclid|gclid|dclid|msclkid|yclid|mc_cid|mc_eid|spm|scm)$/i;
const STATIC_EXT = /\.(?:jpe?g|png|gif|webp|svg|ico|bmp|tiff?|avif|css|js|mjs|cjs|map|pdf|zip|rar|7z|gz|tgz|bz2|xz|tar|mp3|mp4|m4a|m4v|avi|mov|wmv|flv|wav|ogg|oga|ogv|webm|opus|woff2?|ttf|otf|eot|apk|exe|msi|dmg|iso|bin|dat|wasm|swf|eps|psd)$/i;

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(n)));
}

function headerVal(headers, name) {
  if (!headers || typeof headers !== 'object') return '';
  const wanted = String(name).toLowerCase();
  for (const [key, v] of Object.entries(headers)) {
    if (key.toLowerCase() === wanted) return Array.isArray(v) ? v.join(', ') : String(v ?? '');
  }
  return '';
}

function defaultSleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

function robotsPatternToRegex(pattern) {
  const anchored = pattern.endsWith('$');
  let p = anchored ? pattern.slice(0, -1) : pattern;
  if (!p.startsWith('/') && !p.startsWith('*')) p = '/' + p;
  const escaped = p.split('*').map((part) => part.replace(/[.+?^$\{\}()|[\]\\]/g, '\\$&')).join('.*');
  try { return new RegExp('^' + escaped + (anchored ? '$' : '')); } catch { return /$^/; }
}

export function parseRobotsTxt(text) {
  const groups = [];
  let current = null;
  let hasRules = false;
  const lines = String(text ?? '').replace(/^\ufeff/, '').split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;
    const colon = line.indexOf(':');
    if (colon < 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (key === 'user-agent') {
      if (!current || hasRules) { current = { agents: [], rules: [], crawlDelayMs: null }; groups.push(current); hasRules = false; }
      if (value) current.agents.push(value.toLowerCase());
      continue;
    }
    if (!current) continue;
    if (key === 'allow' || key === 'disallow') {
      if (value) { current.rules.push({ allow: key === 'allow', path: value }); hasRules = true; }
      continue;
    }
    if (key === 'crawl-delay') {
      const n = Number(value);
      if (Number.isFinite(n) && n >= 0) {
        const ms = n * 1000;
        current.crawlDelayMs = Math.max(current.crawlDelayMs == null ? 0 : current.crawlDelayMs, ms);
      }
    }
  }
  return { groups };
}

export function robotsDecision(parsed, target, userAgent = 'Stellar-Lite') {
  const groups = parsed && Array.isArray(parsed.groups) ? parsed.groups : [];
  const ua = String(userAgent || 'Stellar-Lite').toLowerCase().split('/')[0].trim();
  const matchesAgent = (agent) => {
    if (agent === '*') return false;
    const token = String(agent).split('/')[0].trim();
    return token === ua || agent === ua;
  };
  let selected = groups.filter((g) => g.agents.some(matchesAgent));
  if (!selected.length) selected = groups.filter((g) => g.agents.includes('*'));
  let path = '';
  try { const u = new URL(String(target || '/'), 'http://placeholder.invalid'); path = u.pathname + u.search; }
  catch { path = String(target || '/'); if (!path.startsWith('/')) path = '/' + path; }
  let crawlDelayMs = 0;
  let best = null;
  for (const group of selected) {
    if (Number(group.crawlDelayMs) > crawlDelayMs) crawlDelayMs = Number(group.crawlDelayMs);
    for (const rule of group.rules) {
      if (!rule.path) continue;
      if (!robotsPatternToRegex(rule.path).test(path)) continue;
      const len = rule.path.replace(/[*$]/g, '').length;
      if (!best || len > best.len || (len === best.len && rule.allow && !best.allow)) best = { ...rule, len };
    }
  }
  return { allowed: best ? best.allow : true, crawlDelayMs, rule: best ? best.path : null, matchedUserAgent: selected.length > 0 };
}

export function normalizeCrawlUrl(raw, base) {
  try {
    const u = new URL(String(raw || '').trim(), base || undefined);
    if (!['http:', 'https:'].includes(u.protocol)) return '';
    u.hash = '';
    const entries = [...u.searchParams.entries()].filter(([k]) => !TRACKING_PARAM.test(k));
    entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0)));
    u.search = '';
    for (const [k, v] of entries) u.searchParams.append(k, v);
    return u.toString();
  } catch { return ''; }
}

export function sameOrigin(a, b) {
  try { return new URL(a).origin === new URL(b).origin; } catch { return false; }
}

export function isStaticAssetUrl(raw) {
  try { return STATIC_EXT.test(new URL(raw).pathname); } catch { return false; }
}

export async function crawlSite({
  startUrl,
  maxPages = 10,
  maxDepth = 2,
  delayMs = 1000,
  maxTotalMs = 90000,
  fetchPage,
  fetchRobots = safeFetchResource,
  sleep = defaultSleep,
  now = Date.now,
  userAgent = 'Stellar-Lite',
} = {}) {
  const limits = {
    maxPages: clampInt(maxPages, 10, 1, 20),
    maxDepth: clampInt(maxDepth, 2, 0, 3),
    delayMs: clampInt(delayMs, 1000, 0, 5000),
    maxTotalMs: clampInt(maxTotalMs, 90000, 1, 180000),
  };
  const startedAt = Number(now());
  const normalizedStart = normalizeCrawlUrl(startUrl);
  const failedRoot = (code, error, hint, extra = {}) => ({
    ok: false, url: normalizedStart || String(startUrl || ''), code, error, hint,
    pages: [], attempted: 0, succeeded: 0, failed: 0, text: '', totalChars: 0, stoppedReason: code, limitReached: false, ...extra,
  });
  if (!normalizedStart) return failedRoot('invalid_url', '起始 URL 无效', '请提供公网 http(s) 起始网址。');
  if (typeof fetchPage !== 'function') throw new Error('crawlSite 需要 fetchPage');

  const origin = new URL(normalizedStart).origin;
  const robotsUrl = new URL('/robots.txt', origin).toString();
  let robots;
  try {
    const resp = await fetchRobots(robotsUrl, { maxBytes: 512 * 1024, timeoutMs: Math.min(10000, Math.max(1000, limits.maxTotalMs)) });
    const status = Number(resp && resp.statusCode) || 0;
    if (status >= 200 && status < 300) {
      let text = '';
      try {
        if (Buffer.isBuffer(resp.buffer)) {
          text = decodeBody(resp.buffer, headerVal(resp.headers, 'content-type'), { contentEncoding: headerVal(resp.headers, 'content-encoding') }).text;
        } else if (typeof resp.body === 'string') text = resp.body;
        else if (typeof resp.text === 'string') text = resp.text;
        else if (typeof resp.buffer === 'string') text = resp.buffer;
      } catch {
        text = Buffer.isBuffer(resp.buffer) ? resp.buffer.toString('utf8') : '';
      }
      robots = { mode: 'parsed', parsed: parseRobotsTxt(text) };
    } else if (status === 401 || status === 403) {
      robots = { mode: 'deny_all' };
    } else if (status === 429 || status >= 500 || status === 0) {
      robots = { mode: 'unavailable', error: '读取 robots.txt 失败（HTTP ' + status + '）' };
    } else {
      robots = { mode: 'allow_all' };
    }
  } catch (err) {
    robots = { mode: 'unavailable', error: '读取 robots.txt 失败：' + String(err && err.message || err) };
  }
  if (robots.mode === 'unavailable') {
    return failedRoot('robots_unavailable', robots.error, '无法确认 robots.txt 规则，按保守策略不抓取；请稍后重试。', { url: normalizedStart });
  }

  let crawlDelayMs = 0;
  if (robots.mode === 'parsed') crawlDelayMs = robotsDecision(robots.parsed, '/', userAgent).crawlDelayMs || 0;
  const effectiveDelay = Math.max(limits.delayMs, Math.min(10000, crawlDelayMs));
  const checkAllowed = (url) => {
    if (robots.mode === 'deny_all') return { allowed: false, crawlDelayMs: 0 };
    if (robots.mode === 'allow_all') return { allowed: true, crawlDelayMs: 0 };
    const u = new URL(url);
    return robotsDecision(robots.parsed, u.pathname + u.search, userAgent);
  };
  const timeUp = () => Number(now()) - startedAt >= limits.maxTotalMs;

  const pages = [];
  const contentBlocks = [];
  const queue = [{ url: normalizedStart, depth: 0 }];
  const seen = new Set([normalizedStart]);
  let stoppedReason = 'queue_exhausted';
  let limitReached = false;

  while (queue.length) {
    if (pages.length >= limits.maxPages) { stoppedReason = 'max_pages'; limitReached = true; break; }
    if (timeUp()) { stoppedReason = 'time_budget'; limitReached = true; break; }
    if (pages.length > 0 && effectiveDelay > 0) await sleep(effectiveDelay);
    if (timeUp()) { stoppedReason = 'time_budget'; limitReached = true; break; }
    const item = queue.shift();
    let decision;
    try { decision = checkAllowed(item.url); } catch { decision = { allowed: true, crawlDelayMs: 0 }; }
    if (!decision.allowed) {
      pages.push({ url: item.url, finalUrl: item.url, depth: item.depth, ok: false, statusCode: null, title: '', chars: 0, code: 'robots_disallowed', error: 'robots.txt 禁止抓取该地址' });
      continue;
    }
    let res;
    try { res = await fetchPage(item.url); }
    catch (err) { res = { ok: false, code: 'network_error', error: String(err && err.message || err) }; }
    if (!res || typeof res !== 'object') res = { ok: false, code: 'empty_result', error: '页面抓取器未返回结果' };
    const finalUrl = res.finalUrl || res.url || item.url;
    if (!res.ok) {
      pages.push({
        url: item.url, finalUrl, depth: item.depth, ok: false,
        statusCode: res.statusCode == null ? null : Number(res.statusCode),
        title: res.title || '', chars: 0, code: res.code || 'fetch_failed', error: res.error || '抓取失败',
      });
      continue;
    }
    const pageText = String(res.text || '');
    pages.push({
      url: item.url, finalUrl, depth: item.depth, ok: true,
      statusCode: Number(res.statusCode) || 0, title: res.title || '', chars: pageText.length,
    });
    contentBlocks.push({ finalUrl, title: res.title || '', text: pageText });
    if (item.depth < limits.maxDepth) {
      for (const link of Array.isArray(res.links) ? res.links : []) {
        const raw = typeof link === 'string' ? link : link && link.url;
        if (!raw) continue;
        let norm = '';
        try { norm = normalizeCrawlUrl(raw, item.url); } catch { norm = ''; }
        if (!norm || !/^https?:\/\//i.test(norm)) continue;
        if (!sameOrigin(norm, normalizedStart)) continue;
        if (isStaticAssetUrl(norm)) continue;
        if (seen.has(norm)) continue;
        if (seen.size >= 1000) { limitReached = true; break; }
        seen.add(norm);
        queue.push({ url: norm, depth: item.depth + 1 });
      }
    }
  }
  if (queue.length && pages.length >= limits.maxPages && stoppedReason === 'queue_exhausted') { stoppedReason = 'max_pages'; limitReached = true; }

  const succeededPages = pages.filter((p) => p.ok);
  const succeeded = succeededPages.length;
  const failed = pages.length - succeeded;
  if (!succeeded) {
    const first = pages[0] || {};
    return {
      ok: false, url: normalizedStart, code: first.code || 'crawl_failed', error: first.error || '没有任何页面抓取成功',
      hint: '请查看 pages 中每一页的 code/error；常见原因有 robots 禁止、站点拒绝、JS 渲染页或网络失败。',
      pages, attempted: pages.length, succeeded: 0, failed, text: '', totalChars: 0, stoppedReason, limitReached,
    };
  }

  let text = '';
  contentBlocks.forEach((block, i) => {
    if (i > 0) text += '\n\n';
    text += '===== [' + (i + 1) + '] ' + block.finalUrl + ' — ' + (block.title || '(无标题)') + ' =====\n\n' + block.text;
  });
  const host = new URL(normalizedStart).hostname;
  return {
    ok: true, url: normalizedStart, finalUrl: normalizedStart, statusCode: succeededPages[0].statusCode || 0,
    title: host + ' 整站抓取（' + succeeded + ' 页）', byline: '', siteName: host, publishedAt: '', lang: '',
    source: 'crawl', mode: 'crawl', extraction: 'crawl', text, links: [], outline: [], warnings: [],
    pages, attempted: pages.length, succeeded, failed, stoppedReason, limitReached, totalChars: text.length,
  };
}
