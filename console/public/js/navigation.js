// 控制台唯一导航配置：桌面六入口、手机底栏、旧页面 ID 兼容与开发者可见性都由这里派生。
// 纯数据 + 纯函数，可在 Node 测试里直接导入；不访问 DOM 或接口。
export const NAV_GROUPS = [
  { id: 'home', label: '首页', en: 'HOME', description: '角色此刻在做什么，以及需要你处理的事', panels: [
    { key: 'today', label: '此刻', legacy: 'overview', page: 'home' },
  ] },
  { id: 'messages', label: '消息', en: 'MESSAGES', description: '对话、待审核与协作，不混入自动运行日志', panels: [
    { key: 'chat', label: '和她说', legacy: 'chat', page: 'chat' },
    { key: 'review', label: '待你处理', legacy: 'inbox', page: 'inbox' },
    { key: 'collab', label: '一起想一想', legacy: 'studio', page: 'studio' },
  ] },
  { id: 'autonomy', label: '自主生活', en: 'LIFE', description: '她的兴趣、节奏与自主决定；先看状态，再改模式', panels: [
    { key: 'life', label: '兴趣与项目', legacy: 'life', page: 'life' },
    { key: 'modes', label: '运行模式', legacy: null, page: 'modes' },
    { key: 'initiative', label: '来源与新鲜事', legacy: 'initiative', page: 'initiative' },
    { key: 'mind', label: '心智与反思', legacy: 'mind', page: 'mind', dev: true },
  ] },
  { id: 'affairs', label: '事务', en: 'TASKS', description: '待办、工作成果与主人资料，交付状态一眼可见', panels: [
    { key: 'reminders', label: '待办提醒', legacy: 'reminders', page: 'reminders' },
    { key: 'work', label: '工作台账', legacy: 'work', page: 'work' },
    { key: 'artifacts', label: '办公成果', legacy: 'artifacts', page: 'artifacts' },
    { key: 'cabinet', label: '文件柜', legacy: null, page: 'cabinet' },
    { key: 'media', label: '图片夹', legacy: 'media', page: 'media' },
    { key: 'audio', label: '音频工作台', legacy: null, page: 'audio' },
  ] },
  { id: 'memory', label: '记忆', en: 'MEMORY', description: '共同记忆、关联与笔记；私人记忆不会因此公开', panels: [
    { key: 'memory', label: '记忆库', legacy: 'memory', page: 'memory' },
    { key: 'links', label: '记忆关联', legacy: 'memoryLinks', page: 'memoryLinks' },
    { key: 'notes', label: 'AI 笔记', legacy: 'notes', page: 'notes', dev: true },
  ] },
  { id: 'admin', label: '管理', en: 'ADMIN', description: '角色与连接、运行成本、高级维护', panels: [
    { key: 'agents', label: '角色实例', legacy: 'agents', page: 'agents', section: '角色与模型' },
    { key: 'brain', label: '大脑与模型', legacy: 'brain', page: 'brain', dev: true, section: '角色与模型' },
    { key: 'connections', label: '连接总览', legacy: 'connect', page: 'connections', section: '连接与平台' },
    { key: 'channels', label: '通道与策略', legacy: 'channels', page: 'channels', dev: true, section: '连接与平台' },
    { key: 'bili', label: 'B站', legacy: 'bili', page: 'bili', section: '连接与平台' },
    { key: 'town', label: '鱼缸小镇', legacy: 'town', page: 'town', section: '连接与平台' },
    { key: 'tieba', label: '贴吧', legacy: 'tieba', page: 'tieba', section: '连接与平台' },
    { key: 'run-cost', label: '运行与费用', legacy: null, page: 'run-cost', section: '运行与成本' },
    { key: 'health', label: '运行体检', legacy: 'health', page: 'health', section: '运行与成本' },
    { key: 'tools', label: '工具中心', legacy: 'tools', page: 'tools', dev: true, section: '开发与维护' },
    { key: 'ops', label: '备份与维护', legacy: 'ops', page: 'ops', dev: true, section: '开发与维护' },
    { key: 'access', label: '安全与访问', legacy: 'access', page: 'access', dev: true, section: '开发与维护' },
  ] },
];

// 手机底栏只保留高频四入口；记忆和管理在「更多」抽屉中。
export const MOBILE_PRIMARY = ['home', 'messages', 'autonomy', 'affairs'];
export const GROUP_BY_ID = Object.fromEntries(NAV_GROUPS.map(g => [g.id, g]));

// 旧页面 ID 必须逐一可解析；canonical 指合并后真正承接该功能的入口。
export const LEGACY_IDS = ['overview','agents','chat','bili','inbox','memory','connect','media','artifacts','work','initiative','tools','channels','brain','mind','notes','town','tieba','life','studio','health','memoryLinks','reminders','ops','access'];

const ICONS = {
  home: '<path d="M3 11.5 12 4l9 7.5V20a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z"/>',
  messages: '<path d="M21 14.5a2.5 2.5 0 0 1-2.5 2.5H8l-5 4V5.5A2.5 2.5 0 0 1 5.5 3h13A2.5 2.5 0 0 1 21 5.5z"/><path d="M8 8h8M8 12h5"/>',
  autonomy: '<path d="M12 3v3M12 18v3M3 12h3M18 12h3M5.6 5.6l2.1 2.1M16.3 16.3l2.1 2.1M18.4 5.6l-2.1 2.1M7.7 16.3l-2.1 2.1"/><circle cx="12" cy="12" r="4"/>',
  affairs: '<rect x="4" y="3" width="16" height="18" rx="2"/><path d="M8 8h8M8 12h8M8 16h5"/>',
  memory: '<path d="M5 4.5A2.5 2.5 0 0 1 7.5 2H20v17H7.5A2.5 2.5 0 0 0 5 21z"/><path d="M5 4.5v16M9 7h7M9 11h5"/>',
  admin: '<path d="M4 7h10M18 7h2M4 17h2M10 17h10M4 12h3M11 12h9"/><circle cx="16" cy="7" r="2"/><circle cx="8" cy="12" r="2"/><circle cx="7" cy="17" r="2"/>',
};
export function navIconSvg(id) { return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + (ICONS[id] || ICONS.home) + '</svg>'; }

/** @returns {{group:any,panel:any}|null} */
function locate(query) {
  const group = GROUP_BY_ID[query];
  if (group) return { group, panel: group.panels.find(p => !p.dev) || group.panels[0] };
  for (const g of NAV_GROUPS) {
    let panel = g.panels.find(p => p.legacy === query);
    if (!panel) panel = g.panels.find(p => p.page === query || p.key === query);
    if (panel) return { group: g, panel };
  }
  return null;
}

/// 纯函数：给定请求的页面 ID（六入口或 25 个旧 ID）和当前显式模式，计算最终落点。
/// 旧高风险页面在简洁模式下返回 restricted，绝不自行打开 devMode。
export function resolveRoute(requested, { devMode = false } = {}) {
  const hit = locate(String(requested || '')) || locate('overview');
  const { group, panel } = hit;
  const restricted = Boolean(panel.dev && !devMode);
  return {
    requested: String(requested || ''),
    known: Boolean(locate(String(requested || ''))),
    groupId: group.id, groupLabel: group.label, groupDescription: group.description,
    panelKey: panel.key, panelLabel: panel.label, page: panel.page, legacy: panel.legacy, section: panel.section || '',
    dev: Boolean(panel.dev), restricted, routeId: panel.legacy || panel.key,
  };
}

/// 按当前模式生成可见的子页标签；旧 ID 与入口 ID 都指向同一个实际面板。
export function visiblePanels(groupId, { devMode = false } = {}) {
  const g = GROUP_BY_ID[groupId]; if (!g) return [];
  return g.panels.filter(p => devMode || !p.dev);
}

/// 供页面调用：给定实际页面 ID，找到其分组与面板（兼容旧 ID）。
export function routeForPage(pageId, opts = {}) { return resolveRoute(pageId, opts); }
// 视图门闩：给每次异步切页发一个票据；后发起的切页或角色重置会使旧票据立即失效。
export function createViewGate() {
  let seq = 0; let generation = 0;
  return {
    begin() { const id = ++seq; const gen = generation; return { id, generation: gen, isCurrent: () => id === seq && gen === generation }; },
    reset() { seq++; generation++; },
    snapshot() { return { seq, generation }; },
  };
}
