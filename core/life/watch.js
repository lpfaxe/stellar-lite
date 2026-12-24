import { createHash } from 'node:crypto';
import { canonicalizeUrl, cleanInitiativeText as clean } from '../initiative/candidates.js';
import { parseFeedXml } from '../../tools/rss/index.js';
import { biliGetWbi } from '../../tools/bili/api.js';

export const HOUR = 3600000;
const hash = value => createHash('sha256').update(value).digest('hex').slice(0,32);
const norm = text => String(text).toLowerCase().replace(/[\s\p{P}]/gu, '');

export function publicLink(raw, base = '') {
  const link = canonicalizeUrl(raw, base);
  if (!link || link.length > 1000) return '';
  const u = new URL(link);
  if (u.port || !u.hostname.includes('.') || [...u.searchParams.keys()].some(k => /token|auth|key|pass|sign|cookie|session|credential|secret/i.test(k))) return '';
  return link;
}

export function watchInput(input, now) {
  const kind = input.kind || 'rss';
  let url = publicLink(input.url);
  if (!url) throw new Error('请填写不含登录信息、签名或自定义端口的公开网址');
  if (kind==='github' || kind==='bili') {
    const u = new URL(url);
    if (kind==='github') {
      const match = /^\/([a-z0-9-]{1,39})\/([a-z0-9._-]{1,100})(?:\/releases)?\/?$/i.exec(u.pathname);
      if (u.hostname!=='github.com'||!match) throw new Error('请填写 GitHub 仓库首页，例如 https://github.com/组织/仓库');
      url='https://github.com/'+match[1]+'/'+match[2];
    } else {
      const match = /^\/([1-9]\d{0,18})(?:\/(?:upload|video))?\/?$/.exec(u.pathname);
      if (u.hostname!=='space.bilibili.com'||!match) throw new Error('请填写 UP 主主页 https://space.bilibili.com/数字UID');
      url='https://space.bilibili.com/'+match[1];
    }
  }
  const hours = Number(input.hours ?? 12);
  if (!Number.isInteger(hours) || hours < 1 || hours > 168) throw new Error('检查间隔应为 1–168 个整小时');
  if (!['rss','page','github','bili'].includes(kind)) throw new Error('不支持的来源类型');
  return {
    kind, url, hours, title: clean(input.title, 60) || new URL(url).hostname,
    include: clean(input.include, 100), exclude: clean(input.exclude, 100),
    seen: [], initialized: false, checkedAt: 0, nextAt: now, errors: 0, error: '',
  };
}

function pageRows(source, html) {
  const text = clean(html.replace(/<(script|style|noscript)\b[^>]*>[\s\S]*?<\/\1>/gi,' ').replace(/<[^>]{0,2048}>/g,' '), 256000);
  if (!text) throw new Error('网页没有可读取的文本');
  // 只跟踪命中范围，避免无关页脚时间戳反复触发。
  const tokens = terms(source.include);
  const lower = text.toLowerCase();
  const hit = tokens.map(x => lower.indexOf(x)).filter(x => x >= 0).sort((a,b)=>a-b)[0];
  if (tokens.length && hit === undefined) return [];
  const excerpt = hit === undefined ? text : text.slice(Math.max(0,hit-40),hit+180);
  return [{title:excerpt, link:source.url, keys:[hash(norm(excerpt))]}];
}

function feedRows(source, xml) {
  if (!/<(rss|feed|rdf:RDF)\b/i.test(xml)) throw new Error('来源未返回有效的 RSS/Atom');
  return parseFeedXml(xml, source.url).items.slice(0,80).map(row => {
    const link = publicLink(row.link, source.url);
    const keys = [hash('id:'+row.id)];
    if (row.title) keys.push(hash('title:'+norm(row.title)));
    if (link && link !== source.url) keys.push(hash('url:'+link));
    return {title:row.title || link, link:link || source.url, keys};
  });
}

export async function readUpdates(source,fetcher,biliReader=biliGetWbi) {
  if (source.kind==='bili') {
    const mid = new URL(source.url).pathname.slice(1);
    const reply = await biliReader('https://api.bilibili.com/x/space/wbi/arc/search',
      {mid,ps:20,pn:1,order:'pubdate',platform:'web'},{cookieHeader:'',timeoutMs:10000});
    const list=reply?.list?.vlist;
    if (!Array.isArray(list)) throw new Error('未提供投稿列表');
    return {ok:true,items:list.filter(x=>/^BV[a-z0-9]{10}$/i.test(x.bvid)).map(x=>({
      title:clean(x.title,160),link:'https://www.bilibili.com/video/'+x.bvid,keys:[hash(x.bvid)],
    }))};
  }
  const options={maxChars:256000,timeoutMs:10000};
  if (source.kind==='github') {
    const repo=new URL(source.url).pathname;
    const response=await fetcher('https://api.github.com/repos'+repo+'/releases?per_page=15',options);
    if (!response.ok || response.truncated) return response;
    const list=JSON.parse(response.body);
    if (!Array.isArray(list)) throw new Error('未提供公开版本列表');
    return {ok:true,items:list.filter(r=>r.draft===false && r.prerelease===false && r.tag_name).map(r=>({
      title:clean(r.tag_name+' '+(r.name || ''),160),link:source.url+'/releases/tag/'+encodeURIComponent(r.tag_name),
      keys:[hash(String(r.tag_name))],
    }))};
  }
  return fetcher(source.url,options);
}
const terms = s => String(s || '').toLowerCase().split(/[,，|]/).map(x=>x.trim()).filter(Boolean);

export function compareSource(source, response, now) {
  if (!response?.ok) throw new Error('来源请求失败 HTTP '+(Number(response?.statusCode) || 0));
  if (response.truncated) throw new Error('响应过大，未替换上次检查结果');
  const rows = response.items ?? (source.kind === 'rss' ? feedRows(source,response.body) : pageRows(source,response.body));
  const include = terms(source.include), exclude = terms(source.exclude);
  const seen = new Set(source.seen), recent = [], changes = [];
  for (const row of rows) {
    const title = row.title.toLowerCase();
    if (include.length && !include.some(x => title.includes(x))) continue;
    if (exclude.some(x => title.includes(x))) continue;
    if (source.initialized && !row.keys.some(k=>seen.has(k))) {
      changes.push({
        at:now, sourceId:source.id, name:source.title, title:clean(row.title, 160),
        link:row.link, reason:source.include ? '命中 '+source.include : source.kind === 'page' ? '页面文本变化' : '新增条目',
      });
    }
    for (const k of row.keys) { seen.add(k); recent.push(k); }
  }
  return {
    seen:[...new Set([...recent,...source.seen])].slice(0,600),
    changes:changes.slice(0,20),
  };
}
