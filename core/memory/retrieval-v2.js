/**
 * 记忆系统 v2 本地双轨融合检索引擎（0 LLM 路由、P95 < 10ms）：
 * 1) 轻量正则提取时间锚点；
 * 2) 情景表为主 + 时间表 FTS5（含 2-gram BM25）& 见闻区并行兜底，兼顾未归类新话题与 cold 归档找回；
 * 3) 相关性主导 × 激活度/新鲜度辅助排序，过滤 suppressed/superseded 与隐私越权；
 * 4) 输出带日期紧凑概要包（<= 280 字），附高精度风险/新旧冲突提示。
 */
import {
  openDb,
  dayKey,
  soloGroupTopicIds,
  listScenesForOwner,
  rankScenesForQuery,
  tokenizeSearchQuery,
  expandSearchTokens,
  search as searchMemoryDb,
  listZoneNotes,
  searchZoneNotes,
  listPages,
} from './memory-db.js';
import { cleanForMemoryTitle, cleanInboundText } from './text-cleaner.js';
import {hotTopic,hotScene,topicVisible,sceneVisible,pageVisible,cutoff,hotTopicSql,zonedDay,addDaysIso,validDay,archiveBounds} from './memory-access.js';

function clamp01(n) {
  const x = Number(n);
  if (!Number.isFinite(x)) return 0;
  return Math.max(0, Math.min(1, x));
}

function isSceneAllowed(scene, isOwner) {
  if (!scene) return false;
  if (Number(scene.suppressed) === 1) return false;
  if (isOwner) return true;
  return String(scene.privacy || 'normal') === 'normal';
}

function isPageAllowed(page, isOwner) {
  if (!page) return false;
  if (isOwner) return true;
  return String(page.privacy || 'normal') === 'normal';
}

/** 轻量提取问句中的时间锚点（今天/昨天/上周/M月D日）。 */
export function extractTimeWindow(query='',now=Date.now(),timezone=Intl.DateTimeFormat().resolvedOptions().timeZone){
  const q=String(query||'').trim(),today=zonedDay(now,timezone);
  const none={hasTime:false,label:'',startDay:'',endDay:'',startMs:0,endMs:0};
  const make=(from,to,label)=>{if(!validDay(from)||!validDay(to)||from>to)return none;const {start,end}=archiveBounds(from,to,timezone);return {hasTime:true,label,startDay:from,endDay:to,startMs:start,endMs:end-1};};
  if(!q)return none;
  const iso=(y,m,d)=>String(y).padStart(4,'0')+'-'+String(m).padStart(2,'0')+'-'+String(d).padStart(2,'0');
  const explicit=[...q.matchAll(/(\d{4})\s*(?:年|[-/])\s*(\d{1,2})\s*(?:月|[-/])\s*(\d{1,2})\s*[日号]?/g)];
  if(explicit.length){const dates=explicit.slice(0,2).map(x=>iso(x[1],x[2],x[3]));return make(dates[0],dates[1]||dates[0],explicit.map(x=>x[0]).join('至'));}
  const nOf=v=>{if(/^\d+$/.test(v))return +v;const digits='零一二三四五六七八九';if(v==='两')return 2;if(v.includes('十')){const [a,b]=v.split('十');return (a?digits.indexOf(a):1)*10+(b?digits.indexOf(b):0);}return digits.indexOf(v);};
  const rel=q.match(/([\d一二三四五六七八九十两]+)\s*(天|个?月)前/);
  if(rel){const n=nOf(rel[1]);if(n<1||n>3650)return none;
    if(rel[2]==='天'){const d=addDaysIso(today,-n);return make(d,d,rel[0]);}
    const cur=new Date(today+'T00:00:00Z'),m=new Date(Date.UTC(cur.getUTCFullYear(),cur.getUTCMonth()-n,1));const last=new Date(Date.UTC(m.getUTCFullYear(),m.getUTCMonth()+1,0)).getUTCDate();const d=iso(m.getUTCFullYear(),m.getUTCMonth()+1,Math.min(cur.getUTCDate(),last));return make(d,d,rel[0]);}
  const range=q.match(/(?:最近|过去|近)\s*([\d一二三四五六七八九十两]+)\s*天/);
  if(range){const n=nOf(range[1]);if(n>0&&n<=3650)return make(addDaysIso(today,1-n),today,range[0]);}
  if(/今天|今日/.test(q))return make(today,today,'今天');
  if(/昨天|昨日/.test(q))return make(addDaysIso(today,-1),addDaysIso(today,-1),'昨天');
  if(/前天/.test(q))return make(addDaysIso(today,-2),addDaysIso(today,-2),'前天');
  const cur=new Date(today+'T00:00:00Z'),weekday=(cur.getUTCDay()+6)%7;
  if(/上周|上星期/.test(q)){const end=addDaysIso(today,-weekday-1);return make(addDaysIso(end,-6),end,'上周');}
  if(/本周|这周/.test(q))return make(addDaysIso(today,-weekday),today,'本周');
  if(/上个月|上月/.test(q)){const from=new Date(Date.UTC(cur.getUTCFullYear(),cur.getUTCMonth()-1,1)).toISOString().slice(0,10),to=new Date(Date.UTC(cur.getUTCFullYear(),cur.getUTCMonth(),0)).toISOString().slice(0,10);return make(from,to,'上个月');}
  const md=q.match(/(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]?/);
  if(md){let d=iso(cur.getUTCFullYear(),md[1],md[2]);if(d>today)d=iso(cur.getUTCFullYear()-1,md[1],md[2]);return make(d,d,md[0]);}
  const month=q.match(/(?:(\d{4})年)?(\d{1,2})月(?:份)?/);if(month){const m=+month[2],y=+(month[1]||cur.getUTCFullYear());if(m<1||m>12)return none;const from=iso(y,m,1);const end=new Date(Date.UTC(y,m,0)).toISOString().slice(0,10);return make(from,end,month[0]);}
  if(/前几天|最近几天|这几天|最近/.test(q))return make(addDaysIso(today,-6),today,'最近');
  return none;
}

/** 识别高精度核对问句（强提示模型调 read_topic 看原文）。 */
export function isHighRiskPrecisionQuery(query = '') {
  return /(?:原话|怎么说的|具体数字|多少钱|几点|几号|密码|门禁|确定吗|真的吗|改成了|取消了吗|地址|手机号)/.test(String(query || ''));
}

function scoreTokensRelevance(queryTokens, expandedTokens, rawNeedle, hayText) {
  const hay = String(hayText || '').toLowerCase();
  if (!hay) return 0;
  let score = 0;
  if (rawNeedle && rawNeedle.length >= 2 && hay.includes(rawNeedle)) score += 0.65;
  let coreHits = 0;
  for (const t of queryTokens) {
    if (t && hay.includes(t)) {
      coreHits += 1;
      score += t.length >= 3 ? 0.36 : 0.28;
    }
  }
  for (const syn of expandedTokens) {
    if (syn && hay.includes(syn)) score += 0.16;
  }
  if (queryTokens.length > 0 && coreHits > 0) {
    score += 0.25 * (coreHits / queryTokens.length);
  }
  return clamp01(score);
}

/**
 * 统一本地双轨融合检索：
 * - 情景表为主（匹配标题/线索/摘要，按相关性主导排序展开旗下话题）；
 * - 时间表 FTS5（含 2-gram BM25）与时间窗查询并行兜底，保障新话题与 cold 老话题零遗漏；
 * - 见闻区（B站/好友爱看）与主体页一并补齐。
 */
export function dualTrackRetrieve({
  db: conn,
  ownerId = '',
  query = '',
  audience = 'group',
  ownerQQ = '',
  now = Date.now(),
  sceneLimit = 2,
  topicLimit = 4,
  minRelevance = 0.25,
  includeSuperseded = false,
  scenePayload = null,
  precomputedQueryTokens = null,
} = {}) {
  const startedAt = Date.now();
  const db = conn || openDb();
  const q = String(query || '').trim();
  const ts=Number(now)||Date.now();
  const isOwner = audience === 'owner';
  const scope = isOwner ? 'owner' : 'current';
  const timeWindow = extractTimeWindow(q, ts);
  const rawTokens = Array.isArray(precomputedQueryTokens) ? precomputedQueryTokens : tokenizeSearchQuery(q);
  const { coreTokens, expandedTokens } = expandSearchTokens(rawTokens, { limit: 6 });
  const rawNeedle = q.toLowerCase().replace(/[?"'*():^\\]+/g, ' ').replace(/\s+/g, ' ').trim();

  if (!q) {
    return {
      timeWindow,
      scenes: [],
      relatedScenes: [],
      topics: [],
      pages: [],
      zones: [],
      highRisk: false,
      hasConflict: false,
      elapsedMs: Date.now() - startedAt,
    };
  }

  // 1) 情景表轨道（严格受众隐私、屏蔽与覆盖过滤）
  const payload = scenePayload || listScenesForOwner({ ownerId, limit: 60, db });
  const safeScenes = (payload.scenes || []).filter((s) => {
    if(!isSceneAllowed(s,isOwner)||!hotScene(s,ts)||!sceneVisible(db,s,{ownerId,conversationKey:String(ownerId).startsWith('group:')?ownerId:'private:'+ownerId})) return false;
    const life = String(s.life_state || 'probation');
    if (life === 'cold') return false;
    if (!includeSuperseded && life === 'superseded') return false;
    return true;
  });

  const recall = safeScenes.length
    ? rankScenesForQuery(q, { subject: payload.subject, scenes: safeScenes, edges: payload.edges || [] }, { limit: Math.max(sceneLimit, 3), related: 2, minScore: Math.max(0.2, minRelevance) })
    : { hits: [], related: [] };

  const rerankedScenes = (recall.hits || []).map((h) => {
    const rel = clamp01(Number(h.score) || 0);
    const act = clamp01(Number(h.activation) || 0.7);
    const lastAt = Number(h.last_hit_at || h.updated_at || h.created_at) || ts;
    const ageDays = Math.max(0, (ts - lastAt) / 86400000);
    const fresh = 1 / (1 + ageDays / 14);
    const finalScore = rel * (0.75 + 0.20 * act + 0.05 * fresh);
    return { ...h, relScore: rel, finalScore };
  }).sort((a, b) => b.finalScore - a.finalScore).slice(0, sceneLimit);

  const topicMap = new Map();
  let supersededSiblingInScene = false;
  const upsertTopicCandidate = (row, { rel, sceneTitle = '', sceneBonus = 0 } = {}) => {
    if(timeWindow.hasTime&&(Number(row?.ended_at)<timeWindow.startMs||Number(row?.started_at)>timeWindow.endMs))return;
    if (!row || !row.id || !hotTopic(row,ts) || !topicVisible(db,row,{ownerId,conversationKey:String(ownerId).startsWith('group:')?ownerId:'private:'+ownerId,solo:true})) return;
    if (Number(row.suppressed) === 1) return;
    const life = String(row.life_state || 'probation');
    if (life === 'superseded' && !includeSuperseded) {
      supersededSiblingInScene = true;
      return;
    }
    const effRel = clamp01(rel + sceneBonus);
    if (effRel < minRelevance && !timeWindow.hasTime) return;
    const act = clamp01(row.activation !== undefined ? Number(row.activation) : 0.7);
    const lastAt = Number(row.last_hit_at || row.ended_at || row.created_at) || ts;
    const ageDays = Math.max(0, (ts - lastAt) / 86400000);
    const fresh = 1 / (1 + ageDays / 14);
    const timeBoost = timeWindow.hasTime && row.day_key >= timeWindow.startDay && row.day_key <= timeWindow.endDay ? 1.15 : 1.0;
    const finalScore = effRel * (0.75 + 0.20 * act + 0.05 * fresh) * timeBoost;

    const tid = String(row.id);
    const prev = topicMap.get(tid);
    if (!prev || finalScore > prev.finalScore) {
      topicMap.set(tid, {
        ...row,
        id: tid,
        sceneTitle: sceneTitle || prev?.sceneTitle || '',
        relScore: effRel,
        finalScore,
      });
    } else if (sceneTitle && !prev.sceneTitle) {
      prev.sceneTitle = sceneTitle;
    }
  };

  // 从命中的情景展开旗下话题（按当轮相关度 × 权重排序，而非只看历史高权）
  if (rerankedScenes.length) {
    const stmtSceneTopics = db.prepare(
      'SELECT t.* FROM memory_topic_scene ts JOIN topic t ON t.id = ts.topic_id WHERE ts.scene_id = ? AND '+hotTopicSql('t')+' ORDER BY t.ended_at DESC LIMIT 60',
    );
    for (const sc of rerankedScenes) {
      let rows = [];
      try { rows = stmtSceneTopics.all(String(sc.id),cutoff(ts)); } catch {}
      for (const r of rows) {
        if (!isOwner && String(r.owner_id || '') !== String(ownerId) && String(r.scope || '') !== 'ambient') {
          // 群聊/非主人严格保持本主体隔离
          continue;
        }
        const hay = `${r.title || ''} ${r.summary || ''}`;
        const rel = scoreTokensRelevance(coreTokens, expandedTokens, rawNeedle, hay);
        const eff = Math.max(rel, sc.relScore * 0.65);
        upsertTopicCandidate(r, { rel: eff, sceneTitle: String(sc.title || ''), sceneBonus: 0.08 * sc.relScore });
      }
    }
  }

  // 2) 时间表并行轨道（时间窗 + FTS5/2-gram BM25，兜底未入情景的新话题与 cold 归档老话题）
  if (timeWindow.hasTime) {
    try {
      const soloIds=soloGroupTopicIds(ownerId,{db});
      const soloSql = soloIds.length ? ` OR id IN (${soloIds.map(() => '?').join(',')})` : '';
      const ownerSql = ` AND (owner_id = ?${soloSql})`;
      const ownerArgs=[String(ownerId||''),...soloIds];
      const timeRows = db.prepare(
        `SELECT * FROM topic t WHERE ended_at >= ? AND started_at <= ? AND ${hotTopicSql('t')}${ownerSql} ORDER BY ended_at DESC LIMIT 60`,
      ).all(timeWindow.startMs,timeWindow.endMs,cutoff(ts),...ownerArgs);
      for (const r of timeRows) {
        if (!includeSuperseded && String(r.life_state || 'probation') === 'superseded') continue;
        const hay = `${r.title || ''} ${r.summary || ''}`;
        const rel=coreTokens.length?scoreTokensRelevance(coreTokens,expandedTokens,rawNeedle,hay):0.55;
        if(coreTokens.length&&rel<minRelevance)continue;
        upsertTopicCandidate(r, { rel });
      }
    } catch {}
  }

  const ftsHits = searchMemoryDb({
    q,
    ownerId,
    scope,
    ownerQQ: String(ownerQQ || ''),
    audience: isOwner ? 'owner' : 'other',
    limit: 8,
    includeSuperseded,
    db,
    precomputedTokens: { tokens: rawTokens, coreTokens, expandedTokens },
    now:ts,
  }) || [];

  const topicHitIds = ftsHits.filter((h) => h.ref_type === 'topic' && h.ref_id).map((h) => String(h.ref_id));
  if (topicHitIds.length) {
    const metaById = new Map();
    try {
      const ph = topicHitIds.map(() => '?').join(',');
      for (const r of db.prepare(`SELECT * FROM topic WHERE id IN (${ph})`).all(...topicHitIds)) {
        metaById.set(String(r.id), r);
      }
    } catch {}
    for (const h of ftsHits) {
      if (h.ref_type !== 'topic') continue;
      const row = metaById.get(String(h.ref_id));
      if (!row) continue;
      const hay = `${row.title || ''} ${row.summary || ''} ${h.snippet || ''}`;
      const textRel = scoreTokensRelevance(coreTokens, expandedTokens, rawNeedle, hay);
      const ftsNorm = clamp01((Number(h.score) || 0) / 5.5);
      const rel = Math.max(textRel, ftsNorm);
      upsertTopicCandidate(row, { rel });
    }
  }

  const mergedTopics = [...topicMap.values()]
    .sort((a, b) => b.finalScore - a.finalScore || (Number(b.ended_at) || 0) - (Number(a.ended_at) || 0))
    .slice(0, Math.max(1, Number(topicLimit) || 4));

  // 主体页补充（兼容 Test 14 等页面唤醒断言）
  const matchedPages = [];
  const seenPages = new Set();
  for (const h of ftsHits) {
    if (h.ref_type !== 'page') continue;
    const pid = String(h.ref_id);
    if (seenPages.has(pid)) continue;
    try {
      const p = db.prepare('SELECT * FROM memory_page WHERE id = ?').get(pid);
      if(p&&isPageAllowed(p,isOwner)&&pageVisible(db,p,{ownerId,conversationKey:String(ownerId).startsWith('group:')?ownerId:'private:'+ownerId,now:ts})) {
        seenPages.add(pid);
        matchedPages.push({ id: p.id, title: p.title, version: p.version, privacy: p.privacy });
      }
    } catch {}
  }
  if (!matchedPages.length && coreTokens.length) {
    try {
      for (const p of listPages({ ownerId: isOwner ? '' : ownerId, limit: 30, db })) {
        if(!isPageAllowed(p,isOwner)||seenPages.has(String(p.id))||!pageVisible(db,p,{ownerId,conversationKey:String(ownerId).startsWith('group:')?ownerId:'private:'+ownerId,now:ts}))continue;
        const rel = scoreTokensRelevance(coreTokens, expandedTokens, rawNeedle, `${p.title || ''} ${p.body || ''}`);
        if (rel >= minRelevance) {
          seenPages.add(String(p.id));
          matchedPages.push({ id: p.id, title: p.title, version: p.version, privacy: p.privacy });
          if (matchedPages.length >= 2) break;
        }
      }
    } catch {}
  }

  // 见闻区跨渠道检索（B站/好友爱看）
  const matchedZones = [];
  const wantsZone = /(?:b站|B站|视频|空间|说说|刷到|看过|见闻|推荐|up|UP)/.test(q) || (timeWindow.hasTime && mergedTopics.length === 0);
  if (wantsZone) {
    try {
      const zHits = searchZoneNotes({ q, limit: 4, db }) || [];
      for (const z of zHits) {
        if(z.day_key<dayKey(cutoff(ts))||(timeWindow.hasTime&&(z.day_key<timeWindow.startDay||z.day_key>timeWindow.endDay)))continue;
        matchedZones.push(z);
      }
      if (!matchedZones.length && timeWindow.hasTime) {
        for (const zn of ['bili', 'qzone']) {
          for (const z of listZoneNotes({ zone: zn, limit: 6, db })) {
            if(z.day_key>=dayKey(cutoff(ts))&&z.day_key>=timeWindow.startDay&&z.day_key<=timeWindow.endDay){
              matchedZones.push(z);
              if (matchedZones.length >= 2) break;
            }
          }
          if (matchedZones.length >= 2) break;
        }
      }
    } catch {}
  }

  // 检测新旧话题日期冲突（提示模型以较新为准或核对原文）
  let hasConflict = supersededSiblingInScene;
  if (!hasConflict && mergedTopics.length >= 2) {
    for (let i = 0; i < mergedTopics.length && !hasConflict; i += 1) {
      for (let j = i + 1; j < mergedTopics.length; j += 1) {
        const a = mergedTopics[i];
        const b = mergedTopics[j];
        if (!a.day_key || !b.day_key || a.day_key === b.day_key) continue;
        const aText = `${a.title || ''} ${a.summary || ''}`.toLowerCase();
        const bText = `${b.title || ''} ${b.summary || ''}`.toLowerCase();
        let shared = 0;
        for (const tok of coreTokens) {
          if (aText.includes(tok) && bText.includes(tok)) shared += 1;
        }
        if (shared >= 1 && (/(?:改成|换|取消|现在|之前|原来)/.test(aText) || /(?:改成|换|取消|现在|之前|原来)/.test(bText))) {
          hasConflict = true;
          break;
        }
      }
    }
  }

  return {
    timeWindow,
    scenes: rerankedScenes,
    relatedScenes: recall.related || [],
    topics: mergedTopics,
    pages: matchedPages.slice(0, 2),
    zones: matchedZones.slice(0, 2),
    highRisk: isHighRiskPrecisionQuery(q),
    hasConflict,
    elapsedMs: Date.now() - startedAt,
  };
}

/** 把双轨检索结果压成 <=280 字的带日期紧凑概要包。 */
export function formatCompactSummaryPack(result, { maxChars = 280 } = {}) {
  if (!result) return '';
  const topics = Array.isArray(result.topics) ? result.topics : [];
  const pages = Array.isArray(result.pages) ? result.pages : [];
  const zones = Array.isArray(result.zones) ? result.zones : [];
  if (!topics.length && !pages.length && !zones.length) return '';

  const cap = Math.max(120, Math.min(480, Number(maxChars) || 280));
  const items = [];
  for (const t of topics) {
    const dt = String(t.day_key || '').slice(5);
    const title = cleanForMemoryTitle(t.title || '', { maxChars: 18 }) || String(t.title || '').slice(0, 18);
    const rawSum = cleanInboundText(t.summary || '');
    const brief = rawSum && rawSum !== title ? rawSum.slice(0, 42) : '';
    const sceneTag = t.sceneTitle ? `|${String(t.sceneTitle).slice(0, 10)}` : '';
    const coldTag = t.life_state === 'cold' ? '|归档' : '';
    const head = `[${t.id}${dt ? '|' + dt : ''}${sceneTag}${coldTag}]`;
    items.push(`${head} ${title}${brief ? '：' + brief : ''}`.trim());
  }
  for (const p of pages.slice(0, 2)) {
    items.push(`page:${p.id} ${String(p.title || '').slice(0, 24)}`);
  }
  for (const z of zones.slice(0, 2)) {
    const dt = String(z.day_key || '').slice(5);
    items.push(`见闻(${z.zone}${dt ? '|' + dt : ''}):${String(z.text || '').replace(/\s+/g, ' ').slice(0, 36)}`);
  }

  const prefix = '相关记忆索引（需详情调 memory(action="read_topic")）：';
  const warn = (result.highRisk || result.hasConflict)
    ? '（核对现行有效版本；精确值或冲突请 read_topic 看原文，无证据则说明未知）'
    : '';
  const bodyCap = Math.max(60, cap - prefix.length - warn.length);
  const kept = [];
  let len = 0;
  for (const one of items) {
    const add = (kept.length ? 1 : 0) + one.length;
    if (kept.length > 0 && len + add > bodyCap) break;
    kept.push(one);
    len += add;
  }
  let out = prefix + kept.join('；') + warn;
  if (out.length > cap) out = out.slice(0, cap - 1).trimEnd() + '…';
  return out;
}
