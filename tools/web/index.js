// 联网搜索与网页抓取。
//
// 2026-12-12 起 provider 顺序对齐原版 Stellar：**DeepSeek 搜索接口 → AnySearch → Bing**。
// 依据是原版实测的 10 道题（5 道时效 + 5 道「当前状态」）：DeepSeek 的
// `POST https://api.deepseek.com/v1/tools/search` 5/5 命中、平均 0.44s，摘要常常就是答案句；
// 同题 AnySearch 只中 2/5、平均 1.5s。所以 DeepSeek 优先，AnySearch 留作第一兜底（另一套索引）。
//
// 凭据解析顺序：config.json 的 model.apiKey → STELLAR_LITE_API_KEY / DEEPSEEK_API_KEY 环境变量
// → DSH 的 `$DSH_HOME/.credentials.yaml`（Records 页写入的 key）。
// key 只发往校验过的 HTTPS 端点，绝不进日志、错误信息或返回值。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { safeFetch, safePostJson, safeFetchResource } from '../../core/security/safe-fetch.js';
import { WebDocStore } from './store.js';
import { fetchAndExtractPage } from './reader.js';
import { crawlSite } from './crawl.js';
import { resolveShareCardInput, isShareCardRef, shareCardRoleKey } from '../../core/qq/share-card-registry.js';

function decodeEntities(text) {
  return String(text || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = Number(dec);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&');
}

function stripHtml(html) {
  return decodeEntities(
    String(html || '')
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' '),
  ).replace(/\s+/g, ' ').trim();
}

function normalizeUrl(raw) {
  const s = String(raw || '').trim().replace(/#\d+$/, '');
  if (!/^https?:\/\//i.test(s)) return '';
  try {
    const u = new URL(s);
    if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password) return '';
    return u.toString();
  } catch {
    return '';
  }
}

function parseBingRss(xml, limit) {
  const results = [];
  const seen = new Set();
  const pickTag = (block, tag) => {
    const m = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, 'i').exec(block);
    return m ? stripHtml(m[1]) : '';
  };
  for (const m of String(xml || '').matchAll(/<item>([\s\S]*?)<\/item>/gi)) {
    const block = m[1];
    const url = normalizeUrl(pickTag(block, 'link'));
    if (!url || seen.has(url)) continue;
    seen.add(url);
    results.push({
      title: pickTag(block, 'title').slice(0, 180) || url,
      url,
      snippet: pickTag(block, 'description').slice(0, 260),
    });
    if (results.length >= limit) break;
  }
  return results;
}

function parseBingHtml(html, limit) {
  const results = [];
  const seen = new Set();
  const blocks = String(html || '').split('<li class="b_algo"').slice(1);
  for (const block of blocks) {
    const href = block.match(/<a[^>]+href="(https?:\/\/[^"]+)"/i);
    if (!href) continue;
    const url = normalizeUrl(decodeEntities(href[1]));
    if (!url || seen.has(url)) continue;
    seen.add(url);
    const titleM = block.match(/<h2[^>]*>([\s\S]*?)<\/h2>/i);
    const snipM = block.match(/<p[^>]*>([\s\S]*?)<\/p>/i);
    results.push({
      title: (titleM ? stripHtml(titleM[1]) : url).slice(0, 180),
      url,
      snippet: (snipM ? stripHtml(snipM[1]) : '').slice(0, 260),
    });
    if (results.length >= limit) break;
  }
  return results;
}

async function searchAnySearch(query, limit) {
  const anyKey = String(process.env.ANYSEARCH_API_KEY || '').trim();
  const res = await safePostJson('https://api.anysearch.com/v1/search', {
    headers: anyKey ? { authorization: `Bearer ${anyKey}` } : {},
    body: JSON.stringify({ query, max_results: limit }),
    timeoutMs: 12000,
  });
  if (res.statusCode < 200 || res.statusCode >= 300) {
    throw new Error(`AnySearch HTTP ${res.statusCode}`);
  }
  const parsed = JSON.parse(res.text);
  if (parsed?.code !== undefined && parsed.code !== 0) {
    throw new Error(`AnySearch err ${parsed.code}`);
  }
  const list = Array.isArray(parsed?.data?.results) ? parsed.data.results : [];
  const out = [];
  for (const it of list) {
    const url = normalizeUrl(it?.url);
    if (!url) continue;
    out.push({
      title: String(it?.title || url).trim().slice(0, 180),
      url,
      snippet: String(it?.snippet || it?.content || '').trim().slice(0, 260),
    });
    if (out.length >= limit) break;
  }
  return out;
}

async function searchDeepSeekApi(query, limit, apiKey) {
  if (!apiKey) throw new Error('无 DeepSeek Key');
  const res = await safePostJson('https://api.deepseek.com/v1/tools/search', {
    headers: { authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({ query, count: limit }),
    timeoutMs: 15000,
  });
  if (res.statusCode < 200 || res.statusCode >= 300) {
    throw new Error(`DeepSeek Search HTTP ${res.statusCode}`);
  }
  const parsed = JSON.parse(res.text);
  const list = Array.isArray(parsed?.results) ? parsed.results : [];
  const out = [];
  for (const it of list) {
    const url = normalizeUrl(it?.url);
    if (!url) continue;
    out.push({
      title: String(it?.title || url).trim().slice(0, 180),
      url,
      snippet: String(it?.summary || it?.snippet || '').trim().slice(0, 260),
    });
    if (out.length >= limit) break;
  }
  return out;
}

async function searchBing(query, limit) {
  const rssUrl = new URL('https://cn.bing.com/search');
  rssUrl.searchParams.set('q', query);
  rssUrl.searchParams.set('format', 'rss');
  rssUrl.searchParams.set('count', String(Math.min(15, limit * 2)));
  rssUrl.searchParams.set('setlang', 'zh-hans');
  rssUrl.searchParams.set('cc', 'CN');
  try {
    const rssRes = await safeFetch(rssUrl.toString(), { maxChars: 200000, timeoutMs: 12000 });
    if (rssRes.ok) {
      const items = parseBingRss(rssRes.body, limit);
      if (items.length) return { provider: 'bing-rss', results: items };
    }
  } catch {}

  const htmlUrl = new URL('https://cn.bing.com/search');
  htmlUrl.searchParams.set('q', query);
  htmlUrl.searchParams.set('count', String(Math.min(15, limit * 2)));
  htmlUrl.searchParams.set('setlang', 'zh-hans');
  htmlUrl.searchParams.set('cc', 'CN');
  const htmlRes = await safeFetch(htmlUrl.toString(), { maxChars: 200000, timeoutMs: 12000 });
  if (!htmlRes.ok) throw new Error(`Bing HTTP ${htmlRes.statusCode}`);
  return { provider: 'bing-html', results: parseBingHtml(htmlRes.body, limit) };
}

// ——— 检索词归一化：同一句话的不同问法（带不带「请问」「？」）应该得到同一批结果 ———
// 只做保守改写：英文/数字/引号里的实体一个都不动，改坏了也只是少几个词，不会把词弄错。
export function normalizeQuery(input, now = new Date()) {
  const raw = String(input ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!raw) return '';
  const y = now.getFullYear();
  const m = now.getMonth() + 1;
  const q = raw
    .replace(/^(请问|想问一下|想问下|我想知道|求问|麻烦问一下)[，,：:\s]*/u, '')
    .replace(/[？！。；，、（）【】「」“”]/gu, ' ')
    .replace(/(是谁|是什么|是哪天|有哪些|是第几卷|分别是|是哪个|叫什么名字)/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[?？!！。]+$/u, '')
    .replace(/[吗呢呀啊]+$/u, '')
    .trim()
    // 「本月」这种相对时间在索引里对不上：换成 2026年12月 才有结果。
    .replace(/本月|这个月/gu, `${y}年${m}月`)
    .replace(/今年/gu, `${y}年`)
    .replace(/去年/gu, `${y - 1}年`);
  return q.replace(/\s+/g, ' ').trim().slice(0, 100);
}

// ——— 凭据：config → 环境变量 → DSH 凭据文件 ———
export function resolveDshHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
}

/**
 * 从 DSH 的凭据文件里取 key（只按名字取，绝不遍历其它凭据）。
 * 旧结构：`refs: { <名称>: <明文> }`；DSH 0.2.x：`records: { <id>: { payload: { token } } }`。
 * 这里用最小正则解析，不引入 YAML 依赖；解析失败就当没有。
 */
export function readDshCredential(ref) {
  const name = String(ref ?? '').trim();
  if (!name) return '';
  try {
    const file = path.join(resolveDshHome(), '.credentials.yaml');
    if (!fs.existsSync(file)) return '';
    const text = fs.readFileSync(file, 'utf8');
    const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const legacy = new RegExp(`^[ \\t]+${esc}:\\s*["']?([^\\s"']+)["']?\\s*$`, 'm').exec(text);
    if (legacy && legacy[1]) return legacy[1];
    const block = new RegExp(`^[ \\t]+${esc}:\\s*$`, 'm').exec(text);
    if (!block) return '';
    const rest = text.slice(block.index + block[0].length).split('\n');
    let baseIndent = null;
    for (const line of rest) {
      if (!line.trim()) continue;
      const indent = (line.match(/^[ \t]*/) || [''])[0].length;
      if (baseIndent === null) baseIndent = indent;
      if (indent < baseIndent) break;
      const token = /^[ \t]*token:\s*["']?([^\s"']+)["']?\s*$/.exec(line);
      if (token && token[1]) return token[1];
    }
  } catch { /* 没凭据文件就是没 key，保持静默 */ }
  return '';
}

/** 解析搜索用 key；返回 { key, source }，key 只在这里出现。 */
export function resolveSearchApiKey(cfg) {
  const fromCfg = String(cfg?.model?.apiKey || '').trim();
  if (fromCfg) return { key: fromCfg, source: 'config' };
  const fromEnv = String(process.env.STELLAR_LITE_API_KEY || process.env.DEEPSEEK_API_KEY || '').trim();
  if (fromEnv) return { key: fromEnv, source: 'env' };
  const fromDsh = readDshCredential(process.env.DEEPSEEK_API_KEY_REF || 'DEEPSEEK_API_KEY')
    || readDshCredential('deepseek-account-platform/default');
  if (fromDsh) return { key: fromDsh, source: 'dsh-credentials' };
  return { key: '', source: 'none' };
}

// ——— 结果缓存：5 分钟 / 64 条。同一个人反复问同一件事时不必再打接口 ———
const SEARCH_CACHE_TTL_MS = 5 * 60 * 1000;
const SEARCH_CACHE_MAX = 64;
const searchCache = new Map();

export function clearSearchCache() {
  searchCache.clear();
}

function cacheGet(key) {
  const hit = searchCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > SEARCH_CACHE_TTL_MS) {
    searchCache.delete(key);
    return null;
  }
  return hit.value;
}

function cacheSet(key, value) {
  if (searchCache.size >= SEARCH_CACHE_MAX) {
    const oldest = [...searchCache.entries()].sort((a, b) => a[1].at - b[1].at).slice(0, Math.ceil(SEARCH_CACHE_MAX / 4));
    for (const [k] of oldest) searchCache.delete(k);
  }
  searchCache.set(key, { at: Date.now(), value });
}

function intInRange(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(n)));
}

function isHighSurrogate(code) { return code >= 0xd800 && code <= 0xdbff; }
function isLowSurrogate(code) { return code >= 0xdc00 && code <= 0xdfff; }

function splitPage(text, rawOffset, maxChars) {
  let start = Number.isFinite(Number(rawOffset)) ? Math.max(0, Math.min(text.length, Math.trunc(Number(rawOffset)))) : 0;
  if (start > 0 && start < text.length && isLowSurrogate(text.charCodeAt(start)) && isHighSurrogate(text.charCodeAt(start - 1))) start -= 1;
  let end = Math.min(text.length, start + maxChars);
  if (end < text.length && end > start && isLowSurrogate(text.charCodeAt(end)) && isHighSurrogate(text.charCodeAt(end - 1))) {
    end -= 1;
    if (end === start) end = Math.min(text.length, start + 2);
  }
  const nextOffset = end < text.length ? end : null;
  return { text: text.slice(start, end), offset: start, nextOffset, truncated: nextOffset !== null, remainingChars: Math.max(0, text.length - end) };
}

function storedDocView(doc, action, rawOffset, maxChars) {
  const fullText = String(doc.text || '');
  const chunk = splitPage(fullText, rawOffset, maxChars);
  const out = {
    ok: true, action, docId: doc.id, kind: doc.kind || 'page',
    url: doc.url, requestedUrl: doc.requestedUrl || doc.url, statusCode: doc.statusCode ?? null,
    contentType: doc.contentType || '', charset: doc.charset || '', encoding: doc.encoding || 'identity',
    title: doc.title || '', byline: doc.byline || '', siteName: doc.siteName || '', publishedAt: doc.publishedAt || '', lang: doc.lang || '',
    source: doc.source || '', mode: doc.mode || '', ...(doc.extraction ? { extraction: doc.extraction } : {}),
    totalChars: fullText.length, offset: chunk.offset, nextOffset: chunk.nextOffset, truncated: chunk.truncated, remainingChars: chunk.remainingChars,
    text: chunk.text, outline: doc.outline || [], links: doc.links || [], warnings: doc.warnings || [],
  };
  if (doc.kind === 'crawl') {
    out.pages = doc.pages || []; out.attempted = doc.attempted ?? 0; out.succeeded = doc.succeeded ?? 0; out.failed = doc.failed ?? 0;
    out.stoppedReason = doc.stoppedReason || ''; out.limitReached = !!doc.limitReached;
  }
  return out;
}

/** 仅在内存里擦除带签名参数的原 URL/敏感参数；fail/error 路径还会整体隐藏 URL，成功正文只定点脱敏。 */
function shareCardRedactionVariants(raw) {
  const set = new Set();
  const add = (v) => { const s = String(v || ''); if (s) set.add(s); };
  const s = String(raw || '');
  add(s);
  try { add(encodeURI(s)); add(encodeURIComponent(s)); add(decodeURIComponent(s)); } catch {}
  try { add(new URL(s).toString()); } catch {}
  return [...set].sort((a, b) => b.length - a.length);
}
function redactShareCardSecrets(text, variants = []) {
  let out = String(text ?? '');
  for (const v of variants) out = out.split(v).join('[分享卡片原链接已隐藏]');
  out = out.replace(/((?:token|secret|ticket|session|signature|passkey|password|passwd|cookie|csrf|auth|sign|sig|access_key|api_key)\s*[=:]\s*)[^\s&"'<>]+/gi, '$1[已隐藏]');
  return out;
}
function redactShareCardText(text, variants = []) {
  return redactShareCardSecrets(text, variants).replace(/https?:\/\/[^\s"'<>]+/gi, '[链接已隐藏]');
}
function sanitizeShareCardValue(value, variants, broad = true, seen = new WeakSet()) {
  if (typeof value === 'string') return broad ? redactShareCardText(value, variants) : redactShareCardSecrets(value, variants);
  if (value == null || typeof value !== 'object') return value;
  if (value instanceof Error) return broad ? redactShareCardText(value.message, variants) : redactShareCardSecrets(value.message, variants);
  if (seen.has(value)) return null;
  seen.add(value);
  if (Array.isArray(value)) return value.map((v) => sanitizeShareCardValue(v, variants, broad, seen));
  const out = {};
  for (const [k, v] of Object.entries(value)) out[k] = sanitizeShareCardValue(v, variants, broad, seen);
  return out;
}

export function createWebTool({ getConfig = null, paths = null, store = null, fetchResource = safeFetchResource, pageFetcher = null, fetchRobots = null, sleep = null, now = null } = {}) {
  const docs = store || new WebDocStore({ dir: paths && paths.stateDir ? path.join(paths.stateDir, 'web-docs') : '' });
  const fetchPage = (url, opts = {}) => pageFetcher ? pageFetcher(url, opts) : fetchAndExtractPage({ url, fetchResource, ...opts });
  const robotsFetcher = fetchRobots || ((u, o) => fetchResource(u, o));
  const pause = sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const nowFn = now || Date.now;
  return async function executeWeb(args = {}, ctx = {}) {
    const act = String(args.action || '').trim().toLowerCase();
    if (act === 'fetch') {
      let url = String(args.url || '').trim();
      if (!url) throw new Error('web fetch 需要 url');
      // QQ 分享卡片的临时引用只凭 ToolRegistry 透传的可信 ctx 解析；模型 args 不能自报会话。
      let cardRef = null;
      let redactionVariants = [];
      if (isShareCardRef(url)) {
        cardRef = resolveShareCardInput(url, { roleKey: shareCardRoleKey(paths, typeof getConfig === 'function' ? getConfig() : null), context: ctx });
        url = cardRef.url;
        redactionVariants = shareCardRedactionVariants(url);
      }
      const maxChars = intInRange(args.maxChars, 12000, 500, 30000);
      const maxBytes = intInRange(args.maxBytes, 4 * 1024 * 1024, 64 * 1024, 16 * 1024 * 1024);
      const mode = String(args.mode || 'main').trim().toLowerCase() === 'full' ? 'full' : 'main';
      let res;
      try {
        res = await fetchPage(url, { mode, maxBytes, timeoutMs: 15000 });
      } catch (err) {
        if (!cardRef) throw err;
        const detail = redactShareCardText(err?.message || String(err || ''), redactionVariants);
        throw new Error('当前会话分享卡片引用读取失败：' + (detail || '网页读取器异常'));
      }
      if (!res || !res.ok) {
        if (!cardRef) return { ok: false, action: 'fetch', ...(res || { code: 'empty_result', error: '网页抓取器未返回结果' }) };
        if (!res || typeof res !== 'object') {
          return { ok: false, action: 'fetch', code: 'fetch_failed', error: redactShareCardText(res || '网页抓取器未返回结果', redactionVariants) };
        }
        // 失败结果可能被 reader 回填 url/finalUrl/error/hint；对引用路径全部脱敏并禁止回显原链接。
        return { ...sanitizeShareCardValue(res, redactionVariants), ok: false, action: 'fetch' };
      }
      // 成功正文保留普通网页内容；只擦除注册表原文/敏感参数本身，不把无关链接当错误隐藏。
      const safeRes = cardRef ? sanitizeShareCardValue(res, redactionVariants, false) : res;
      const safeDisplayUrl = cardRef ? (cardRef.card?.url || '分享卡片临时引用（原链接不落盘）') : null;
      const saved = docs.save({
        kind: 'page', url: safeDisplayUrl || safeRes.finalUrl || safeRes.url || url, requestedUrl: safeDisplayUrl || url, statusCode: safeRes.statusCode ?? null,
        contentType: safeRes.contentType || '', charset: safeRes.charset || '', encoding: safeRes.encoding || 'identity',
        title: safeRes.title || '', byline: safeRes.byline || '', siteName: safeRes.siteName || '', publishedAt: safeRes.publishedAt || '', lang: safeRes.lang || '',
        source: safeRes.source || '', mode: safeRes.mode || mode, ...(safeRes.extraction ? { extraction: safeRes.extraction } : {}),
        text: String(safeRes.text || ''), links: safeRes.links || [], outline: safeRes.outline || [], warnings: safeRes.warnings || [],
      });
      return storedDocView(saved, 'fetch', args.offset, maxChars);
    }

    if (act === 'read') {
      const docId = String(args.docId || args.doc_id || '').trim();
      if (!docId) throw new Error('web read 需要 docId');
      const maxChars = intInRange(args.maxChars, 12000, 500, 30000);
      const doc = docs.get(docId);
      if (!doc) return { ok: false, action: 'read', docId, code: 'doc_not_found', error: '找不到该全文文档（可能已过期或已被清理）', hint: '请重新调用 web action="fetch" 或 action="crawl" 生成新的 docId，再读取全文分页。' };
      return storedDocView(doc, 'read', args.offset, maxChars);
    }

    if (act === 'crawl') {
      const url = String(args.url || '').trim();
      if (!url) throw new Error('web crawl 需要 url');
      const maxChars = intInRange(args.maxChars, 12000, 500, 30000);
      const mode = String(args.mode || 'main').trim().toLowerCase() === 'full' ? 'full' : 'main';
      const res = await crawlSite({
        startUrl: url, maxPages: args.maxPages, maxDepth: args.maxDepth, delayMs: args.delayMs, maxTotalMs: args.maxTotalMs,
        fetchPage: (u) => fetchPage(u, { mode, timeoutMs: 15000 }), fetchRobots: robotsFetcher, sleep: pause, now: nowFn,
      });
      if (!res || !res.ok) return { ok: false, action: 'crawl', ...(res || { code: 'crawl_failed', error: '整站抓取未返回结果', pages: [] }) };
      const saved = docs.save({
        kind: 'crawl', url: res.finalUrl || res.url || url, requestedUrl: url, statusCode: res.statusCode ?? null,
        contentType: 'text/plain', charset: 'utf-8', encoding: 'identity', title: res.title || '', byline: '', siteName: res.siteName || '', publishedAt: '', lang: '',
        source: 'crawl', mode: 'crawl', extraction: 'crawl', text: String(res.text || ''), links: [], outline: [], warnings: res.warnings || [],
        pages: res.pages || [], attempted: res.attempted || 0, succeeded: res.succeeded || 0, failed: res.failed || 0,
        stoppedReason: res.stoppedReason || '', limitReached: !!res.limitReached,
      });
      return storedDocView(saved, 'crawl', args.offset, maxChars);
    }

    if (act === 'search') {
      const rawQuery = String(args.query || args.q || '').trim();
      if (!rawQuery) throw new Error('web search 需要 query');
      const limit = Math.max(1, Math.min(10, Number(args.limit) || 6));
      const cfg = typeof getConfig === 'function' ? getConfig() : {};
      const wanted = ['deepseek-api', 'anysearch', 'bing', 'auto'].includes(String(args.provider || '').trim())
        ? String(args.provider).trim()
        : 'auto';

      // 先收成检索词再进缓存：同一句话的不同问法应该命中同一条缓存。
      const q = args.rawQuery === true ? rawQuery : normalizeQuery(rawQuery);
      if (!q) throw new Error('查询词为空');
      const cacheKey = `${wanted}|${q}|${limit}`;
      const cached = cacheGet(cacheKey);
      if (cached) return { ...cached, query_raw: rawQuery, cached: true };

      const { key: apiKey, source: keySource } = resolveSearchApiKey(cfg);
      const failures = [];
      let provider = '';
      let results = null;
      let fallbackFrom = '';

      const tryDeepSeek = async () => {
        try {
          const list = await searchDeepSeekApi(q, limit, apiKey);
          if (list.length) { provider = 'deepseek-api'; results = list; }
          else failures.push('DeepSeekSearch: 0 条');
        } catch (err) {
          failures.push(`DeepSeekSearch: ${err?.message ?? err}`);
        }
      };
      const tryAnySearch = async () => {
        try {
          const list = await searchAnySearch(q, limit);
          if (list.length) { provider = 'anysearch'; results = list; }
          else failures.push('AnySearch: 0 条');
        } catch (err) {
          failures.push(`AnySearch: ${err?.message ?? err}`);
        }
      };
      const tryBing = async () => {
        try {
          const b = await searchBing(q, limit);
          provider = b.provider;
          results = b.results && b.results.length ? b.results : null;
          if (!results) failures.push('Bing: 0 条');
        } catch (err) {
          failures.push(`Bing: ${err?.message ?? err}`);
        }
      };

      // auto：官方接口优先（最快最准），AnySearch 兜底，Bing 最后。
      if (wanted === 'deepseek-api' || wanted === 'auto') {
        if (apiKey) await tryDeepSeek();
        else failures.push('DeepSeekSearch: 无可用 Key');
        if (!results && wanted === 'auto') fallbackFrom = 'deepseek-api';
      }
      if (!results && (wanted === 'anysearch' || wanted === 'auto')) await tryAnySearch();
      if (!results && (wanted === 'bing' || wanted === 'auto')) await tryBing();

      if (!results || !results.length) {
        throw new Error(`联网搜索失败：${failures.join('；') || '没有可用 provider'}`);
      }

      const payload = {
        query: q,
        query_raw: rawQuery,
        provider,
        count: results.length,
        results,
        ...(fallbackFrom && provider !== fallbackFrom ? { fallbackFrom } : {}),
        ...(keySource === 'none' ? { note: '未找到 DeepSeek Key，已用备用搜索源' } : {}),
      };
      cacheSet(cacheKey, payload);
      return payload;
    }

    throw new Error(`未知 web 动作：${act}`);
  };
}
