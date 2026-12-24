import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { NAV_GROUPS, MOBILE_PRIMARY, LEGACY_IDS, resolveRoute, visiblePanels, createViewGate } from '../console/public/js/navigation.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pub = path.join(root, 'console', 'public');
const read = (...p) => fs.readFileSync(path.join(pub, ...p), 'utf8');

export async function runConsoleRedesignTests({ testCase }) {
  const app = read('js', 'app.js');
  const html = read('index.html');
  const nav = read('js', 'navigation.js');
  const regBody = app.slice(app.indexOf('const RENDERERS = {'), app.indexOf('};', app.indexOf('const RENDERERS = {')));
  const pages = [...regBody.matchAll(/(?:^|[\s,{])'?([a-zA-Z][a-zA-Z-]*)'?\s*:\s*render/gm)].map(m => m[1]);
  const imports = [...app.matchAll(/import\s*\{([^}]+)\}\s*from\s*'\.\/pages\/([^']+)'/g)].map(m => ({ names: m[1].split(',').map(s => s.trim()), file: 'js/pages/' + m[2] }));
  const activePages = imports.map(i => read(i.file));
  const activeSource = activePages.join('\n');

  await testCase('Console B1: 六入口与移动端主入口由单一配置派生，25 个旧 ID 都有承接页', async () => {
    assert.deepEqual(NAV_GROUPS.map(g => g.id), ['home', 'messages', 'autonomy', 'affairs', 'memory', 'admin']);
    assert.deepEqual(MOBILE_PRIMARY, ['home', 'messages', 'autonomy', 'affairs']);
    assert.equal(LEGACY_IDS.length, 25); assert.equal(new Set(LEGACY_IDS).size, 25);
    const seen = new Set();
    for (const id of LEGACY_IDS) {
      const r = resolveRoute(id);
      assert.equal(r.known, true, `旧 ID ${id} 不得变成未知页`);
      assert.equal(r.page !== 'overview' && r.page !== 'connect', true, `${id} 不应落到已合并掉的旧页面`);
      assert.ok(pages.includes(r.page), `旧 ID ${id} → 承接页 ${r.page} 未注册`);
      assert.ok(NAV_GROUPS.some(g => g.id === r.groupId)); seen.add(r.routeId);
    }
    assert.equal(resolveRoute('overview').page, 'home');
    assert.equal(resolveRoute('studio').page, 'studio');
    assert.match(regBody, /studio:\s*renderCollab/, '协作页必须使用拆分后的真实协作表单');
    assert.match(regBody, /connect[^:]*:\s*renderConnections|connections:\s*renderConnections/);
    assert.doesNotMatch(app, /import\s*\{[^}]*render(?:Overview|Connect|Studio)\b/, '旧的重复写入口不得被活跃壳加载');
    assert.match(app, /NAV_GROUPS\.map\(\s*\(g\)/, '导航必须由 NAV_GROUPS 生成而不是壳内第二份名单');
    assert.match(html, /id="mainNav"/); assert.match(html, /id="mobileTabbar"/); assert.match(html, /id="drawerNav"/);
    assert.match(html, /\/console-redesign\.css/);
    assert.doesNotMatch(html, /data-page="(?:overview|chat|inbox|memory|tools|channels|brain|access)"/, '壳里不应重新复制旧静态导航');
    assert.doesNotMatch(html, /id="mindMode"|id="mindSave"|id="btnStop"[^>]*>[\s\S]{0,90}id="btnStop"/, '不应在壳里另设模式写表单或重复急停');
  });

  await testCase('Console B2: 旧开发页链接只显示显式门禁，不自行打开开发模式；隐藏面板按模式过滤', async () => {
    const devPanels = NAV_GROUPS.flatMap(g => g.panels.filter(p => p.dev).map(p => ({ g: g.id, p })));
    assert.equal(devPanels.length, 7);
    for (const { p } of devPanels) {
      for (const q of [p.legacy, p.page, p.key].filter(Boolean)) {
        const safe = resolveRoute(q); assert.equal(safe.dev, true); assert.equal(safe.restricted, true, `${q} 在普通模式必须被拦截`);
        const dev = resolveRoute(q, { devMode: true }); assert.equal(dev.restricted, false); assert.equal(dev.page, p.page);
      }
    }
    for (const g of NAV_GROUPS) {
      const visible = visiblePanels(g.id); assert.ok(visible.every(p => !p.dev));
      assert.equal(visiblePanels(g.id, { devMode: true }).length, g.panels.length);
      for (const p of visible) { const r = resolveRoute(p.legacy || p.page); assert.equal(r.restricted, false); }
    }
    const unknown = resolveRoute('not-a-real-page'); assert.equal(unknown.known, false); assert.equal(unknown.page, 'home'); assert.equal(unknown.restricted, false);
    assert.doesNotMatch(nav, /localStorage|sessionStorage|document\.|window\./);
    assert.match(app, /if \(route\.restricted\)[\s\S]{0,900}setDevMode\(true\)[\s\S]{0,40}return;/, '受限分支必须先停住，等用户显式点击');
    assert.match(app.slice(app.indexOf('function setDevMode'), app.indexOf('function setDrawerOpen')), /localStorage\.setItem/, '只有显式切换才写开发模式偏好');
  });

  await testCase('Console B3: 连续切换 20 次只有最后票据可提交，角色重置使在途结果与旧清理失效', async () => {
    const gate = createViewGate(); const tickets = Array.from({ length: 20 }, () => gate.begin());
    assert.equal(tickets.filter(t => t.isCurrent()).length, 1); assert.equal(tickets.at(-1).isCurrent(), true);
    for (const old of tickets.slice(0, -1)) assert.equal(old.isCurrent(), false);
    const stale = gate.begin(); gate.reset(); assert.equal(stale.isCurrent(), false);
    const fresh = gate.begin(); assert.equal(fresh.isCurrent(), true); assert.equal(stale.isCurrent(), false);
    // 模拟 20 个乱序返回的异步渲染：每个都完成了局部初始化，只有最后一张票据获准写入页面与登记清理。
    let committed = null; const cleanups = [];
    const render = async (ticket, i) => { const local = () => cleanups.push(i); await Promise.resolve(); if (!ticket.isCurrent()) { local(); return; } committed = i; };
    const g2 = createViewGate(); const slow = Array.from({ length: 20 }, (_, i) => { const t = g2.begin(); return { t, run: render(t, i) }; });
    await Promise.all(slow.map(s => s.run));
    assert.equal(committed, 19); assert.deepEqual(cleanups.sort((a, b) => a - b), Array.from({ length: 19 }, (_, i) => i));
    assert.match(app, /disposeCurrent\(\);[^\n]*\n\s*setDrawerOpen\(false\)/, '每次切页必须先释放上一页清理函数');
    assert.match(app, /if \(!ticket\.isCurrent\(\)\) \{\s*\/\/[^\n]*\n\s*if \(typeof maybeCleanup === 'function'\) \{ try \{ maybeCleanup\(\); \} catch \{\} \}/);
    assert.match(app, /viewGate\.reset\(\);\s*disposeCurrent\(\);\s*try \{ sessionStorage\.clear\(\); \} catch \{\}/, '切角色必须清掉在途票据、页面清理与临时存储');
    assert.equal((app.match(/setInterval\(/g) || []).length, 1, '控制台只能保留一个常驻轮询定时器，页面不得重复创建');
  });

  await testCase('Console B4: 活跃界面每类写操作只留一处，旧页仍保留但不参与运行', async () => {
    assert.ok(imports.length >= 24);
    assert.ok(!imports.some(i => /pages\/(overview|connect|studio)\.js/.test(i.file)));
    const modeWriters = imports.filter(i => /api\.post\(\s*['"]\/api\/brain\/config/.test(read(i.file)) && /coordinator:|exploreWhenIdle/.test(read(i.file)));
    assert.deepEqual(modeWriters.map(i => i.file), ['js/pages/modes.js']);
    const modes = read('js', 'pages', 'modes.js');
    assert.match(modes, /api\.post\('\/api\/brain\/config', \{ patch \}\)/);
    assert.match(modes, /coordinator:\s*\{/); assert.match(modes, /autonomy:\s*\{/);
    assert.doesNotMatch(modes, /api\.post\('\/api\/brain\/autonomy'/);
    assert.doesNotMatch(activeSource, /['"]\/api\/brain\/autonomy['"],\s*\{\s*(?:mode|enabled|dryRun|patch)\s*:/, '模式写操作不应再散落其他活跃页');
    const mind = read('js', 'pages', 'mind.js');
    assert.doesNotMatch(mind, /api\.post\([^)]*\/api\/brain\/autonomy|#mindSave|#mindDryRunBtn|#mindEnabled|#mindMode|#mindQuietStart/, '心智页不得残留第二个自主模式表单');
    assert.match(mind, /运行模式/, '心智页需指回唯一设置入口');
    const brain = read('js', 'pages', 'brain.js'); const connectImports = imports.filter(i => /reasoningEffort/.test(read(i.file)) && /api\/brain\/config/.test(read(i.file)));
    assert.deepEqual(connectImports.map(i => i.file).sort(), ['js/pages/brain.js'], '思考深度只能在模型设置改；模式页仅改自主配置');
    assert.doesNotMatch(brain, /coordinator:|exploreWhenIdle|idleMinutes|maxTotalPerDay/, '模型设置页不应再复制自主控制');
    assert.match(read('js','pages','collab.js'), /api\.post\('\/api\/studio'/, '一起想一想必须调真实协作接口');
    assert.match(read('js','pages','collab.js'), /confirm:\s*true/);
    const cc = read('js','pages','connections.js'); assert.match(cc, /api\.get\('\/api\/status'\)/); assert.doesNotMatch(cc, /api\.post\(/, '连接总览只读；不能留下第二套写入口');
    const cost = read('js','pages','run-cost.js'); assert.match(cost, /api\.get\('\/api\/cost'\)/); assert.match(cost, /api\.get\('\/api\/studio'\)/);
    const rc = read('console-redesign.css'); assert.match(rc, /\.home-hero|\.hub-tabs/); assert.match(rc, /@media\s*\(max-width:\s*640px\)/); assert.match(rc, /\[hidden\]\s*\{\s*display:\s*none\s*!important/); assert.match(rc, /button,\s*\.btn,\s*\.btn\.sm[^}]*min-height:\s*44px\s*!important/);
  });
}