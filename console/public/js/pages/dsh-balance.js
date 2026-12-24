const stamp=t=>Number.isSafeInteger(t)?new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false}).format(t):'';
export function balanceBlock(){
  return '<section class="spend-today" data-dsh-balance aria-label="DeepSeek 账户余额"><span><b>DeepSeek 余额</b> <strong data-amount>—</strong></span><span data-note role="status">正在读取本机 DSH 观测…</span></section>';
}
export async function paintBalance(card,read,signal){
  const slot=card.querySelector('[data-dsh-balance]');if(!slot)return;
  const seq=String(Number(slot.dataset.seq||0)+1);slot.dataset.seq=seq;
  let s;try{s=await read('/api/ops/deepseek-balance',{signal});}catch{}
  if(signal?.aborted||slot.dataset.seq!==seq)return;
  const verified=s&&['fresh','stale'].includes(s.status)&&s.currency==='CNY'&&/^-?\d{1,13}\.\d{2,8}$/.test(s.amountText)&&Number.isSafeInteger(s.observedAt);
  slot.querySelector('[data-amount]').textContent=verified?'¥'+s.amountText:'—';
  slot.querySelector('[data-note]').textContent=!verified?'暂无可核实的人民币余额。请在 DSH 小鲸鱼中刷新。':
    (s.status==='stale'?'上次记录已过期，不触发提醒；请在 DSH 小鲸鱼中刷新。':s.low?'余额低于 ¥5；仅给主人私聊提醒。':'最近观测 · 低于 ¥5 时提醒。')+
    ' 采样：'+stamp(s.observedAt)+'（北京时间）';
}
