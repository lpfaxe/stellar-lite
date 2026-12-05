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

export function mergeBiliCookie(cookieHeader = '', guestCookie = '') {
  const base = String(cookieHeader || '').trim();
  const guest = String(guestCookie || '').trim();
  if (!guest || /(?:^|;\s*)buvid3=/i.test(base)) return base;
  return base ? `${base}; ${guest}` : guest;
}

export async function getGuestBuvidCookie({ timeoutMs = 8000 } = {}) {
  if (cachedGuestBuvid.cookie && Date.now() - cachedGuestBuvid.at < GUEST_BUVID_TTL_MS) {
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

export function readBiliCredentials(paths) {
  const file = biliCredentialsFile(paths);
  if (!fs.existsSync(file)) return null;
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!data?.SESSDATA && !data?.cookie && !data?.cookies) return null;
    const sess = data.SESSDATA || '';
    const jct = data.bili_jct || data.jct || '';
    const dede = data.DedeUserID || data.mid || '';
    const cookieHeader = data.cookie
      || [sess ? `SESSDATA=${sess}` : '', jct ? `bili_jct=${jct}` : '', dede ? `DedeUserID=${dede}` : ''].filter(Boolean).join('; ');
    return {
      mid: String(dede || data.mid || ''),
      name: String(data.name || data.uname || ''),
      SESSDATA: sess,
      bili_jct: jct,
      cookieHeader,
    };
  } catch {
    return null;
  }
}

export function saveBiliCredentials(paths, creds) {
  atomicWriteJson(biliCredentialsFile(paths), {
    ...creds,
    updatedAt: Date.now(),
  }, { backupsDir: paths.editBackupsDir });
}

function getMixinKey(orig) {
  return MIXIN_KEY_ENC_TAB.map((n) => orig[n] || '').join('').slice(0, 32);
}

export async function biliGet(url, { cookieHeader = '', timeoutMs = 15000, allowCodes = [0] } = {}) {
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
  let json;
  try { json = JSON.parse(text); } catch {
    throw new Error(`B站接口非 JSON 响应 HTTP ${res.status}`);
  }
  if (!allowCodes.includes(json.code)) {
    throw new Error(`B站接口错误(${json.code}): ${json.message || '未知错误'}`);
  }
  return json.data;
}

export async function biliPostForm(url, formObj = {}, { cookieHeader = '', csrf = '', timeoutMs = 15000 } = {}) {
  if (!cookieHeader || !csrf) throw new Error('B站写操作缺少有效登录凭据（SESSDATA / bili_jct）');
  const body = new URLSearchParams({ ...formObj, csrf });
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'user-agent': UA,
      referer: 'https://www.bilibili.com/',
      cookie: cookieHeader,
      'content-type': 'application/x-www-form-urlencoded;charset=UTF-8',
    },
    body: body.toString(),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const json = await res.json();
  if (json.code !== 0) {
    throw new Error(`B站写操作失败(${json.code}): ${json.message || '未知错误'}`);
  }
  return json.data ?? { ok: true };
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

export function extractBvid(input = '') {
  const m = String(input).match(/BV[0-9A-Za-z]{10}/);
  return m ? m[0] : '';
}

export async function fetchBiliView(bvid, { cookieHeader = '' } = {}) {
  const id = String(bvid || '').trim();
  try {
    const mixin = await getWbiKeys(cookieHeader);
    const qs = signWbiParams({ bvid: id }, mixin);
    return await biliGet(`https://api.bilibili.com/x/web-interface/wbi/view?${qs}`, { cookieHeader });
  } catch {
    return await biliGet(`https://api.bilibili.com/x/web-interface/wbi/view?bvid=${encodeURIComponent(id)}`, { cookieHeader });
  }
}
