import { ownerIdForKey, formatTopicForModel } from '../../core/memory/memory-db.js';

function isAllowedForNonOwner(item) {
  return item && String(item.privacy || 'normal') === 'normal';
}

export function createMemoryTool({ memoryService, getConfig }) {
  return async function executeMemory(args = {}, ctx = {}) {
    const cfg = getConfig();
    const act = String(args.action || '').trim().toLowerCase();
    const oid = String(args.ownerId || ownerIdForKey(ctx.conversationKey || '') || 'self');
    const isOwnerScope = Boolean(ctx.isOwner);

    if (act === 'regions') {
      return { regions: memoryService.regionStats() };
    }

    if (act === 'catalog') {
      const regionId = String(args.regionId || '').trim();
      const subjectId = String(args.subjectId || '').trim();
      const topics = memoryService.listTopics({
        ownerId: isOwnerScope && args.ownerId === '' ? '' : oid,
        regionId,
        days: Number(args.days) || 14,
        limit: Number(args.limit) || 20,
      });
      const rawPages = memoryService.listPages({
        regionId,
        subjectId,
        ownerId: subjectId ? '' : oid,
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
      const scope = isOwnerScope ? (args.scope || 'owner') : 'current';
      const limit = Number(args.limit) || 6;
      const base = memoryService.search({ ownerId: oid, q, scope, limit });
      const needle = q.toLowerCase();
      const allPages = memoryService.listPages({ ownerId: scope === 'all' || scope === 'owner' ? '' : oid, limit: 30 });
      const pages = allPages
        .filter((p) => isOwnerScope || isAllowedForNonOwner(p))
        .filter((p) => `${p.title || ''} ${p.body || ''}`.toLowerCase().includes(needle))
        .slice(0, limit)
        .map((p) => ({ id: p.id, title: p.title, version: p.version, privacy: p.privacy }));
      const scenes = memoryService.listScenes({
        ownerId: scope === 'all' || scope === 'owner' ? '' : oid,
        q,
        limit,
      })
        .filter((s) => isOwnerScope || isAllowedForNonOwner(s))
        .map((s) => ({ id: s.id, title: s.title, kind: s.kind, cues: s.cues, summary: s.summary }));
      return { ...base, pages, scenes };
    }

    if (act === 'read_topic') {
      const topicId = String(args.topicId || args.id || '').trim();
      if (!topicId) throw new Error('read_topic 需要 topicId');
      const topic = memoryService.readTopic(topicId, { full: Boolean(args.full), maxChars: Number(args.maxChars) || 2000 });
      if (!topic) return { found: false, topicId };
      if (!isOwnerScope && topic.owner_id && cfg.ownerQQ && String(topic.owner_id) === String(cfg.ownerQQ)) {
        throw new Error('无权在非主人会话读取主人私聊记忆话题');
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

    if (act === 'zone_notes') {
      return {
        zone: args.zone || 'bili',
        notes: memoryService.listZoneNotes({ zone: args.zone || 'bili', q: args.q || '', limit: Number(args.limit) || 12 }),
      };
    }

    throw new Error(`未知 memory 动作：${act}`);
  };
}
