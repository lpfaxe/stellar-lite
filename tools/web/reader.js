// 公网网页阅读器：一次抓取 → 解压/编码识别 → 文本抽取 → 结构化结果或明确失败分类。
import { safeFetchResource } from '../../core/security/safe-fetch.js';
import {
  decodeContent, decodeBody, extractHtml, normalizePlainText, buildOutline,
} from './extract.js';

function headerValue(headers, name) {
  if (!headers || typeof headers !== 'object') return '';
  const wanted = name.toLowerCase();
  if (Object.prototype.hasOwnProperty.call(headers, wanted)) {
    const v = headers[wanted];
    return Array.isArray(v) ? v.join(', ') : String(v ?? '');
  }
  for (const [key, v] of Object.entries(headers)) {
    if (key.toLowerCase() === wanted) return Array.isArray(v) ? v.join(', ') : String(v ?? '');
  }
  return '';
}

function hostOf(url) {
  try { return new URL(url).hostname; } catch { return ''; }
}

function fail(url, code, error, hint, extra = {}) {
  return { ok: false, url, code, error, hint, ...extra };
}

function mapFetchError(err, url) {
  const msg = String(err && err.message || err);
  let code = 'network_error';
  let hint = '网络请求失败，请稍后重试或检查域名是否可访问。';
  if (/禁止访问内网|本机地址|域名解析到内网/.test(msg)) {
    code = 'forbidden_url';
    hint = '出于 SSRF 安全策略，拒绝访问内网/本机/保留地址；只允许公网 http(s) 地址。';
  } else if (/URL 无效|仅允许 http\/https|URL 不能包含凭据/.test(msg)) {
    code = 'invalid_url';
    hint = '只支持不带凭据的公网 http(s) URL。';
  } else if (err && err.code === 'too_large' || /大小限制|too large|maxOutputLength/i.test(msg)) {
    code = 'too_large';
    hint = '响应体超过本次大小上限；可适当调大 maxBytes（最大 16MB），或改用其他来源。';
  } else if (/超时|timeout|ETIMEDOUT|ESOCKETTIMEDOUT/i.test(msg)) {
    code = 'timeout';
    hint = '请求超时；请稍后重试，或减少单次抓取的页面。';
  } else if (/重定向次数过多|重定向缺少/.test(msg)) {
    code = 'too_many_redirects';
    hint = '重定向次数超过上限（最多 5 跳），已停止跟随。';
  } else if (/域名解析失败|ENOTFOUND|EAI_AGAIN/i.test(msg)) {
    code = 'network_error';
    hint = '域名解析失败，请检查网址是否正确或 DNS 是否可用。';
  }
  return { ok: false, url, code, error: msg, hint };
}

export function sniffMime(buffer, declared = '') {
  const mime = String(declared || '').split(';')[0].trim().toLowerCase();
  if (mime && !['application/octet-stream', 'binary/octet-stream', 'unknown/unknown'].includes(mime)) return mime;
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer ?? []);
  if (buf.length >= 4 && buf.subarray(0, 4).toString('latin1') === '%PDF') return 'application/pdf';
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length >= 6 && /^GIF8[79]a/.test(buf.subarray(0, 6).toString('latin1'))) return 'image/gif';
  if (buf.length >= 12 && buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  if (buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04) return 'application/zip';
  const head = buf.subarray(0, 2048).toString('latin1').replace(/^\ufeff/, '').trimStart().toLowerCase();
  if (/^<!doctype\s+html|^<html[\s>]|^<head[\s>]|^<body[\s>]|^<!--[\s\S]{0,800}?<html[\s>]/i.test(head)) return 'text/html';
  if (head.startsWith('<?xml') && /<html[\s>]/i.test(head)) return 'text/html';
  if (/^[\[{]/.test(head)) return 'application/json';
  if (/^<\?xml/.test(head)) return 'application/xml';
  if (buf.length && !buf.subarray(0, 1024).includes(0)) return 'text/plain';
  return mime || 'application/octet-stream';
}

function isHtmlMime(mime) { return mime === 'text/html' || mime === 'application/xhtml+xml'; }
function isTextMime(mime) {
  if (!mime) return false;
  if (mime.startsWith('text/')) return true;
  return /^application\/(json|[a-z0-9.+-]+\+json|xml|[a-z0-9.+-]+\+xml|yaml|x-yaml|toml|javascript|x-javascript|graphql)$/i.test(mime);
}

function binaryHint(mime, buf) {
  const magic = Buffer.isBuffer(buf) ? buf.subarray(0, 8).toString('latin1') : '';
  if (mime === 'application/pdf' || magic.startsWith('%PDF')) return '这是 PDF，不能当网页文本抽取；请使用 media 的 pdf_read / pdf_extract 等文档工具按页读取。';
  if (/word|excel|powerpoint|spreadsheet|presentation|msword|vnd\.|zip|rar|7z|gzip|bzip/i.test(mime)) return '这是 Office 文档或压缩包，不是网页正文；请使用 media 的 doc_read（Office/文本）或 pdf_read（PDF）读取。';
  if (/^(image|audio|video|font)\//i.test(mime)) return '这是图片/音视频/字体等二进制资源，不包含可抽取的网页文字。';
  return '返回的是二进制或非文本资源，无法当网页正文抽取；如果你要的是文档/PDF，请改用 media 的 doc_read / pdf_read。';
}

function isUnsupportedBinary(mime, buf) {
  if (isHtmlMime(mime) || isTextMime(mime)) return false;
  if (/^(image|audio|video|font)\//i.test(mime)) return true;
  if (/^application\/(pdf|zip|x-zip-compressed|x-rar-compressed|x-7z-compressed|vnd\.|msword|octet-stream|wasm|java-archive|epub\+zip)/i.test(mime)) return true;
  if (mime && !['text/html', 'application/xhtml+xml'].includes(mime) && !isTextMime(mime)) return true;
  return false;
}

function looksLikeChallenge({ html, title, text, headers }) {
  if (/challenge|managed_challenge|interactive_challenge/i.test(headerValue(headers, 'cf-mitigated'))) return true;
  const titleTrim = String(title || '').trim().toLowerCase();
  const titleChallenge = /^(just a moment|checking your browser|attention required|verify you are human|security check|access denied|人机验证|安全验证|访问验证|滑动验证|请完成验证|环境异常|验证码|访问过于频繁|浏览器安全检查)/i.test(titleTrim);
  if (titleChallenge && titleTrim.length < 120 && text.length < 2000) return true;
  const markers = /cf-browser-verification|cf-chl-|challenge-platform|cf-turnstile|__cf_chl|_Incapsula_Resource|Request unsuccessful\. Incapsula|window\._cf_chl_opt/i.test(html);
  if (markers && text.length < 4000) return true;
  const words = /just a moment|checking your browser before accessing|verify you are human|enable javascript and cookies to continue|人机验证|安全验证|访问验证|滑动验证|请完成验证|环境异常|验证码|访问过于频繁|attention required!?\s*\|?\s*cloudflare/i;
  if (text.length < 900 && words.test((titleTrim + '\n' + text).toLowerCase())) return true;
  return false;
}

function looksLikeLoginWall({ html, finalUrl, text }) {
  let pathname = '';
  try { pathname = new URL(finalUrl).pathname.toLowerCase(); } catch { /* ignore */ }
  const loginPath = /(?:^|\/)(login|signin|sign-in|log-in|auth|passport|account\/login|user\/login)(?:\/|$|\.)/.test(pathname);
  const hasPassword = /<input\b[^>]*\btype\s*=\s*["']?password/i.test(html);
  if (loginPath && hasPassword) return true;
  const marker = /请先登录|登录后(?:查看|继续|才能|阅读)|sign in to (?:continue|view|read)|log in to (?:continue|view|read)|login required|请登录后/i;
  if (text.length < 1500 && hasPassword && (marker.test(text.slice(0, 1500)) || marker.test(html.slice(0, 12000)))) return true;
  return false;
}

function needsJavaScript({ html, text }) {
  const textLen = String(text || '').trim().length;
  const scriptCount = (html.match(/<script\b/gi) || []).length;
  const hasRoot = /\b(?:id|class)\s*=\s*["'][^"']*\b(?:app|root|__next|__nuxt|main-app|react-root)\b/i.test(html)
    || /data-reactroot|__NEXT_DATA__|__next_f|__NUXT__|nuxt-data|ng-app|ng-version|astro-island|vite\/client/i.test(html);
  const noscript = /<noscript\b[^>]*>[\s\S]{0,600}?(?:enable javascript|javascript is (?:required|disabled)|需要启用\s*javascript|请启用\s*javascript|需要\s*javascript)/i.test(html);
  if (textLen < 60 && (hasRoot || noscript)) return true;
  if (textLen < 120 && scriptCount >= 2 && html.length > 1200) return true;
  if (textLen < 40 && scriptCount >= 1 && html.length > 800) return true;
  return false;
}

export async function fetchAndExtractPage(input = {}) {
  const { url, fetchResource = safeFetchResource, mode = 'main', maxBytes = 4 * 1024 * 1024, timeoutMs = 15000, headers = null } = typeof input === 'string' ? { url: input } : input;
  const requestedUrl = String(url || '').trim();
  if (!requestedUrl) return { ok: false, url: '', code: 'invalid_url', error: '缺少 URL', hint: '请提供公网 http(s) URL。' };
  const requestedMode = String(mode || 'main').toLowerCase() === 'full' ? 'full' : 'main';
  let res;
  try {
    res = await fetchResource(requestedUrl, { maxBytes, timeoutMs, ...(headers ? { headers } : {}) });
  } catch (err) {
    return mapFetchError(err, requestedUrl);
  }
  const finalUrl = res && res.url ? res.url : requestedUrl;
  const statusCode = Number(res && res.statusCode) || 0;
  const rawHeaders = res && res.headers || {};
  const contentTypeRaw = headerValue(rawHeaders, 'content-type');
  const declaredMime = contentTypeRaw.split(';')[0].trim().toLowerCase();
  const contentEncoding = headerValue(rawHeaders, 'content-encoding');
  const retryAfter = headerValue(rawHeaders, 'retry-after');
  const baseExtra = { statusCode, finalUrl, contentType: declaredMime || contentTypeRaw };

  if (statusCode === 429) {
    return fail(requestedUrl, 'rate_limited', '站点限流（HTTP 429）' + (retryAfter ? '，Retry-After: ' + retryAfter : ''), '站点要求放慢请求；请等待一段时间再试，不要高频重试。', baseExtra);
  }
  if (statusCode === 401 || statusCode === 407) {
    return fail(requestedUrl, 'login_required', '需要登录或认证（HTTP ' + statusCode + '）', '页面要求登录；本工具不携带 Cookie、不绕过登录墙。请人工登录后复制正文，或找公开版本。', baseExtra);
  }
  if (statusCode === 403 || statusCode === 451) {
    return fail(requestedUrl, 'blocked', '站点拒绝访问（HTTP ' + statusCode + '）', '可能是防火墙、地区限制、需要登录或访问验证；本工具不会伪装指纹或绕过访问控制。请人工打开检查或稍后重试。', baseExtra);
  }
  if (statusCode === 404 || statusCode === 410) {
    return fail(requestedUrl, 'not_found', '页面不存在（HTTP ' + statusCode + '）', '请检查网址是否正确，或页面是否已删除。', baseExtra);
  }
  if (statusCode >= 500) {
    return fail(requestedUrl, 'http_error', '站点服务器错误（HTTP ' + statusCode + '）', '站点端异常或临时不可用，可稍后重试。', baseExtra);
  }
  if (statusCode < 200 || statusCode >= 300) {
    return fail(requestedUrl, 'http_error', '抓取失败（HTTP ' + statusCode + '）', '站点返回了非成功状态。', baseExtra);
  }

  let raw = res && res.buffer;
  if (!Buffer.isBuffer(raw)) raw = typeof raw === 'string' ? Buffer.from(raw) : Buffer.alloc(0);
  const maxDecodedBytes = Math.max(16 * 1024, Math.min(16 * 1024 * 1024, (Number(maxBytes) || 4 * 1024 * 1024) * 4));
  let decodedBuf;
  try {
    decodedBuf = decodeContent(raw, { contentEncoding, maxDecodedBytes });
  } catch (err) {
    if (err && err.code === 'too_large') {
      return fail(requestedUrl, 'too_large', '解压后内容超过大小限制（' + maxDecodedBytes + ' 字节）', '压缩内容解压后仍过大，已停止读取；可换更小的页面或来源。', baseExtra);
    }
    return fail(requestedUrl, 'decode_error', '内容解压失败：' + String(err && err.message || err), '站点返回的压缩格式有误或暂不支持该 Content-Encoding。', baseExtra);
  }
  let effectiveMime = declaredMime;
  if (!effectiveMime || ['application/octet-stream', 'binary/octet-stream', 'unknown/unknown'].includes(effectiveMime)) effectiveMime = sniffMime(decodedBuf, '');
  if (isUnsupportedBinary(effectiveMime, decodedBuf)) {
    return fail(requestedUrl, 'unsupported_content', '返回的是非网页二进制内容（' + (effectiveMime || 'unknown') + '），不能当作文本抽取', binaryHint(effectiveMime, decodedBuf), { statusCode, finalUrl, contentType: effectiveMime || declaredMime, charset: '', warnings: [] });
  }

  let decoded;
  try {
    decoded = decodeBody(decodedBuf, contentTypeRaw, {});
  } catch (err) {
    return fail(requestedUrl, 'decode_error', '内容解码失败：' + String(err && err.message || err), '无法按站点声明/探测到的编码解码正文。', baseExtra);
  }
  const warnings = [...(decoded.warnings || [])];
  const encoding = contentEncoding || 'identity';

  if (isHtmlMime(effectiveMime)) {
    const html = decoded.text;
    const ex = extractHtml(html, { baseUrl: finalUrl, mode: requestedMode });
    warnings.push(...(ex.warnings || []));
    const detectBase = { statusCode, finalUrl, contentType: effectiveMime, charset: decoded.charset, warnings };
    if (looksLikeChallenge({ html, title: ex.title, text: ex.text, headers: rawHeaders })) {
      return fail(requestedUrl, 'blocked', '站点返回了访问验证/人机验证/防火墙挑战页，不是正文', '遇到了反爬验证；本工具不绕过验证码或伪装浏览器。请人工在浏览器完成验证后复制正文，或稍后重试公开接口。', detectBase);
    }
    if (looksLikeLoginWall({ html, finalUrl, text: ex.text })) {
      return fail(requestedUrl, 'login_required', '页面要求登录后才能查看正文', '这是登录墙；本工具不携带 Cookie、不绕过登录。请人工登录后复制正文，或寻找公开版本。', detectBase);
    }
    if (needsJavaScript({ html, text: ex.text })) {
      return fail(requestedUrl, 'js_required', '页面没有返回可直接阅读的正文，疑似需要 JavaScript 渲染', '该页面依赖浏览器脚本/懒加载，原生 HTTP 抓不到正文；本次未执行脚本。可人工用浏览器打开复制正文，或用支持 JS 的抓取/API 服务。', detectBase);
    }
    if (!ex.text.trim()) {
      return fail(requestedUrl, 'empty_content', '页面抽取后没有可见正文', '页面可能为空、全是图片/脚本，或正文需要登录/浏览器渲染。', detectBase);
    }
    return {
      ok: true, url: requestedUrl, finalUrl, statusCode,
      contentType: effectiveMime, charset: decoded.charset, encoding,
      title: ex.title, byline: ex.byline || '', siteName: ex.siteName || '', publishedAt: ex.publishedAt || '', lang: ex.lang || '',
      source: 'html', mode: requestedMode, extraction: ex.extraction || 'body',
      text: ex.text, links: ex.links || [], outline: ex.outline || [], warnings,
    };
  }

  if (!isTextMime(effectiveMime) && effectiveMime !== '') {
    return fail(requestedUrl, 'unsupported_content', '暂不支持抽取该内容类型：' + effectiveMime, '目前支持 HTML、纯文本/JSON/XML/RSS 等文本响应；PDF/Office/图片请使用 media 文档工具。', { statusCode, finalUrl, contentType: effectiveMime, charset: decoded.charset, warnings });
  }
  const text = normalizePlainText(decoded.text);
  if (!text) return fail(requestedUrl, 'empty_content', '响应内容为空', '页面没有可读文字，可能为空响应或纯二进制。', { statusCode, finalUrl, contentType: effectiveMime || 'text/plain', charset: decoded.charset, warnings });
  const firstLine = text.split('\n').find((line) => line.trim()) || '';
  const hostname = hostOf(finalUrl);
  return {
    ok: true, url: requestedUrl, finalUrl, statusCode,
    contentType: effectiveMime || 'text/plain', charset: decoded.charset, encoding,
    title: firstLine.trim().slice(0, 120) || hostname,
    byline: '', siteName: hostname, publishedAt: '', lang: '',
    source: 'text', mode: requestedMode, extraction: 'plain',
    text, links: [], outline: buildOutline(text), warnings,
  };
}
