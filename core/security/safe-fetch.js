import dns from 'node:dns';
import net from 'node:net';
import http from 'node:http';
import https from 'node:https';
import { StringDecoder } from 'node:string_decoder';

const dnsLookup = dns.promises.lookup;

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`操作超时(${ms}ms)：${label}`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function ipv4FromLast32(lower) {
  const parts = String(lower || '').split(':');
  if (parts.length < 2) return null;
  const last = parts[parts.length - 1];
  const secondLast = parts[parts.length - 2];
  if (/^\d+\.\d+\.\d+\.\d+$/.test(last)) return last;
  if (/^[0-9a-f]{1,4}$/.test(secondLast) && /^[0-9a-f]{1,4}$/.test(last)) {
    const num = (parseInt(secondLast, 16) << 16) + parseInt(last, 16);
    return `${(num >>> 24) & 255}.${(num >>> 16) & 255}.${(num >>> 8) & 255}.${num & 255}`;
  }
  return null;
}

function parseEmbeddedIpv4(h) {
  const lower = String(h || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!lower.includes(':')) return null;
  const dotted = lower.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) return dotted[1];
  const m = lower.match(/^::(?:ffff:)?([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
  if (m) {
    const num = (parseInt(m[1], 16) << 16) + parseInt(m[2], 16);
    return `${(num >>> 24) & 255}.${(num >>> 16) & 255}.${(num >>> 8) & 255}.${num & 255}`;
  }
  if (lower.startsWith('::ffff:') || lower.startsWith('::')) {
    const embedded = ipv4FromLast32(lower);
    if (embedded) return embedded;
  }
  if (lower.startsWith('64:ff9b')) {
    const embedded = ipv4FromLast32(lower);
    if (embedded) return embedded;
  }
  return null;
}

export function isPrivateIp(ip) {
  let h = String(ip || '').toLowerCase().replace(/^\[|\]$/g, '');
  const family = net.isIP(h);
  if (!family || h.includes('%')) return true;
  if (family === 6) h = new URL(`http://[${h}]/`).hostname.slice(1, -1);

  if (net.isIP(h) === 4) {
    const parts = h.split('.').map(Number);
    if (parts[0] === 10 || parts[0] === 127 || parts[0] === 0) return true;
    if (parts[0] === 169 && parts[1] === 254) return true;
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
    if (parts[0] === 192 && parts[1] === 168) return true;
    if (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) return true;
    if (parts[0] === 198 && (parts[1] === 18 || parts[1] === 19)) return true;
    if (parts[0] === 192 && parts[1] === 0 && parts[2] === 0) return true;
    if (parts[0] >= 224) return true;
    return false;
  }

  if (net.isIP(h) === 6) {
    if (h === '::' || h === '::1') return true;
    if (h.startsWith('fc') || h.startsWith('fd') || /^fe[89ab]/.test(h)) return true;
    if (h.startsWith('fec') || h.startsWith('fed') || h.startsWith('fee') || h.startsWith('fef')) return true;
    if (h.startsWith('64:ff9b:1:')) return true;
    const embedded = parseEmbeddedIpv4(h);
    if (embedded) return isPrivateIp(embedded);
    if (h.startsWith('2001:db8') || h.startsWith('2001:2:') || h.startsWith('2001:10:') || h.startsWith('2001:20:')) return true;
    if (h.startsWith('2002:')) {
      const [left, right] = h.split('::');
      const lParts = left ? left.split(':').filter(Boolean) : [];
      const rParts = right !== undefined ? right.split(':').filter(Boolean) : [];
      const fill = right !== undefined ? Math.max(0, 8 - lParts.length - rParts.length) : 0;
      const full = right !== undefined ? [...lParts, ...Array(fill).fill('0'), ...rParts] : lParts;
      if (full.length === 8 && /^[0-9a-f]{1,4}$/i.test(full[1]) && /^[0-9a-f]{1,4}$/i.test(full[2])) {
        const num = (parseInt(full[1], 16) << 16) + parseInt(full[2], 16);
        const ipv4 = `${(num >>> 24) & 255}.${(num >>> 16) & 255}.${(num >>> 8) & 255}.${num & 255}`;
        if (isPrivateIp(ipv4)) return true;
      } else {
        return true;
      }
    }
    if (h.startsWith('ff')) return true;
    return false;
  }

  return true;
}

export function isTunFakeIp(ip) {
  let h = String(ip || '').toLowerCase().replace(/^\[|\]$/g, '');
  const family = net.isIP(h);
  if (!family || h.includes('%')) return false;
  if (family === 4) {
    const parts = h.split('.').map(Number);
    return parts[0] === 198 && (parts[1] === 18 || parts[1] === 19);
  }
  if (family === 6) {
    h = new URL(`http://[${h}]/`).hostname.slice(1, -1);
    return h.startsWith('2001:2:');
  }
  return false;
}

export function isLikelyPublicDomain(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!h || net.isIP(h)) return false;
  if (!h.includes('.')) return false;
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal') || h.endsWith('.lan') || h.endsWith('.home.arpa')) {
    return false;
  }
  return true;
}

function orderAddresses(addresses) {
  const v4 = addresses.filter((item) => Number(item?.family) === 4).map((item) => item.address);
  const v6 = addresses.filter((item) => Number(item?.family) === 6).map((item) => item.address);
  const ordered = [];
  const max = Math.max(v4.length, v6.length);
  for (let i = 0; i < max; i += 1) {
    if (v4[i]) ordered.push(v4[i]);
    if (v6[i]) ordered.push(v6[i]);
  }
  return ordered;
}

export async function resolveSafeAddresses(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!h) throw new Error('主机名为空');
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) {
    throw new Error('禁止访问内网/本机地址');
  }
  if (net.isIP(h)) {
    if (isPrivateIp(h)) throw new Error('禁止访问内网/本机地址');
    return [h];
  }
  let addresses;
  try {
    addresses = await withTimeout(dnsLookup(h, { all: true, verbatim: true }), 5000, `DNS 解析 ${h}`);
  } catch (error) {
    throw new Error(`域名解析失败：${error?.message ?? error}`);
  }
  if (!addresses.length) throw new Error('域名没有解析结果');
  const allowFakeIp = isLikelyPublicDomain(h);
  for (const { address } of addresses) {
    if (isPrivateIp(address)) {
      if (allowFakeIp && isTunFakeIp(address)) continue;
      throw new Error('域名解析到内网/本机地址，已阻止');
    }
  }
  const ordered = orderAddresses(addresses);
  return ordered.length ? ordered : [addresses[0].address];
}

export async function validateFetchUrl(raw) {
  let url;
  try {
    url = new URL(String(raw ?? '').trim());
  } catch {
    throw new Error('URL 无效');
  }
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('仅允许 http/https');
  if (url.username || url.password) throw new Error('URL 不能包含凭据');
  const addresses = await resolveSafeAddresses(url.hostname);
  return { url, ip: addresses[0], addresses };
}

const REQUEST_TIMEOUT_MS = 20000;
const ATTEMPT_TIMEOUT_MS = 8000;
const MAX_ADDRESS_ATTEMPTS = 4;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function attemptOnce(url, address, limit, binary, budgetMs, extraHeaders = null, opts = {}) {
  const signal = opts?.signal || null;
  const transport = typeof opts?.transport === 'function' ? opts.transport : null;
  return new Promise((resolve) => {
    let settled = false;
    let req;
    let response;
    const onAbort = () => {
      const error = Object.assign(new Error('请求已取消'), { code: 'aborted' });
      fail(error, false);
      try { req?.destroy(error); } catch {}
      try { response?.destroy(); } catch {}
    };
    const settle = (outcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
      resolve(outcome);
    };
    const fail = (error, retryable) => settle({ ok: false, error, retryable: retryable === true });
    const done = (result) => settle({ ok: true, result });
    if (signal?.aborted) {
      fail(Object.assign(new Error('请求已取消'), { code: 'aborted' }), false);
      return;
    }
    signal?.addEventListener?.('abort', onAbort, { once: true });
    const timer = setTimeout(() => {
      const error = new Error(`请求超时：${url.hostname}`);
      fail(error, true);
      req?.destroy(error);
      response?.destroy();
    }, budgetMs);
    const mod = url.protocol === 'https:' ? https : http;
    const reqFn = transport || mod.request.bind(mod);
    const hostname = url.hostname.replace(/^\[|\]$/g, '');
    const mergedHeaders = {
      host: url.host,
      'user-agent': 'Stellar-Lite/0.1',
      accept: binary ? 'image/*,*/*;q=0.8' : 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'accept-language': 'zh-CN,zh;q=0.9',
    };
    if (extraHeaders && typeof extraHeaders === 'object') {
      const lowerHeaders = {};
      for (const [name, value] of Object.entries(extraHeaders)) lowerHeaders[String(name).toLowerCase()] = value;
      // Explicit allowlist: caller-supplied range/cookie/uifid/referer are needed by authorized media probes.
      // Never forward a Host override; mergedHeaders.host is always reset to the validated URL's host.
      for (const name of ['user-agent', 'accept', 'accept-language', 'accept-encoding', 'referer', 'origin', 'range', 'if-range', 'cookie', 'uifid']) {
        const value = lowerHeaders[name];
        if (value !== undefined && value !== null && String(value).trim()) mergedHeaders[name] = String(value).replace(/[\r\n]/g, ' ').trim();
      }
    }
    mergedHeaders.host = url.host;
    try {
      req = reqFn({
        hostname: address,
        port: url.port || (url.protocol === 'https:' ? 443 : 80),
        path: url.pathname + url.search,
        method: 'GET',
        headers: mergedHeaders,
        servername: url.protocol === 'https:' && !net.isIP(hostname) ? hostname : undefined,
        rejectUnauthorized: url.protocol === 'https:',
        timeout: budgetMs,
      }, (res) => {
        response = res;
        res.on('error', (error) => fail(error, true));
        res.on('aborted', () => fail(new Error('响应体读取中断'), true));
        if (settled) { res.destroy(); return; }
        const statusCode = res.statusCode || 0;
        if (REDIRECT_STATUSES.has(statusCode)) {
          done({ statusCode, headers: res.headers, redirect: String(res.headers.location || '') });
          res.destroy();
          return;
        }
        if (binary && res.headers?.['content-length'] != null) {
          const declaredLen = Number(res.headers['content-length']);
          if (Number.isFinite(declaredLen) && declaredLen > limit) {
            const tooLargeError = new Error(`内容超过大小限制（${limit} 字节）`);
            tooLargeError.code = 'too_large';
            fail(tooLargeError, false);
            res.destroy();
            return;
          }
        }
        const chunks = [];
        const decoder = binary ? null : new StringDecoder('utf8');
        let size = 0;
        const appendText = (text) => {
          const points = Array.from(text);
          const remaining = limit - size;
          chunks.push(points.slice(0, remaining).join(''));
          size += Math.min(points.length, remaining);
          if (size >= limit) {
            done({ statusCode, headers: res.headers, body: chunks.join(''), truncated: true });
            res.destroy();
          }
        };
        res.on('data', (chunk) => {
          if (settled) return;
          if (!binary) { appendText(decoder.write(chunk)); return; }
          size += chunk.length;
          if (size > limit) {
            const tooLargeError = new Error(`内容超过大小限制（${limit} 字节）`);
            tooLargeError.code = 'too_large';
            fail(tooLargeError, false);
            res.destroy();
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          if (settled) return;
          if (binary) done({ statusCode, headers: res.headers, buffer: Buffer.concat(chunks) });
          else {
            appendText(decoder.end());
            done({ statusCode, headers: res.headers, body: chunks.join(''), truncated: false });
          }
        });
      });
      req.on('timeout', () => {
        const error = new Error(`请求超时：${url.hostname}`);
        fail(error, true);
        req.destroy(error);
        response?.destroy();
      });
      req.on('error', (error) => fail(error, true));
      req.end();
    } catch (error) {
      fail(error, true);
      req?.destroy();
    }
  });
}

function enforceUrlPolicy(urlPolicy, url, phase = 'initial', hop = 0) {
  if (typeof urlPolicy !== 'function') return;
  const verdict = urlPolicy(url, { phase, hop });
  if (verdict === false) {
    const err = new Error('URL policy rejected: ' + url.hostname);
    err.code = 'url_policy_denied';
    throw err;
  }
}

async function requestOnce(url, addresses, limit, binary = false, totalTimeoutMs = REQUEST_TIMEOUT_MS, extraHeaders = null, opts = {}) {
  const list = (Array.isArray(addresses) ? addresses : [addresses]).filter(Boolean);
  if (!list.length) throw new Error(`没有可用地址：${url.hostname}`);
  const timeoutBudget = Number(totalTimeoutMs) > 0 ? Number(totalTimeoutMs) : REQUEST_TIMEOUT_MS;
  const deadline = Date.now() + timeoutBudget;
  let lastError = null;
  const attempts = Math.min(list.length, MAX_ADDRESS_ATTEMPTS);
  for (let i = 0; i < attempts; i += 1) {
    if (opts?.signal?.aborted) {
      throw Object.assign(new Error('请求已取消'), { code: 'aborted' });
    }
    const remaining = deadline - Date.now();
    if (remaining <= 250) break;
    const budget = list.length === 1
      ? timeoutBudget
      : Math.min(Math.max(ATTEMPT_TIMEOUT_MS, Math.floor(timeoutBudget / 2)), remaining);
    const outcome = await attemptOnce(url, list[i], limit, binary, budget, extraHeaders, opts);
    if (outcome.ok) return outcome.result;
    lastError = outcome.error;
    if (!outcome.retryable) throw outcome.error;
  }
  throw lastError ?? new Error(`请求失败：${url.hostname}`);
}

export async function safeFetch(urlString, optsOrMaxChars = 50000) {
  const opts = typeof optsOrMaxChars === 'object' && optsOrMaxChars !== null ? optsOrMaxChars : {};
  const maxChars = Math.max(100, Number(typeof optsOrMaxChars === 'number' ? optsOrMaxChars : (opts.maxChars ?? opts.maxBytes ?? 50000)) || 50000);
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : REQUEST_TIMEOUT_MS;
  const MAX_REDIRECTS = 5;
  let { url, addresses } = await validateFetchUrl(urlString);
  enforceUrlPolicy(opts.urlPolicy, url, 'initial');
  for (let i = 0; i <= MAX_REDIRECTS; i++) {
    const result = await requestOnce(url, addresses, maxChars, false, timeoutMs);
    if (REDIRECT_STATUSES.has(result.statusCode)) {
      if (!result.redirect) throw new Error(`重定向缺少 Location: ${result.statusCode}`);
      const next = new URL(result.redirect, url).toString();
      ({ url, addresses } = await validateFetchUrl(next));
      enforceUrlPolicy(opts.urlPolicy, url, 'redirect', i + 1);
      continue;
    }
    return {
      ok: result.statusCode >= 200 && result.statusCode < 300,
      url: url.toString(),
      statusCode: result.statusCode,
      truncated: result.truncated,
      body: result.body || '',
    };
  }
  throw new Error('重定向次数过多，已停止');
}

// 抓取任意响应（含非 2xx）的原始字节、响应头与最终 URL，供阅读器解压/识别编码/分类。
// 重定向每一跳继续走 validateFetchUrl；大小指压缩后的响应体字节数。
export async function safeFetchResource(urlString, { maxBytes = 4 * 1024 * 1024, timeoutMs = REQUEST_TIMEOUT_MS, maxRedirects = 5, headers = {}, urlPolicy = null } = {}) {
  const limit = Number(maxBytes) > 0 ? Math.floor(Number(maxBytes)) : 4 * 1024 * 1024;
  const ttl = Number(timeoutMs) > 0 ? Number(timeoutMs) : REQUEST_TIMEOUT_MS;
  let { url, addresses } = await validateFetchUrl(urlString);
  enforceUrlPolicy(urlPolicy, url, 'initial');
  const reqHeaders = { 'accept-encoding': 'gzip, deflate, br', ...(headers && typeof headers === 'object' ? headers : {}) };
  const credentialHeaders = Object.keys(reqHeaders).some((k) => /^(?:cookie|uifid|authorization)$/i.test(k));
  for (let i = 0; i <= maxRedirects; i++) {
    const result = await requestOnce(url, addresses, limit, true, ttl, reqHeaders);
    if (REDIRECT_STATUSES.has(result.statusCode)) {
      if (!result.redirect) throw new Error(`重定向缺少 Location: ${result.statusCode}`);
      const next = new URL(result.redirect, url).toString();
      const prevOrigin = url.origin;
      ({ url, addresses } = await validateFetchUrl(next));
      if (credentialHeaders && url.origin !== prevOrigin) throw Object.assign(new Error('拒绝将带凭据的请求头跨源转发'), { code: 'url_policy_cross_origin_credentials' });
      enforceUrlPolicy(urlPolicy, url, 'redirect', i + 1);
      continue;
    }
    return {
      ok: result.statusCode >= 200 && result.statusCode < 300,
      url: url.toString(),
      statusCode: result.statusCode,
      headers: result.headers || {},
      buffer: result.buffer || Buffer.alloc(0),
    };
  }
  throw new Error('重定向次数过多，已停止');
}

export function looksLikeImageBuffer(buf) {
  if (!buf || buf.length < 12) return false;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return true;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return true;
  if (buf.toString('ascii', 0, 6) === 'GIF87a' || buf.toString('ascii', 0, 6) === 'GIF89a') return true;
  if (buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 && buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50) return true;
  return false;
}

// Only used after owner authorization and fresh OneBot resolution. Keep the
// TCP destination fixed. Never follow redirects or forward cookies.
export async function fetchAuthorizedQqFile(raw, {maxBytes, timeoutMs, active, expectedSize}) {
  const {url, addresses} = await validateFetchUrl(raw);
  if (url.protocol !== 'http:' || url.port || url.hash || net.isIP(url.hostname)!==4 ||
      addresses.length!==1 || addresses[0]!==url.hostname || isPrivateIp(url.hostname) ||
      !['rkey','fileType','openid'].every(k=>url.searchParams.has(k)) ||
      !url.searchParams.get('rkey') || !Number.isSafeInteger(expectedSize) ||
      expectedSize<1 || expectedSize>maxBytes) throw new Error('qq_file_invalid');
  const tls = new URL(url);
  tls.protocol='https:';
  tls.hostname='multimedia.nt.qq.com.cn';
  for (const target of [tls,url]) {
    if (!active()) throw new Error('qq_file_inactive');
    let res;
    try {
      res = await requestOnce(target,addresses,expectedSize+1,true,target===tls?Math.min(7000,timeoutMs):timeoutMs);
    } catch (err) {
      if (target===tls && ['ETIMEDOUT','ECONNRESET','ECONNREFUSED','EPROTO'].includes(err.code)) continue;
      throw err;
    }
    if (target===tls && [400,403,404,421].includes(res.statusCode)) continue;
    if (res.statusCode!==200 || !Buffer.isBuffer(res.buffer) || res.buffer.length!==expectedSize ||
        (res.headers?.['content-length']!=null && Number(res.headers['content-length'])!==expectedSize))
      throw new Error('qq_file_response_invalid');
    return res.buffer;
  }
  throw new Error('qq_file_failed');
}

export async function safeFetchBuffer(urlString, maxBytes = 8 * 1024 * 1024, { allowNonImage = false, timeoutMs = REQUEST_TIMEOUT_MS, urlPolicy = null, maxRedirects = 5 } = {}) {
  const MAX_REDIRECTS = Math.max(0, Math.min(10, Number.isFinite(Number(maxRedirects)) ? Math.floor(Number(maxRedirects)) : 5));
  let { url, addresses } = await validateFetchUrl(urlString);
  enforceUrlPolicy(urlPolicy, url, 'initial');
  for (let i = 0; i <= MAX_REDIRECTS; i++) {
    const result = await requestOnce(url, addresses, maxBytes, true, timeoutMs);
    if (REDIRECT_STATUSES.has(result.statusCode)) {
      if (!result.redirect) throw new Error(`重定向缺少 Location: ${result.statusCode}`);
      const next = new URL(result.redirect, url).toString();
      ({ url, addresses } = await validateFetchUrl(next));
      enforceUrlPolicy(urlPolicy, url, 'redirect', i + 1);
      continue;
    }
    if (result.statusCode < 200 || result.statusCode >= 300) {
      throw new Error(`抓取失败：HTTP ${result.statusCode}`);
    }
    if (!allowNonImage && !looksLikeImageBuffer(result.buffer)) {
      throw new Error('抓取内容不是有效图片（PNG/JPEG/GIF/WebP）');
    }
    return { url: url.toString(), statusCode: result.statusCode, buffer: result.buffer };
  }
  throw new Error('重定向次数过多，已停止');
}

// Dedicated restricted attachment fetch for ordinary subbrains.
// Global safeFetchBuffer keeps allowNonImage=false; non-image binary streaming is
// permitted ONLY through this explicit restricted path with zero redirects,
// SSRF private-IP checks, caller urlPolicy, byte limit, and AbortSignal cancellation.
export async function safeFetchRestrictedAttachment(urlString, {
  maxBytes = 32 * 1024 * 1024,
  timeoutMs = REQUEST_TIMEOUT_MS,
  signal = null,
  urlPolicy = null,
  headers = null,
  transport = null,
  resolveAddresses = null,
} = {}) {
  if (signal?.aborted) {
    throw Object.assign(new Error('请求已取消'), { code: 'aborted' });
  }
  const limit = Math.max(1, Math.floor(Number(maxBytes) || 32 * 1024 * 1024));
  const ttl = Number(timeoutMs) > 0 ? Number(timeoutMs) : REQUEST_TIMEOUT_MS;

  let url;
  try {
    url = new URL(String(urlString ?? '').trim());
  } catch {
    throw Object.assign(new Error('URL 无效'), { code: 'invalid_url' });
  }
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw Object.assign(new Error('仅允许 http/https'), { code: 'url_policy_denied' });
  }
  if (url.username || url.password) {
    throw Object.assign(new Error('URL 不能包含凭据'), { code: 'url_policy_denied' });
  }
  enforceUrlPolicy(urlPolicy, url, 'initial', 0);

  let addresses;
  if (typeof resolveAddresses === 'function') {
    const rawAddrs = await resolveAddresses(url.hostname);
    addresses = (Array.isArray(rawAddrs) ? rawAddrs : [rawAddrs]).map((a) => String(a || '').trim()).filter(Boolean);
    if (!addresses.length) throw Object.assign(new Error(`域名解析失败：${url.hostname}`), { code: 'dns_failed' });
    for (const addr of addresses) {
      if (isPrivateIp(addr)) {
        throw Object.assign(new Error(`禁止访问内网或保留地址：${addr}`), { code: 'ssrf_private_ip' });
      }
    }
  } else {
    ({ addresses } = await validateFetchUrl(url.toString()));
  }

  const reqHeaders = { accept: '*/*', ...(headers && typeof headers === 'object' ? headers : {}) };
  const result = await requestOnce(url, addresses, limit, true, ttl, reqHeaders, { signal, transport });
  if (REDIRECT_STATUSES.has(result.statusCode)) {
    throw Object.assign(new Error(`附件下载禁止重定向：HTTP ${result.statusCode}`), {
      code: 'redirect_denied',
      statusCode: result.statusCode,
    });
  }
  if (result.statusCode !== 200) {
    throw Object.assign(new Error(`附件抓取失败：HTTP ${result.statusCode}`), {
      code: 'http_status_error',
      statusCode: result.statusCode,
    });
  }
  return {
    ok: true,
    url: url.toString(),
    statusCode: result.statusCode,
    headers: result.headers || {},
    buffer: result.buffer || Buffer.alloc(0),
  };
}

function postJsonAttempt(url, address, { headers = {}, body = '{}', timeoutMs = 15000, maxBytes = 2 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let req;
    let response;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(val);
    };
    const timer = setTimeout(() => {
      const error = new Error(`请求超时：${url.hostname}`);
      finish(error);
      req?.destroy(error);
      response?.destroy();
    }, timeoutMs);
    const mod = url.protocol === 'https:' ? https : http;
    const hostname = url.hostname.replace(/^\[|\]$/g, '');
    const payload = typeof body === 'string' ? body : JSON.stringify(body ?? {});
    try {
      req = mod.request({
        hostname: address,
        port: url.port || (url.protocol === 'https:' ? 443 : 80),
        path: url.pathname + url.search,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          'user-agent': 'Stellar-Lite/0.1',
          ...headers,
          host: url.host,
          'content-length': Buffer.byteLength(payload),
        },
        servername: url.protocol === 'https:' && !net.isIP(hostname) ? hostname : undefined,
        rejectUnauthorized: url.protocol === 'https:',
        timeout: timeoutMs,
      }, (res) => {
        response = res;
        const statusCode = res.statusCode || 0;
        if (REDIRECT_STATUSES.has(statusCode)) {
          finish(new Error(`接口返回重定向（HTTP ${statusCode}），已拒绝跟随`));
          res.destroy();
          return;
        }
        const chunks = [];
        let size = 0;
        res.on('data', (chunk) => {
          if (settled) return;
          size += chunk.length;
          if (size > maxBytes) {
            finish(new Error('响应体过大，已中止'));
            res.destroy();
            return;
          }
          chunks.push(chunk);
        });
        res.on('error', (err) => finish(err));
        res.on('aborted', () => finish(new Error('响应中断')));
        res.on('end', () => finish(null, { statusCode, text: Buffer.concat(chunks).toString('utf8') }));
      });
      req.on('timeout', () => {
        const error = new Error(`请求超时：${url.hostname}`);
        finish(error);
        req.destroy(error);
        response?.destroy();
      });
      req.on('error', (err) => finish(err));
      req.end(payload);
    } catch (err) {
      finish(err);
      req?.destroy();
    }
  });
}

export async function safePostJson(urlString, { headers = {}, body = '{}', timeoutMs = 15000, maxBytes = 2 * 1024 * 1024 } = {}) {
  const { url, addresses } = await validateFetchUrl(urlString);
  const attempts = Math.min(addresses.length, 2);
  let lastError = null;
  for (let i = 0; i < attempts; i += 1) {
    try {
      return await postJsonAttempt(url, addresses[i], { headers, body, timeoutMs, maxBytes });
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError ?? new Error(`请求失败：${url.hostname}`);
}
