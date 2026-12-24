import { sendJson, readJsonBody } from '../http-util.js';
import { buildAutonomySummary } from '../../core/autonomy/summary.js';

const offActions=()=>({ok:true,enabled:false,mode:'off',counts:{},drafts:[],observations:[],notifications:[],publicTopics:[]});
async function handleActions({req,res,app,auth}){
  try{
    if(req.method==='GET')return sendJson(res,200,typeof app.lifeActionLoop?.snapshot==='function'?await app.lifeActionLoop.snapshot():offActions());
    if(req.method!=='POST')return sendJson(res,405,{ok:false,message:'仅支持 GET 或 POST'});
    if(!auth.requireLocalOrAllowedWrite(req,res))return true;
    const b=await readJsonBody(req,16384);
    if(!b||b.confirm!==true||typeof b.action!=='string')return sendJson(res,400,{ok:false,message:'需要明确确认操作'});
    if(b.action==='setTopics'){
      if(typeof app.updateConfig!=='function'||!app.lifeActionLoop)return sendJson(res,503,{ok:false,message:'生活行动服务不可用'});
      if(!Array.isArray(b.topics)||b.topics.length>10||b.topics.some(v=>typeof v!=='string'))return sendJson(res,400,{ok:false,message:'请提供至多10个公开兴趣主题'});
      const topics=[];
      for(const raw of b.topics){
        const t=raw.trim().replace(/ +/g,' ');
        if(!/^[\p{Script=Han}A-Za-z0-9 -]{2,40}$/u.test(t)||!/[\p{Script=Han}A-Za-z0-9]/u.test(t)||/\d{5,}/.test(t.replace(/[ -]/g,''))||/(?:QQ号|微信号|手机号|身份证|银行卡|密码|private account|account id|phone number)/i.test(t))return sendJson(res,400,{ok:false,message:'主题须为2–40字公开兴趣，只可用中文、英文字母、数字、空格及连字符，不含私密账号、长号码或网址'});
        if(!topics.some(v=>v.toLowerCase()===t.toLowerCase()))topics.push(t);
      }
      await app.updateConfig({life:{actionLoop:{publicTopics:topics}}});return sendJson(res,200,{ok:true});
    }
    if(b.action==='allowDraftPublication'||b.action==='disableDraftPublication'){
      if(typeof app.updateConfig!=='function'||!app.lifeActionLoop)return sendJson(res,503,{ok:false,message:'生活行动服务不可用'});
      await app.updateConfig({life:{actionLoop:{publishEnabled:b.action==='allowDraftPublication'}}});return sendJson(res,200,{ok:true});
    }
    if(b.action==='enableControlled'||b.action==='disable'){
      if(typeof app.updateConfig!=='function'||!app.lifeActionLoop)return sendJson(res,503,{ok:false,message:'生活行动服务不可用'});
      const actionLoop=b.action==='enableControlled'?{enabled:true,mode:'active',browseEnabled:true,contactEnabled:true,draftEnabled:true,publishEnabled:false}:{enabled:false,contactEnabled:false};
      await app.updateConfig({life:{actionLoop}});return sendJson(res,200,{ok:true});
    }
    if(typeof b.id!=='string'||!b.id.trim()||b.id.length>256)return sendJson(res,400,{ok:false,message:'缺少有效记录标识'});
    let outcome;
    if(b.action==='publishDraft'&&typeof app.lifeActionLoop?.approveDraft==='function')outcome=await app.lifeActionLoop.approveDraft({id:b.id,confirmed:true});
    else if(b.action==='feedback'&&['positive','negative'].includes(b.kind)&&typeof app.lifeActionLoop?.recordExplicitFeedback==='function')outcome=await app.lifeActionLoop.recordExplicitFeedback({id:b.id,kind:b.kind,confirmed:true});
    else return sendJson(res,400,{ok:false,message:'不支持的生活行动操作'});
    if(outcome?.ok!==true)return sendJson(res,409,{ok:false,message:'未确认操作成功，请核对记录、权限和门禁'});
    return sendJson(res,200,{ok:true});
  }catch(e){return sendJson(res,e?.statusCode===413?413:e?.statusCode===400?400:500,{ok:false,message:'生活行动操作未完成，请核对配置与当前记录'});}
}
export async function handleLifeRoutes({req,res,url,app,auth}) {
  if (url.pathname==='/api/life/actions') return handleActions({req,res,app,auth});
  if (url.pathname==='/api/autonomy/summary') {
    if (req.method!=='GET') return sendJson(res,405,{ok:false,message:'仅支持 GET'});
    return sendJson(res,200,buildAutonomySummary(app));
  }
  if (url.pathname!=='/api/life') return false;
  try {
    if (req.method==='GET') return sendJson(res,200,app.life.snapshot());
    if (req.method!=='POST') return sendJson(res,405,{ok:false,message:'仅支持 GET 或 POST'});
    if (!auth.requireLocalOrAllowedWrite(req,res)) return true;
    const body=await readJsonBody(req,16384);
    if (!body || typeof body.action!=='string') return sendJson(res,400,{ok:false,message:'缺少操作'});
    const item=app.life.change(body);
    return sendJson(res,200,{ok:true,item});
  } catch (e) {
    const internal=!!e.code || e instanceof TypeError;
    return sendJson(res,internal?500:400,{ok:false,message:internal?'读写生活记录失败，请检查数据文件':e.message});
  }
}
