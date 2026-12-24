import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { atomicWriteJson } from '../../core/config.js';

const MIXIN_KEY_ENC_TAB = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49,
  33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40,
  61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11,
  36, 20, 34, 44, 52,
];

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
let cachedWbi = { key: '', at: 0 };
let cachedGuestBuvid = { cookie: '', at: 0 };
const GUEST_BUVID_TTL_MS = 6 * 60 * 60 * 1000;
// B站风控码：-352 请求被拦截、-412 风控校验失败、-401 未登录（WBI 签名也可能过期）。
const RISK_CODES = new Set([-352, -412, -401]);

export function resetBiliRiskCaches() {
  cachedWbi = { key: '', at: 0 };
  cachedGuestBuvid = { cookie: '', at: 0 };
}

function riskError(message, { code = 0, status = 0 } = {}) {
  const error = new Error(message);
  error.code = code;
  error.status = status;
  error.risk = true;
  return error;
}

export function mergeBiliCookie(cookieHeader = '', guestCookie = '') {
  const base = String(cookieHeader || '').trim();
  const guest = String(guestCookie || '').trim();
  if (!guest || /(?:^|;\s*)buvid3=/i.test(base)) return base;
  return base ? `${base}; ${guest}` : guest;
}

export async function getGuestBuvidCookie({ timeoutMs = 8000, force = false } = {}) {
  if (!force && cachedGuestBuvid.cookie && Date.now() - cachedGuestBuvid.at < GUEST_BUVID_TTL_MS) {
    return cachedGuestBuvid.cookie;
  }
  try {
    const res = await fetch('https://api.bilibili.com/x/frontend/finger/spi', {
      headers: {
        'user-agent': UA,
        referer: 'https://www.bilibili.com/',
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    const json = await res.json();
    const b3 = String(json?.data?.b_3 || '').trim();
    const b4 = String(json?.data?.b_4 || '').trim();
    if (!b3) return '';
    const cookie = b4 ? `buvid3=${b3}; buvid4=${b4}` : `buvid3=${b3}`;
    cachedGuestBuvid = { cookie, at: Date.now() };
    return cookie;
  } catch {
    return '';
  }
}

export async function ensureBiliCookie(cookieHeader = '') {
  const base = String(cookieHeader || '').trim();
  if (/(?:^|;\s*)buvid3=/i.test(base)) return base;
  const guest = await getGuestBuvidCookie();
  return mergeBiliCookie(base, guest);
}

export function extractBiliWbiKey(navData) {
  const imgUrl = navData?.wbi_img?.img_url || '';
  const subUrl = navData?.wbi_img?.sub_url || '';
  const imgKey = imgUrl.split('/').pop()?.split('.')[0] || '';
  const subKey = subUrl.split('/').pop()?.split('.')[0] || '';
  if (!imgKey || !subKey) throw new Error('获取 B站 WBI 密钥失败');
  return getMixinKey(imgKey + subKey);
}

export function biliCredentialsFile(paths) {
  return path.join(paths.biliDir, 'credentials.json');
}

const _biliCredCache = new Map();

export function readBiliCredentials(paths) {
  const file = biliCredentialsFile(paths);
  let st;
  try {
    st = fs.statSync(file);
  } catch {
    _biliCredCache.delete(file);
    return null;
  }
  const hit = _biliCredCache.get(file);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
    return hit.value;
  }
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!data?.SESSDATA && !data?.cookie && !data?.cookies) {
      _biliCredCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, value: null });
      return null;
    }
    const sess = data.SESSDATA || '';
    const jct = data.bili_jct || data.jct || '';
    const dede = data.DedeUserID || data.mid || '';
    const cookieHeader = data.cookie
      || [sess ? `SESSDATA=${sess}` : '', jct ? `bili_jct=${jct}` : '', dede ? `DedeUserID=${dede}` : ''].filter(Boolean).join('; ');
    const val = {
      mid: String(dede || data.mid || ''),
      name: String(data.name || data.uname || ''),
      SESSDATA: sess,
      bili_jct: jct,
      cookieHeader,
    };
    _biliCredCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, value: val });
    return val;
  } catch {
    return null;
  }
}

export function saveBiliCredentials(paths, creds) {
  const file = biliCredentialsFile(paths);
  _biliCredCache.delete(file);
  atomicWriteJson(file, {
    ...creds,
    updatedAt: Date.now(),
  }, { backupsDir: paths.editBackupsDir });
}

function getMixinKey(orig) {
  return MIXIN_KEY_ENC_TAB.map((n) => orig[n] || '').join('').slice(0, 32);
}

export async function biliGet(url, { cookieHeader = '', timeoutMs = 15000, allowCodes = [0], retryOnRisk = true } = {}) {
  const attempt = async (mayRetry) => {
    const effectiveCookie = await ensureBiliCookie(cookieHeader);
    const res = await fetch(url, {
      headers: {
        'user-agent': UA,
        referer: 'https://www.bilibili.com/',
        ...(effectiveCookie ? { cookie: effectiveCookie } : {}),
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    if (!json) {
      // 412 通常连 JSON 都不给，属于风控拦截，换 cookie 后值得再试一次。
      if (res.status === 412) throw riskError(`B站接口非 JSON 响应 HTTP ${res.status}`, { status: res.status });
      throw new Error(`B站接口非 JSON 响应 HTTP ${res.status}`);
    }
    if (!allowCodes.includes(json.code)) {
      const message = `B站接口错误(${json.code}): ${json.message || '未知错误'}`;
      if (RISK_CODES.has(Number(json.code))) throw riskError(message, { code: json.code, status: res.status });
      throw new Error(message);
    }
    return json.data;
  };
  try {
    return await attempt(retryOnRisk);
  } catch (error) {
    if (!error?.risk || !retryOnRisk) throw error;
    // 只重试一次：先丢掉缓存的 buvid/WBI，再拿新 cookie 打一遍。
    resetBiliRiskCaches();
    return await attempt(false);
  }
}

export async function biliPostForm(url, formObj = {}, { cookieHeader = '', csrf = '', timeoutMs = 15000, jsonBody = null, retryOnRisk = true } = {}) {
  if (!cookieHeader || !csrf) throw new Error('B站写操作缺少有效登录凭据（SESSDATA / bili_jct）');
  const attempt = async (mayRetry, cookieValue = cookieHeader) => {
    const effectiveCookie = cookieValue;
    const endpoint = jsonBody ? `${url}${url.includes('?') ? '&' : '?'}csrf=${encodeURIComponent(csrf)}` : url;
    const body = jsonBody ? JSON.stringify(jsonBody) : new URLSearchParams({ ...formObj, csrf }).toString();
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'user-agent': UA,
        referer: 'https://www.bilibili.com/',
        cookie: effectiveCookie,
        'content-type': jsonBody ? 'application/json;charset=UTF-8' : 'application/x-www-form-urlencoded;charset=UTF-8',
      },
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    if (!json) {
      if (res.status === 412) throw riskError(`B站写操作非 JSON 响应 HTTP ${res.status}`, { status: res.status });
      throw new Error(`B站写操作非 JSON 响应 HTTP ${res.status}`);
    }
    if (json.code !== 0) {
      const message = `B站写操作失败(${json.code}): ${json.message || '未知错误'}`;
      if (RISK_CODES.has(Number(json.code))) throw riskError(message, { code: json.code, status: res.status });
      throw new Error(message);
    }
    return json.data ?? { ok: true };
  };
  try {
    return await attempt(retryOnRisk);
  } catch (error) {
    if (!error?.risk || !retryOnRisk) throw error;
    resetBiliRiskCaches();
    // 正常路径不额外抓 buvid（避免多一次请求）；只有风控重试时才补新的游客 cookie。
    const refreshed = await ensureBiliCookie(cookieHeader);
    return await attempt(false, refreshed);
  }
}

export async function getWbiKeys(cookieHeader = '') {
  if (cachedWbi.key && Date.now() - cachedWbi.at < 30 * 60 * 1000) return cachedWbi.key;
  // B站未登录访问 nav 会返回 code: -101，但响应里依然带有有效的 wbi_img
  const nav = await biliGet('https://api.bilibili.com/x/web-interface/nav', {
    cookieHeader,
    allowCodes: [0, -101],
  });
  const key = extractBiliWbiKey(nav);
  cachedWbi = { key, at: Date.now() };
  return key;
}

export function signWbiParams(params, mixinKey) {
  const curr = { ...params, wts: Math.round(Date.now() / 1000) };
  const chrFilter = /[!'()*]/g;
  const query = Object.keys(curr).sort().map((k) => {
    const val = String(curr[k] ?? '').replace(chrFilter, '');
    return `${encodeURIComponent(k)}=${encodeURIComponent(val)}`;
  }).join('&');
  const wRid = crypto.createHash('md5').update(query + mixinKey).digest('hex');
  return `${query}&w_rid=${wRid}`;
}

// WBI 签名接口：风控命中时旧 w_rid 已失效，必须清缓存重取密钥再签一次。
export async function biliGetWbi(urlBase, params = {}, { cookieHeader = '', timeoutMs = 15000 } = {}) {
  const run = async () => {
    const mixin = await getWbiKeys(cookieHeader);
    const sep = urlBase.includes('?') ? '&' : '?';
    return biliGet(`${urlBase}${sep}${signWbiParams(params, mixin)}`, { cookieHeader, timeoutMs, retryOnRisk: false });
  };
  try {
    return await run();
  } catch (error) {
    if (!error?.risk) throw error;
    resetBiliRiskCaches();
    return await run();
  }
}

export function extractBvid(input = '') {
  const m = String(input).match(/BV[0-9A-Za-z]{10}/);
  return m ? m[0] : '';
}

export async function fetchBiliView(bvid, { cookieHeader = '' } = {}) {
  const id = String(bvid || '').trim();
  try {
    return await biliGetWbi('https://api.bilibili.com/x/web-interface/wbi/view', { bvid: id }, { cookieHeader });
  } catch (error) {
    // 二次风控失败要如实抛出，不要用无签名的裸请求把错误盖掉。
    if (error?.risk) throw error;
    return await biliGet(`https://api.bilibili.com/x/web-interface/wbi/view?bvid=${encodeURIComponent(id)}`, { cookieHeader });
  }
}
