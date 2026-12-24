// Bilibili 分P目标与缓存命名空间（issue3）。纯解析/路径辅助，无网络副作用。
import crypto from 'node:crypto';
import path from 'node:path';
import { analyzeShareUrl, parseBiliStartSec, selectBiliPage } from '../../core/qq/share-card.js';
import { safeFetch } from '../../core/security/safe-fetch.js';
import { fetchBiliView, extractBvid } from './api.js';
import { makePartId } from '../../core/video/timeline.js';

export const BILI_CACHE_VERSION = 2;

export function normalizeBiliCid(value) {
  const s = String(value ?? '').trim();
  return /^\d{1,25}$/.test(s) ? s : '';
}

/** 角色命名空间：显式 role 优先（工具有 cfg.characterId/role/instance）；没有就用 biliDir 稳定哈希。 */
export function biliRoleKey({ biliDir = '', role = '', cfg = null } = {}) {
  let raw = String(role || '').trim();
  if (!raw) raw = String(cfg?.characterId || cfg?.role || cfg?.instanceId || cfg?.instance || '').trim();
  if (!raw) {
    const hash = crypto.createHash('sha1').update(path.resolve(String(biliDir || '.'))).digest('hex').slice(0, 12);
    return 'default-' + hash;
  }
  return raw.replace(/[^0-9A-Za-z_.-]+/g, '_').slice(0, 64) || 'default';
}

export function biliSubtitleCachePaths({ biliDir, bvid, cid, role = '', cfg = null } = {}) {
  const cidKey = normalizeBiliCid(cid);
  const subsDir = path.join(String(biliDir || ''), 'subs');
  if (!cidKey) {
    return { legacy: true, version: 0, bvid, cid: '', json: path.join(subsDir, bvid + '.json'), srt: path.join(subsDir, bvid + '.srt') };
  }
  const roleKey = biliRoleKey({ biliDir, role, cfg });
  const dir = path.join(subsDir, 'v2', roleKey, bvid);
  return {
    legacy: false, version: BILI_CACHE_VERSION, roleKey, bvid, cid: cidKey, dir,
    json: path.join(dir, 'cid-' + cidKey + '.json'),
    srt: path.join(dir, 'cid-' + cidKey + '.srt'),
  };
}

export function biliVideoIndexRoot({ biliDir, bvid, role = '', cfg = null } = {}) {
  const roleKey = biliRoleKey({ biliDir, role, cfg });
  return path.join(String(biliDir || ''), 'video-index', 'v2', roleKey, bvid);
}

export function biliPartsMapPath({ biliDir, bvid, role = '', cfg = null } = {}) {
  return path.join(biliVideoIndexRoot({ biliDir, bvid, role, cfg }), 'parts.json');
}

export function biliVideoIndexDir({ biliDir, bvid, cid, role = '', cfg = null } = {}) {
  const cidKey = normalizeBiliCid(cid);
  if (!cidKey) return path.join(String(biliDir || ''), 'video-index', bvid);
  return path.join(biliVideoIndexRoot({ biliDir, bvid, role, cfg }), 'cid-' + cidKey);
}

export function biliPartIdentity({ bvid, cid, page = null } = {}) {
  const cidKey = normalizeBiliCid(cid);
  const pg = Number.isFinite(Number(page)) && Number(page) >= 1 ? Math.floor(Number(page)) : 0;
  return { bvid: String(bvid || ''), cid: cidKey, page: pg, partId: cidKey ? makePartId({ cid: cidKey }) : '' };
}

function hasValue(v) { return v !== undefined && v !== null && !(typeof v === 'string' && v.trim() === ''); }

function parsePageValue(raw, label) {
  const s = String(raw ?? '').trim();
  if (!/^\d{1,5}$/.test(s)) throw new Error(`${label} 分P参数无效：必须是正整数`);
  const n = Number(s);
  if (!Number.isSafeInteger(n) || n < 1 || n > 9999) throw new Error(`${label} 分P参数超出范围：${s}`);
  return n;
}

function parseTimeValue(raw, label) {
  const s = String(raw ?? '').trim().toLowerCase();
  if (!s) throw new Error(`${label} 时间参数无效`);
  let total = 0;
  if (/^\d+(?:\.\d+)?$/.test(s)) total = Number(s);
  else if (/^\d{1,3}(?::\d{1,2}){1,2}$/.test(s)) {
    const p = s.split(':').map(Number);
    total = p.length === 3 ? p[0] * 3600 + p[1] * 60 + p[2] : p[0] * 60 + p[1];
  } else {
    const re = /(\d+)\s*(h|m|s)/g;
    const compact = s.replace(/\s+/g, '');
    let rebuilt = ''; let m;
    while ((m = re.exec(s))) { rebuilt += m[0].replace(/\s+/g, ''); total += m[2] === 'h' ? Number(m[1]) * 3600 : (m[2] === 'm' ? Number(m[1]) * 60 : Number(m[1])); }
    if (!rebuilt || rebuilt !== compact) throw new Error(`${label} 时间参数无效：${s.slice(0, 40)}`);
  }
  if (!Number.isFinite(total) || total < 0) throw new Error(`${label} 时间参数无效`);
  return Math.min(Math.floor(total), 30 * 24 * 3600);
}

function pickOne(values, label) {
  const uniq = [...new Set(values.map((x) => String(x)))];
  if (uniq.length > 1) throw new Error(`${label}冲突：${uniq.join(' 与 ')} 不一致`);
  return uniq.length ? uniq[0] : '';
}

/** 依据 view.pages 与实际 cid/page 选择；任何缺失/越界/冲突都明确失败，绝不退回第1P。 */
export function selectBiliPart(view, { page = null, cid = null } = {}) {
  const pages = Array.isArray(view?.pages) ? view.pages.filter((p) => p && typeof p === 'object') : [];
  let wantPage = null;
  if (page !== null && page !== undefined && page !== '') {
    const n = Number(page);
    if (!Number.isInteger(n) || n < 1) return { ok: false, error: `分P参数无效：${String(page).slice(0, 20)}` };
    wantPage = n;
  }
  let wantCid = cid !== null && cid !== undefined ? String(cid).trim() : '';
  if (wantCid && !normalizeBiliCid(wantCid)) return { ok: false, error: 'cid 参数无效：必须是数字' };
  const mainCid = normalizeBiliCid(view?.cid ?? view?.mainCid);
  if (wantCid) {
    let cidPage = null;
    if (pages.length) {
      const rec = pages.find((p) => String(p.cid ?? p.id ?? '') === wantCid);
      if (!rec) return { ok: false, error: `cid ${wantCid} 不属于该视频的任何一个分P` };
      cidPage = Number(rec.page);
      if (!Number.isInteger(cidPage) || cidPage < 1) return { ok: false, error: '视频分P信息缺少有效页码' };
    } else {
      if (!mainCid) return { ok: false, error: '视频缺少有效 cid，无法读取' };
      if (wantCid !== mainCid) return { ok: false, error: `cid ${wantCid} 不属于该视频（主 cid=${mainCid}）` };
      cidPage = 1;
    }
    if (wantPage !== null && wantPage !== cidPage) {
      return { ok: false, error: `分P冲突：page=${wantPage} 与 cid=${wantCid}（属于第 ${cidPage} P）不一致` };
    }
    wantPage = cidPage;
  }
  const sel = selectBiliPage(view, wantPage ?? 1);
  if (!sel.ok) return { ok: false, error: sel.error };
  if (wantCid && String(sel.cid) !== wantCid) return { ok: false, error: `分P冲突：cid=${wantCid} 与选择结果 cid=${sel.cid} 不一致` };
  const pageCount = Number(sel.pageCount) || pages.length || 1;
  let duration = Number(sel.duration) || 0;
  // 多P的 view.duration 是总时长，只在单P（或本P自身给出时长）时才可作为该P时长。
  if (!duration && pages.length <= 1) duration = Number(view?.duration) || 0;
  const part = sel.part || '';
  const title = String(view?.title || '').trim();
  return {
    ok: true, cid: String(sel.cid), page: Number(sel.page), pageCount, available: sel.available || [],
    part, partTitle: part || title, duration, partId: makePartId({ cid: String(sel.cid) }),
  };
}

function readUrlTargetFields(rawUrl) {
  const out = { pages: [], cids: [], times: [] };
  let u;
  try { u = new URL(String(rawUrl || '')); } catch { return out; }
  const rawP = u.searchParams.get('p');
  if (rawP !== null && rawP !== '') out.pages.push(parsePageValue(rawP, '链接'));
  const rawCid = u.searchParams.get('cid');
  if (rawCid !== null && rawCid !== '') {
    if (!normalizeBiliCid(rawCid)) throw new Error('链接 cid 参数无效：必须是数字');
    out.cids.push(normalizeBiliCid(rawCid));
  }
  for (const key of ['t', 'start']) {
    const raw = u.searchParams.get(key);
    if (raw !== null && raw.trim() !== '') out.times.push(parseTimeValue(raw, '链接 ' + key));
  }
  return out;
}

function shortLinkTarget(hopped) {
  if (typeof hopped === 'string') return hopped.trim();
  const direct = String(hopped?.url || '').trim();
  if (direct) return direct;
  const body = String(hopped?.body || '');
  const m = body.match(/https?:\/\/(?:www\.|m\.)?bilibili\.com\/video\/BV[0-9A-Za-z]{10}[^\s"'<>]*/);
  return m ? m[0] : '';
}

/** 统一解析工具 args.url/BV/p/page/cid/t/startSec：短链亲自跟跳；冲突、越界、缺失都抛错。 */
export async function resolveBiliTarget(args = {}, {
  cookieHeader = '', fetchViewFn = fetchBiliView, fetchShortLinkFn = safeFetch,
  includeAtSec = false, role = '', cfg = null, biliDir = '',
} = {}) {
  const a = args && typeof args === 'object' ? args : {};
  const argUrl = typeof a.url === 'string' ? a.url.trim() : '';
  const argBvid = typeof a.bvid === 'string' ? a.bvid.trim() : '';
  const originalUrl = argUrl || (/^https?:\/\//i.test(argBvid) ? argBvid : '');
  const initialInfo = originalUrl ? analyzeShareUrl(originalUrl) : null;
  if (initialInfo && !initialInfo.ok) throw new Error('视频链接无效或不受支持');
  const pages = []; const cids = []; const times = []; const bvids = [];
  const collectUrlFields = (raw) => {
    const f = readUrlTargetFields(raw);
    pages.push(...f.pages); cids.push(...f.cids); times.push(...f.times);
  };
  if (originalUrl) collectUrlFields(originalUrl);
  let finalUrl = originalUrl;
  let info = initialInfo;
  let hops = 0;
  while (info?.shortLink) {
    if (hops >= 3) throw new Error('短链跳转次数过多，无法定位视频');
    let hopped;
    try { hopped = await fetchShortLinkFn(info.fetchUrl || finalUrl, 4096); }
    catch { throw new Error('短链解析失败，请发送原视频链接或 BV 号'); }
    if (hopped && hopped.ok === false) throw new Error('短链解析失败，请发送原视频链接或 BV 号');
    const next = shortLinkTarget(hopped);
    if (!next) throw new Error('短链解析失败：未找到跳转后的视频链接');
    finalUrl = next; hops += 1;
    info = analyzeShareUrl(next);
    if (!info.ok) throw new Error('短链跳转目标不是可识别的 B站视频链接');
    collectUrlFields(next);
  }
  const linkInfo = info && info.ok && info.linkKind === 'bilibili' ? info : null;
  if (linkInfo?.bvid) bvids.push(linkInfo.bvid);
  if (argBvid) {
    const b = extractBvid(argBvid);
    if (b) bvids.push(b);
    else if (!/^https?:\/\//i.test(argBvid)) throw new Error('bvid 无效');
  }
  const bvid = pickOne(bvids, '视频 BV ');
  if (!bvid) throw new Error('未找到有效的 BV 号');
  if (hasValue(a.p)) pages.push(parsePageValue(a.p, 'p'));
  if (hasValue(a.page)) pages.push(parsePageValue(a.page, 'page'));
  if (hasValue(a.cid)) {
    const c = normalizeBiliCid(a.cid);
    if (!c) throw new Error('cid 参数无效：必须是数字');
    cids.push(c);
  }
  if (hasValue(a.startSec)) times.push(parseTimeValue(a.startSec, 'startSec'));
  if (hasValue(a.t)) times.push(parseTimeValue(a.t, 't'));
  if (includeAtSec && hasValue(a.atSec)) times.push(parseTimeValue(a.atSec, 'atSec'));
  // 对短链的原始查询也要收集（若携带了显式 p/cid/t）。finalUrl 已在跳转时重新收集。
  const pageStr = pickOne(pages, '分P参数');
  const cid = pickOne(cids, 'cid 参数');
  const timeStr = pickOne(times, '起始时间');
  const requestedPage = pageStr ? Number(pageStr) : null;
  const startSec = timeStr ? Number(timeStr) : 0;
  const view = await fetchViewFn(bvid, { cookieHeader });
  const sel = selectBiliPart(view, { page: requestedPage, cid: cid || null });
  if (!sel.ok) throw new Error(sel.error);
  if (sel.duration > 0 && startSec > sel.duration) {
    throw new Error(`起始时间 ${startSec}s 超出所选第 ${sel.page} P 时长 ${sel.duration}s`);
  }
  const roleKey = role || biliRoleKey({ biliDir, cfg });
  return {
    bvid, aid: view.aid, view, page: sel.page, pageCount: sel.pageCount, available: sel.available,
    cid: sel.cid, part: sel.part, partTitle: sel.partTitle, partId: sel.partId, duration: sel.duration,
    startSec, title: String(view.title || ''), cover: view.pic || '', author: view.owner?.name || '',
    mid: view.owner?.mid || '', roleKey,
  };
}
