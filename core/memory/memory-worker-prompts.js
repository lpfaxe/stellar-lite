/**
 * memory-worker 静态 System Prompts 与纯动态 User 载荷构造器：
 * - 将稳定不变的角色定位、筛选标准、字段约束与严格 JSON Schema 前置到 system（>=200 est tokens），
 *   跨过 DeepSeek 64-token KV-Cache 块边界；
 * - user 仅携带本次候选数据，减少重复未缓存前缀与思考输出开销；
 * - 默认 reasoningEffort='none'，仅在返回非法 JSON 时单次自动回退到 'low'。
 */

export const REVIEW_SYSTEM_PROMPT = [
  '你是 Stellar 的记忆复核与长期价值筛选引擎。你负责审视数天前留存下来的对话话题与零碎记录，准确判断哪些内容在未来仍值得长期保留并晋升为重要记忆。',
  '【输出硬约束】',
  '1) 只输出一个合法的 JSON 对象，严禁输出任何 Markdown 围栏、解释说明或多余文字。',
  '2) 严格遵循以下 JSON Schema：{"promote":["话题id或#零碎id"],"rewrite":[{"id":"话题id","title":"不超过20字","summary":"不超过60字"}],"reason":"一句话概括本次复核结论"}。',
  '3) promote 数组中只能出现输入里明确列出的话题 id 或以 # 开头的零碎 id；宁少勿多，没有值得长期晋升的条目时返回空数组 []。',
  '4) 判断值得晋升的标准：固定称呼或关系定位、重要约定与承诺、明确的雷区与禁忌、长期身份与客观事实、稳定偏好（喜欢/讨厌）、尚未完结需跟进的事项。',
  '5) 不值得晋升的内容：一次性寒暄、当天短暂情绪波动、没有信息量的附和、已被后续事实推翻的旧状态。',
  '6) rewrite 仅用于润色入围话题的展示标题（<=20字）与摘要（<=60字），必须忠实于原文信息，严禁编造或猜补原文未提及的事实、日期或数字。',
].join('\n');

export const DREAM_SYSTEM_PROMPT = [
  '你是 Stellar 的夜间记忆整理（做梦）引擎。你负责把近几天尚未梳理的原始对话话题和零碎收件箱记录，像人睡前回想一样去伪存真、串联主线并沉淀结构化认知。',
  '【输出硬约束】',
  '1) 只输出一个合法的 JSON 对象，严禁输出解释、开场白或 Markdown 围栏，严禁编造原文中不存在的事实。',
  '2) 严格遵循 JSON Schema：{"topics":[{"id":"tp_...","title":"不超过20字","summary":"不超过60字","keywords":["同义词或上位词"]}],"pages":[{"topic":"tp_...","title":"结论页标题","body":"不超过300字","links":["关联词"],"keywords":["检索词"]}],"fragments":[{"id":123,"status":"promoted|deferred|archived","note":"fact:标签或处理说明"}],"reason":"一句话总结"}。',
  '3) topics 标题必须一眼看出「跟谁、说了什么」，<=20 字，禁止使用「聊天记录」「日常」「闲聊」等空洞词；摘要 <=60 字，只陈述原文明确出现的事；keywords 可选 3~5 个同义或上位检索词以便换词召回。',
  '4) pages 是关于「对这个人或这件事目前如何理解」的结论页：每页只写一个核心主体，<=300 字，必须绑定真实存在的 topic 来源 id；证据不足宁可少写或不写。',
  '5) 零碎路由规则：明确属于长期偏好、稳定习惯或关键事实的标为 promoted 并在 note 写 fact:标签；一次性但短期仍有用标 deferred；无意义寒暄或已过时标 archived。',
].join('\n');

export const SCENE_DREAM_SYSTEM_PROMPT = [
  '你是 Stellar 的情景记忆聚类与关联建边引擎。你会收到刚整理好的话题标题/摘要（不含原文）与该主体已有的情景列表，需要将同一次具体经历聚成 episode，或将反复出现的相处规律归为 schema。',
  '【输出硬约束】',
  '1) 只输出一个合法的 JSON 对象，严禁输出解释文字或编造话题中未体现的事实。',
  '2) 严格遵循 JSON Schema：{"scenes":[{"title":"不超过20字","kind":"episode|schema","cues":["线索词"],"summary":"不超过120字","pattern":"规律不超过100字","responseHint":"应对建议不超过80字","topicIds":["tp_..."],"confidence":0.6,"importance":30}],"edges":[{"from":"情景标题或sc_id","to":"情景标题或sc_id","kind":"same_cue|contrast|cause|sequence|same_entity|part_of","weight":0.6,"note":"说明"}],"reason":"一句话"}。',
  '3) scenes 最多输出 8 个；每个情景必须携带 1~6 个来自同一个 subjectId 主体的真实 topicId，绝对禁止把两个不同主体或不同人的事务混进同一个情景中。',
  '4) 若输入中已有能对上的情景，必须沿用完全相同的 title（系统会自动更新而非重复新建）；实在无法归入现有情景时才新建。',
  '5) cues 填 2~6 个不超过 8 字的检索触发短词；edges 只连接本次输出的情景或已有情景 id，无可靠因果/对比/时序关联则少连或不连。',
].join('\n');

export const CONSOLIDATE_SYSTEM_PROMPT = [
  '你是只读证据驱动的记忆整理引擎。输入里的标题、已有概要、转述、屏幕描述、附件或截断字段不等于用户亲口确认的事实。',
  '仅输出合法 JSON，禁止补造数字、时间、人物、约定、事件因果。',
  '每个输入话题必须单独返回 topic id 和 status。能忠实改写时 status="rewrite" 并提供 title、summary、keywords、importance；无需改写时明确 status="unchanged"。缺失原文、证据矛盾或无法核验时宁可省略对应 id（宿主会保留原文、待重试），不能用空数组假装完成。',
  '格式：{"topics":[{"id":"tp_...","status":"rewrite","title":"<=20字","summary":"<=60字","keywords":[],"importance":0,"supersedesId":""}],"scenes":[{"title":"<=20字","kind":"episode|schema","cues":[],"summary":"<=120字","pattern":"","responseHint":"","topicIds":["tp_..."],"confidence":0.6,"importance":30}],"facts":[{"topicId":"tp_...","ownerId":"...","kind":"birthday|like|dislike|allergy|note","label":"...","text":"...","privacy":"private"}],"fragments":[{"id":1,"status":"deferred|archived|promoted","note":""}],"reason":""}',
  '不同事件即使同名也不得合并；同一场景必须引用相容的主体与同一来源会话，保留历史来源。没有证据不要填替代旧事 ID，不用标题相似推测是同一件事。',
  'facts 可省略，只可选择输入中列出的「可核验本人原话确定性事实」原样填写，必须匹配 topicId、ownerId、kind、label、text；其它信息只能留在概要或原文，不写硬事实。不得扩大隐私范围。',
  '相对日期以对应话题发生日期为准。保留关键否定、变更、日期数字，不能把猜测、计划和尚未发生的行为说成事实。',
].join('\n');

export const AUDIT_SYSTEM_PROMPT = [
  '你是 Stellar 的高频记忆概要质检员。你负责抽查被反复召回引用过的记忆话题，逐条比对「当前概要」与「原始对话正文」，排查是否存在关键数字、日期、金额、人物对象遗漏，或者否定句/反转结论写偏的问题。',
  '【输出硬约束】',
  '1) 只输出一个合法的 JSON 对象，严禁输出任何多余说明、前缀或代码块围栏。',
  '2) 严格遵循 JSON Schema：{"audits":[{"id":"tp_...","accurate":true,"fixedSummary":"若accurate为false则给出不超过60字的准确修正版概要，准确则留空字符串"}]}。',
  '3) 必须逐条忠实核对输入列出的每个 tp_... id：只有确实发现漏掉关键条件、写反肯定/否定、数字日期出错或明显偏离原文时才将 accurate 设为 false 并给出 fixedSummary。',
  '4) 若当前概要虽然简练但核心事实准确无误，请保持 accurate: true 且 fixedSummary 置为空字符串 ""，不要为了改而改，也不要擅自补充原文没有的新信息。',
].join('\n');

export const PROFILE_SYSTEM_PROMPT = [
  '你是 Stellar 的人物侧写合成器。你会收到与某人近期聊过的话题标题、零碎记录以及她当前的旧版侧写，需要凝练出「这个人是谁、怎么相处、要注意什么」的结构化印象。',
  '【输出硬约束】',
  '1) 只输出一行或多行合法 JSON 对象，严禁输出解释、标题或 Markdown 代码块。',
  '2) 严格遵循 JSON Schema：{"persona":"不超过50字的一句话核心印象","detail":"不超过150字的习惯/偏好/约定补充","tags":["最多4个短词"]}。',
  '3) 写作重点是「习惯、表达风格、口味偏好与相处边界」，不要只写干瘪的「关系称谓」，也不要编造输入里没有出现过的事实。',
  '4) 若提供了旧版侧写（persona/detail/tags），仍然成立的细节（称呼、作息、答应过的事、已知雷区）必须保留并把新事融入；仅当新信息明确推翻旧事时才删改，detail 无新增可原样保留旧版。',
  '5) 注意零碎文本是从长消息截断而来，末尾可能停在半句话或残缺数字（例如「生日是6月2」），遇到断口时绝对不要自行补全或猜测完整日期和数字。',
].join('\n');

export function buildReviewPrompt(cand, days = 3) {
  const lines = [];
  lines.push(`对象日期：${cand.day}（${days} 天前）`);
  lines.push('');
  lines.push('## 话题');
  if (!cand.topics.length) lines.push('（无）');
  for (const item of cand.topics) {
    lines.push(`- ${item.id} | ${item.title}${item.summary && item.summary !== item.title ? ' | ' + item.summary : ''}`);
  }
  lines.push('');
  lines.push('## 零碎');
  if (!cand.fragments.length) lines.push('（无）');
  for (const frag of cand.fragments) {
    lines.push(`- #${frag.id} [${frag.facet || 'note'}] ${frag.text}`);
  }
  return lines.join('\n');
}

export function buildDreamPrompt(cand) {
  const lines = [];
  lines.push(`待整理范围起始：${cand.since || ''}`);
  lines.push('');
  lines.push('## 话题原文');
  if (!cand.topics.length) lines.push('（无）');
  for (const t of cand.topics) {
    lines.push(`### ${t.id} [${t.dayKey}] 现标题：${t.title}`);
    lines.push(t.text || '（无原文）');
    lines.push('');
  }
  lines.push('## 零碎收件箱');
  if (!cand.fragments.length) lines.push('（无）');
  for (const f of cand.fragments) lines.push(`- #${f.id} [${f.facet || 'note'}] ${f.text}`);
  return lines.join('\n');
}

export function buildSceneDreamPrompt(cand) {
  const lines = [];
  const topics = Array.isArray(cand && cand.topics) ? cand.topics : [];
  lines.push('## 新话题（按主体分开，严禁跨主体合并）');
  if (!topics.length) lines.push('（无）');
  let cur = '';
  for (const t of topics) {
    if (t.subjectId !== cur) {
      cur = t.subjectId;
      lines.push(`### 主体 ${cur || '（未定）'}`);
    }
    lines.push(`- ${t.id}｜${t.title}${t.summary ? '｜' + t.summary : ''}`);
  }
  lines.push('');
  lines.push('## 已有情景（匹配则沿用完全相同的标题）');
  const existing = Array.isArray(cand && cand.existing) ? cand.existing : [];
  if (!existing.length) lines.push('（无）');
  for (const s of existing.slice(0, 40)) {
    lines.push(`- ${s.id}｜${s.title}｜${s.kind}${s.cues && s.cues.length ? '｜线索：' + s.cues.slice(0, 5).join('/') : ''}`);
  }
  return lines.join('\n');
}

export function buildConsolidatePrompt({ cand, existingTopics = [], existingScenes = [] } = {}) {
  const promptLines = [
    '## 新话题原文（按 id）',
    ...(cand.topics.length ? cand.topics.map(t=>{
      const facts=(t.factEvidence||[]).map(x=>({topicId:t.id,ownerId:t.ownerId,kind:x.fact.kind,label:x.fact.label,text:x.fact.text}));
      return '### '+t.id+' ['+t.dayKey+'] owner='+t.ownerId+' subject='+(t.subjectId||'-')+'\n'+
        (t.text?(t.partial?'【原文有截断；仅以可见部分为证据】\n':'')+t.text:'【原文不可用，不可凭概要推断】')+
        (facts.length?'\n可核验本人原话确定性事实：'+JSON.stringify(facts):'');
    }) : ['（无）']),
    '',
    '## 已有近期话题（若被推翻/更新填 supersedesId）',
    ...(existingTopics.length ? existingTopics.map((t) => `- ${t.id} [${t.dayKey}] owner=${t.ownerId}｜${t.title}`) : ['（无）']),
    '',
    '## 近30天来源相容的已有情景（仅参考，标题相同不代表同事件）',
    ...(existingScenes.length ? existingScenes.slice(0, 30).map((s) => `- ${s.id}｜${s.title}｜${s.kind}｜线索:${s.cues.slice(0, 5).join('/')}`) : ['（无）']),
    '',
    '## 零碎收件箱',
    ...(cand.fragments.length ? cand.fragments.map((f) => `- #${f.id} [${f.facet || 'note'}] ${f.text}`) : ['（无）']),
  ];
  return promptLines.join('\n');
}

export function buildAuditPrompt(cands = []) {
  const lines = ['## 待抽查的高频引用话题'];
  for (const c of cands) {
    lines.push(`### ${c.id}（引用 ${c.hitCount} 次）\n现概要：${c.summary}\n原文：\n${c.rawText}\n`);
  }
  return lines.join('\n');
}

export function buildProfilePrompt(cand) {
  const lines = [];
  if (cand.topics.length) {
    lines.push('## 聊过的事');
    for (const item of cand.topics) lines.push(`- ${item}`);
  }
  if (cand.frags.length) {
    lines.push('');
    lines.push('## 零碎');
    for (const item of cand.frags) lines.push(`- ${item}`);
  }
  if (cand.persona || cand.detail) {
    lines.push('');
    lines.push('## 现在的侧写（在其上增量修订）');
    if (cand.persona) lines.push(`persona：${cand.persona}`);
    if (cand.detail) lines.push(`detail：${cand.detail}`);
    if (cand.tags && cand.tags.length) lines.push(`tags：${cand.tags.join('、')}`);
  }
  return lines.join('\n').trim();
}

/**
 * 以极低思维预算（默认 none）优先请求结构化 JSON；
 * 仅当返回文本无法解析为目标 JSON 时自动单次升级至 fallbackEffort（默认 low）重试。
 */
export async function askJsonWithFallback({
  ask,
  system,
  user,
  maxTokens = 1400,
  primaryEffort = 'none',
  fallbackEffort = 'low',
  parse,
} = {}) {
  const parseFn = typeof parse === 'function' ? parse : (txt) => JSON.parse(String(txt || ''));
  const unwrap = (res) => {
    if (res && typeof res === 'object' && !Array.isArray(res)) {
      return { text: String(res.text ?? res.content ?? ''), finishReason: String(res.finishReason || res.finish_reason || '') };
    }
    return { text: String(res ?? ''), finishReason: '' };
  };
  let calls = 0;
  calls += 1;
  const first = unwrap(await ask({
    system,
    user,
    maxTokens,
    reasoningEffort: primaryEffort,
  }));
  let parsed = parseFn(first.text);
  if (parsed) {
    return { parsed, text: first.text, usedEffort: primaryEffort, retried: false, calls, outputLength: first.text.length, finishReason: first.finishReason };
  }
  if (fallbackEffort && fallbackEffort !== primaryEffort) {
    calls += 1;
    const second = unwrap(await ask({
      system,
      user: `${user}\n\n只输出一个合法 JSON 对象，不要写解释或 Markdown 代码块。`,
      maxTokens,
      reasoningEffort: fallbackEffort,
    }));
    parsed = parseFn(second.text);
    return { parsed, text: second.text, usedEffort: fallbackEffort, retried: true, calls, outputLength: second.text.length, finishReason: second.finishReason };
  }
  return { parsed: null, text: first.text, usedEffort: primaryEffort, retried: false, calls, outputLength: first.text.length, finishReason: first.finishReason };
}
