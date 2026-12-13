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
import { safeFetch, safePostJson } from '../../core/security/safe-fetch.js';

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

export function createWebTool({ getConfig = null } = {}) {
  return async function executeWeb(args = {}) {
    const act = String(args.action || '').trim().toLowerCase();
    if (act === 'fetch') {
      const url = String(args.url || '').trim();
      if (!url) throw new Error('web fetch 需要 url');
      const maxChars = Math.max(500, Math.min(30000, Number(args.maxChars) || 12000));
      const res = await safeFetch(url, { maxChars: maxChars * 2, timeoutMs: 15000 });
      return {
        url: res.url,
        statusCode: res.statusCode,
        truncated: res.truncated,
        text: stripHtml(res.body).slice(0, maxChars),
      };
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
