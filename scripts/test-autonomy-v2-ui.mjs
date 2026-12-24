import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { NAV_GROUPS, LEGACY_IDS, resolveRoute } from '../console/public/js/navigation.js';
import { DRIVE_KEYS, DRIVE_DEFS, normalizeDrives, renderDrivesSection, normalizeSelectionAudit, pickSelectionRaw, renderSelectionSection, latestActivePreference, buildLifeAction, normalizeTimeline, normalizeEvidence, normalizeWorks, renderProjectDevelopment, LIFE_V2_ACTION_URL } from '../console/public/js/pages/life-v2.js';
import { runtimeView, runtimeHtml } from '../console/public/js/pages/modes.js';
import { homeViewModel, homeViewHtml } from '../console/public/js/pages/home.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const now = Date.UTC(2026, 11, 17, 12, 0, 0);
let passed = 0; const failed = [];
async function test(name, fn) {
  try { await fn(); passed++; console.log('PASS  ' + name); }
  catch (err) { failed.push({ name, err }); console.error('FAIL  ' + name + '\n      ' + String(err && err.message || err)); }
}
const count = (haystack, needle) => haystack.split(needle).length - 1;

await test('E-UI-01 brain 无 exec 表单/监听，仅跳转工具中心', () => {
  const brain = read('console/public/js/pages/brain.js');
  assert.equal(count(brain, 'toolExec'), 0);
  assert.equal(count(brain, 'toolNames'), 0);
  assert.equal(count(brain, "api.post('/api/brain/tool-exec'"), 0);
  assert.doesNotMatch(brain, /\/api\/brain\/tool-exec/);
  assert.equal(count(brain, 'id="openToolsCenter"'), 1);
  assert.match(brain, /pageCtx\.openPage\('tools'\)/);
  assert.match(brain, /renderBrain\(host, pageCtx = \{\}\)/);
  assert.match(brain, /enabledTools/);
  assert.equal(count(brain, 'renderBrain(host, pageCtx);'), 4, '内部刷新必须透传 pageCtx，否则 tools 跳转失效');
  assert.ok(!brain.includes('renderBrain(host, { refreshStatusBar })'));
  const routes = read('console/routes/brain.js');
  assert.ok(routes.includes("'/api/brain/tool-exec'") || routes.includes('"/api/brain/tool-exec"'));
});

await test('E-UI-02 home 根局部化 + AbortController/alive/ticket + cleanup；壳传生命周期', () => {
  const home = read('console/public/js/pages/home.js');
  assert.doesNotMatch(home, /host\.innerHTML/);
  assert.equal(count(home, 'host.replaceChildren(root)'), 1);
  assert.match(home, /const controller = new AbortController\(\);/);
  assert.match(home, /controller\.signal/);
  assert.match(home, /ctx\.isCurrent/);
  assert.match(home, /const cleanup = \(\) => \{[^}]*alive = false;[^}]*controller\.abort\(\)/);
  assert.ok(count(home, 'if (!isCurrent()) return cleanup;') >= 2);
  assert.match(home, /refreshStatusBar\(\{ isCurrent \}\)/);
  assert.doesNotMatch(home, /budgetFigures|\/api\/cost|今日运行与费用|她的项目与兴趣|需要你处理/);
  const app = read('console/public/js/app.js');
  assert.match(app, /let currentAbort = null;/);
  assert.match(app, /pending\.abort\(\)/);
  assert.match(app, /new AbortController\(\)/);
  assert.match(app, /isCurrent: \(\) => ticket\.isCurrent\(\) && !controller\.signal\.aborted/);
  assert.match(app, /signal: controller\.signal/);
});

await test('E-UI-03 home 只显示四区、等待原因与下一机会正确、核验成果去抖且不泄密', () => {
  const status = { instance: { selfName: 'Cetus', accent: '#3694e0' }, qq: { enabled: true, loggedIn: true, wsConnected: true }, activeSessions: 0, runMode: 'idle', privateChat: 'TOPSECRET', autonomy: { state: 'quiet', stateLabel: '安静时段', stateDetail: '23:30–08:30 不派发后台行动。', headline: '正在安静等待', stopped: false, nextEligibleAt: now + 600000, nextActualAt: now + 300000, nextCheckAt: now + 120000, privatePrompt: 'TOPSECRET', journal: { today: { progress: 1 }, recent: [{ outcome: 'progress', title: '完成核对', reason: '已保存新版说明', at: now - 60000 }, { outcome: 'no_action', title: 'TOPSECRET', reason: 'TOPSECRET', at: now - 5000 }] } } };
  const life = { preview: 'TOPSECRET', privateChat: 'TOPSECRET', interests: [{ title: '公开笔记项目', updates: [{ verified: true, text: '新增两节', at: now - 120000 }, { verified: false, text: 'TOPSECRET', at: now }] }] };
  const vm = homeViewModel(status, life, now);
  assert.equal(vm.stateLabel, '安静时段'); assert.equal(vm.whyDetail, '23:30–08:30 不派发后台行动。'); assert.equal(vm.next.at, now + 600000); assert.equal(vm.next.field, 'nextEligibleAt');
  assert.equal(vm.results.length, 2); assert.ok(vm.results.every((r) => !JSON.stringify(r).includes('TOPSECRET')));
  const html = homeViewHtml(vm);
  assert.deepEqual([...html.matchAll(/data-home-section="([^"]+)"/g)].map((m) => m[1]), ['doing', 'why', 'next', 'results']);
  for (const t of ['安静时段', '23:30–08:30 不派发后台行动。', '完成核对', '新增两节']) assert.ok(html.includes(t), '缺少 ' + t);
  assert.ok(!html.includes('TOPSECRET')); assert.doesNotMatch(html, /今日运行与费用|她的项目与兴趣|需要你处理/);
  const waiting = homeViewModel({ autonomy: { state: 'waiting_update', stateLabel: '等待新资料', stateDetail: '安静等新资料', journal: { recent: [] } } }, {}, now);
  assert.equal(waiting.next, null); assert.equal(waiting.nextHeadline, '有新来源时再评估');
  const resting = homeViewModel({ autonomy: { state: 'resting', stateLabel: '主动休息', stateDetail: '低于阈值', headline: '休息' } }, {}, now);
  assert.equal(resting.nextHeadline, '暂无排定时间'); assert.equal(resting.results.length, 0);
});

await test('E-UI-04 六组导航/25旧ID保留；hash深链+popstate+刷新恢复；受限页不自动dev', () => {
  assert.deepEqual(NAV_GROUPS.map((g) => g.id), ['home', 'messages', 'autonomy', 'affairs', 'memory', 'admin']);
  assert.equal(LEGACY_IDS.length, 25); assert.equal(new Set(LEGACY_IDS).size, 25);
  for (const id of LEGACY_IDS) { const r = resolveRoute(id); assert.equal(r.known, true, id); assert.ok(r.page !== 'overview' && r.page !== 'connect', id); }
  const app = read('console/public/js/app.js');
  for (const pattern of [/function routeIdFromLocation\(\)/, /window\.addEventListener\('popstate', openPageFromLocation\)/, /window\.addEventListener\('hashchange', openPageFromLocation\)/, /history\.pushState/, /history\.replaceState/, /openPage\(currentRequestId, \{ replaceHistory: true \}\)/, /if \(route\.restricted\) \{[\s\S]{0,900}setDevMode\(true\)[\s\S]{0,40}return;/, /let devMode = false;/, /function setDevMode\(next\) \{[\s\S]{0,400}localStorage\.setItem\('sl_ui_mode'/]) assert.match(app, pattern);
  assert.doesNotMatch(app, /routeIdFromLocation[\s\S]{0,400}devMode\s*=\s*true/);
});

await test('E-UI-05 life 接入新 renderer/四个操作并保留局部 root 与旧功能', () => {
  const life = read('console/public/js/pages/life.js');
  for (const t of ["from './life-v2.js'", 'renderDrivesSection(', 'pickSelectionRaw(d,summary)', 'renderProjectDevelopment(r)', 'renderSelectionSection(', 'host.replaceChildren(root)', 'const seq=++loadSeq;', 'seq!==loadSeq', 'ctx.isCurrent', 'api.post(url,body)', 'LIFE_V2_ACTION_URL', 'root.replaceChildren()']) assert.ok(life.includes(t), '缺少 ' + t);
  assert.doesNotMatch(life, /host\.innerHTML/);
  assert.match(life, /data-op="whyChosen"|op==='whyChosen'/); assert.match(life, /op==='restorePreference'/); assert.match(life, /op==='pauseSelection'/); assert.match(life, /op==='notRecommend'/); assert.match(life, /lifeWhyPanel/);
  assert.equal(count(life, "api.post('/api/life'"), 0, '写入须经 save(url) 集中');
});

await test('E-UI-06 八维默认占位、基线/半衰期、取整、事件变化、顺序与转义', () => {
  assert.deepEqual(DRIVE_KEYS, ['curiosity', 'exploration', 'knowledge', 'creation', 'expression', 'completion', 'organization', 'social']);
  assert.equal(DRIVE_DEFS.length, 8); assert.equal(DRIVE_DEFS.find((d) => d.key === 'social').baseline, 20); assert.equal(DRIVE_DEFS.find((d) => d.key === 'social').halfLifeHours, 4);
  const empty = normalizeDrives(null); assert.equal(empty.length, 8); assert.ok(empty.every((d) => d.present === false && d.value === null && d.baseline === (d.key === 'social' ? 20 : 50)));
  const eh = renderDrivesSection(undefined, { now });
  assert.equal(count(eh, 'data-drive="'), 8); assert.equal(count(eh, 'data-present="false"'), 8); assert.match(eh, /data-empty="true"/); assert.match(eh, /半衰期 48 小时/); assert.match(eh, /基线 20/);
  const raw = { dimensions: [{ key: 'knowledge', value: 68.4, baseline: 50, updatedAt: now, ruleVersion: '2.1', lastDelta: 18 }, { key: 'social', value: 23 }, { key: 'curiosity', label: '好奇心', value: 61, baseline: 50, halfLifeHours: 12, events: [{ delta: -10, reason: '<img src=x onerror=1>', at: now }] }] };
  const dr = normalizeDrives(raw); assert.equal(dr[2].key, 'knowledge'); assert.equal(dr[2].value, 68.4); assert.equal(dr[2].halfLifeHours, 48); assert.equal(dr[2].ruleVersion, '2.1'); assert.equal(dr[7].key, 'social'); assert.equal(dr[7].baseline, 20); assert.equal(dr[7].halfLifeHours, 4); assert.equal(dr[0].events.length, 1);
  const html = renderDrivesSection(raw, { now }); assert.equal(count(html, 'data-present="true"'), 3); assert.equal(count(html, 'data-present="false"'), 5);
  for (const t of ['>68<small>/100</small>', '规则 v2.1', '更新于', '&lt;img src=x onerror=1&gt;', '最近变化 +18']) assert.ok(html.includes(t), '缺少 ' + t);
  assert.ok(!html.includes('<img src=x')); assert.ok(html.indexOf('data-drive="curiosity"') < html.indexOf('data-drive="exploration"'));
  assert.ok(renderDrivesSection({ curiosity: { value: 55.6 } }, { now }).includes('>56<small>/100</small>'));
});

await test('E-UI-07 候选审计字段/前三截取/转义与按钮；无记录占位且禁操作；source兼容', () => {
  const raw = { at: now, chosenProjectId: 'p-query', actualAction: 'dispatched', mode: 'shadow', restorePreferenceId: 'hist-restore', privateChat: 'TOPSECRET', rawPrompt: 'TOPSECRET', candidates: [
    { projectId: 'p-query', title: '查第二份资料', baseScore: 0.41, driveAdjustment: 0.0432, adjustmentSources: [{ drive: 'knowledge', delta: 0.0432, reason: '求知 68 高于基线 50' }], preferenceAdjustment: 0, deductions: [], finalScore: 0.4532, selected: true, action: 'dispatched', rawPrompt: 'TOPSECRET' },
    { projectId: 'p-sketch', title: '画草稿', baseScore: 0.44, driveAdjustment: 0, preferenceAdjustment: 0, deductions: [{ label: '重复查看扣分', points: 0.02 }], finalScore: 0.42, selected: false, action: 'none', eliminatedReason: 'outranked' },
    { projectId: 'p-index', title: '整理旧笔记', baseScore: 0.39, driveAdjustment: 0.0123, finalScore: 0.4023, selected: false, eliminatedReason: 'below_threshold' },
    { projectId: 'p-fourth', title: '第四名不应展示', baseScore: 0.1, finalScore: 0.1 },
  ] };
  const sel = normalizeSelectionAudit(raw);
  assert.equal(sel.hasAudit, true); assert.equal(sel.chosenProjectId, 'p-query'); assert.equal(sel.candidates.length, 3); assert.equal(sel.candidates[0].selected, true); assert.equal(sel.actualAction, '已派发执行'); assert.equal(sel.candidates[0].sources[0].driveLabel, '求知'); assert.equal(sel.candidates[1].reason, '被更高分候选超过'); assert.equal(sel.candidates[2].reason, '低于阈值');
  const html = renderSelectionSection(sel, { history: [{ id: 'h1', kind: 'label', undoneAt: 0 }] });
  for (const t of ['0.4100', '+0.0432', '0.4532', '求知 68 高于基线 50', '0.4400', '-0.0200', '重复查看扣分', '0.4200', '被更高分候选超过', '已派发执行', '低于阈值', '本轮入选', '为什么选它', '本轮首选「查第二份资料」']) assert.ok(html.includes(t), '缺少 ' + t);
  assert.ok(!html.includes('第四名不应展示')); assert.ok(!html.includes('TOPSECRET')); assert.ok(html.indexOf('查第二份资料') < html.indexOf('画草稿'));
  assert.equal(count(html, 'data-op="'), 4); assert.equal(count(html, 'data-op="whyChosen"'), 1); assert.equal(count(html, 'data-op="restorePreference"'), 1); assert.equal(count(html, 'data-op="pauseSelection"'), 1); assert.equal(count(html, 'data-op="notRecommend"'), 1);
  assert.match(html, /id="lifeWhyPanel"[^>]* hidden/); assert.ok(!/data-op="(restorePreference|pauseSelection|notRecommend)"[^>]*disabled/.test(html));
  const empty = renderSelectionSection(normalizeSelectionAudit(null), { history: [] });
  assert.match(empty, /data-empty="true"/); assert.equal(count(empty, 'data-op="'), 4); assert.ok(empty.includes('尚无候选解释记录')); for (const op of ['whyChosen', 'restorePreference', 'pauseSelection', 'notRecommend']) assert.ok(new RegExp('data-op="' + op + '"[^>]*disabled').test(empty), op + ' 无数据应禁用');
  assert.equal(pickSelectionRaw({ lastSelection: null, selectionAudit: [{ projectId: 'old' }, { projectId: 'latest' }] }, {}).projectId, 'latest');
  assert.equal(pickSelectionRaw({}, { lastTick: { explore: { projectId: 'from-summary' } } }).projectId, 'from-summary');
  const alt = normalizeSelectionAudit({ candidates: [{ title: 'A', baseScore: '0.41', adjustmentSources: { knowledge: { delta: 0.0432 } }, deductions: { repeat: 0.05 }, finalScore: '0.4032' }] });
  assert.equal(alt.candidates[0].sources[0].driveLabel, '求知'); assert.equal(alt.candidates[0].deductions[0].points, 0.05);
  const single = normalizeSelectionAudit({ candidates: [{ title: 'B', deductions: { label: '重复查看', points: 0.03 }, adjustmentSources: { drive: 'creation', delta: 0.012 } }] });
  assert.equal(single.candidates[0].deductions[0].label, '重复查看'); assert.equal(single.candidates[0].sources[0].driveLabel, '创作');
  assert.equal(normalizeSelectionAudit({}).hasAudit, false); assert.equal(normalizeSelectionAudit({ lastSelection: {} }).hasAudit, false);
});

await test('E-UI-08 恢复偏好沿用现有 undoMotivation；暂停沿用 interest paused；新动作payload集中；空ID不调用', () => {
  const history = [{ id: 'h1', kind: 'label', label: '求知', undoneAt: 0 }, { id: 'h2', kind: 'feedback', undoneAt: now }];
  assert.equal(latestActivePreference(history).id, 'h1'); assert.equal(latestActivePreference([{ id: 'x', kind: 'label', undoneAt: now }]), null); assert.equal(LIFE_V2_ACTION_URL, '/api/life');
  assert.deepEqual(buildLifeAction('restorePreference', { history }), { method: 'POST', url: '/api/life', body: { action: 'undoMotivation', id: 'h1' } });
  assert.deepEqual(buildLifeAction('restorePreference', { restorePreferenceId: 'h9', history }), { method: 'POST', url: '/api/life', body: { action: 'undoMotivation', id: 'h9' } });
  assert.deepEqual(buildLifeAction('restorePreference', { history: [], projectId: 'p-query' }), { method: 'POST', url: '/api/life', body: { action: 'restorePreference', projectId: 'p-query' } });
  assert.deepEqual(buildLifeAction('pauseSelection', { projectId: 'p-query' }), { method: 'POST', url: '/api/life', body: { action: 'interest', id: 'p-query', status: 'paused' } });
  assert.deepEqual(buildLifeAction('notRecommend', { projectId: 'p-query' }), { method: 'POST', url: '/api/life', body: { action: 'notRecommend', projectId: 'p-query' } });
  assert.equal(buildLifeAction('pauseSelection', {}), null); assert.equal(buildLifeAction('notRecommend', { projectId: '' }), null); assert.equal(buildLifeAction('whyChosen', {}), null);
});

await test('E-UI-09 项目时间线优先 timeline 否则 updates；证据/作品归一；空占位；转义/私聊不外泄', () => {
  const project = { title: '公开项目', privateChat: 'TOPSECRET', updates: [{ at: now - 1000, kind: 'idea', verified: false, text: '一个想法', message: 'TOPSECRET' }, { at: now, kind: 'progress', verified: true, text: '核验到新版本', message: 'TOPSECRET' }], evidenceRefs: ['ref-001', { id: 'ev2', title: '<script>alert(1)</script>', summary: '实验记录摘要', at: now - 5000, message: 'TOPSECRET' }], works: [{ title: '图表 v1', kind: 'png', at: now - 2000, summary: '第一版图', message: 'TOPSECRET' }], message: 'TOPSECRET' };
  const timeline = normalizeTimeline(project); assert.equal(timeline.length, 2); assert.equal(timeline[0].text, '核验到新版本'); assert.equal(timeline[0].verified, true);
  assert.equal(normalizeEvidence(project).length, 2); assert.equal(normalizeWorks(project).length, 1); assert.equal(normalizeWorks(project)[0].title, '图表 v1');
  const html = renderProjectDevelopment(project);
  for (const t of ['项目时间线', '核验到新版本', '一个想法', '已核验', '证据', 'ref-001', '实验记录摘要', '作品', '图表 v1', '第一版图', '&lt;script&gt;alert(1)&lt;/script&gt;']) assert.ok(html.includes(t), '缺少 ' + t);
  assert.ok(!html.includes('TOPSECRET')); assert.ok(!html.includes('<script>alert(1)</script>')); assert.ok(html.indexOf('核验到新版本') < html.indexOf('一个想法'));
  const empty = renderProjectDevelopment({}); assert.match(empty, /暂无项目时间线记录/); assert.match(empty, /暂无证据引用/); assert.match(empty, /暂无已保存作品/);
  const custom = renderProjectDevelopment({ timeline: [{ at: now, kind: 'decision', verified: true, summary: '采用方案 A' }], outputs: [{ name: '说明文档', type: 'md', savedAt: now }] });
  assert.ok(custom.includes('采用方案 A')); assert.ok(custom.includes('说明文档'));
});

await test('E-UI-10 modes 运行态五字段/limits/counts/blocks容器与转义；view局部化+cleanup', () => {
  const summary = { runtime: { desired: '协调器 · 探索 on', effective: '运行中（影子）', pending: 2, lastError: '', nextEligibleAt: now + 60000 }, budget: { paused: false, counts: { totalRuns: 2, workRuns: 1, freeTurns: 1, inFlight: 1, noProjectSources: ['src-secret'], secret: 'TOPSECRET' }, limits: { total: 6, workReserve: 2, free: 4, secret: 'TOPSECRET' }, blocks: [{ reason: 'daily_limit', since: now - 60000, until: now + 120000, blockedCount: 3, detail: '今天达到模型上限' }] } };
  const vm = runtimeView(summary, {}); assert.equal(vm.desired, '协调器 · 探索 on'); assert.equal(vm.effective, '运行中（影子）'); assert.equal(vm.pending, '2'); assert.equal(vm.lastError, '无'); assert.equal(vm.nextSource, '后端 nextEligibleAt'); assert.equal(vm.limits.total, 6); assert.equal(vm.counts.freeTurns, 1); assert.equal(vm.blocks.length, 1); assert.equal(vm.hasBudget, true);
  assert.equal(vm.nextEligibleAt, new Date(now + 60000).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }));
  const html = runtimeHtml(vm);
  for (const key of ['desired', 'effective', 'pending', 'lastError', 'nextEligibleAt']) assert.equal(count(html, 'data-runtime-field="' + key + '"'), 1, key);
  for (const id of ['id="modeRuntime"', 'id="modeLimits"', 'id="modeBudget"', 'id="modeBudgetCounts"', 'id="modeBudgetBlocks"']) assert.equal(count(html, id), 1, id);
  for (const t of ['协调器 · 探索 on', '运行中（影子）', '每日总上限', '工作预留', '6', '每日自由额度', '4', '今日自由回合', '在途预留', '已达每日上限', '已阻断 3 次', '今天达到模型上限']) assert.ok(html.includes(t), '缺少 ' + t);
  assert.ok(!html.includes('TOPSECRET')); assert.ok(!html.includes('src-secret'));
  const modes = read('console/public/js/pages/modes.js');
  assert.match(modes, /export function runtimeView\(/); assert.ok(modes.includes('runtimeHtml(runtimeView(summary, cfg))'));
  assert.doesNotMatch(modes, /host\.innerHTML|host\.querySelector/); assert.match(modes, /host\.replaceChildren\(view\)/); assert.ok(modes.includes('view.innerHTML = ')); assert.match(modes, /return \(\) => \{ if \(!alive\) return; alive = false; disposed = true; epoch\+\+; loadSeq\+\+; \};/);
  assert.match(modes, /api\.post\('\/api\/brain\/config', \{ patch \}\)/);
});

await test('E-UI-11 modes兼容旧字段：不能把已急停显示成配置期望运行中；不把空契约当0或当无阻断', () => {
  const legacy = { state: 'stopped', stateLabel: '已急停', stateDetail: '紧急停止已生效', nextActualAt: now + 5000, nextCheckAt: now + 9000, journal: { lastDispatch: { nextEligibleAt: now + 7000 }, today: {} }, coordinator: { lastError: 'budget_state_error' } };
  const cfg = { coordinator: { enabled: true, exploreWhenIdle: 'shadow', dryRun: true }, autonomy: { enabled: false } };
  const vm = runtimeView(legacy, cfg);
  assert.equal(vm.effective, '已急停'); assert.match(vm.desired, /协调器启用/); assert.match(vm.desired, /shadow/); assert.match(vm.desiredSource, /由已保存配置推导/);
  assert.match(vm.pending, /后端尚未返回 pending/); assert.equal(vm.lastError, 'budget_state_error'); assert.equal(vm.nextEligibleAt, new Date(now + 5000).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })); assert.match(vm.nextSource, /旧字段回退/); assert.equal(vm.limits, null); assert.equal(vm.counts, null); assert.equal(vm.blocks, null); assert.equal(vm.hasBudget, false);
  const html = runtimeHtml(vm);
  for (const t of ['已急停', 'data-empty-placeholder="blocks"', 'data-empty-placeholder="budget"', '尚无 limits 契约数据', '尚无 counts 契约数据']) assert.ok(html.includes(t), '缺少 ' + t);
  assert.ok(!html.includes('当前没有生效中的阻断记录'));
  const errorFallback = runtimeView({ lastError: '', runtime: { lastError: 'runtime_error_x', effective: '失败' } }, {}); assert.equal(errorFallback.lastError, 'runtime_error_x');
  const waiting = runtimeView({ runtime: { effective: '安静时段' }, budget: { blocks: [{ reason: 'waiting_update', blockedCount: 2 }] } }, {});
  assert.ok(runtimeHtml(waiting).includes('有新来源时再评估')); assert.ok(!/至 \d{2}\/\d{2}/.test(runtimeHtml(waiting)));
});

await test('E-UI-12 360px静态CSS：单列/auto-fit、换行、44px热区、无固定宽度溢出、暗亮变量', () => {
  const style = read('console/public/style.css'); const marker = '/* ===== Autonomy v2'; const idx = style.indexOf(marker); assert.ok(idx > 0); const css = style.slice(idx);
  for (const v of ['var(--border)', 'var(--accent)', 'var(--text-2)', 'var(--muted)', 'overflow-wrap:anywhere', 'word-break:break-word']) assert.ok(css.includes(v), v);
  assert.doesNotMatch(css, /--bg:/);
  assert.match(css, /\.home-v2-grid\{display:grid;grid-template-columns:repeat\(2,minmax\(0,1fr\)\)/);
  assert.match(css, /\.life-drive-grid\{display:grid;grid-template-columns:repeat\(4,minmax\(0,1fr\)\)/);
  assert.match(css, /\.life-candidate-grid\{display:grid;grid-template-columns:repeat\(3,minmax\(0,1fr\)\)/);
  assert.match(css, /\.mode-v2-runtime-grid\{display:grid;grid-template-columns:repeat\(auto-fit,minmax\(min\(100%,205px\),1fr\)\)/);
  assert.match(css, /\.mode-v2-budget-grid\{display:grid;grid-template-columns:repeat\(auto-fit,minmax\(min\(100%,225px\),1fr\)\)/);
  assert.match(css, /\.home-v2-card\{[^}]*min-width:0[^}]*overflow-wrap:anywhere/);
  assert.match(css, /\.life-v2-section\{[^}]*min-width:0[^}]*overflow-wrap:anywhere/);
  assert.match(css, /\.mode-runtime-card\{[^}]*min-width:0[^}]*overflow-wrap:anywhere/);
  assert.match(css, /@media \(max-width:1100px\)\{[\s\S]*?\.life-drive-grid\{grid-template-columns:repeat\(2,minmax\(0,1fr\)\)[\s\S]*?\.life-candidate-grid\{grid-template-columns:minmax\(0,1fr\)/);
  assert.match(css, /@media \(max-width:960px\)\{[\s\S]*?\.home-v2-grid\{grid-template-columns:minmax\(0,1fr\);gap:12px;\}/);
  assert.match(css, /@media \(max-width:640px\)\{/);
  assert.ok(css.includes('.home-v2-hero .home-hero-actions .btn{flex:1 1 100%;width:100%;min-height:44px;}'));
  assert.ok(css.includes('.life-drive-grid,.life-dev-grid,.life-candidate-reason{grid-template-columns:minmax(0,1fr);}'));
  assert.ok(css.includes('.life-selection-actions .btn{flex:1 1 100%;width:100%;min-height:44px;}'));
  assert.ok(css.includes('.life-selection-actions .btn{min-height:44px;'));
  assert.ok(css.includes('.life-v2-head{flex-direction:column;gap:6px;}'));
  assert.doesNotMatch(css, /(?<![a-z-])width:\s*\d{3,}px/); assert.doesNotMatch(css, /100vw/); assert.doesNotMatch(css, /min-width:\s*(?:[3-9]\d\d|[1-9]\d{3,})px/);
  assert.equal(count(style, marker), 1); assert.equal(count(style, '{'), count(style, '}'));
});

if (failed.length) {
  console.error('\nUI v2 static checks: ' + passed + ' passed, ' + failed.length + ' failed.');
  for (const f of failed) { console.error(f.err && f.err.stack ? f.err.stack : String(f.err)); }
  process.exit(1);
}
console.log('\nUI v2 static checks: ' + passed + ' passed, 0 failed.');
