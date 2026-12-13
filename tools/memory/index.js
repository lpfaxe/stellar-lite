import { ownerIdForKey, formatTopicForModel, tokenizeSearchQuery, expandSearchTokens, extractHitSnippet } from '../../core/memory/memory-db.js';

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
        limit: Number(args.limit) || 20,
      });
      const rawPages = memoryService.listPages({
        regionId,
        subjectId,
        ownerId: subjectId || freeSelfScope ? '' : oid,
        limit: 10,
      });
      const pages = isOwnerScope ? rawPages : rawPages.filter(isAllowedForNonOwner);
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
      const scope = isOwnerScope ? (args.scope || 'owner') : (freeSelfScope ? 'all' : 'current');
      const limit = Number(args.limit) || 6;
      const base = memoryService.search({ ownerId: freeSelfScope ? '' : oid, q, scope, ownerQQ: String(cfg.ownerQQ || ''), limit });
      const { coreTokens, expandedTokens } = expandSearchTokens(tokenizeSearchQuery(q), { limit: 6 });
      const needle = q.toLowerCase();
      const matchText = (hayRaw) => {
        const hay = String(hayRaw || '').toLowerCase();
        if (hay.includes(needle)) return 10;
        if (!coreTokens.length && !expandedTokens.length) return 0;
        let hits = 0;
        for (const t of coreTokens) if (hay.includes(t)) hits += 1.5;
        for (const t of expandedTokens) if (hay.includes(t)) hits += 0.8;
        return hits;
      };
      const compactTopics = Array.isArray(base.topics)
        ? base.topics.map((t) => ({
            ...t,
            body: t.snippet || extractHitSnippet(t.body, [...coreTokens, ...expandedTokens], 55),
          }))
        : [];
      const allPages = memoryService.listPages({ ownerId: scope === 'all' || scope === 'owner' ? '' : oid, limit: 60 });
      const pages = allPages
        .filter((p) => isOwnerScope || isAllowedForNonOwner(p))
        .map((p) => ({ p, score: matchText(`${p.title || ''} ${p.body || ''}`) }))
        .filter((x) => x.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, limit)
        .map(({ p }) => ({ id: p.id, title: p.title, version: p.version, privacy: p.privacy }));
      const scenesRaw = memoryService.listScenes({
        ownerId: scope === 'all' || scope === 'owner' ? '' : oid,
        q: coreTokens.length === 1 ? coreTokens[0] : '',
        limit: 60,
      });
      const scenes = scenesRaw
        .filter((s) => isOwnerScope || isAllowedForNonOwner(s))
        .map((s) => ({ s, score: matchText(`${s.title || ''} ${(s.cues || []).join(' ')} ${s.summary || ''} ${s.pattern || ''}`) }))
        .filter((x) => x.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, limit)
        .map(({ s }) => ({ id: s.id, title: s.title, kind: s.kind, cues: s.cues, summary: s.summary }));
      const facts = isOwnerScope ? base.facts : (base.facts || []).filter((f) => String(f?.privacy || 'normal') === 'normal');
      return { topics: compactTopics, facts, pages, scenes };
    }

    if (act === 'read_topic') {
      const topicId = String(args.topicId || args.id || '').trim();
      if (!topicId) throw new Error('read_topic 需要 topicId');
      const topic = memoryService.readTopic(topicId, {
        full: Boolean(args.full),
        maxChars: Math.min(4000, Number(args.maxChars) || 1800),
        query: String(args.query || args.q || '').trim(),
      });
      if (!topic) return { found: false, topicId };
      const topicOwnerId = String(topic.topic?.owner_id ?? topic.owner_id ?? '');
      if (!isOwnerScope && !freeSelfScope && topicOwnerId !== String(sessionOid)) {
        throw new Error('无权在非主人会话读取其他人的记忆话题');
      }
      return { found: true, text: topic.formatted || formatTopicForModel(topic) };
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
      return { pages: isOwnerScope ? rows : rows.filter(isAllowedForNonOwner) };
    }

    if (act === 'read_page') {
      const pageId = String(args.pageId || args.id || '').trim();
      if (!pageId) throw new Error('read_page 需要 pageId');
      const page = memoryService.readPage(pageId, { maxChars: Number(args.maxChars) || 2400 });
      if (!page) return { found: false, pageId };
      if (!isOwnerScope && !isAllowedForNonOwner(page)) {
        throw new Error('无权在非主人会话读取非公开记忆页');
      }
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
      return { scenes: isOwnerScope ? rows : rows.filter(isAllowedForNonOwner) };
    }

    if (act === 'read_scene') {
      const sceneId = String(args.sceneId || args.id || '').trim();
      if (!sceneId) throw new Error('read_scene 需要 sceneId');
      const scene = memoryService.readScene(sceneId, { maxChars: Number(args.maxChars) || 800, touch: true });
      if (!scene) return { found: false, sceneId };
      if (!isOwnerScope && !isAllowedForNonOwner(scene)) {
        throw new Error('无权在非主人会话读取非公开情景记忆');
      }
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
      const rows = memoryService.listFacts({ ownerId: oid, limit: Number(args.limit) || 30 });
      return {
        ownerId: oid,
        facts: isOwnerScope ? rows : rows.filter((f) => f.privacy === 'normal'),
      };
    }

    if (act === 'fact_save') {
      const privacy = ['normal', 'private', 'secret'].includes(args.privacy) ? args.privacy : 'private';
      if (privacy === 'secret' && !isOwnerScope) throw new Error('只有主人私聊会话可写入 secret 事实');
      return memoryService.saveFact({
        ownerId: oid,
        kind: args.kind || 'note',
        label: args.label || '记录',
        text: String(args.text || '').slice(0, 120),
        privacy,
        weight: Number(args.weight) || 3,
        source: 'tool',
      });
    }

    if (act === 'fact_delete') {
      if (!isOwnerScope) throw new Error('只有主人会话可删除重要事实');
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
        notes: memoryService.listZoneNotes({ zone: args.zone || 'bili', q: args.q || '', limit: Number(args.limit) || 12 }),
      };
    }

    if (act === 'inbox') {
      if (!inboxStore) return { ok: false, error: '收件箱未装配' };
      const day = String(args.date || '').trim() || undefined;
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
