// Only plain owner chat can use the gap while a media tool is awaiting I/O.
export function isAsideText(m) {
  const s=String(m?.plain || '').trim();
  return !!s && s.length<=300 && !!m.messageId && !m.isPoke && !m.replyToMessageId && !m.replyToText
    && ![m.files,m.images,m.records,m.cards,m.forwardIds].some(v=>v?.length)
    && (/^(?:现在|当前)?进度(?:如何|怎么样|呢)?[？?！!。]*$/.test(s) || !/^(?:[/!！#]|同意|拒绝|批准|驳回|回复\s+q-)|https?:|www\.|\[CQ:|\bBV\w+|\.pdf|账[本单]|核对|对账|流水|财务|转账|取消|停止|暂停|终止|别做|不用了|改成|纠正|重[做算试]|提醒|定时|记录|查|搜索|搜一下|帮我|打开|转发|发给|下载|上传|处理|执行|工具|设[置定]|文件|附件|链接|视频|音频|图片|笔记|表格|保存|删除|阅读|记住|画一|截[取图]|进度|总结|翻译|[0-9]+[:：][0-9]+/i.test(s));
}

function eligible(t,cfg) {
  return cfg?.characterId==='vela' && !!cfg.ownerQQ && cfg.qq?.enabled!==false
    && cfg.qq?.mediaAside!==false && cfg.snowluma?.enabled===true
    && t.category==='qq' && t.sessionKey==='owner:private' && t.audience==='owner'
    && t.eventType?.startsWith('qq:') && t.requestMessageId && t.ownerChat===true
    && t.isOwner===true && t.trusted===true && String(t.peerId)===String(cfg.ownerQQ)
    && t.conversationKey==='private:'+cfg.ownerQQ && !t.workRunId && !t.autonomySelf
    && !t.executionSource && (!t.executionPrincipal || t.executionPrincipal==='owner')
    && !t.inboxTriage && !t.extraImages?.length && t.toolsEnabled!==false;
}

// One foreground turn at a time. Only take the head of the existing FIFO.
// The waiting parent joins the in-flight reply before resuming its own model.
export function mediaWindow(bus, parent, turn) {
  const loop=bus.agentLoop, key=parent.sessionKey;
  if(key!=='owner:private'||!eligible(parent,loop.getConfig?.())) return null;
  const abort = new AbortController();
  const history=[], seen=new Set([String(parent.requestMessageId)]);
  let running=null, closed=false, count=0;
  function head() {
    if(closed || abort.signal.aborted || parent.signal?.aborted || count>=6 || bus._draining || bus.isStopped() || bus.activeTurns.get(key)!==turn) return;
    const q=bus.queues.get(key), task=q?.[0]?.task;
    const media=[...turn.tools.values()].find(t=>t.kind!=='other');
    if(!task || task.signal?.aborted || !media || !eligible(task,loop.getConfig()) || task.conversationKey!==parent.conversationKey
      || task.asideText!==true || task.cards?.length || task.extraImages?.length || task.onStreamEvent
      || seen.has(String(task.requestMessageId))) return;
    return {q,task,media};
  }
  async function drain() {
    let next;
    while((next=head())) {
      const {q,task,media}=next;
      const entry=q.shift();
      seen.add(String(task.requestMessageId)); count++;
      turn.chatting=true;
      const deadline=AbortSignal.timeout(15000);
      const signals=[abort.signal,deadline,parent.signal,task.signal].filter(x=>x instanceof AbortSignal);
      const signal=AbortSignal.any(signals);
      const authorized=()=>!bus.isStopped() && !abort.signal.aborted && !parent.signal?.aborted
        && !task.signal?.aborted && eligible(task,loop.getConfig());
      const valid=()=>authorized() && !deadline.aborted;
      let result;
      try {
        result=await loop.run({...task,maxRounds:1,signal,observeTool:null,onQqReply:null,
          mediaAside:{history,valid,kind:media.kind,started:media.started}});
      } catch {
        result={ok:false,code:'aside_error'};
        bus.logger?.warn('brain','qq.aside_error',{});
      } finally { turn.chatting=false; }
      // A deferral is permitted only before any send attempt.
      if(result?.deferBeforeSend===true) {
        if(authorized()) q.unshift(entry);
        else entry.resolve({ok:false,blocked:true,code:'aside_cancelled'});
        break;
      }
      entry.resolve(result);
    }
  }
  const pump=()=>{
    if(running || !head()) return;
    running=Promise.resolve().then(drain).finally(()=>{running=null;});
  };
  return {
    pump,
    abort:()=>abort.abort(),
    join:()=>running,
    async finish() {
      closed=true;
      await running;
      if(history.length) {
        try { loop.sessionStore.appendMessages(key,history); }
        catch { bus.logger?.warn('brain','qq.aside_history_failed',{count:history.length}); }
      }
    },
  };
}
