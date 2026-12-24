import { MindStore, decaySchema, normalizeReflection } from './store.js';
import { appraiseText, applyAppraisal, feedbackAppraisal, decayAffect, affectPromptLine, affectLabel } from './affect.js';
import { normalizeSelf, selfPromptLine, updateSelfFromFeedback } from './self-model.js';
import { reinforceHabit, punishHabit, decayHabit, habitProbability, habitPromptLine } from './habit.js';

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, Number(value) || 0));
}

export function parseReflectionJson(rawText = '') {
  const s = String(rawText || '').trim();
  if (!s) return null;
  let candidate = s;
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(s);
  if (fence) candidate = fence[1].trim();
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  let parsed;
  try {
    parsed = JSON.parse(candidate.slice(start, end + 1));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const norm = normalizeReflection(parsed);
  const hasAny = Boolean(
    norm.moodTone
    || norm.styleDrift
    || norm.recentFocus.length
    || norm.openThreads.length
    || norm.wishes.length
    || norm.deltaNote
    || (Array.isArray(parsed.projectIdeas) && parsed.projectIdeas.length > 0),
  );
  if (!hasAny) return null;
  return {
    moodTone: norm.moodTone,
    styleDrift: norm.styleDrift,
    recentFocus: norm.recentFocus,
    openThreads: norm.openThreads,
    wishes: norm.wishes,
    deltaNote: norm.deltaNote,
    projectIdeas: Array.isArray(parsed.projectIdeas) ? parsed.projectIdeas.filter((x) => x && typeof x === 'object' && !Array.isArray(x)).slice(0, 12).map((x) => ({ ...x })) : [],
  };
}

function hasReflectionContent(r) {
  return Boolean(r && (r.moodTone || r.styleDrift || r.recentFocus?.length || r.openThreads?.length || r.wishes?.length));
}

export class MindEngine {
  constructor({ paths, getConfig, logger = null, memoryService = null, notesStore = null, askDream = null, store = null, now = () => Date.now() } = {}) {
    this.paths = paths || {};
    this.getConfig = typeof getConfig === 'function' ? getConfig : () => ({});
    this.logger = logger;
    this.memoryService = memoryService;
    this.notesStore = notesStore;
    this.askDream = typeof askDream === 'function' ? askDream : null;
    this.life = null;
    this.store = store || new MindStore({
      stateDir: this.paths.stateDir || 'data/state',
      getSelfName: () => this._selfName(),
    });
    this.now = typeof now === 'function' ? now : () => Date.now();
    this.timer = null;
    this.lastTickAt = 0;
  }

  _selfName() {
    const name = String(this.getConfig()?.selfName || '').trim();
    return name || 'AI';
  }

  enabled() {
    return this.getConfig()?.mind?.enabled !== false;
  }

  start() {
    if (this.timer) return;
    const minutes = Math.max(1, Number(this.getConfig()?.mind?.tickMinutes) || 5);
    this.timer = setInterval(() => {
      try { this.tick(); } catch (err) { this.logger?.warn?.('mind', 'tick.failed', { error: err?.message ?? String(err) }); }
    }, minutes * 60_000);
    if (typeof this.timer.unref === 'function') this.timer.unref();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  tick({ force = false } = {}) {
    if (!this.enabled() && !force) return { ok: false, reason: 'disabled' };
    const now = this.now();
    this.store.update((state) => {
      state.affect = decayAffect(state.affect, now);
      for (const [key, h] of Object.entries(state.habits)) state.habits[key] = decayHabit(h, now);
      state.schemas = state.schemas.map((x) => decaySchema(x, now));
      state.intentions = state.intentions.filter((it) => it.status === 'open' && (!it.expiresAt || it.expiresAt > now)).slice(-100);
      state.self = normalizeSelf(state.self, { selfName: this._selfName() });
      return state;
    });
    this.lastTickAt = now;
    try { this.ruminate(); } catch (err) { this.logger?.warn?.('mind', 'ruminate.failed', { error: err?.message ?? String(err) }); }
    return { ok: true, at: now };
  }

  ruminate({ force = false, maxTopics = 6 } = {}) {
    if (!this.enabled()) return '';
    const now = this.now();
    const state = this.store.snapshot();
    if (!force && now - (state.lastRuminationAt || 0) < 30 * 60_000) return state.lastRumination || '';
    const topics = this.memoryService?.listTopics ? this.memoryService.listTopics({ days: 7, limit: maxTopics }) : [];
    const titles = [];
    for (const t of Array.isArray(topics) ? topics : []) {
      const title = String(t?.title || t?.summary || '').trim();
      if (title && !titles.includes(title)) titles.push(title);
    }
    const text = titles.length ? ('最近反复出现：' + titles.slice(0, maxTopics).join('、')) : '最近没有明显反复出现的事';
    for (const title of titles.slice(0, maxTopics)) this.store.upsertSchema(title, { delta: 0.02, valence: 0, evidence: 1, now });
    this.store.update((next) => { next.lastRumination = text; next.lastRuminationAt = now; return next; });
    return text;
  }

  appraise(text = '', { source = 'unknown', targetKey = '' } = {}) {
    if (!this.enabled()) return null;
    const now = this.now();
    const appraisal = appraiseText(text, { source, targetKey, now });
    this.store.update((state) => {
      state.affect = applyAppraisal(state.affect, appraisal);
      state.appraisals.push({ ...appraisal, text: String(text || '').slice(0, 300) });
      state.appraisals = state.appraisals.slice(-100);
      return state;
    });
    return appraisal;
  }

  observeIncoming({ text = '', source = 'unknown', targetKey = '' } = {}) {
    if (!this.enabled()) return null;
    const appraisal = this.appraise(text, { source, targetKey });
    if (source === 'owner' && /^(别|不要|不喜欢|讨厌|闭嘴|别再|不许)/.test(String(text || '').trim())) {
      this.noteFeedback({ kind: 'reprimand', text, targetKey, behavior: '', source });
    }
    return appraisal;
  }

  noteFeedback({ kind = 'ignore', text = '', targetKey = '', behavior = '', source = 'owner' } = {}) {
    if (!this.enabled()) return null;
    const now = this.now();
    const appraisal = feedbackAppraisal(kind, text, { source, now });
    this.store.update((state) => {
      state.affect = applyAppraisal(state.affect, appraisal);
      state.self = updateSelfFromFeedback(state.self, { kind, text, now });
      state.appraisals.push({ ...appraisal, text: String(text || '').slice(0, 300) });
      state.appraisals = state.appraisals.slice(-100);
      if (behavior) {
        const key = String(behavior);
        const prev = state.habits[key] || {};
        state.habits[key] = kind === 'reprimand'
          ? punishHabit(prev, { now })
          : (kind === 'praise' ? reinforceHabit(prev, { context: text, now }) : prev);
      }
      return state;
    });
    if (behavior) {
      this.store.upsertSchema(behavior, {
        delta: kind === 'reprimand' ? -0.15 : (kind === 'praise' ? 0.08 : -0.02),
        valence: kind === 'reprimand' ? -0.7 : (kind === 'praise' ? 0.7 : 0),
        evidence: 1,
        now,
      });
    }
    return appraisal;
  }

  observeBehavior({ behavior = '', context = '', reward = 0 } = {}) {
    if (!this.enabled()) return null;
    const now = this.now();
    const key = String(behavior || '').trim().slice(0, 80);
    if (!key) return null;
    const state = this.store.snapshot();
    const prev = state.habits[key] || {};
    const next = reward >= 0
      ? reinforceHabit(prev, { context, now })
      : punishHabit(prev, { now });
    this.store.upsertHabit(key, next);
    this.store.upsertSchema(key, {
      delta: reward >= 0 ? 0.06 : -0.1,
      valence: reward >= 0 ? 0.4 : -0.6,
      evidence: 1,
      now,
    });
    return next;
  }

  noteAction({ targetKey = '', thought = '', intent = '', seed = '' } = {}) {
    if (!this.enabled()) return null;
    if (!thought && !seed) return null;
    this.store.addIntention({
      goal: String(seed || thought).slice(0, 300),
      need: String(intent || '').slice(0, 40),
      targetKey,
      status: 'acted',
      priority: 0.5,
      evidence: [],
      createdAt: this.now(),
    });
    return { ok: true };
  }

  setLife(life) { if (life && typeof life.ingestProjectIdeas === 'function') this.life = life; return this; }
  setSocialNeedProvider(fn) { this.socialNeedProvider = typeof fn === 'function' ? fn : null; return this; }
  noteFreeTurn({ toolCalls = 0, successTools = [], replyText = '' } = {}) {
    if (!this.enabled()) return null;
    const tools = Array.isArray(successTools) ? successTools.map((x) => String(x || '').trim()).filter(Boolean) : [];
    if (!tools.length && !Number(toolCalls)) return null;
    if (!tools.length) return null;
    const snippet = String(replyText || '').replace(/\s+/g, ' ').trim().slice(0, 120);
    const summary = '自由活动用了：' + tools.slice(0, 6).join('、') + (snippet ? ('｜' + snippet) : '');
    return this.noteAction({
      targetKey: 'autonomy:free',
      intent: 'free_turn',
      thought: summary,
      seed: summary,
    });
  }

  observeTopic({ label = '', valence = 0, delta = 0.08 } = {}) {
    if (!this.enabled()) return null;
    return this.store.upsertSchema(label, { delta, valence, evidence: 1, now: this.now() });
  }

  async reflectDaily({ ask = null, force = false, source = 'manual', now = null } = {}) {
    const at = Number(now) || this.now();
    const d = new Date(at);
    const p = (n) => String(n).padStart(2, '0');
    const day = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
    if (!this.enabled() && !force) return { ok: false, skipped: 'disabled' };
    const state = this.store.snapshot();
    if (!force && state.reflection?.day === day) {
      return { ok: true, skipped: 'already_reflected_today', reflection: state.reflection };
    }
    const askFn = typeof ask === 'function' ? ask : this.askDream;
    if (typeof askFn !== 'function') {
      throw new Error('缺少模型反思回调（askDream 未配置）');
    }

    let topics = [];
    try {
      topics = this.memoryService?.listTopics ? this.memoryService.listTopics({ days: 7, limit: 8 }) : [];
    } catch {}
    let biliZones = [];
    let qzoneZones = [];
    try {
      if (this.memoryService?.listZoneNotes) {
        biliZones = this.memoryService.listZoneNotes({ zone: 'bili', limit: 4 }) || [];
        qzoneZones = this.memoryService.listZoneNotes({ zone: 'qzone', limit: 4 }) || [];
      }
    } catch {}
    const noteSnippets = [];
    try {
      const listed = this.notesStore?.list ? this.notesStore.list({ limit: 6 }) : null;
      const entries = Array.isArray(listed?.notes) ? listed.notes : [];
      for (const n of entries.slice(0, 3)) {
        const readRes = this.notesStore?.read ? this.notesStore.read({ id: n.id, maxChars: 160 }) : null;
        const snippet = String(readRes?.body || '').replace(/\s+/g, ' ').trim().slice(0, 160);
        noteSnippets.push(`- ${n.title}${snippet ? '：' + snippet : ''}`);
      }
      for (const n of entries.slice(3, 6)) {
        noteSnippets.push(`- ${n.title}`);
      }
    } catch {}

    const prev = state.reflection;
    const prevBlock = hasReflectionContent(prev)
      ? [
          `上次沉淀（${prev.day || '早期'}）：`,
          prev.moodTone ? `心境：${prev.moodTone}` : '',
          prev.styleDrift ? `口吻微调：${prev.styleDrift}` : '',
          prev.recentFocus?.length ? `关注：${prev.recentFocus.join('、')}` : '',
          prev.openThreads?.length ? `未完念头：${prev.openThreads.join('；')}` : '',
          prev.wishes?.length ? `小心愿：${prev.wishes.join('；')}` : '',
        ].filter(Boolean).join('\n')
      : '（尚无上次沉淀）';

    const topicLines = (Array.isArray(topics) ? topics : [])
      .map((t) => String(t?.title || t?.summary || '').replace(/\s+/g, ' ').trim())
      .filter(Boolean)
      .slice(0, 8);
    const zoneLines = [...biliZones, ...qzoneZones]
      .map((z) => String(z?.text || '').replace(/\s+/g, ' ').trim().slice(0, 140))
      .filter(Boolean)
      .slice(0, 6);
    const commitments = Array.isArray(state.self?.commitments) ? state.self.commitments.slice(-5) : [];

    const selfName = this._selfName();
    const system = [
      `你是 ${selfName} 的每日自我沉淀整理器。请以第一人称站在自己的角度，结合最近记忆、见闻与私人笔记，做一次极轻、克制的日常状态整理。`,
      '硬原则：',
      '1. 保持角色卡定义的核心底色与说话气质绝不跑偏，只做极轻微的口吻与关注微调；',
      '2. 自动忽略“再发试试/报错/测试卡片/接口调试”等技术排障噪音；',
      '3. wishes（萌生的小心愿/想装的功能）仅在最近笔记或 B站/空间见闻里真的出现“要是我也能这样就好了”的玩法时才写 1 条短句；没有就返回 []，绝不硬凑；',
      '4. 必须只输出合法 JSON，不要 markdown 以外的多余解释：',
      '{"moodTone":"一句话心境(<=30字)","styleDrift":"最近和人说话/相处的轻微感觉(<=70字)","recentFocus":["近期在琢磨的事(至多4条)"],"openThreads":["下次空闲还想接着看的小念头(至多3条)"],"wishes":["真想让主人帮忙加的小功能/想法(至多3条，没有就[])"],"deltaNote":"相对上次的一句话变化摘要","projectIdeas":[{"title":"自己的小项目标题(<=40字)","origin":"public_explore或personal_create","source":"bili、public_feed或self","sourceRef":"公开条目名或自己的念头标识","question":"想弄明白的问题","nextStep":"一个可动手的小步骤"}]}',
      '5. projectIdeas 只写你愿意自己持续推进的 0–3 个小方向，绝不硬凑；只能来自自己看到的公开见闻（origin=public_explore, source=bili/public_feed 且须给 sourceRef）或自己的创作念头（origin=personal_create, source=self）。严禁写入主人私事、私人对话/笔记内容、承诺、群聊、提醒、私有委托、凭据或任何人的隐私；来源不明确就不要写。它们只是本地私有候选，宿主会再过滤，不会自动公开、发送或替你行动。',
    ].join('\n');

    const user = [
      `今天日期：${day}`,
      prevBlock,
      topicLines.length ? `近7天对话记忆主题：\n- ${topicLines.join('\n- ')}` : '近7天对话记忆主题：（无）',
      zoneLines.length ? `近期 B站/空间见闻：\n- ${zoneLines.join('\n- ')}` : '',
      noteSnippets.length ? `最近私人笔记：\n${noteSnippets.join('\n')}` : '',
      commitments.length ? `记住的分寸/主人偏好：\n- ${commitments.join('\n- ')}` : '',
    ].filter(Boolean).join('\n\n');

    const raw = await askFn({ system, user, maxTokens: 700, reasoningEffort: 'low' });
    const rawText = typeof raw === 'string' ? raw : String(raw?.message?.content ?? raw?.content ?? '');
    const parsed = parseReflectionJson(rawText);
    if (!parsed) {
      throw new Error('每日沉淀解析失败：模型未返回合法 JSON');
    }
    const saved = this.store.saveReflection({ ...parsed, day, at, source }, { now: at });
    this.logger?.info?.('mind', 'reflect.saved', { day, source, deltaNote: saved.deltaNote });
    let projectCandidates = null;
    if (Array.isArray(parsed.projectIdeas) && parsed.projectIdeas.length && this.life && typeof this.life.ingestProjectIdeas === 'function') {
      try { projectCandidates = this.life.ingestProjectIdeas(parsed.projectIdeas, { roleId: String(this.getConfig()?.characterId || ''), at, publicContext: { bili: biliZones.length > 0 } }); if (projectCandidates?.created?.length) this.logger?.info?.('mind', 'reflect.projects', { created: projectCandidates.created.length, revived: projectCandidates.revived?.length || 0, rejected: projectCandidates.rejected?.length || 0 }); }
      catch (err) { this.logger?.warn?.('mind', 'reflect.projects_failed', { error: err?.message || String(err) }); projectCandidates = { ok: false, reason: 'ingest_failed', accepted: 0, created: [], revived: [], rejected: [] }; }
    }
    return { ok: true, reflection: saved, ...(projectCandidates ? { projectCandidates } : {}) };
  }

  rollbackReflection(id) {
    return this.store.rollbackReflection(id, { now: this.now() });
  }

  snapshotForPrompt({ maxChars = 600, includePrivate = true } = {}) {
    if (!this.enabled()) return '';
    const state = this.store.snapshot();
    const lines = [];
    const r = state.reflection;
    if (hasReflectionContent(r)) {
      lines.push('心境：' + (r.moodTone || affectLabel(state.affect)));
      if (r.styleDrift) lines.push('近期风格微调：' + r.styleDrift);
      if (includePrivate !== false) {
        if (r.recentFocus?.length) lines.push('最近在琢磨：' + r.recentFocus.join('、'));
        if (r.openThreads?.length) lines.push('还没做完的小念头：' + r.openThreads.join('；'));
        if (r.wishes?.length) lines.push('心里攒的小心愿：' + r.wishes.join('；'));
        if (state.self?.commitments?.length) lines.push('记得的分寸：' + state.self.commitments.slice(-3).join('；'));
      }
      const habits = Object.entries(state.habits).slice(-3);
      if (habits.length) lines.push('习惯：' + habits.map(([k, h]) => k + ' ' + habitPromptLine(h, { mood: state.affect.mood })).join('；'));
      return lines.join('\n').slice(0, Math.max(100, Number(maxChars) || 600));
    }
    lines.push('心情：' + affectPromptLine(state.affect));
    lines.push('自我：' + selfPromptLine(state.self, includePrivate !== false ? state.schemas : [], { selfName: this._selfName() }));
    if (includePrivate !== false) {
      const topSchemas = [...state.schemas].sort((a, b) => b.strength - a.strength).slice(0, 3);
      if (state.lastRumination) lines.push('最近在想：' + state.lastRumination);
      if (topSchemas.length) lines.push('最近在意：' + topSchemas.map((x) => x.label + '(' + x.strength.toFixed(2) + ')').join('、'));
      const open = state.intentions.filter((it) => it.status === 'open').slice(-3);
      if (open.length) lines.push('未完成意图：' + open.map((it) => it.goal).join('；'));
    }
    const habits = Object.entries(state.habits).slice(-3);
    if (habits.length) lines.push('习惯：' + habits.map(([k, h]) => k + ' ' + habitPromptLine(h, { mood: state.affect.mood })).join('；'));
    return lines.join('\n').slice(0, Math.max(100, Number(maxChars) || 600));
  }

  status() {
    const state = this.store.snapshot();
    const schemas = [...state.schemas].sort((a, b) => b.strength - a.strength).slice(0, 8);
    const habits = Object.entries(state.habits).slice(-8).map(([key, h]) => ({
      behavior: key,
      ...h,
      probability: habitProbability(h, { mood: state.affect.mood }),
    }));
    const selfName = this._selfName();
    const out = {
      enabled: this.enabled(),
      affect: state.affect,
      affectLabel: affectPromptLine(state.affect),
      self: {
        ...normalizeSelf(state.self, { selfName }),
        narrative: selfPromptLine(state.self, state.schemas, { selfName }),
      },
      schemas,
      habits,
      intentions: state.intentions.filter((it) => it.status === 'open').slice(-8),
      appraisals: state.appraisals.slice(-5),
      lastRumination: state.lastRumination || '',
      reflection: state.reflection || null,
      reflectionHistory: (state.reflectionHistory || []).slice(-20),
      promptPreviewOwner: this.snapshotForPrompt({ maxChars: 600, includePrivate: true }),
      promptPreviewGroup: this.snapshotForPrompt({ maxChars: 300, includePrivate: false }),
      lastTickAt: this.lastTickAt,
    };
    if (this.getConfig()?.autonomy?.social?.needEnabled === true && typeof this.socialNeedProvider === 'function') {
      try { out.socialNeed = this.socialNeedProvider(this.now()); } catch {}
    }
    return out;
  }
}
