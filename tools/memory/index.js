import { ownerIdForKey, formatTopicForModel } from '../../core/memory/memory-db.js';
import { formatCompactSummaryPack } from '../../core/memory/retrieval-v2.js';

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
      const limit = Math.max(1, Math.min(12, Number(args.limit) || 6));
      const audience = (scope === 'owner' || scope === 'all') ? 'owner' : 'group';
      const searchOid = freeSelfScope ? '' : oid;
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
        ownerId: searchOid,
        q,
        scope,
        ownerQQ: String(cfg.ownerQQ || ''),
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
      const facts = isOwnerScope ? base.facts : (base.facts || []).filter((f) => String(f?.privacy || 'normal') === 'normal');
      return {
        topics: compactTopics,
        facts,
        pages: dt.pages,
        scenes,
        zones: dt.zones,
        timeWindow: dt.timeWindow,
        compactSummary: formatCompactSummaryPack(dt, { maxChars: 340 }),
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
            query: String(args.query || args.q || '').trim(),
          });
          if (!topic) {
            items.push({ topicId: tid, found: false });
            continue;
          }
          const topicOwnerId = String(topic.topic?.owner_id ?? topic.owner_id ?? '');
          if (!isOwnerScope && !freeSelfScope && topicOwnerId !== String(sessionOid)) {
            throw new Error('无权在非主人会话读取其他人的记忆话题');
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
        query: String(args.query || args.q || '').trim(),
      });
      if (!topic) return { found: false, topicId };
      const topicOwnerId = String(topic.topic?.owner_id ?? topic.owner_id ?? '');
      if (!isOwnerScope && !freeSelfScope && topicOwnerId !== String(sessionOid)) {
        throw new Error('无权在非主人会话读取其他人的记忆话题');
      }
      return { found: true, text: topic.formatted || formatTopicForModel(topic) };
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
