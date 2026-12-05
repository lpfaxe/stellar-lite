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
      const q = String(args.query || args.q || '').trim();
      if (!q) throw new Error('web search 需要 query');
      const limit = Math.max(1, Math.min(10, Number(args.limit) || 6));
      const cfg = typeof getConfig === 'function' ? getConfig() : {};
      const apiKey = String(cfg?.model?.apiKey || process.env.STELLAR_LITE_API_KEY || process.env.DEEPSEEK_API_KEY || '').trim();

      const failures = [];
      let provider = '';
      let results = null;

      try {
        const list = await searchAnySearch(q, limit);
        if (list.length) { provider = 'anysearch'; results = list; }
      } catch (err) {
        failures.push(`AnySearch: ${err?.message ?? err}`);
      }

      if (!results && apiKey) {
        try {
          const list = await searchDeepSeekApi(q, limit, apiKey);
          if (list.length) { provider = 'deepseek-api'; results = list; }
        } catch (err) {
          failures.push(`DeepSeekSearch: ${err?.message ?? err}`);
        }
      }

      if (!results) {
        try {
          const b = await searchBing(q, limit);
          provider = b.provider;
          results = b.results;
        } catch (err) {
          failures.push(`Bing: ${err?.message ?? err}`);
        }
      }

      if (!results) {
        throw new Error(`联网搜索失败：${failures.join('；')}`);
      }

      return {
        query: q,
        provider,
        count: results.length,
        results,
        ...(results.length === 0 ? { note: '未检索到有效条目，可换关键词重试；若连续为空请勿重复硬搜' } : {}),
      };
    }

    throw new Error(`未知 web 动作：${act}`);
  };
}
