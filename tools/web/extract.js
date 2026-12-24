// 网页原文抽取：解压、编码识别、HTML→保留结构的纯文本。
// 无第三方依赖；只读 HTTP 字节，不执行页面脚本。
import zlib from 'node:zlib';

const DEFAULT_MAX_DECODED = 16 * 1024 * 1024;
const FENCE = String.fromCharCode(96, 96, 96);

const NAMED_ENTITIES = Object.freeze({
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0',
  ndash: '\u2013', mdash: '\u2014', hellip: '\u2026', copy: '\u00a9', reg: '\u00ae', trade: '\u2122',
  lsquo: '\u2018', rsquo: '\u2019', ldquo: '\u201c', rdquo: '\u201d', laquo: '\u00ab', raquo: '\u00bb',
  middot: '\u00b7', bull: '\u2022', times: '\u00d7', divide: '\u00f7', deg: '\u00b0', plusmn: '\u00b1',
  sect: '\u00a7', para: '\u00b6', euro: '\u20ac', pound: '\u00a3', yen: '\u00a5', cent: '\u00a2',
  frac12: '\u00bd', frac14: '\u00bc', frac34: '\u00be', sup2: '\u00b2', sup3: '\u00b3', micro: '\u00b5',
  shy: '\u00ad', ensp: '\u2002', emsp: '\u2003', thinsp: '\u2009', zwnj: '\u200c', zwj: '\u200d',
  lrm: '\u200e', rlm: '\u200f', alpha: '\u03b1', beta: '\u03b2', gamma: '\u03b3', delta: '\u03b4',
  pi: '\u03c0', sigma: '\u03c3', omega: '\u03c9', lambda: '\u03bb', mu: '\u03bc',
});

export function decodeEntities(text) {
  return String(text ?? '')
    .replace(/&#x([0-9a-f]+);/gi, (m, hex) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : '';
    })
    .replace(/&#(\d+);/g, (m, dec) => {
      const code = Number(dec);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : '';
    })
    .replace(/&([a-zA-Z][a-zA-Z0-9]+);/g, (m, name) => Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, name) ? NAMED_ENTITIES[name] : m);
}

export function normalizeCharsetLabel(raw) {
  const s = String(raw ?? '').trim().toLowerCase().replace(/^["']|["']$/g, '');
  if (!s) return '';
  const aliases = {
    'utf8': 'utf-8', 'utf-8': 'utf-8', 'unicode-1-1-utf-8': 'utf-8',
    'gbk': 'gb18030', 'gb2312': 'gb18030', 'gb_2312': 'gb18030', 'gb_2312-80': 'gb18030', 'x-gbk': 'gb18030', 'gb18030': 'gb18030', 'csgb2312': 'gb18030',
    'big5': 'big5', 'big5-hkscs': 'big5', 'x-x-big5': 'big5',
    'shift_jis': 'shift_jis', 'shift-jis': 'shift_jis', 'sjis': 'shift_jis', 'x-sjis': 'shift_jis', 'windows-31j': 'shift_jis', 'ms932': 'shift_jis',
    'euc-jp': 'euc-jp', 'euc-kr': 'euc-kr', 'ks_c_5601-1987': 'euc-kr', 'windows-949': 'euc-kr',
    'windows-1252': 'windows-1252', 'iso-8859-1': 'windows-1252', 'latin1': 'windows-1252', 'us-ascii': 'windows-1252', 'ascii': 'windows-1252',
    'utf-16': 'utf-16le', 'utf-16le': 'utf-16le', 'utf-16be': 'utf-16be',
    'iso-8859-2': 'iso-8859-2', 'windows-1251': 'windows-1251', 'koi8-r': 'koi8-r',
  };
  const label = aliases[s] || s;
  try { new TextDecoder(label); return label; } catch { return ''; }
}

export function decodeContent(buffer, { contentEncoding = '', maxDecodedBytes = DEFAULT_MAX_DECODED } = {}) {
  let buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer ?? []);
  const limit = Number(maxDecodedBytes) > 0 ? Math.floor(Number(maxDecodedBytes)) : DEFAULT_MAX_DECODED;
  const encodings = String(contentEncoding || '').split(',').map((s) => s.trim().toLowerCase()).filter((s) => s && s !== 'identity');
  if (!encodings.length && buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) encodings.push('gzip');
  const tooLarge = (err) => {
    if (err && (err.code === 'ERR_BUFFER_TOO_LARGE' || /too large|maxOutputLength|Cannot create a Buffer larger/i.test(String(err.message || '')))) return true;
    return err && err.__tooLarge === true;
  };
  const unpack = (fn, input) => {
    try { return fn(input, { maxOutputLength: limit }); }
    catch (err) {
      if (tooLarge(err)) { const e = new Error('解压后内容超过大小限制'); e.code = 'too_large'; throw e; }
      throw err;
    }
  };
  for (let i = encodings.length - 1; i >= 0; i -= 1) {
    const enc = encodings[i];
    try {
      if (enc === 'gzip' || enc === 'x-gzip') buf = unpack(zlib.gunzipSync, buf);
      else if (enc === 'br') buf = unpack(zlib.brotliDecompressSync, buf);
      else if (enc === 'deflate' || enc === 'x-deflate') {
        try { buf = unpack(zlib.inflateSync, buf); }
        catch (err) {
          if (err && err.code === 'too_large') throw err;
          buf = unpack(zlib.inflateRawSync, buf);
        }
      } else if (enc === 'identity') continue;
      else { const e = new Error('不支持的 Content-Encoding：' + enc); e.code = 'unsupported_encoding'; throw e; }
    } catch (err) {
      if (err && (err.code === 'too_large' || err.code === 'unsupported_encoding')) throw err;
      const e = new Error('内容解压失败（' + enc + '）：' + String(err && err.message || err));
      e.code = 'decode_error';
      throw e;
    }
  }
  return buf;
}

export function detectCharset(buffer, contentType = '') {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer ?? []);
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return { charset: 'utf-8', source: 'bom', declared: 'utf-8-bom' };
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return { charset: 'utf-16le', source: 'bom', declared: 'utf-16le-bom' };
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) return { charset: 'utf-16be', source: 'bom', declared: 'utf-16be-bom' };

  let declared = '';
  const headerMatch = /charset\s*=\s*["']?\s*([^;"'\s]+)/i.exec(String(contentType || ''));
  if (headerMatch) {
    declared = headerMatch[1];
    const label = normalizeCharsetLabel(declared);
    if (label) return { charset: label, source: 'header', declared };
  }

  const head = buf.subarray(0, Math.min(buf.length, 8192)).toString('latin1');
  const metaRe = /<meta\b[^>]*>/gi;
  let m;
  while ((m = metaRe.exec(head))) {
    const tag = m[0];
    let cand = '';
    const cm = /charset\s*=\s*["']?\s*([a-z0-9._:-]+)/i.exec(tag);
    if (cm) cand = cm[1];
    if (!cand) {
      const cont = /content\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag);
      if (cont) { const c2 = /charset\s*=\s*["']?\s*([a-z0-9._:-]+)/i.exec(cont[1] || cont[2] || cont[3] || ''); if (c2) cand = c2[1]; }
    }
    if (cand) {
      const label = normalizeCharsetLabel(cand);
      if (label) return { charset: label, source: 'meta', declared: cand };
      declared = cand;
    }
  }
  const xml = /<\?xml\b[^>]*\bencoding\s*=\s*["']([^"']+)["']/i.exec(head);
  if (xml) {
    const label = normalizeCharsetLabel(xml[1]);
    if (label) return { charset: label, source: 'xml', declared: xml[1] };
    declared = xml[1];
  }
  try { new TextDecoder('utf-8', { fatal: true }).decode(buf); return { charset: 'utf-8', source: 'utf-8-valid', declared }; } catch { /* 非 UTF-8 */ }
  try { new TextDecoder('gb18030', { fatal: true }).decode(buf); return { charset: 'gb18030', source: 'fallback', declared }; } catch { /* 继续回退 */ }
  return { charset: 'windows-1252', source: 'fallback', declared };
}

export function decodeBody(buffer, contentType = '', { contentEncoding = '', maxDecodedBytes = DEFAULT_MAX_DECODED } = {}) {
  const raw = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer ?? []);
  const encoding = String(contentEncoding || '').trim().toLowerCase() || 'identity';
  const warnings = [];
  const decoded = decodeContent(raw, { contentEncoding, maxDecodedBytes });
  const det = detectCharset(decoded, contentType);
  let text = '';
  try { text = new TextDecoder(det.charset, { fatal: false }).decode(decoded); }
  catch {
    warnings.push('无法按 ' + det.charset + ' 解码，已回退 UTF-8');
    text = new TextDecoder('utf-8', { fatal: false }).decode(decoded);
  }
  if (det.charset !== 'utf-8' && det.source === 'fallback') warnings.push('未声明可识别编码，已按字节推断为 ' + det.charset);
  if (text.includes('\ufffd')) warnings.push('按 ' + det.charset + ' 解码时出现无法识别的字节（显示为替换字符）');
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  return { text, charset: det.charset, encoding, warnings };
}

export function normalizePlainText(text) {
  return String(text ?? '')
    .replace(/^\ufeff/, '')
    .replace(/\r\n?/g, '\n')
    .replace(/\u0000/g, '')
    .replace(/\u00a0/g, ' ')
    .split('\n')
    .map((line) => line.replace(/[ \t\f\v]+$/g, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function buildOutline(text) {
  const outline = [];
  const lines = String(text ?? '').split('\n');
  let offset = 0;
  for (const line of lines) {
    const m = /^(#{1,6})\s+(.+?)\s*$/.exec(line);
    if (m && outline.length < 300) outline.push({ level: m[1].length, title: m[2].slice(0, 160), offset });
    offset += line.length + 1;
  }
  return outline;
}

function parseAttributes(raw) {
  const attrs = {};
  const re = /([^\s"'<>\/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>]+)))?/g;
  let m;
  while ((m = re.exec(String(raw || '')))) {
    const name = m[1].toLowerCase();
    attrs[name] = decodeEntities(m[2] ?? m[3] ?? m[4] ?? '');
  }
  return attrs;
}

function normalizeInlineText(s) {
  return String(s ?? '').replace(/\s+/g, ' ').trim();
}

function stripTags(raw) {
  return normalizeInlineText(decodeEntities(String(raw || '').replace(/<[^>]*>/g, ' ')));
}

const VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr', 'keygen']);
const NON_TEXT_BLOCKS = ['script', 'style', 'noscript', 'template', 'svg', 'canvas', 'iframe', 'object', 'embed', 'audio', 'video', 'map', 'textarea', 'select', 'datalist', 'dialog'];
const RAW_BLOCK_RE = new RegExp('<(?:' + NON_TEXT_BLOCKS.join('|') + ')\\b[^>]*>[\\s\\S]*?<\\/(?:' + NON_TEXT_BLOCKS.join('|') + ')\\s*>', 'gi');
const RAW_SELF_RE = new RegExp('<(?:' + NON_TEXT_BLOCKS.join('|') + ')\\b[^>]*\\/>', 'gi');
const BLOCK_TAGS = new Set(['address', 'article', 'aside', 'blockquote', 'dd', 'details', 'div', 'dl', 'dt', 'fieldset', 'figcaption', 'figure', 'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hr', 'li', 'main', 'nav', 'ol', 'p', 'pre', 'section', 'summary', 'table', 'tbody', 'tfoot', 'thead', 'ul']);
const P_CLOSERS = new Set(['address', 'article', 'aside', 'blockquote', 'div', 'dl', 'fieldset', 'figcaption', 'figure', 'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hr', 'main', 'nav', 'ol', 'p', 'pre', 'section', 'table', 'ul']);

function stripNonTextBlocks(html) {
  return String(html || '')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(RAW_BLOCK_RE, ' ')
    .replace(RAW_SELF_RE, ' ');
}

function buildTree(html) {
  const root = { tag: '#root', attrs: {}, children: [], parent: null };
  const stack = [root];
  const append = (item) => {
    const parent = stack[stack.length - 1];
    if (typeof item === 'string') { if (item) parent.children.push({ tag: '#text', text: item, parent }); }
    else { item.parent = parent; parent.children.push(item); }
  };
  const tokenRe = /<!--[\s\S]*?-->|<!\[CDATA\[([\s\S]*?)\]\]>|<\?[\s\S]*?\?>|<!DOCTYPE[^>]*>|<\/\s*([a-zA-Z][\w:-]*)\s*>|<([a-zA-Z][\w:-]*)((?:"[^"]*"|'[^']*'|[^'">])*)>/gi;
  let last = 0;
  let m;
  while ((m = tokenRe.exec(html))) {
    if (m.index > last) append(decodeEntities(html.slice(last, m.index)));
    last = tokenRe.lastIndex;
    if (m[1] !== undefined) { append(m[1]); continue; }
    if (m[2]) {
      const tag = m[2].toLowerCase();
      for (let i = stack.length - 1; i >= 1; i -= 1) { if (stack[i].tag === tag) { stack.length = i; break; } }
      continue;
    }
    if (m[3]) {
      const tag = m[3].toLowerCase();
      const top = stack[stack.length - 1];
      if (tag === 'p' || P_CLOSERS.has(tag)) { if (stack[stack.length - 1].tag === 'p') stack.pop(); }
      if (tag === 'li' && stack[stack.length - 1].tag === 'li') stack.pop();
      if ((tag === 'dt' || tag === 'dd') && ['dt', 'dd'].includes(stack[stack.length - 1].tag)) stack.pop();
      if ((tag === 'td' || tag === 'th') && ['td', 'th'].includes(stack[stack.length - 1].tag)) stack.pop();
      if (tag === 'tr') { while (['td', 'th', 'tr'].includes(stack[stack.length - 1].tag)) stack.pop(); }
      if (tag === 'option' && stack[stack.length - 1].tag === 'option') stack.pop();
      const rawAttrs = m[4] || '';
      const node = { tag, attrs: parseAttributes(rawAttrs), children: [] };
      append(node);
      const selfClosing = /\/\s*$/.test(rawAttrs) || VOID_TAGS.has(tag);
      if (!selfClosing) stack.push(node);
    }
  }
  if (last < html.length) append(decodeEntities(html.slice(last)));
  return root;
}

function findFirst(node, tag) {
  if (node.tag === tag) return node;
  for (const child of node.children || []) {
    if (child.tag === '#text') continue;
    const found = findFirst(child, tag);
    if (found) return found;
  }
  return null;
}

function collectRawText(node) {
  if (node.tag === '#text') return node.text || '';
  let out = '';
  for (const child of node.children || []) out += collectRawText(child);
  return out;
}

function shouldPruneForMain(node, stripHeaderFooter) {
  const tag = node.tag;
  const role = String((node.attrs && node.attrs.role) || '').toLowerCase();
  if (['nav', 'aside', 'form', 'button', 'dialog', 'menu'].includes(tag)) return true;
  if (['navigation', 'complementary', 'search', 'dialog', 'menuitem', 'menu'].includes(role)) return true;
  if (stripHeaderFooter && (tag === 'header' || tag === 'footer')) return true;
  if (stripHeaderFooter && (role === 'banner' || role === 'contentinfo')) return true;
  return false;
}

function renderNode(node, out, ctx) {
  if (node.tag === '#text') { out.push(ctx.inPre ? (node.text || '') : String(node.text || '').replace(/\s+/g, ' ')); return; }
  if (ctx.prune && shouldPruneForMain(node, ctx.stripHeaderFooter)) return;
  const tag = node.tag;
  if (tag === 'br') { out.push('\n'); return; }
  if (tag === 'hr') { out.push('\n\n'); return; }
  if (tag === 'pre') {
    const raw = collectRawText(node).replace(/\r\n?/g, '\n').replace(/\u00a0/g, ' ').replace(/^\n+|\n+$/g, '');
    out.push('\n\n' + FENCE + '\n' + raw + '\n' + FENCE + '\n\n');
    return;
  }
  if (/^h[1-6]$/.test(tag)) {
    const level = Number(tag[1]);
    out.push('\n\n' + '#'.repeat(level) + ' ');
    for (const child of node.children || []) renderNode(child, out, ctx);
    out.push('\n\n');
    return;
  }
  if (tag === 'li') {
    out.push('\n- ');
    for (const child of node.children || []) renderNode(child, out, ctx);
    out.push('\n');
    return;
  }
  if (tag === 'tr') {
    out.push('\n');
    for (const child of node.children || []) renderNode(child, out, ctx);
    out.push(' |\n');
    return;
  }
  if (tag === 'td' || tag === 'th') {
    out.push(' | ');
    for (const child of node.children || []) renderNode(child, out, ctx);
    return;
  }
  if (tag === 'img') { return; }
  if (BLOCK_TAGS.has(tag)) {
    out.push('\n');
    for (const child of node.children || []) renderNode(child, out, ctx);
    out.push('\n');
    return;
  }
  for (const child of node.children || []) renderNode(child, out, ctx);
}

function normalizeRendered(raw) {
  const lines = String(raw || '').replace(/\r\n?/g, '\n').replace(/\u00a0/g, ' ').split('\n');
  const out = [];
  let inCode = false;
  for (const line of lines) {
    if (line.trim().startsWith(FENCE)) { inCode = !inCode; out.push(FENCE); continue; }
    if (inCode) { out.push(line.replace(/\s+$/g, '')); continue; }
    const normalized = line.replace(/[ \t\f\v]+/g, ' ').trim();
    if (!normalized && (!out.length || out[out.length - 1] === '')) continue;
    out.push(normalized);
  }
  while (out.length && out[out.length - 1] === '') out.pop();
  return out.join('\n');
}

function extractMetadata(html, baseUrl) {
  const meta = {};
  const metaRe = /<meta\b((?:"[^"]*"|'[^']*'|[^'">])*)>/gi;
  let m;
  while ((m = metaRe.exec(html))) {
    const attrs = parseAttributes(m[1]);
    const key = String(attrs.property || attrs.name || attrs.itemprop || '').trim().toLowerCase();
    if (key && attrs.content) meta[key] = normalizeInlineText(attrs.content);
  }
  const tm = /<title\b[^>]*>([\s\S]*?)<\/title\s*>/i.exec(html);
  const htmlTitle = tm ? stripTags(tm[1]) : '';
  const title = normalizeInlineText(meta['og:title'] || meta['twitter:title'] || htmlTitle);
  const hm = /<html\b((?:"[^"]*"|'[^']*'|[^'">])*)>/i.exec(html);
  const htmlAttrs = hm ? parseAttributes(hm[1]) : {};
  let hostname = '';
  try { hostname = new URL(baseUrl).hostname; } catch { /* ignore */ }
  return {
    title,
    byline: normalizeInlineText(meta['article:author'] || meta['author'] || ''),
    siteName: normalizeInlineText(meta['og:site_name'] || meta['application-name'] || '') || hostname,
    publishedAt: normalizeInlineText(meta['article:published_time'] || meta['datepublished'] || meta['og:published_time'] || meta['pubdate'] || meta['publishdate'] || ''),
    lang: normalizeInlineText(htmlAttrs.lang || htmlAttrs['xml:lang'] || meta['og:locale'] || ''),
  };
}

function extractLinks(html, baseUrl) {
  const links = [];
  const seen = new Set();
  const re = /<a\b((?:"[^"]*"|'[^']*'|[^'">])*)>([\s\S]*?)<\/a\s*>/gi;
  let m;
  while ((m = re.exec(html))) {
    if (links.length >= 300) break;
    const attrs = parseAttributes(m[1]);
    let href = String(attrs.href || '').trim();
    if (!href || href.startsWith('#')) continue;
    if (/^(jn?a:)?(javascript|mailto|tel|data|blob|about):/i.test(href)) continue;
    href = decodeEntities(href);
    try {
      const u = new URL(href, baseUrl || undefined);
      if (!['http:', 'https:'].includes(u.protocol)) continue;
      u.hash = '';
      const url = u.toString();
      if (seen.has(url)) continue;
      seen.add(url);
      links.push({ url, text: stripTags(m[2]).slice(0, 160) });
    } catch { /* 无效链接忽略 */ }
  }
  return links;
}

function findMainCandidate(node, ctx) {
  if (!node || node.tag === '#text') return;
  if (node !== ctx.body && node.tag !== '#root') {
    const tag = node.tag;
    const role = String((node.attrs && node.attrs.role) || '').toLowerCase();
    const ident = ((node.attrs && (node.attrs.id || '')) + ' ' + ((node.attrs && node.attrs.class) || '')).trim();
    const explicit = tag === 'article' || tag === 'main' || role === 'main';
    const named = !explicit && ['div', 'section', 'td'].includes(tag) && /article|content|post|entry|rich_media_content|js_content|story|main|text/i.test(ident) && !/comment|sidebar|footer|header|nav|menu|promo|advert|related|share|toolbar|breadcrumb/i.test(ident);
    if (explicit || named) {
      const out = [];
      renderNode(node, out, { prune: true, stripHeaderFooter: false, inPre: false });
      const len = normalizeRendered(out.join('')).length;
      const score = len + (explicit ? 20 : 0);
      if (len > 0 && (!ctx.best || score > ctx.best.score)) ctx.best = { node, score, len, explicit: explicit || tag === 'main' };
    }
  }
  for (const child of node.children || []) findMainCandidate(child, ctx);
}

export function extractHtml(html, { baseUrl = '', mode = 'main' } = {}) {
  const original = String(html ?? '').replace(/^\ufeff/, '');
  const warnings = [];
  const metadata = extractMetadata(original, baseUrl);
  const links = extractLinks(original, baseUrl);
  const sanitized = stripNonTextBlocks(original);
  const tree = buildTree(sanitized);
  const body = findFirst(tree, 'body') || tree;
  const useMain = String(mode || 'main').toLowerCase() !== 'full';
  let chosen = body;
  let extraction = 'body';
  let stripHeaderFooter = false;
  if (useMain) {
    const ctx = { body, best: null };
    findMainCandidate(body, ctx);
    if (ctx.best) {
      chosen = ctx.best.node;
      extraction = ctx.best.explicit ? 'article' : 'region';
      stripHeaderFooter = !ctx.best.explicit;
    } else {
      extraction = 'body';
      stripHeaderFooter = true;
    }
  } else extraction = 'full';
  const out = [];
  renderNode(chosen, out, { prune: useMain, stripHeaderFooter, inPre: false });
  const text = normalizeRendered(out.join(''));
  const outline = buildOutline(text);
  if (!metadata.title && outline.length) metadata.title = outline[0].title;
  if (useMain && extraction === 'body') warnings.push('未识别到独立正文区，已提取整页可见文字（去掉导航/页脚等）；需要全部可见文字可用 mode:"full"');
  return { ...metadata, text, links, outline, warnings, extraction };
}
