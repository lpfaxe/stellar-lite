import {randomUUID} from 'node:crypto';
import {health,resolveReview} from '../../core/memory/truth.js';
import { sendJson, readJsonBody } from '../http-util.js';

export async function handleMemoryRoutes({ req, res, url, app, auth }) {
  const {memoryService,paths}=app;
  const panelProof=text=>{const cfg=app.getConfig?.()||{};const roleKey=String(cfg.characterId||'');return {panelConfirmed:true,requestId:'panel:'+randomUUID(),speakerId:String(cfg.ownerQQ||''),roleKey,messageAt:Date.now(),eventType:'panel:confirm',conversationKey:'panel:'+roleKey,sessionKey:'panel:'+roleKey,sourceExcerpt:String(text||''),evidenceText:String(text||'')};};
  if(url.pathname==='/api/memory/health'){
    if(req.method==='GET')return sendJson(res,200,health(memoryService.db()));
    if(req.method==='POST'){
      if(!auth.requireLocalOrAllowedWrite(req,res))return true;
      const body=await readJsonBody(req);const result=resolveReview(memoryService.db(),body,panelProof(body.text||body.action));
      return sendJson(res,result.ok?200:409,result);
    }
  }

  if (url.pathname === '/api/memory/overview' && req.method === 'GET') {
    const ownerId = url.searchParams.get('ownerId') || '';
    const ov = memoryService.overview({ ownerId });
    return sendJson(res, 200, { ok: true, ...ov });
  }

  if (url.pathname === '/api/memory/regions' && req.method === 'GET') {
    return sendJson(res, 200, { ok: true, regions: memoryService.regionStats() });
  }

  if (url.pathname === '/api/memory/topics' && req.method === 'GET') {
    const q = url.searchParams.get('q') || '';
    const regionId = url.searchParams.get('regionId') || '';
    const limit = Number(url.searchParams.get('limit')) || 30;
    if (q) {
      const resSearch = memoryService.search({ q, scope: 'owner', limit });
      return sendJson(res, 200, { ok: true, ...resSearch });
    }
    return sendJson(res, 200, { ok: true, topics: memoryService.listTopics({ regionId, days: 30, limit }) });
  }

  if (url.pathname === '/api/memory/topic' && req.method === 'GET') {
    const id = url.searchParams.get('id') || '';
    const ownerId = url.searchParams.get('ownerId') || '';
    const t = memoryService.readTopic(id, { full: true, maxChars: 8000, ownerId });
    if (!t) return sendJson(res, 404, { ok: false, message: '未找到话题' });
    return sendJson(res, 200, { ok: true, topic: t });
  }

  if (url.pathname === '/api/memory/topics/promote' && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    const body = await readJsonBody(req);
    const id = String(body.id || body.topicId || '').trim();
    if (!id) return sendJson(res, 400, { ok: false, message: '缺少话题 id' });
    const r = memoryService.promoteTopic(id, String(body.reason || 'console'));
    return sendJson(res, r?.ok === false ? 400 : 200, r);
  }

  if (url.pathname === '/api/memory/topics/title' && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    const body = await readJsonBody(req);
    const topicId = String(body.id || body.topicId || '').trim();
    if (!topicId) return sendJson(res, 400, { ok: false, message: '缺少话题 id' });
    const r = memoryService.updateTopicTitle({
      topicId,
      title: String(body.title || ''),
      summary: String(body.summary || ''),
      source: 'manual',
      reason: String(body.reason || 'console'),
    });
    return sendJson(res, r?.ok === false ? 400 : 200, r);
  }

  if (url.pathname === '/api/memory/pages' && req.method === 'GET') {
    const regionId = url.searchParams.get('regionId') || '';
    const subjectId = url.searchParams.get('subjectId') || '';
    const limit = Number(url.searchParams.get('limit')) || 30;
    return sendJson(res, 200, { ok: true, pages: memoryService.listPages({ regionId, subjectId, limit }) });
  }

  if (url.pathname === '/api/memory/pages' && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    const body = await readJsonBody(req);
    const ownerId = String(body.ownerId || app.getConfig().ownerQQ || 'self').trim();
    const r = memoryService.savePage({
      ownerId: body.subjectId ? '' : ownerId,
      subjectId: String(body.subjectId || ''),
      title: String(body.title || ''),
      body: String(body.body || ''),
      links: Array.isArray(body.links) ? body.links : [],
      sources: Array.isArray(body.sources) && body.sources.length ? body.sources : ['manual'],
      privacy: String(body.privacy || ''),
      reason: String(body.reason || 'console'),
      updatedBy: 'manual',
    });
    return sendJson(res, r?.ok === false ? 400 : 200, r);
  }

  if (url.pathname === '/api/memory/page' && req.method === 'GET') {
    const id = url.searchParams.get('id') || '';
    const page = memoryService.readPage(id, { maxChars: 8000 });
    if (!page) return sendJson(res, 404, { ok: false, message: '未找到记忆页' });
    return sendJson(res, 200, { ok: true, page });
  }

  if (url.pathname === '/api/memory/scenes' && req.method === 'GET') {
    const regionId = url.searchParams.get('regionId') || '';
    const kind = url.searchParams.get('kind') || '';
    const q = url.searchParams.get('q') || '';
    const limit = Number(url.searchParams.get('limit')) || 40;
    return sendJson(res, 200, {
      ok: true,
      sceneStats: memoryService.sceneStats(),
      scenes: memoryService.listScenes({ regionId, kind, q, limit }),
    });
  }

  if (url.pathname === '/api/memory/scenes' && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    const body = await readJsonBody(req);
    const ownerId = String(body.ownerId || app.getConfig().ownerQQ || 'self').trim();
    const cues = Array.isArray(body.cues)
      ? body.cues
      : String(body.cues || '').split(/[,\s，/]+/).map((s) => s.trim()).filter(Boolean);
    const r = memoryService.saveScene({
      ownerId: body.subjectId ? '' : ownerId,
      subjectId: String(body.subjectId || ''),
      regionId: String(body.regionId || ''),
      title: String(body.title || ''),
      kind: body.kind === 'schema' ? 'schema' : 'episode',
      cues,
      summary: String(body.summary || ''),
      pattern: String(body.pattern || ''),
      responseHint: String(body.responseHint || ''),
      privacy: String(body.privacy || ''),
      status: ['active', 'candidate', 'archived'].includes(body.status) ? body.status : 'active',
      importance: Number(body.importance ?? 20),
      sourceTopicIds: Array.isArray(body.sources) ? body.sources : [],
      updatedBy: 'manual',
    });
    return sendJson(res, r?.ok === false ? 400 : 200, r);
  }

  if (url.pathname === '/api/memory/scenes/forget' && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    const body = await readJsonBody(req);
    const sceneId = String(body.id || body.sceneId || '').trim();
    if (!sceneId) return sendJson(res, 400, { ok: false, message: '缺少情景 id' });
    const r = memoryService.setSceneForgetLevel(sceneId, Number(body.level ?? 0), String(body.reason || 'console'));
    return sendJson(res, r?.ok === false ? 400 : 200, r);
  }

  if (url.pathname === '/api/memory/scene' && req.method === 'GET') {
    const id = url.searchParams.get('id') || '';
    const scene = memoryService.readScene(id, { maxChars: 4000, touch: false });
    if (!scene) return sendJson(res, 404, { ok: false, message: '未找到情景记忆' });
    return sendJson(res, 200, { ok: true, scene });
  }

  if (url.pathname === '/api/memory/fragments' && req.method === 'GET') {
    const status = url.searchParams.get('status') || '';
    const limit = Number(url.searchParams.get('limit')) || 40;
    return sendJson(res, 200, { ok: true, fragments: memoryService.listFragments({ status, limit }) });
  }

  if (url.pathname === '/api/memory/facts' && req.method === 'GET') {
    const ownerId = url.searchParams.get('ownerId') || '';
    return sendJson(res, 200, { ok: true, facts: memoryService.listFacts({ ownerId, limit: 80 }) });
  }

  if (url.pathname === '/api/memory/facts' && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    const body = await readJsonBody(req);
    const saved = memoryService.saveFact({
      ownerId: body.ownerId || 'self',
      kind: body.kind || 'note',
      label: body.label || '记录',
      text: body.text || '',
      privacy: body.privacy || 'private',
      weight: Number(body.weight) || 3,
      source:'manual',...panelProof(body.text),
    });
    return sendJson(res, saved?.ok === false ? 400 : 200, saved);
  }

  if (url.pathname === '/api/memory/facts/delete' && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    const body = await readJsonBody(req);
    return sendJson(res, 200, memoryService.deleteFact(body.id));
  }

  if (url.pathname === '/api/memory/claims/history' && req.method === 'GET') {
    const claimId = Number(url.searchParams.get('id') || url.searchParams.get('claimId') || 0) || 0;
    const ownerId = url.searchParams.get('ownerId') || '';
    const limit = Number(url.searchParams.get('limit')) || 100;
    const r = memoryService.claimHistory({ claimId, ownerId, limit });
    if (r?.code === 'not_found') return sendJson(res, 404, { ok: false, code: 'not_found', message: '未找到事实记录' });
    return sendJson(res, r?.ok === false ? 400 : 200, r);
  }

  if (url.pathname === '/api/memory/profiles' && req.method === 'GET') {
    return sendJson(res, 200, { ok: true, profiles: memoryService.listProfiles() });
  }

  if (url.pathname === '/api/memory/profiles' && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    const body = await readJsonBody(req);
    const ownerId = String(body.ownerId || app.getConfig().ownerQQ || 'self').trim();
    const r = memoryService.saveProfile({
      ownerId,
      persona: String(body.persona || ''),
      detail: String(body.detail || ''),
      tags: Array.isArray(body.tags) ? body.tags : [],
      source: 'manual',
      editedBy: 'console',
    });
    return sendJson(res, r?.ok === false ? 400 : 200, r);
  }

  if (url.pathname === '/api/memory/profiles/run' && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    const r = await memoryService.runMaintenance({ runProfileJob: true, ask: app.askDream });
    return sendJson(res, r?.ok === false ? 409 : 200, r);
  }

  if (url.pathname === '/api/memory/zones' && req.method === 'GET') {
    const zone = url.searchParams.get('zone') || 'bili';
    return sendJson(res, 200, { ok: true, zone, notes: memoryService.listZoneNotes({ zone, limit: 30 }) });
  }

  if (url.pathname === '/api/memory/maintenance' && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    const r = await memoryService.runMaintenance();
    return sendJson(res, r?.ok === false ? 409 : 200, r);
  }

  if (url.pathname === '/api/memory/dream' && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    const r = await memoryService.runMaintenance({ runDreamJob: true, runReviewJob: true, force: true, ask: app.askDream });
    return sendJson(res, r?.ok === false ? 409 : 200, r);
  }

  if (url.pathname === '/api/memory/review' && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    const r = await memoryService.runMaintenance({ runReviewJob: true, force: true, ask: app.askDream });
    return sendJson(res, r?.ok === false ? 409 : 200, r);
  }

  if (url.pathname === '/api/memory/suppress' && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    const body = await readJsonBody(req);
    const id = String(body.id || '').trim();
    if (!id) return sendJson(res, 400, { ok: false, message: '缺少记忆 id' });
    const refType = body.refType === 'scene' || id.startsWith('sc_') ? 'scene' : 'topic';
    const r = memoryService.setSuppressed({ refType, id, suppressed: body.suppressed !== false });
    return sendJson(res, r?.ok === false ? 400 : 200, r);
  }

  if (url.pathname === '/api/notepad/list' && req.method === 'GET') {
    const r = await app.registry.execute('notepad', { action: 'list', limit: 50 }, { isOwner: true, trusted: true });
    return sendJson(res, 200, { ok: true, ...r, root: paths.notepadDir });
  }

  if (url.pathname === '/api/notepad/read' && req.method === 'GET') {
    const id = url.searchParams.get('id') || '';
    const r = await app.registry.execute('notepad', { action: 'read', id }, { isOwner: true, trusted: true });
    return sendJson(res, 200, { ok: true, note: r });
  }

  if (url.pathname === '/api/notepad/save' && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    const body = await readJsonBody(req);
    const act = body.id ? 'update' : 'save';
    const r = await app.registry.execute('notepad', { action: act, id: body.id, title: body.title, text: body.text, tags: body.tags }, { isOwner: true, trusted: true });
    return sendJson(res, 200, { ok: true, note: r });
  }

  if (url.pathname === '/api/notepad/delete' && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    const body = await readJsonBody(req);
    const r = await app.registry.execute('notepad', { action: 'delete', id: body.id }, { isOwner: true, trusted: true });
    return sendJson(res, 200, r);
  }

  return false;
}
