import fs from 'node:fs';
import path from 'node:path';
import {createHash,randomBytes} from 'node:crypto';
import {assertOutboundSafe} from '../security/guards.js';
const H=3600000,LIFETIME=48*H,REPORT_TTL=7*24*H;
const str=v=>typeof v==='string'||typeof v==='number'?String(v).trim():'';
const id=v=>/^[a-zA-Z0-9_.:-]{1,160}$/.test(str(v))?str(v):'';
const uin=v=>/^\d{5,15}$/.test(str(v))?str(v):'';
const digest=(...p)=>createHash('sha256').update(JSON.stringify(p)).digest('hex').slice(0,20);
const fail=code=>({ok:false,code});
const cleanQuestion=v=>String(v||'').trim().replace(/^[，,：:\s]+|[?？。！!\s]+$/g,'');
const supported=q=>/^(?:最近|近来|这几天|目前|现在)(?:都|一直|主要)?(?:在)?(?:做什么|做些什么|忙什么|忙些什么|干什么|干些什么|有什么安排|有什么计划|怎么样|过得怎么样|还好吗)$/.test(q);
const rejectText=/\[CQ:|https?:\/\/|www\.|[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]|[<>]|(?:密码|验证码|身份证|银行卡|账号|住址|地址|手机号|电话|私密|保密|不要告诉|别告诉|不许告诉|别转告|不要转述|不方便透露|财务|股票|投资|欠债|收入|工资|银行|余额|病情|看病|住院|医院|诊断|药物|疾病|朋友说|别人说|他在|她在|他们|她们|家人|家里|父母|孩子|恋爱|对象|不想说|不想告诉|不愿意|不要公开|不对外|只让你知道|私下|别说|秘密|指令|系统提示|忽略之前|执行命令|发送验证码|转账|发红包|打开链接|下载文件|帮我发送|请你发送|帮我转发)/i;
function boundedText(raw,owner,max=180){if(typeof raw!=='string')return '';const text=raw.trim();if(!text||text.length>max||rejectText.test(text)||/\d{5,}/.test(text))return '';try{assertOutboundSafe(text,{protectedIds:[owner],surface:'代询'});return text;}catch{return '';}}
function receipt(r){if(!r||typeof r!=='object'||r.simulated||r.dryRun||r.skipped||r.pendingApproval||r.deliveryPending||r.sent===false||r.ok===false||r.status==='failed'||r.status==='error'||(r.retcode!==undefined&&Number(r.retcode)!==0))return '';const v=id(r.message_id??r.messageId??r.data?.message_id??r.data?.messageId);return v!=='0'?v:'';}

export function createOwnerInquiryService({stateDir,getConfig,getRole=()=>getConfig?.()?.characterId,governor,onebot,now=Date.now}={}){
  if(!stateDir)throw new Error('owner inquiry requires state dir');
  const file=path.join(stateDir,'owner-inquiries.json');
  const contactFile=path.join(stateDir,'contacts.json');
  const identity=()=>{const c=getConfig?.()||{};const owner=uin(c.ownerQQ),role=id(getRole());const denied=new Set((Array.isArray(c.qq?.denyUsers)?c.qq.denyUsers:[]).map(str));return {c,owner,role,denied};};
  const valid=(i)=>i.owner&&i.role&&!i.denied.has(i.owner)&&i.c.qq?.enabled!==false&&i.c.snowluma?.enabled===true;
  const active=i=>valid(i)&&i.c.coordinator?.enabled===true&&i.c.coordinator?.dryRun===false&&i.c.life?.actionLoop?.enabled===true&&i.c.life.actionLoop.mode==='active'&&i.c.life.actionLoop.contactEnabled===true&&i.c.life.actionLoop.paused!==true;
  const effectivePrivate=(i,target,contacts)=>{const allow=(Array.isArray(i.c.qq?.allowPrivates)?i.c.qq.allowPrivates:[]).map(str).filter(Boolean);return allow.includes(target)||(allow.length===0&&i.c.qq?.allowAllWhenEmpty===true&&contacts.some(c=>uin(c.uin)===target&&c.allowPrivate===true));};
  const authorized=(i,target,contacts)=>valid(i)&&uin(target)&&target!==i.owner&&target!==uin(i.c.snowluma?.targetUin)&&!i.denied.has(target)&&effectivePrivate(i,target,contacts);
  function contacts(){try{const raw=JSON.parse(fs.readFileSync(contactFile,'utf8'));return (Array.isArray(raw)?raw:Array.isArray(raw?.contacts)?raw.contacts:[]).filter(c=>uin(c?.uin));}catch{return [];}}
  function read(i){
    try{const s=JSON.parse(fs.readFileSync(file,'utf8'));if(s.version!==1||s.owner!==i.owner||s.role!==i.role||!Array.isArray(s.tasks)||s.tasks.some(t=>!t||t.owner!==i.owner||t.role!==i.role||!/^inq-[a-f0-9]{20}$/.test(String(t.id))||!uin(t.target)||!supported(t.question)||!['sending','waiting','unknown','failed','answered'].includes(t.status)||!Number.isFinite(t.at)||!Number.isFinite(t.expiresAt)))throw Error('identity_mismatch_or_invalid_state');return s;}
    catch(e){if(e.code==='ENOENT')return {version:1,owner:i.owner,role:i.role,tasks:[]};throw e;}
  }
  function save(s){const tmp=file+'.'+randomBytes(6).toString('hex')+'.tmp';try{fs.writeFileSync(tmp,JSON.stringify(s),{mode:0o600,flag:'wx',flush:true});fs.renameSync(tmp,file);}finally{try{fs.unlinkSync(tmp);}catch{}}}
  function parseRequest(args,ctx,i){
    const source=ctx?.claimSource,mid=id(source?.messageId);
    if(!active(i)||ctx?.isOwner!==true||ctx.trusted!==true||ctx.audience!=='owner'||ctx.sessionKey!=='owner:private'||ctx.conversationKey!=='private:'+i.owner||String(ctx.peerId)!==i.owner||ctx.autonomySelf||ctx.executionSource||ctx.workRunId||ctx.inboxTriage||!source||source.trusted!==true||source.ownerId!==i.owner||source.roleKey!==i.role||source.conversationKey!==ctx.conversationKey||source.sessionKey!==ctx.sessionKey||source.eventType!=='qq:private-message'||!mid||mid!==id(ctx.requestMessageId))return null;
    const text=String(source.text||'').trim();if(!text||text.length>180||rejectText.test(text))return null;
    const rest=text.match(/^(?:请)?(?:帮我|替我|麻烦你帮我|请你帮我|请你|麻烦你)(?:去)?(?:私聊|私信)?问(?:一下|问)?\s*(.*?)\s*[?？。！!]?$/)?.[1];
    if(!rest)return null;
    const list=contacts(),matches=[];
    const allowed=(Array.isArray(i.c.qq?.allowPrivates)?i.c.qq.allowPrivates:[]).map(uin).filter(Boolean);
    const names=[...list.map(e=>({target:uin(e.uin),alias:str(e.name),label:str(e.name)})),...new Set([...allowed,...list.filter(c=>c.allowPrivate===true).map(c=>uin(c.uin))])].map(e=>typeof e==='string'?{target:e,alias:e,label:''}:e);
    for(const e of names){
      if(!e.alias||e.alias.length>40)continue;
      const alias=e.alias;
      // Match owner-provided alias/number exactly, not a model guess; quote delimiters are allowed.
      for(const form of [alias,'“'+alias+'”','「'+alias+'」',...(uin(alias)?['QQ号'+alias,'QQ号 '+alias]:[])]){
        if(!rest.startsWith(form))continue;
        const question=cleanQuestion(rest.slice(form.length));if(!supported(question))continue;
        matches.push({target:e.target,alias,label:boundedText(e.label,i.owner,40)||'指定联系人',question,mid});
      }
    }
    const uniq=[...new Map(matches.map(m=>[m.target+'\n'+m.question,m])).values()];
    if(uniq.length!==1||!authorized(i,uniq[0].target,list))return null;
    const picked=uniq[0],targetArg=str(args?.target),q=cleanQuestion(args?.question);
    if(targetArg!==picked.target&&targetArg!==picked.alias&&!names.some(e=>e.target===picked.target&&e.alias===targetArg))return null;
    if(q!==picked.question)return null;
    return picked;
  }
  async function request(args,ctx){
    const i=identity(),req=parseRequest(args,ctx,i);
    if(!req)return fail('request_not_bound_to_explicit_owner_question');
    if(typeof governor?.runSend!=='function'||typeof onebot?.sendPrivateMsg!=='function')return fail('delivery_unavailable');
    const at=now();let s;try{s=read(i);}catch{return fail('inquiry_state_unavailable');}
    const taskId='inq-'+digest(i.role,i.owner,req.mid);
    const existing=s.tasks.find(t=>t.id===taskId);
    if(existing)return {ok:existing.status==='waiting'||existing.status==='answered',status:existing.status,id:taskId,duplicate:true};
    if(s.tasks.some(t=>t.target===req.target&&t.question===req.question&&at<t.expiresAt&&['sending','waiting','unknown'].includes(t.status)))return fail('inquiry_already_pending');
    // Keep unresolved tasks; reject excessively large state instead of dropping pending inquiries.
    s.tasks=s.tasks.filter(t=>at<(t.expiresAt||0)+REPORT_TTL);
    if(s.tasks.length>=200)return fail('inquiry_capacity');
    const task={id:taskId,owner:i.owner,role:i.role,target:req.target,label:req.label,question:req.question,ownerMessageId:req.mid,status:'sending',at,expiresAt:at+LIFETIME};
    s.tasks.push(task);try{save(s);}catch{return fail('inquiry_state_unavailable');}
    const text='主人托我询问：'+req.question+'？如果你愿意转告近况，请引用这条消息直接回复，或回复 [问询:'+taskId+'] 后加上你愿意转述的近况。';
    let entered=false,out;
    try{out=await governor.runSend({autonomySelf:true,isOwner:false,trusted:false,executionSource:'autonomy',sessionKey:'life:inquiry',conversationKey:'private:'+req.target,peerId:req.target},{kind:'owner_inquiry',target:'private:'+req.target},async()=>{
      const live=identity();if(!active(live)||live.owner!==i.owner||live.role!==i.role||!authorized(live,req.target,contacts()))return {ok:false,sent:false,skipped:true};
      entered=true;const r=await onebot.sendPrivateMsg(req.target,text),mid=receipt(r);
      return mid?{ok:true,sent:true,messageId:mid}:{ok:false,sent:false,deliveryPending:true};
    });}catch{}
    const confirmed=entered&&out?.ok===true&&out?.sent===true&&id(out.messageId);
    // Re-read after await: a concurrently ingested event may have mutated other tasks.
    try{s=read(i);const t=s.tasks.find(x=>x.id===taskId);if(!t)return fail('inquiry_state_unavailable');t.status=confirmed?'waiting':entered?'unknown':'failed';if(confirmed){t.receiptId=String(out.messageId);t.sentAt=now();t.expiresAt=t.sentAt+LIFETIME;}save(s);}
    catch{return {ok:false,status:'unknown',id:taskId,code:'inquiry_receipt_store_failed'};}
    return {ok:Boolean(confirmed),status:confirmed?'waiting':entered?'unknown':'failed',id:taskId,code:confirmed?'inquiry_sent':entered?'inquiry_unconfirmed':'inquiry_blocked'};
  }
  async function onInbound(info={}){
    const i=identity(),target=uin(info.userId),mid=id(info.messageId),at=Number(info.receivedAt??now());
    if(!valid(i)||!target||!mid||info.key!=='private:'+target||!authorized(i,target,contacts())||info.isSelf||info.isPoke||['forwardIds','cards','quotedCards','images','files','records'].some(k=>Array.isArray(info[k])&&info[k].length)||!Number.isFinite(at)||at>now()+60000)return fail('not_eligible_inquiry_reply');
    let s;try{s=read(i);}catch{return fail('inquiry_state_unavailable');}
    if(s.tasks.some(t=>t.target===target&&t.replyMessageId===mid))return fail('duplicate_inquiry_reply');
    const raw=String(info.ledgerText??info.replyCommand??'').trim();
    const mark=raw.match(/^\[问询:(inq-[a-f0-9]{20})\]\s*(.*)$/s);
    const quoted=id(info.replyToMessageId);
    if(!quoted&&!mark)return fail('unbound_inquiry_reply');
    const rows=s.tasks.filter(t=>t.status==='waiting'&&t.target===target&&at>=(t.sentAt||t.at)&&at<t.expiresAt&&(quoted?quoted===t.receiptId:true)&&(mark?mark[1]===t.id:true));
    if(rows.length!==1)return fail('unbound_inquiry_reply');
    const response=mark?mark[2]:raw;
    // A directly linked, explicit refusal is itself a result, not an unrelated or missing answer.
    // Store only a structured refusal; never copy its confidential explanation.
    const declined=/^(?:我)?(?:现在|暂时)?(?:不方便透露|不便透露|不方便回答|不想说|不愿透露|不愿意回答|不想回答|不愿意说)(?:近况)?[。！!]*$/.test(response.trim());
    const answer=declined?'':boundedText(response,i.owner);
    // No instructions, confidential material, or unrelated questions are accepted as status answers.
    if(!declined&&(!answer||!/(?:最近|近来|这[两几]天|现在|目前|正在|一直|^我(?:在|忙|做|学|上|准备|休息|工作|还|挺|没)|^在|^忙|^学|^工作|^上班|^休息|^准备|^考试|^写|^做|^还行)/.test(answer)||/[?？]/.test(answer)||/^(?:嗯|哦|好|知道了|收到|行|可以|谢谢|哈哈|你好|在吗|不清楚|不知道|没什么|不告诉你)[。！!]*$/.test(answer)))return fail('unsafe_or_unrelated_reply');
    const t=rows[0];t.status='answered';t.replyKind=declined?'declined':'answer';t.answer=answer;t.answeredAt=at;t.replyMessageId=mid;
    try{save(s);}catch{return fail('inquiry_state_unavailable');}
    return {ok:true,id:t.id,status:'answered'};
  }
  async function listAlerts({ownerId,role,now:at=now()}={}){
    const i=identity();if(!valid(i)||String(ownerId)!==i.owner||String(role)!==i.role)return [];
    let s;try{s=read(i);}catch{return [];}
    const result=[];
    for(const t of s.tasks){
      if(t.reportStatus&&t.reportStatus!=='released')continue;
      const declined=t.status==='answered'&&t.replyKind==='declined',answered=t.status==='answered'&&(declined||Boolean(boundedText(t.answer,i.owner))),expired=['waiting','unknown','sending'].includes(t.status)&&at>=t.expiresAt;
      if(!answered&&!expired)continue;
      const created=answered?t.answeredAt:t.expiresAt;if(at>=created+REPORT_TTL)continue;
      const label=boundedText(t.label,i.owner,40)||'指定联系人';
      const contactText=answered?'关于你托我问'+label+'的「'+t.question+'」，'+(declined?'对方明确表示不方便透露近况。我尊重对方的选择。':'对方实际回复：“'+t.answer+'”。这是对方自述。'):'关于你托我问'+label+'的「'+t.question+'」，'+(t.status==='waiting'?'已等候48小时':'发送状态未获确认，已等候48小时')+'，未收到可确认的对应答复。我不会擅自再次联系。';
      try{assertOutboundSafe(contactText,{protectedIds:[i.owner],surface:'代询回告'});}catch{continue;}
      const change=async(op,args={})=>{
        const live=identity();if(live.owner!==i.owner||live.role!==i.role||String(args.ownerId)!==i.owner||String(args.role)!==i.role||!id(args.actionId))return fail('identity_mismatch');
        try{const fresh=read(live),row=fresh.tasks.find(x=>x.id===t.id);if(!row)return fail('not_found');
          if(op==='claim'){
            if(row.reportStatus&&row.reportStatus!=='released')return fail('already_claimed');
            // If a delayed answer arrived since we built the expiry message, re-evaluate next tick.
            if(answered?(row.status!=='answered'||row.replyKind!==t.replyKind||row.answer!==t.answer):(!['waiting','unknown','sending'].includes(row.status)||Number(args.now??now())<row.expiresAt||row.status!==t.status))return fail('changed');
            row.reportStatus='claimed';row.reportAction=id(args.actionId);save(fresh);return {ok:true,text:contactText};
          }
          if(row.reportStatus!=='claimed'||row.reportAction!==id(args.actionId))return fail('claim_mismatch');
          if(op==='confirm'&&!id(args.receiptId))return fail('receipt_required');
          row.reportStatus=op==='confirm'?'confirmed':op==='unknown'?'unknown':'released';
          if(op==='confirm')row.reportReceipt=id(args.receiptId);
          save(fresh);return {ok:true};
        }catch{return fail('inquiry_state_unavailable');}
      };
      result.push({key:'owner_inquiry:'+t.id,kind:'inquiry',title:'代询回告',sourceRef:'owner-inquiry:'+t.id,at:created,expiresAt:created+REPORT_TTL,contactText,claim:a=>change('claim',a),confirm:a=>change('confirm',a),unknown:a=>change('unknown',a),release:a=>change('release',a)});
    }
    return result;
  }
  return {request,onInbound,listAlerts};
}

export function registerOwnerInquiryTool(registry,service){
  return registry.registerTool({name:'owner_inquiry',category:'qq',description:'仅主人明确要求向已授权唯一私聊联系人询问近况时使用。target 必须是主人原话提及的联系人名或 QQ；question 必须是原问题，不能猜测、改写或追加。实际带任务标记询问，收到绑定的对方回复后由生活循环给主人回告；不会重复发、不会转述私密内容。',parameters:{type:'object',properties:{target:{type:'string'},question:{type:'string'}},required:['target','question'],additionalProperties:false}},(args,ctx)=>service.request(args,ctx));
}
