import { api } from '../api.js';
import { esc, fmtTime } from '../ui.js';

const time = n => n ? fmtTime(n) : '暂无记录';
const badge = state => state == null ? '未检测' : state ? '正常' : '异常';
const row = (label,value) => '<div class="list-item" style="flex-wrap:wrap;gap:6px"><span class="muted">'+esc(label)+'</span><b>'+esc(String(value))+'</b></div>';
const card = (title,body) => '<section class="card" style="min-width:0;overflow-wrap:anywhere"><h3>'+esc(title)+'</h3><div class="list">'+body+'</div></section>';
const note = text => '<p class="muted">'+esc(text)+'</p>';
function worker(x) {
  if (x.state === 'online') return (x.busy ? '忙碌' : '可达')+' · '+x.ms+' ms'+(x.queue ? ' · 排队 '+x.queue : '');
  return ({disabled:'未启用',invalid:'地址无效',unsupported:'自定义端点未探测',http_error:'HTTP 异常',unreachable:'不可达',mismatch:'响应身份不符'})[x.state] || '未知';
}

export function healthView(data, peers) {
  const {qq:q,availability:a,model:m} = data;
  const b = data.backup;
  const labels = {memory:'记忆',work:'工作台账',initiative:'自主活动',reminders:'提醒'};
  const backupLabel = {ok:'四库已校验',unknown:'未收到状态',invalid:'记录异常',stale:'检查已过期',failed:'上次检查失败',incomplete:'缺少数据库'};
  const checks = Object.entries(b.stores || {}).map(([key,good]) => row(labels[key],good?'已校验':'未覆盖')).join('');
  const list = (peers?.instances || []).map(p => row(
    p.name + (p.isCurrent ? ' · 当前' : ''),
    !p.online ? '控制台不可达' : !p.meta?.qq?.enabled || !p.meta?.qq?.snowlumaEnabled ? 'QQ 未启用' :
      p.meta?.qq?.wsConnected ? '控制台及 WS 在线' : '控制台在线 · WS 断开'
  )).join('');
  const healthy = q.state === 'online' && !data.stopped;
  return '<section class="card" style="margin-bottom:14px"><div class="card-head" style="flex-wrap:wrap"><div><h3>'+esc(data.name)+' · '+(data.stopped?'已急停':healthy?'QQ 正常':q.state==='disabled'?'QQ 未启用':'请检查连接')+'</h3>'+
    '<small class="muted">检测于 '+esc(time(data.at))+' · 每 30 秒刷新</small></div><button class="btn ghost sm" type="button" data-refresh>刷新</button></div>'+
    '<p role="status">'+esc(q.detail)+'</p></section>'+
    '<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,310px),1fr));gap:14px">'+
    card('角色与控制台', (list || note('无法获取其他角色状态'))+row('本实例运行时间',Math.floor(data.uptime/60)+' 分钟')+
      note('其他角色显示连接摘要。切换到对应实例可查看登录及心跳。'))+
    card('QQ 连接',row('OneBot HTTP 登录',badge(q.http))+row('WebSocket',badge(q.ws))+row('上次心跳',time(q.heartbeat))+
      row('上次断连',time(q.close))+row('最近关闭码',q.code || '暂无记录')+row('本进程重连',q.reconnects)+
      row('最近收到对话',time(q.incoming))+row('最近角色回复',time(q.outgoing)))+
    card('连接稳定性',row('24 小时 WS 在线率',a.availability24 == null ? '尚无样本' : a.availability24+'%')+
      row('已观测分钟',a.observed+' / 1440')+row('近 7 日掉线',a.faults+' 次')+
      row('平均恢复时间',a.meanRecoveryMinutes == null ? '尚无完整记录' : a.meanRecoveryMinutes+' 分钟')+
      (a.downSince ? row('本次离线始于',time(a.downSince)):'')+
      note(a.persistenceError?'采样记录写入失败，请检查日志目录。':a.sampling?'每分钟检查一次，仅计算有样本的时段。缺失的时间不计入在线率。':'当前没有后台采样。'))+
    card('模型与待处理事项',row('最近完成回合',time(m.lastAt))+row('最近未恢复故障',time(m.failureAt))+
      row('事件排队 / 失败',data.pending+' / '+data.failed)+row('等待补发',data.outbox)+row('待办提醒',data.reminders.pending||0)+
      row('提醒失败 / 结果未知',(data.reminders.failed||0)+' / '+(data.reminders.unknown||0))+
      note('读取实际回合记录，检查本身不调用模型。'))+
    card('音频服务',row('语音合成',worker(data.voice))+row('音效识别',worker(data.audio))+
      note('只检测服务状态。若不可达，请检查本机进程及音频反向转发。'))+
    card('本机回传备份',row('最近状态',backupLabel[b.state] || '未知')+row('最近检查',time(b.checkedAt))+
      row('最近成功快照',time(b.savedAt))+checks+
      row('恢复演练',b.rehearsalAt ? time(b.rehearsalAt)+(b.rehearsalOk?' · 通过':' · 未通过') : '未记录')+
      (b.stale ? note('超过 45 分钟未收到新状态。请检查本机运行情况与网络。') : '')+
      note('无变化时仅更新检查时间。可在 Windows 项目目录查看本机端口和备份。')+
      '<code>node scripts/health-local.mjs</code>'+note('演练命令只在临时副本中检查数据库，不启动消息投递。')+
      '<code>node scripts/rehearse-backup.mjs --record</code>'+note('演练结果将在下一轮回传检查时同步。'))+'</div>';
}

export function renderHealth(host) {
  const panel = document.createElement('div');
  panel.textContent = '正在检查通道与音频服务…';
  host.replaceChildren(panel);
  let running = false;
  async function refresh() {
    if (running || !panel.isConnected) return;
    running = true;
    try {
      const [data,peers] = await Promise.all([api.get('/api/health-plus'), api.get('/api/instances').catch(() => null)]);
      panel.innerHTML = healthView(data,peers);
    } catch (err) {
      panel.innerHTML = card('暂时无法检测',note(err.message)+'<button type="button" class="btn ghost sm" data-refresh>重试</button>');
    } finally { running = false; }
  }
  panel.addEventListener('click',event => { if(event.target.closest('[data-refresh]')) refresh(); });
  refresh();
  const timer = setInterval(() => { if (!document.hidden) refresh(); },30000);
  return () => clearInterval(timer);
}
