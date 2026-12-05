import crypto from 'node:crypto';
import { biliGet, readBiliCredentials, saveBiliCredentials } from './api.js';
import { renderQrSvg } from './qr-svg.js';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const sessions = new Map();

function cleanExpired() {
  const now = Date.now();
  for (const [id, st] of sessions.entries()) {
    if (now > st.expiresAt + 60_000) sessions.delete(id);
  }
}

export async function startBiliQrLogin() {
  cleanExpired();
  const res = await fetch('https://passport.bilibili.com/x/passport-login/web/qrcode/generate', {
    headers: { 'user-agent': UA, referer: 'https://www.bilibili.com/' },
    signal: AbortSignal.timeout(12000),
  });
  const json = await res.json();
  if (json.code !== 0 || !json.data?.url || !json.data?.qrcode_key) {
    throw new Error(`获取 B站登录二维码失败: ${json.message || json.code}`);
  }
  const { url, qrcode_key: qrcodeKey } = json.data;
  const { svg } = renderQrSvg(url);
  const sessionId = crypto.randomBytes(8).toString('hex');
  const expiresAt = Date.now() + 170_000;
  sessions.set(sessionId, { qrcodeKey, url, expiresAt, status: 'pending', createdAt: Date.now() });
  return { sessionId, url, svg, expiresAt };
}

export async function pollBiliQrLogin(sessionId, paths) {
  cleanExpired();
  const sess = sessions.get(String(sessionId || ''));
  if (!sess) return { ok: false, state: 'not_found', message: '扫码会话不存在或已过期' };
  if (Date.now() > sess.expiresAt) {
    sessions.delete(sessionId);
    return { ok: false, state: 'expired', message: '二维码已过期，请重新生成' };
  }

  const res = await fetch(`https://passport.bilibili.com/x/passport-login/web/qrcode/poll?qrcode_key=${encodeURIComponent(sess.qrcodeKey)}`, {
    headers: { 'user-agent': UA, referer: 'https://www.bilibili.com/' },
    signal: AbortSignal.timeout(12000),
  });
  const json = await res.json();
  if (json.code !== 0) {
    return { ok: false, state: 'error', message: json.message || `HTTP ${res.status}` };
  }

  const code = Number(json.data?.code);
  if (code === 86101) return { ok: true, state: 'waiting', message: '等待手机 B站 App 扫码' };
  if (code === 86090) return { ok: true, state: 'scanned', message: '已扫码，请在手机上点击确认登录' };
  if (code === 86038) {
    sessions.delete(sessionId);
    return { ok: false, state: 'expired', message: '二维码已失效' };
  }

  if (code === 0) {
    // 从 Set-Cookie 与回调 URL 提取凭据，绝不把 SESSDATA / bili_jct 返给前端
    const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    const jar = {};
    for (const line of setCookies) {
      const m = /^([^=;\s]+)=([^;]*)/.exec(line);
      if (m) jar[m[1]] = m[2];
    }
    try {
      const u = new URL(json.data.url);
      for (const k of ['SESSDATA', 'bili_jct', 'DedeUserID']) {
        if (!jar[k] && u.searchParams.get(k)) jar[k] = u.searchParams.get(k);
      }
    } catch {}

    const SESSDATA = jar.SESSDATA || '';
    const bili_jct = jar.bili_jct || '';
    const mid = String(jar.DedeUserID || '');
    const cookieHeader = [
      SESSDATA ? `SESSDATA=${SESSDATA}` : '',
      bili_jct ? `bili_jct=${bili_jct}` : '',
      mid ? `DedeUserID=${mid}` : '',
    ].filter(Boolean).join('; ');

    let name = '';
    let verifiedMid = mid;
    try {
      const nav = await biliGet('https://api.bilibili.com/x/web-interface/nav', { cookieHeader });
      name = String(nav?.uname || '');
      if (nav?.mid) verifiedMid = String(nav.mid);
    } catch {}

    saveBiliCredentials(paths, {
      mid: verifiedMid,
      name,
      SESSDATA,
      bili_jct,
      DedeUserID: verifiedMid,
    });
    sessions.delete(sessionId);
    return { ok: true, state: 'success', account: { mid: verifiedMid, name } };
  }

  return { ok: false, state: 'unknown', message: json.data?.message || `未知状态 ${code}` };
}

export function cancelBiliQrLogin(sessionId) {
  sessions.delete(String(sessionId || ''));
  return { ok: true };
}

export async function verifyBiliAccount(paths) {
  const creds = readBiliCredentials(paths);
  if (!creds?.cookieHeader) {
    return { ok: false, configured: false, message: '尚未登录或导入 B站凭据' };
  }
  try {
    const nav = await biliGet('https://api.bilibili.com/x/web-interface/nav', { cookieHeader: creds.cookieHeader });
    if (!nav?.isLogin) {
      return { ok: false, configured: true, message: '凭据已过期或未处于登录状态', account: { mid: creds.mid, name: creds.name } };
    }
    return {
      ok: true,
      configured: true,
      account: { mid: String(nav.mid || creds.mid), name: String(nav.uname || creds.name) },
    };
  } catch (err) {
    return { ok: false, configured: true, message: err?.message ?? String(err), account: { mid: creds.mid, name: creds.name } };
  }
}
