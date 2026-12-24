// Batch4 homepage additions: pure, escaped HTML from the whitelisted activity/resource summaries.
import { esc } from '../ui.js';
const text = (v, max = 240) => v === null || v === undefined || typeof v === 'object' ? '' : String(v).replace(/\s+/g, ' ').trim().slice(0, max);
const money = (v) => v!==null&&v!==undefined&&Number.isFinite(Number(v)) ? '¥' + Number(v).toFixed(4) : '—';
const fmtTime = (at) => { const n = Number(at); if (!Number.isFinite(n) || n <= 0) return '—'; const d = new Date(n); return Number.isNaN(d.getTime()) ? '—' : d.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }); };
const fmtBytes = (n) => { const v = Number(n); if (n===null||n===undefined||!Number.isFinite(v) || v < 0) return '—'; if (v >= 1024 ** 3) return (v / 1024 ** 3).toFixed(1) + ' GB'; if (v >= 1024 ** 2) return (v / 1024 ** 2).toFixed(1) + ' MB'; if (v >= 1024) return (v / 1024).toFixed(1) + ' KB'; return Math.round(v) + ' B'; };
const countText = (v) => v === null || v === undefined || !Number.isFinite(Number(v)) ? '未采集' : String(Number(v));
const style = [
  '<style>',
  '.aq-board{margin-top:14px}.aq-board h3{margin:0 0 4px}.aq-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(112px,1fr));gap:8px;margin:10px 0}.aq-stat{border:1px solid var(--line,#d8dee8);border-radius:10px;padding:8px 10px;min-width:0}.aq-stat b{display:block;font-size:1.05rem}.aq-stat span{font-size:.78rem;opacity:.75}.aq-trend{width:100%;border-collapse:collapse;font-size:.8rem;margin:8px 0 12px}.aq-trend th,.aq-trend td{text-align:right;padding:3px 5px;border-bottom:1px solid var(--line,#e6e9ef)}.aq-trend th:first-child,.aq-trend td:first-child{text-align:left}.aq-record{border:1px solid var(--line,#d8dee8);border-radius:10px;padding:8px 10px;margin:7px 0;overflow-wrap:anywhere}.aq-record summary{cursor:pointer;display:flex;gap:8px;flex-wrap:wrap;align-items:baseline}.aq-record summary b{flex:1 1 180px;min-width:0}.aq-pill{font-size:.78rem;border:1px solid var(--line,#cfd6df);border-radius:999px;padding:1px 7px;white-space:nowrap}.aq-trace{margin:10px 0 2px;padding-left:20px}.aq-trace li{margin:5px 0;line-height:1.55}.aq-trace code{font-size:.78rem;overflow-wrap:anywhere}.aq-muted{opacity:.72;font-size:.86rem}.aq-resource{border-top:1px dashed var(--line,#cfd6df);margin-top:12px;padding-top:10px;font-size:.88rem;line-height:1.6}@media(max-width:640px){.aq-grid{grid-template-columns:repeat(2,minmax(0,1fr))}.aq-trend{font-size:.72rem}}',
  '</style>',
].join('');
const listOrNone = (items, empty) => items.length ? '<ul>' + items.map(x => '<li>' + x + '</li>').join('') + '</ul>' : '<span class="aq-muted">' + esc(empty) + '</span>';

export function activityBoardHtml(activity = null, resources = null) {
  const q = activity && typeof activity === 'object' ? activity : null; const r = resources && typeof resources === 'object' ? resources : null;
  const attempts = Number(q?.actualExecutions) || 0; const rate = q?.effectiveTurnRate === null || q?.effectiveTurnRate === undefined ? '暂无样本' : (Number(q.effectiveTurnRate) * 100).toFixed(1) + '%';
  const costPerProgress = q?.costPerEffectiveProgress === null || q?.costPerEffectiveProgress === undefined ? '暂无样本' : (q?.progressTurns ? money(q.costPerEffectiveProgress) + ' / 次' : '暂无样本');
  const stats = q ? [
    ['实际执行', countText(q.actualExecutions), '已结算的自由活动'], ['有效尝试', countText(q.effectiveAttempts), '分母＝实际执行'], ['有效结果', countText(q.effectiveTurns), '进展或有效新决定'],
    ['有效结果率', rate, 'zero 分母显示暂无样本'], ['每次有效进展费用', costPerProgress, '只计宿主核验进展'],
    ['预算跳过', countText(q.budgetSkips), '主动跳过，不算执行'], ['安静时段跳过', countText(q.quietSkips), '主动跳过，不算执行'],
    ['无新增结果', countText(q.noNewResultTurns), '工具动作不等于新结果'], ['重复选题', countText(q.duplicateTopics), '同一项目再次尝试，含有进展的回合'], ['失败后重试', countText(q.failedRetries), '上次失败后的再次执行'],
    ...(q.unboundTurns == null ? [] : [
      ['未关联项目', countText(q.unboundTurns), '计入执行和花费，无法判断是否重复选题'],
      ['重复且无新增', countText(q.repeatedNoResultTurns), '同一项目再次尝试且本轮无新增结果'],
      ['无新增回合费用', q.noResultCostCny == null ? '—' : money(q.noResultCostCny), '包含未关联项目的无新增回合'],
    ]),
    ['可复用证据', countText(q.reusableEvidence), '宿主核验并保留引用'], ['后续被引用', countText(q.laterCited), '后续活动再次使用'], ['成功纠错', q.successfulCorrections === null || q.successfulCorrections === undefined ? '未记录' : String(q.successfulCorrections), '当前日志未采集时为未记录'],
  ].map(([label, value, hint]) => '<div class="aq-stat" title="' + esc(hint) + '"><b>' + esc(value) + '</b><span>' + esc(label) + '</span></div>').join('') : '';
  const trend = q && Array.isArray(q.trend) && q.trend.length ? '<table class="aq-trend"><thead><tr><th>近期趋势（' + esc(String(Number(q.windowDays) || 7)) + ' 天）</th><th>实际</th><th>有效</th><th>无新增</th><th>费用</th></tr></thead><tbody>' + q.trend.map(d => '<tr><td>' + esc(text(d.day, 20)) + '</td><td>' + esc(countText(d.actualExecutions)) + '</td><td>' + esc(countText(d.effectiveTurns)) + '</td><td>' + esc(countText(d.noNewResultTurns)) + '</td><td>' + esc(d.costCny === null || d.costCny === undefined ? '—' : money(d.costCny)) + '</td></tr>').join('') + '</tbody></table>' : '';
  const records = q && Array.isArray(q.records) ? q.records : [];
  const recordHtml = records.length ? records.map(rec => {
    const id = text(rec.id || rec.turnId || rec.at); const refs = Array.isArray(rec.newEvidence) ? rec.newEvidence : [];
    const evidenceHtml = refs.length ? refs.map(e => '<code>' + esc(text(e.ref, 160)) + '</code>' + (e.note?.title ? ' → ' + esc(text(e.note.title, 120)) : '')).join('；') : '本轮没有记录新的证据引用';
    const notes = Array.isArray(rec.updatedNotes) ? rec.updatedNotes : [];
    const notesHtml = notes.length ? notes.map(n => { const rev=text(n.afterHash || n.revision, 64); return esc(text(n.title, 120)) + ' <code>' + esc(text(n.id, 80)) + '</code>' + (rev ? ' · 修订 <code title="' + esc(rev) + '">' + esc(rev.slice(0, 12)) + '…</code>' : ''); }).join('；') : '未关联到具体笔记（只记录到上列证据引用）';
    const fragments = Array.isArray(rec.fragments) ? rec.fragments : [];
    const fragHtml = rec.fragmentsRecorded === true ? (fragments.length ? fragments.map(f => esc(text(f.label, 180) || text(f.ref, 140)) + (f.label && f.ref ? ' <code>' + esc(text(f.ref, 140)) + '</code>' : '')).join('；') : '有记录，但片段清单为空') : '本轮未记录查看片段';
    const prev = rec.previousProgress; const prevHtml = prev && typeof prev === 'object' ? fmtTime(prev.at) + ' · ' + esc(text(prev.text, 260)) : '窗口内无更早的已核验进展';
    const outcome = text(rec.outcomeLabel || rec.outcome || '未结算', 80); const cost = money(rec.costCny);
    const stop = text(rec.nextOrStop || rec.stopReason || rec.nextStep || '', 340) || '记录未保存下一步或停止原因';
    return '<details class="aq-record" data-activity-record="' + esc(id) + '"><summary><b>' + esc(text(rec.title, 110) || '未命名活动') + '</b><span class="aq-pill">' + esc(outcome) + '</span><span>' + esc(fmtTime(rec.at)) + '</span><span>' + esc(cost) + '</span></summary>' +
      '<ol class="aq-trace">' +
      '<li><b>起点 · 卡片/问题：</b>' + esc(text(rec.title, 110) || '未命名活动') + (rec.question ? ' — ' + esc(text(rec.question, 260)) : ' — 未记录问题') + '</li>' +
      '<li><b>选题依据：</b>' + esc(text(rec.basis?.summary, 320) || '未记录选题依据') + '</li>' +
      '<li><b>上次进度：</b>' + prevHtml + '</li>' +
      '<li><b>看了哪些片段：</b>' + fragHtml + '</li>' +
      '<li><b>本轮证据：</b>' + evidenceHtml + '</li>' +
      '<li><b>更新哪条笔记：</b>' + notesHtml + '</li>' +
      '<li><b>下一步或停止原因：</b>' + esc(stop) + '</li>' +
      '<li><b>实际花费：</b>' + esc(cost) + ' · ' + esc(String(Number(rec.modelCalls) || 0)) + ' 次模型请求 · ' + esc(String(Number(rec.durationMs) || 0)) + ' ms</li>' +
      '</ol></details>';
  }).join('') : '<p class="aq-muted">暂无样本（窗口内没有已结算的自主活动）。</p>';
  const resourcesHtml = r ? (r.available === false ? '<div class="aq-resource" data-resource-board="1"><b>备份与磁盘：</b>暂时读不到备份根；未用估算冒充实时数据。</div>' : '<div class="aq-resource" data-resource-board="1">' +
    '<div><b>最近备份：</b>' + esc(fmtTime(r.lastBackupAt)) + ' · <b>可恢复批次：</b>' + esc(countText(r.recoverableBatches)) + ' <span class="aq-muted">（只读核验完成标记与清单，不运行恢复）</span></div>' +
    '<div><b>' + esc(text(r.drive, 8) || '数据盘') + '盘余量：</b>' + esc(fmtBytes(r.freeBytes)) + (r.totalBytes!==null&&r.totalBytes!==undefined&&Number.isFinite(Number(r.totalBytes)) ? ' / ' + esc(fmtBytes(r.totalBytes)) : '') + ' · <b>近 7 天增长：</b>' + (r.sevenDayGrowthBytes === null || r.sevenDayGrowthBytes === undefined ? '无法完整计算' : esc(fmtBytes(r.sevenDayGrowthBytes))) + (r.sevenDayGrowthKnown === false ? ' <span class="aq-muted">（有损坏或未检查批次）</span>' : '') + '</div>' +
    '<div><b>只读候选：</b>' + esc(countText(r.retentionCandidateBatches ?? r.retention?.candidateBatches)) + ' <span class="aq-muted">（保留每角色最新 ' + esc(String(Number(r.keep ?? r.retention?.keepPerRole) || 14)) + ' 批；只提示，绝不自动删除）</span></div>' +
    (r.planningHint?.label ? '<div class="aq-muted">' + esc(text(r.planningHint.label, 200)) + '</div>' : '') + '</div>') : '<div class="aq-resource" data-resource-board="1"><b>备份与磁盘：</b>资源快照不可用。</div>';
  return '<section class="card aq-board" data-activity-board="1">' + style + '<h3>自主活动质量</h3><p class="aq-muted">仅当前角色；只读汇总 7 天记录。好奇与休息都允许：没有新结果可正常结束，不写空笔记，不为分数打扰用户。' + (q ? '费用合计 ' + esc(money(q.costCny)) + ' / ' + esc(countText(q.modelCalls)) + ' 次模型请求。' : '') + '</p>' + (q ? '<div class="aq-grid">' + stats + '</div>' + trend : '<p class="aq-muted">暂无样本（尚未收到当前角色的活动质量汇总）。</p>') + '<div class="aq-records"><h4>最近活动记录（点开可追踪证据链）</h4>' + recordHtml + '</div>' + resourcesHtml + '</section>';
}
