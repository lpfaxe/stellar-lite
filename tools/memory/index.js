import { createHash } from 'node:crypto';
import { ownerIdForKey, formatTopicForModel, suppressInvalidatedRecall } from '../../core/memory/memory-db.js';
import { formatCompactSummaryPack,extractTimeWindow } from '../../core/memory/retrieval-v2.js';
import {explicitArchiveRequest,cutoff,zonedDay,hotScene,sceneVisible} from '../../core/memory/memory-access.js';

function isAllowedForNonOwner(item) {
  return item && String(item.privacy || 'normal') === 'normal';
}

export function createMemoryTool({ memoryService, getConfig, inboxStore = null }) {
  return async function executeMemory(args = {}, ctx = {}) {
    const cfg = getConfig();
    const act = String(args.action || '').trim().toLowerCase();
    const sessionOid = ownerIdForKey(ctx.conversationKey || '') || 'self';
    const isOwnerScope = Boolean(ctx.isOwner);
    // 自主时间（没有对话对象）里，她能读自己所有对话话题；写入、晋升与 facts 的 privacy 过滤一律不变。
    const freeSelfScope = Boolean(ctx.autonomySelf) && !String(ctx.conversationKey || '').trim();
    const oid = isOwnerScope ? String(args.ownerId || sessionOid) : sessionOid;
    const allowArchive=Boolean(ctx.requestMessageId&&ctx.archiveRequest&&explicitArchiveRequest(ctx.archiveRequest)&&!ctx.autonomySelf&&!ctx.inboxTriage&&!ctx.workRunId&&!ctx.executionSource);
    const access={ownerId:freeSelfScope?'self':sessionOid,conversationKey:String(ctx.conversationKey||''),solo:true,allowArchive};
    const hotAccess={...access,allowArchive:false};
    if(act==='archive_search'){
      if(!allowArchive)return {ok:false,code:'explicit_archive_request_required'};
      let from=String(args.from||''),to=String(args.to||'');const timezone=String(args.timezone||Intl.DateTimeFormat().resolvedOptions().timeZone);
      let w;try{w=extractTimeWindow(String(ctx.archiveRequest),Date.now(),timezone);}catch{return {ok:false,code:'invalid_timezone'};}
      if(!w.hasTime&&/\d{4}(?:年|[-/])\s*\d{1,2}(?:月|[-/])\d{1,2}/.test(String(ctx.archiveRequest)))return {ok:false,code:'invalid_date'};
      if(w.hasTime){if(from&&from<w.startDay||to&&to>w.endDay)return {ok:false,code:'date_range_mismatch',from:w.startDay,to:w.endDay};from=from||w.startDay;to=to||w.endDay;}
      if(!from||!to)return {ok:false,code:'date_range_required',message:'请明确起止日期'};
      if(['bili','qzone'].includes(String(args.source||''))){if(!isOwnerScope||ctx.conversationKey!=='private:'+String(cfg.ownerQQ||''))return {ok:false,code:'forbidden'};return memoryService.archiveZone({source:args.source,from,to,timezone,query:String(args.query||''),limit:args.limit,cursor:args.cursor});}
      return memoryService.archiveSearch({...access,from,to,timezone,query:String(args.query||''),limit:args.limit,cursor:args.cursor});
    }
    if(act==='archive_read'){
      if(!allowArchive)return {ok:false,code:'explicit_archive_request_required'};
      return memoryService.archiveReadMessage({...access,recordId:args.recordId,recordKind:args.recordKind,offset:args.offset,maxChars:args.maxChars});
    }
    if(act==='archive_inbox'){
      if(!allowArchive||!isOwnerScope||ctx.conversationKey!==('private:'+String(cfg.ownerQQ||'')))return {ok:false,code:'explicit_archive_request_required'};
      return inboxStore?.readArchiveDay?.({day:String(args.date||args.from||''),ownerAuthorized:true,audience:'owner',conversationKey:ctx.conversationKey,limit:args.limit,offset:args.offset})||{ok:false,code:'inbox_unavailable'};
    }

    if (act === 'regions') {
      return { regions: memoryService.regionStats() };
    }

    if (act === 'catalog') {
      const regionId = String(args.regionId || '').trim();
      const subjectId = String(args.subjectId || '').trim();
      const topics = memoryService.listTopics({
        ownerId: freeSelfScope || (isOwnerScope && args.ownerId === '') ? '' : oid,
        regionId,
        days: Number(args.days) || 14,
        limit:Number(args.limit)||20,access:hotAccess,
      });
      const rawPages = memoryService.listPages({
        regionId,
        subjectId,
        ownerId: subjectId || freeSelfScope ? '' : oid,
        limit: 10,
      });
      const pages=rawPages.filter(p=>memoryService.pageAccess(p,hotAccess));
      return {
        ownerId: oid,
        stats: memoryService.stats(),
        regions: memoryService.regionStats(),
        pages: pages.map((p) => ({ id: p.id, title: p.title, version: p.version, privacy: p.privacy, regionId: p.region_id })),
        topics: topics.map((t) => ({ id: t.id, day: t.day_key, title: t.title, tier: t.tier, regionId: t.region_id, msgCount: t.msg_count })),
      };
    }

    if (act === 'search') {
      const q = String(args.query || args.q || '').trim();
      if (!q) throw new Error('memory search 需要 query');
      const scope=isOwnerScope&&args.scope==='all'?'all':'current';
      const limit = Math.max(1, Math.min(12, Number(args.limit) || 6));
      const audience=isOwnerScope?'owner':'group';
      const searchOid=access.ownerId;
      const dt = memoryService.dualTrackSearch({
        ownerId: searchOid,
        query: q,
        audience,
        sceneLimit: Math.min(4, limit),
        topicLimit: limit,
        minRelevance: 0.18,
        includeSuperseded: Boolean(args.includeSuperseded && isOwnerScope),
      });
      const base = memoryService.search({
        ownerId:searchOid,factOwnerId:isOwnerScope&&args.ownerId?oid:'',
        q,
        scope:isOwnerScope?(scope==='all'?'all':'owner'):'current',
        ownerQQ: String(cfg.ownerQQ || ''),
        crossSubjectFacts: isOwnerScope && args.scope==='all' && !args.ownerId,
        limit,
        includeSuperseded: Boolean(args.includeSuperseded && isOwnerScope),
      });
      const compactTopics = dt.topics.map((t) => ({
        ref_type: 'topic',
        ref_id: t.id,
        owner_id: t.owner_id,
        day_key: t.day_key,
        title: t.title,
        body: t.summary || '',
        sceneTitle: t.sceneTitle || '',
        life_state: t.life_state || 'probation',
        score: Number((t.finalScore || 0).toFixed(3)),
      }));
      const scenes = dt.scenes.map((s) => ({
        id: s.id,
        title: s.title,
        kind: s.kind,
        cues: s.cues,
        summary: s.summary,
        score: Number((s.finalScore || 0).toFixed(3)),
      }));
      const facts = (base.facts||[]).filter(f=>f.privacy==='normal'||(isOwnerScope && String(f.ownerId)===String(cfg.ownerQQ||sessionOid)));
      return {
        topics: compactTopics,
        facts,
        pages: dt.pages,
        scenes,
        zones: dt.zones,
        timeWindow: dt.timeWindow,
        compactSummary:formatCompactSummaryPack(dt,{maxChars:340}),
        ...(base.claimNotice ? { claimNotice: base.claimNotice } : {}),
      };
    }

    if (act === 'read_topic') {
      const batchIds = Array.isArray(args.ids || args.topicIds)
        ? [...new Set((args.ids || args.topicIds).map((x) => String(x || '').trim()).filter(Boolean))].slice(0, 3)
        : [];
      if (batchIds.length) {
        const perCap = Math.max(600, Math.min(1800, Math.floor((Number(args.maxChars) || 2400) / batchIds.length)));
        const items = [];
        for (const tid of batchIds) {
          const topic = memoryService.readTopic(tid, {
            full: Boolean(args.full),
            maxChars: perCap,
            query:String(args.query||args.q||'').trim(),access,afterSeq:args.afterSeq,offsetChars:args.offsetChars,
          });
          if (!topic) {
            items.push({ topicId: tid, found: false });
            continue;
          }
          items.push({ topicId: tid, found: true, text: topic.formatted || formatTopicForModel(topic, { maxChars: perCap }) });
        }
        return {
          found: items.some((x) => x.found),
          count: items.filter((x) => x.found).length,
          items,
          text: items.filter((x) => x.found).map((x) => x.text).join('\n\n---\n\n'),
        };
      }
      const topicId = String(args.topicId || args.id || '').trim();
      if (!topicId) throw new Error('read_topic 需要 topicId');
      const topic = memoryService.readTopic(topicId, {
        full: Boolean(args.full),
        maxChars: Math.min(4000, Number(args.maxChars) || 1800),
        query:String(args.query||args.q||'').trim(),access,afterSeq:args.afterSeq,offsetChars:args.offsetChars,
      });
      if (!topic) return { found: false, topicId };
      return {found:true,text:topic.formatted||formatTopicForModel(topic),continuation:topic.continuation||null};
    }

    if (act === 'suppress') {
      if (!isOwnerScope) throw new Error('只有主人会话可屏蔽记忆条目');
      const targetId = String(args.id || args.topicId || args.sceneId || '').trim();
      if (!targetId) throw new Error('suppress 需要 id / topicId / sceneId');
      const refType = args.sceneId || args.kind === 'scene' || targetId.startsWith('sc_') ? 'scene' : 'topic';
      return memoryService.setSuppressed({ refType, id: targetId, suppressed: args.suppressed !== false });
    }

    if (act === 'supersede') {
      if (!isOwnerScope) throw new Error('只有主人会话可标记旧记忆被覆盖');
      const oldId = String(args.oldId || '').trim();
      const newId = String(args.newId || args.id || '').trim();
      if (!oldId || !newId) throw new Error('supersede 需要 oldId 与 newId');
      const refType = args.kind === 'scene' || oldId.startsWith('sc_') ? 'scene' : 'topic';
      return memoryService.markSuperseded({ refType, oldId, newId });
    }

    if (act === 'promote_topic') {
      if (!isOwnerScope) throw new Error('只有主人会话可晋升重要话题');
      const topicId = String(args.topicId || args.id || '').trim();
      if (!topicId) throw new Error('promote_topic 需要 topicId');
      return memoryService.promoteTopic(topicId, String(args.reason || 'manual'));
    }

    if (act === 'pages') {
      const rows = memoryService.listPages({
        regionId: String(args.regionId || ''),
        subjectId: String(args.subjectId || ''),
        ownerId: isOwnerScope ? String(args.ownerId || '') : oid,
        limit: Number(args.limit) || 20,
      });
      return {pages:rows.filter(p=>memoryService.pageAccess(p,hotAccess))};
    }

    if (act === 'read_page') {
      const pageId = String(args.pageId || args.id || '').trim();
      if (!pageId) throw new Error('read_page 需要 pageId');
      const page = memoryService.readPage(pageId, { maxChars: Number(args.maxChars) || 2400 });
      if(!page||!memoryService.pageAccess(page,access))return {found:false,pageId};
      return { found: true, page, text: page.formatted };
    }

    if (act === 'save_page') {
      if (!isOwnerScope) throw new Error('只有主人会话可写入主体记忆页');
      const title = String(args.title || '').trim();
      const body = String(args.body || args.text || '').trim();
      if (!title || !body) throw new Error('save_page 需要 title 和 body');
      const privacy = ['normal', 'private', 'secret'].includes(args.privacy) ? args.privacy : '';
      return memoryService.savePage({
        ownerId: args.subjectId ? '' : oid,
        subjectId: String(args.subjectId || ''),
        title,
        body,
        links: Array.isArray(args.links) ? args.links : [],
        sources: Array.isArray(args.sources) && args.sources.length ? args.sources : ['manual'],
        privacy,
        reason: String(args.reason || 'manual'),
        updatedBy: 'tool',
      });
    }

    if (act === 'scenes') {
      const rows = memoryService.listScenes({
        regionId: String(args.regionId || ''),
        subjectId: String(args.subjectId || ''),
        ownerId: isOwnerScope ? String(args.ownerId || '') : oid,
        status: String(args.status || ''),
        kind: String(args.kind || ''),
        q: String(args.query || args.q || ''),
        limit: Number(args.limit) || 20,
      });
      return {scenes:rows.filter(row=>hotScene(row)&&sceneVisible(memoryService.db(),row,hotAccess)).map(row=>({id:row.id,title:row.title,kind:row.kind,cues:row.cues,summary:row.summary,privacy:row.privacy}))};
    }

    if (act === 'read_scene') {
      const sceneId = String(args.sceneId || args.id || '').trim();
      if (!sceneId) throw new Error('read_scene 需要 sceneId');
      const scene = memoryService.readScene(sceneId,{maxChars:Number(args.maxChars)||800,touch:true,access});
      if (!scene) return { found: false, sceneId };
      return { found: true, scene, text: scene.formatted };
    }

    if (act === 'save_scene') {
      if (!isOwnerScope) throw new Error('只有主人会话可写入情景记忆');
      const title = String(args.title || '').trim();
      if (!title) throw new Error('save_scene 需要 title');
      return memoryService.saveScene({
        ownerId: args.subjectId ? '' : oid,
        subjectId: String(args.subjectId || ''),
        regionId: String(args.regionId || ''),
        title,
        kind: args.kind === 'schema' ? 'schema' : 'episode',
        cues: Array.isArray(args.cues) ? args.cues : [],
        summary: String(args.summary || args.text || ''),
        pattern: String(args.pattern || ''),
        responseHint: String(args.responseHint || ''),
        privacy: ['normal', 'private', 'secret'].includes(args.privacy) ? args.privacy : '',
        status: ['active', 'candidate', 'archived'].includes(args.status) ? args.status : 'active',
        importance: Number(args.importance ?? 20),
        sourceTopicIds: Array.isArray(args.sources) ? args.sources : [],
        updatedBy: 'manual',
      });
    }

    if (act === 'facts_list') {
      const own = isOwnerScope && oid===String(cfg.ownerQQ||sessionOid);
      const rows = (memoryService.availableFacts||memoryService.listFacts).call(memoryService,{ ownerId: oid, privacy: own?'':'normal', limit: Number(args.limit) || 30 });
      return {
        ownerId: oid,
        facts: rows.filter(f=>f.privacy==='normal'||(isOwnerScope && String(f.ownerId)===String(cfg.ownerQQ||sessionOid))),
      };
    }

    if(act==='fact_save'){
      if(oid!==sessionOid)return {ok:false,code:'subject_mismatch'};
      if(ctx.claimSource?.trusted&&isOwnerScope&&oid===sessionOid){
        return executeMemory({...args,action:'claim_save',relation:args.targetId?'corrected':'new',evidence:ctx.claimSource.text},ctx);
      }
      return memoryService.saveFact({ownerId:oid,kind:args.kind||'note',label:args.label||'记录',text:String(args.text||'').slice(0,120),privacy:'private',source:'unverified_tool'});
    }

    if (act === 'claim_save') {
      const source = ctx.claimSource;
      if (!isOwnerScope || !source || !source.trusted || oid!==sessionOid || (cfg.ownerQQ && String(cfg.ownerQQ)!==oid) || source.conversationKey!==ctx.conversationKey || (source.roleKey && source.roleKey!==String(cfg.characterId||''))) {
        return { ok: false, code: 'untrusted_source', message: '只有主人本人当前私聊里的原话才能新增、更正或取消记忆；回顾摘要、工具结果和后台事件不算证据。' };
      }
      if(ctx.autoCorrection)return ctx.autoCorrection;
      const flat = (s) => String(s || '').normalize('NFKC').replace(/\s+/g, ' ').trim();
      const evidence = flat(args.evidence).slice(0, 280);
      if (evidence.length < 2 || !flat(source.text).includes(evidence)) {
        return { ok: false, code: 'evidence_not_in_message', message: 'evidence 必须逐字摘自主人当前这条消息（不要引用旧摘要、工具结果或自己编的话）。' };
      }
      const privacy = ['normal', 'private', 'secret'].includes(args.privacy) ? args.privacy : 'private';
      if (privacy === 'secret' && !isOwnerScope) return { ok: false, code: 'forbidden' };
      const relation = String(args.relation || (args.targetId != null ? 'corrected' : 'new')).trim().toLowerCase();
      const hostKey = source.messageId ? 'source:'+createHash('sha256').update(JSON.stringify([source.roleKey,source.conversationKey,source.messageId,String(args.kind||'note'),String(args.label||''),Number(args.targetId??args.id??0),relation])).digest('hex') : '';
      if(!['cancel','cancelled'].includes(relation)&&!evidence.includes(flat(args.text)))return {ok:false,code:'unsupported_value',message:'请逐字摘取当前证据中的事实值。'};
      return memoryService.saveClaim({
        ownerId: oid, kind: args.kind || 'note', label: args.label || '', text: String(args.text || '').slice(0, 200),
        relation, targetId: args.targetId ?? args.id ?? 0, privacy, weight: Number(args.weight) || 3,
        evidenceText: evidence, evidenceNote: String(args.note || '').slice(0, 200),
        idempotencyKey: hostKey || String(args.idempotencyKey || '').trim().slice(0, 160) || undefined,
        actor: 'owner', requireEvidence: true, source: 'owner_claim',
        eventType: source.eventType, conversationKey: source.conversationKey, sessionKey: source.sessionKey,
        sourceExcerpt:source.text,requestId:source.messageId,roleKey:source.roleKey,speakerId:source.speakerId,messageAt:source.messageAt,cacheMsgId:source.cacheMsgId,now:Date.now(),
      });
    }

    if (act === 'claim_history') {
      if(!isOwnerScope||(cfg.ownerQQ&&oid!==String(cfg.ownerQQ)))return {ok:false,code:'forbidden'};
      if(!allowArchive)return {ok:false,code:'explicit_archive_request_required',message:'只有主人明确要求核对自己的历史更正链才读取。现行事实请使用 facts_list/search。'};
      return memoryService.claimHistory({ ownerId: oid, claimId: Number(args.id || args.claimId || args.factId) || 0, limit: Number(args.limit) || 100 });
    }

    if (act === 'fact_delete') {
      if(!isOwnerScope||!ctx.requestMessageId||!ctx.claimSource?.trusted||!/(?:删除|删掉|忘掉|彻底清除).*(?:记忆|事实|记录|关于)|(?:记忆|事实|记录).*(?:删除|删掉|忘掉)/.test(String(ctx.claimSource.text||'')))return {ok:false,code:'explicit_delete_required'};
      return memoryService.deleteFact(args.id);
    }

    if (act === 'profiles') {
      if (!isOwnerScope) throw new Error('只有主人会话可读取人物侧写');
      if (args.ownerId) return memoryService.getProfile(args.ownerId) || null;
      return { profiles: memoryService.listProfiles() };
    }

    if (act === 'profile_save') {
      if (!isOwnerScope) throw new Error('只有主人会话可修改人物侧写');
      return memoryService.saveProfile({
        ownerId: oid,
        persona: String(args.persona || args.text || ''),
        detail: String(args.detail || ''),
        tags: Array.isArray(args.tags) ? args.tags : [],
        source: 'manual',
        editedBy: 'owner',
      });
    }

    if (act === 'zone_save') {
      const zone = String(args.zone || 'bili').trim().toLowerCase();
      const text = String(args.text || '').replace(/\s+/g, ' ').trim();
      if (!text) throw new Error('zone_save 需要 text（一句话总结你看到了什么/怎么想的）');
      if (text.length < 6) throw new Error('总结太短了，别只写「看了几个视频」——写清看了什么、你怎么想的');
      const day = String(args.day || '').trim() || undefined;
      const items = Array.isArray(args.items) ? args.items : (args.items ? [args.items] : []);
      const res = memoryService.insertZoneNote({ zone, day, text, items, source: 'tool' });
      if (!res?.ok) throw new Error('写入见闻失败：' + (res?.reason || 'unknown'));
      return { ok: true, id: res.id, zone, duplicated: Boolean(res.duplicated), note: '已记进「' + (zone === 'bili' ? 'B站' : '好友爱看') + '」见闻区。' };
    }

    if (act === 'zone_notes') {
      return {
        zone: args.zone || 'bili',
        notes:memoryService.listZoneNotes({zone:args.zone||'bili',q:args.q||'',limit:Number(args.limit)||12}).filter(z=>z.day_key>=zonedDay(cutoff())),
      };
    }

    if (act === 'inbox') {
      if (!inboxStore) return { ok: false, error: '收件箱未装配' };
      const day = String(args.date || '').trim() || undefined;
      if(day&&day<zonedDay(Date.now()-30*86400000))return {ok:false,code:'use_archive_inbox'};
      const source = String(args.source || '').trim().toLowerCase();
      const status = String(args.status || '').trim().toLowerCase();
      const notifyOwner = String(args.notifyOwner || '').trim().toLowerCase();
      const winMin = Number(args.windowMinutes);
      const sinceMs = Number.isFinite(winMin) && winMin > 0 ? Date.now() - winMin * 60_000 : 0;
      const items = inboxStore.list({
        day,
        source,
        status,
        notifyOwner,
        audience: isOwnerScope ? 'owner' : 'group',
        conversationKey: ctx.conversationKey || '',
        limit: Number(args.limit) || 40,
        sinceMs,
      });
      return {
        day: day || inboxStore.stats().day,
        stats: isOwnerScope ? inboxStore.stats(day) : undefined,
        count: items.length,
        items,
      };
    }

    if (act === 'inbox_ack') {
      if (!inboxStore) return { ok: false, error: '收件箱未装配' };
      if (!isOwnerScope && !ctx.inboxTriage) {
        throw new Error('仅主人会话或收件箱批处理任务允许更新收件箱状态');
      }
      const id = String(args.id || '').trim();
      if (!id) throw new Error('inbox_ack 需要条目 id');
      const patch = {};
      if (args.status !== undefined) patch.status = String(args.status).trim().toLowerCase();
      if (args.notifyOwner !== undefined) patch.notifyOwner = String(args.notifyOwner).trim().toLowerCase();
      if (args.note !== undefined || args.reason !== undefined) {
        patch.handledNote = String(args.note ?? args.reason ?? '');
      }
      if (!Object.keys(patch).length) patch.status = 'done';
      return inboxStore.update(id, patch, { day: String(args.date || '').trim() });
    }

    if (act === 'inbox_stats') {
      if (!inboxStore) return { ok: false, error: '收件箱未装配' };
      if (!isOwnerScope && !ctx.inboxTriage) {
        throw new Error('仅主人会话或收件箱批处理允许查看全端收件箱统计');
      }
      return {
        stats: inboxStore.stats(String(args.date || '').trim() || undefined),
        days: inboxStore.listDays().slice(0, 14),
      };
    }

    throw new Error(`未知 memory 动作：${act}`);
  };
}
