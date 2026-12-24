import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { sendJson, readJsonBody } from '../http-util.js';
import { redactConfig } from '../../core/config.js';
import { ensurePersonaCard, readPersonaCard, savePersonaCard } from '../../core/persona/index.js';
import { readSafetyBoundary, saveSafetyBoundary } from '../../core/security/safety-policy.js';
import { inspectContextBreakdown } from '../../core/brain/context-assembler.js';
import { normalizeReasoningEffort } from '../../core/brain/llm-client.js';

export async function handleBrainRoutes({ req, res, url, app, auth }) {
  const { paths, getConfig, updateConfig, registry, memoryService, socialStore, sessionStore } = app;

  if (url.pathname === '/api/brain/context' && req.method === 'GET') {
    const sessionKey = url.searchParams.get('sessionKey') || 'owner:private';
    const breakdown = inspectContextBreakdown({
      paths,
      cfg: getConfig(),
      registry,
      memoryService,
      socialStore,
      sessionStore,
      sessionKey,
      mind: app.mind || null,
    });
    return sendJson(res, 200, { ok: true, ...breakdown });
  }

  if (url.pathname === '/api/brain/characters' && req.method === 'GET') {
    const cfg = getConfig();
    fs.mkdirSync(paths.charactersDir, { recursive: true });
    const entries = fs.readdirSync(paths.charactersDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => {
        const card = readPersonaCard(paths, d.name);
        const dbPath = path.join(paths.charactersDir, d.name, 'memory', 'memory.db');
        let dbBytes = 0;
        try { dbBytes = fs.statSync(dbPath).size; } catch {}
        return {
          id: card.characterId,
          name: card.name,
          chars: (card.core || '').length,
          dbBytes,
          active: card.characterId === (cfg.characterId || 'deepseek'),
        };
      });
    return sendJson(res, 200, {
      ok: true,
      current: cfg.characterId || 'deepseek',
      characters: entries,
      multiInstanceHint: '切换角色仅切换当前实例的人设与记忆库；多 AI 并行请使用【多角色管理】独立实例以防串台',
    });
  }

  if (url.pathname === '/api/brain/characters/switch' && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    const body = await readJsonBody(req);
    const rawId = String(body.characterId || '').trim();
    const safeId = rawId.replace(/[^a-zA-Z0-9_-]/g, '_');
    if (!safeId) return sendJson(res, 400, { ok: false, message: '角色 ID 不能为空' });
    ensurePersonaCard(paths, safeId);
    if (body.persona && String(body.persona).trim()) {
      savePersonaCard(paths, safeId, String(body.persona));
    }
    const patch = { characterId: safeId };
    if (body.selfName !== undefined && String(body.selfName).trim()) {
      patch.selfName = String(body.selfName).trim();
    }
    const next = updateConfig(patch);
    app.logger.audit('character.switch', { characterId: safeId, selfName: next.selfName });
    return sendJson(res, 200, { ok: true, characterId: next.characterId, selfName: next.selfName });
  }

  if (url.pathname === '/api/brain/persona' && req.method === 'GET') {
    const cfg = getConfig();
    return sendJson(res, 200, { ok: true, ...readPersonaCard(paths, cfg.characterId || 'deepseek') });
  }

  if (url.pathname === '/api/brain/persona' && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    const body = await readJsonBody(req);
    const cfg = getConfig();
    const saved = savePersonaCard(paths, cfg.characterId || 'deepseek', body.content || '');
    if (!saved.ok) return sendJson(res, 400, saved);
    app.logger.audit('persona.save', { chars: saved.chars });
    return sendJson(res, 200, saved);
  }

  if (url.pathname === '/api/brain/safety' && req.method === 'GET') {
    return sendJson(res, 200, { ok: true, content: readSafetyBoundary(paths) });
  }

  if (url.pathname === '/api/brain/safety' && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    const body = await readJsonBody(req);
    const saved = saveSafetyBoundary(paths, body.content || '');
    if (!saved.ok) return sendJson(res, 400, { ok: false, message: (saved.blockers || []).join('；'), blockers: saved.blockers });
    app.logger.audit('safety.save', { chars: saved.content.length });
    return sendJson(res, 200, { ok: true, content: saved.content });
  }

  if (url.pathname === '/api/brain/tools' && req.method === 'GET') {
    return sendJson(res, 200, { ok: true, ...registry.catalog() });
  }

  if (url.pathname === '/api/brain/tools/frequent' && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    const body = await readJsonBody(req);
    if (!Array.isArray(body.frequent)) {
      return sendJson(res, 400, { ok: false, message: 'frequent 必须为工具名数组' });
    }
    const valid = new Set(registry.allToolNames());
    const nextFreq = [];
    for (const pinned of ['tool_help', 'tool_use']) {
      if (valid.has(pinned)) nextFreq.push(pinned);
    }
    for (const raw of body.frequent) {
      const name = String(raw || '').trim();
      if (valid.has(name) && !nextFreq.includes(name)) nextFreq.push(name);
    }
    updateConfig({ tools: { frequent: nextFreq } });
    app.logger.audit('tools.frequent.save', { frequent: nextFreq });
    return sendJson(res, 200, { ok: true, ...registry.catalog() });
  }

  if (url.pathname === '/api/brain/config' && req.method === 'GET') {
    return sendJson(res, 200, { ok: true, config: redactConfig(getConfig()) });
  }

  if (url.pathname === '/api/brain/config' && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    const body = await readJsonBody(req);
    const patch = body.patch && typeof body.patch === 'object' ? body.patch : body;
    if (patch?.model && typeof patch.model === 'object' && Object.prototype.hasOwnProperty.call(patch.model, 'reasoningEffort')) {
      patch.model.reasoningEffort = normalizeReasoningEffort(patch.model.reasoningEffort);
    }
    const next = updateConfig(patch);
    app.logger.audit('config.save', { keys: Object.keys(patch || {}) });
    return sendJson(res, 200, { ok: true, config: redactConfig(next) });
  }

  if (url.pathname === '/api/brain/sessions' && req.method === 'GET') {
    return sendJson(res, 200, { ok: true, sessions: sessionStore.listSessions() });
  }

  if (url.pathname === '/api/brain/session' && req.method === 'GET') {
    const key = String(url.searchParams.get('key') || 'console:chat');
    const sess = sessionStore.load(key);
    const previewMsgs = (sess.messages || []).map((m) => ({
      role: m.role,
      content: typeof m.content === 'string'
        ? (m.content.length > 1500 ? m.content.slice(0, 1500) + '…' : m.content)
        : m.content,
      tool_calls: m.tool_calls ? m.tool_calls.map((t) => t.function?.name || t.id) : undefined,
    }));
    return sendJson(res, 200, { ok: true, session: { ...sess, messages: previewMsgs } });
  }

  if (url.pathname === '/api/brain/traces' && req.method === 'GET') {
    const limit = Math.max(1, Math.min(100, Number(url.searchParams.get('limit')) || 30));
    const traces = app.turnTraceStore ? app.turnTraceStore.list(limit) : [];
    return sendJson(res, 200, { ok: true, traces });
  }

  if (url.pathname === '/api/brain/sessions/reset' && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    const body = await readJsonBody(req);
    const key = String(body.sessionKey || 'console:chat');
    if(app.eventBus?.hasSessionWork(key))return sendJson(res,409,{ok:false,message:'会话正在处理任务，稍后再清空'});
    sessionStore.reset(key);
    return sendJson(res, 200, { ok: true, reset: key });
  }

  if (url.pathname === '/api/brain/tool-exec' && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    const body = await readJsonBody(req);
    const tool = String(body.tool || '').trim();
    const args = body.args && typeof body.args === 'object' ? body.args : {};
    if (!tool) return sendJson(res, 400, { ok: false, message: 'tool 不能为空' });
    const cfg = getConfig();
    const started = Date.now();
    try {
      const result = await registry.execute(tool, args, {
        isOwner: true,
        trusted: true,
        sessionKey: 'console:tool',
        conversationKey: cfg.ownerQQ ? `private:${cfg.ownerQQ}` : '',
        requestMessageId: 'console-tool:' + randomUUID(),
      });
      app.logger.audit('brain.tool_exec', { tool, action: args.action || '', ok: true });
      return sendJson(res, 200, { ok: true, tool, durationMs: Date.now() - started, result });
    } catch (err) {
      app.logger.audit('brain.tool_exec', { tool, action: args.action || '', ok: false, error: err?.message ?? String(err) });
      return sendJson(res, 400, { ok: false, tool, durationMs: Date.now() - started, message: err?.message ?? String(err) });
    }
  }

  if (['/api/brain/chat','/api/brain/chat/stream'].includes(url.pathname) && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    const body=await readJsonBody(req),message=String(body.message||'').trim();
    const sessionKey=String(body.sessionKey||'console:chat');
    if(!message||sessionKey.length>180)return sendJson(res,400,{ok:false,message:'消息或会话标识无效'});
    const cfg=getConfig(), owner=String(cfg.ownerQQ||''), role=String(cfg.characterId||'');
    const conversationKey=sessionKey==='owner:private'&&owner?'private:'+owner:'';
    const messageAt=Date.now(),requestMessageId='console:'+randomUUID();
    const task={sessionKey,conversationKey,category:'other',audience:'owner',isOwner:true,trusted:true,ownerChat:true,eventType:'console:chat',eventSummary:message,queryText:message,requestMessageId,messageAt,
      beforeRun(){
        const live=getConfig();
        if(String(live.characterId||'')!==role || String(live.ownerQQ||'')!==owner)return {ok:false,blocked:true,reason:'角色或主人已变更'};
        if(conversationKey)memoryService?.appendMessage({conversationKey,speakerId:owner,speakerName:cfg.ownerName||'主人',role:'user',text:message,factText:message,messageId:requestMessageId,roleKey:role,at:messageAt});
      },
      afterRun(result){
        const live=getConfig();
        if(conversationKey&&String(live.ownerQQ||'')===owner&&String(live.characterId||'')===role&&result?.ok&&result.replyText)memoryService?.appendSelf({conversationKey,speakerName:cfg.selfName||'Cetus',text:result.replyText});
      }
    };
    if(url.pathname==='/api/brain/chat'){
      const result=await app.eventBus.enqueue(task);
      return sendJson(res,result?.ok?200:400,result);
    }
    res.writeHead(200,{'content-type':'text/event-stream; charset=utf-8','cache-control':'no-cache, no-transform',connection:'keep-alive','x-accel-buffering':'no'});
    const ctrl=new AbortController();
    let closed=false;
    res.on('close',()=>{closed=true;if(!res.writableEnded)ctrl.abort(new Error('client_disconnected'));});
    const sendEvent=(event,data)=>{
      if(!closed&&!res.writableEnded){try{res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);}catch{}}
    };
    try{
      const r=await app.eventBus.enqueue({...task,signal:ctrl.signal,onStreamEvent:ev=>sendEvent(ev.type,ev)});
      sendEvent('done',{ok:Boolean(r?.ok),blocked:Boolean(r?.blocked),replyText:r?.replyText||'',costCny:r?.costCny||0,durationMs:r?.durationMs||0,toolCalls:r?.toolCalls||0,reason:r?.reason||r?.error||''});
    }catch(err){sendEvent('error',{ok:false,message:err?.message??String(err)})}
    finally{if(!closed&&!res.writableEnded)res.end()}
    return true;
  }

  if (url.pathname === '/api/brain/mind' && req.method === 'GET') {
    if (!app.mind) return sendJson(res, 503, { ok: false, message: '心智层未初始化' });
    return sendJson(res, 200, { ok: true, ...app.mind.status() });
  }

  if (url.pathname === '/api/brain/mind/feedback' && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    if (!app.mind) return sendJson(res, 503, { ok: false, message: '心智层未初始化' });
    const body = await readJsonBody(req);
    const kind = ['praise', 'reprimand', 'ignore'].includes(String(body.kind || '')) ? String(body.kind) : 'ignore';
    const result = app.mind.noteFeedback({
      kind,
      text: String(body.text || '').slice(0, 500),
      targetKey: String(body.targetKey || '').slice(0, 80),
      behavior: String(body.behavior || '').slice(0, 80),
      source: String(body.source || 'owner').slice(0, 40),
    });
    app.logger.audit('mind.feedback', { kind, behavior: body.behavior || '', text: String(body.text || '').slice(0, 80) });
    return sendJson(res, 200, { ok: true, result, status: app.mind.status() });
  }

  if (url.pathname === '/api/brain/mind/reflect' && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    if (!app.mind) return sendJson(res, 503, { ok: false, message: '心智层未初始化' });
    try {
      const result = await app.mind.reflectDaily({ ask: app.askDream, force: true, source: 'manual' });
      app.logger.audit('mind.reflect', { day: result?.reflection?.day || '', deltaNote: result?.reflection?.deltaNote || '' });
      return sendJson(res, 200, { ok: true, ...result, status: app.mind.status() });
    } catch (err) {
      return sendJson(res, 400, { ok: false, message: err?.message ?? String(err) });
    }
  }

  if (url.pathname === '/api/brain/mind/rollback' && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    if (!app.mind) return sendJson(res, 503, { ok: false, message: '心智层未初始化' });
    const body = await readJsonBody(req);
    const id = String(body?.id || '').trim();
    if (!id) return sendJson(res, 400, { ok: false, message: 'id 不能为空' });
    try {
      const result = app.mind.rollbackReflection(id);
      app.logger.audit('mind.rollback', { id });
      return sendJson(res, 200, { ok: true, ...result, status: app.mind.status() });
    } catch (err) {
      return sendJson(res, 400, { ok: false, message: err?.message ?? String(err) });
    }
  }

  if (url.pathname === '/api/brain/autonomy' && req.method === 'GET') {
    if (!app.autonomy) return sendJson(res, 503, { ok: false, message: '自主发起引擎未初始化' });
    return sendJson(res, 200, { ok: true, ...app.autonomy.status() });
  }

  if (url.pathname === '/api/brain/autonomy' && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    if (!app.autonomy) return sendJson(res, 503, { ok: false, message: '自主发起引擎未初始化' });
    const body = await readJsonBody(req);
    const allowed = ['enabled', 'mode', 'dryRun', 'maxPerPersonPerDay', 'maxTotalPerDay', 'idleMinutes', 'quietHours', 'tickMinutes', 'minConfidence', 'minGapMinutes', 'maxTargets'];
    const patch = {};
    for (const k of allowed) {
      if (Object.prototype.hasOwnProperty.call(body, k)) patch[k] = body[k];
    }
    if (patch.quietHours !== undefined) {
      if (!Array.isArray(patch.quietHours) || patch.quietHours.length !== 2) {
        return sendJson(res, 400, { ok: false, message: 'quietHours 必须是 [开始, 结束] 两个 HH:MM' });
      }
      patch.quietHours = patch.quietHours.map((v) => String(v || '').trim());
    }
    const next = updateConfig({ autonomy: patch });
    app.logger.audit('autonomy.config', { patch });
    return sendJson(res, 200, { ok: true, autonomy: next.autonomy, status: app.autonomy.status() });
  }

  if (url.pathname === '/api/brain/autonomy/run' && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    if (!app.autonomy) return sendJson(res, 503, { ok: false, message: '自主发起引擎未初始化' });
    const body = await readJsonBody(req);
    if (body?.dryRun === false && getConfig().autonomy?.dryRun !== false) {
      return sendJson(res, 409, { ok: false, message: '当前配置仍是 dry-run；要真实发起请先 POST /api/brain/autonomy {"dryRun": false}' });
    }
    const result = await app.autonomy.runNow({ dryRun: body?.dryRun !== false });
    app.logger.audit('autonomy.run', { dryRun: body?.dryRun !== false, action: result?.action || '', reason: result?.reason || '' });
    return sendJson(res, 200, { ok: true, ...result });
  }

  return false;
}
