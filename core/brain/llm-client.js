const VALID_REASONING_EFFORTS = new Set(['none', 'low', 'medium', 'high', 'max']);

export function normalizeReasoningEffort(val) {
  const raw = String(val ?? '').trim().toLowerCase();
  if (!raw || raw === 'auto' || raw === 'default') return '';
  if (raw === 'off' || raw === 'disabled' || raw === 'false') return 'none';
  return VALID_REASONING_EFFORTS.has(raw) ? raw : '';
}

function parseRetryAfterMs(headerVal, maxMs = 5000) {
  const raw = String(headerVal || '').trim();
  if (!raw) return 0;
  const sec = Number(raw);
  if (Number.isFinite(sec) && sec >= 0) return Math.min(maxMs, Math.round(sec * 1000));
  const at = Date.parse(raw);
  if (Number.isFinite(at)) return Math.min(maxMs, Math.max(0, at - Date.now()));
  return 0;
}

function isRetryableStatus(status) {
  return status === 429 || (status >= 500 && status <= 599);
}

function isTimeoutError(err) {
  const code = String(err?.code || '');
  const msg = String(err?.message || '');
  return err?.isTimeout === true || err?.name === 'AbortError' || /超时/.test(msg) || code === 'ETIMEDOUT';
}

function isRetryableError(err) {
  if (!err) return false;
  if (err.retryable === false) return false;
  if (err.retryable === true) return true;
  if (err.name === 'AbortError' || err instanceof TypeError) return true;
  const code = String(err.code || err.cause?.code || '');
  if (/ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|UND_ERR/i.test(code)) return true;
  const msg = String(err.message || '');
  return /超时|fetch failed|network|socket|ECONN|ETIMEDOUT/i.test(msg);
}

function sleepAbortable(ms, signal) {
  if (!(ms > 0)) return Promise.resolve();
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (signal && onAbort) {
        try { signal.removeEventListener('abort', onAbort); } catch {}
      }
      resolve();
    };
    const onAbort = () => finish();
    const timer = setTimeout(finish, ms);
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}


function protocolError(message,retryable=false){
  return Object.assign(new Error(message),{code:'model.upstream_failed',retryable});
}

// Common safety gate for JSON replies and the assembled SSE reply. Tool execution
// requires a complete unique ID and object arguments, never a partial transport.
export function validateAssistantMessage(message,finishReason=''){
  if(!message||typeof message!=='object')throw protocolError('模型返回缺少 assistant message');
  if(message.tool_calls!=null&&!Array.isArray(message.tool_calls))throw protocolError('模型工具调用结构错误');
  const calls=message.tool_calls||[];
  if(calls.length&&finishReason&&!['tool_calls','function_call'].includes(finishReason))throw protocolError('工具调用未正常结束，未执行');
  if(!calls.length&&['tool_calls','function_call'].includes(finishReason))throw protocolError('工具结束标记缺少调用内容');
  const ids=new Set();
  for(const tc of calls){
    if(typeof tc?.id!=='string'||!tc.id.trim()||ids.has(tc.id)||typeof tc.function?.name!=='string'||!tc.function.name.trim()|| (tc.type&&tc.type!=='function'))throw protocolError('模型返回空或重复工具调用编号');
    ids.add(tc.id);
    let args;try{args=JSON.parse(tc.function.arguments)}catch{throw protocolError('模型工具参数不是完整 JSON 对象')}
    if(!args||typeof args!=='object'||Array.isArray(args))throw protocolError('模型工具参数不是完整 JSON 对象');
  }
  return message;
}

async function parseJsonReply(res,model,emit){
  let data;
  try{data=JSON.parse(await res.text())}catch{throw protocolError('模型返回非 JSON 响应',true)}
  const choice=data?.choices?.[0],message=choice?.message;
  const finishReason=choice?.finish_reason||(message?.tool_calls?.length?'tool_calls':'stop');
  validateAssistantMessage(message,finishReason);
  if(emit){emit('reasoning',message.reasoning_content);emit('content',message.content)}
  return {model:data.model||model,message,finishReason,usage:data.usage||{}};
}

async function parseSseReply(res,model,emit){
  const reader=res.body.getReader(),decoder=new TextDecoder('utf-8',{fatal:true});
  const calls=new Map();
  let buf='',data=[],content='',reasoning='',finishReason='',usage={},sawChoice=false,doneMarker=false;
  function processEvent(){
    if(!data.length)return;
    const payload=data.join('\n');data=[];
    if(payload.trim()==='[DONE]'){doneMarker=true;return}
    if(doneMarker)throw protocolError('流式终止后收到额外数据');
    let chunk;
    try{chunk=JSON.parse(payload)}catch{throw protocolError('模型流式数据不是完整 JSON',true)}
    if(!chunk||typeof chunk!=='object'||chunk.error)throw protocolError('模型流式响应包含错误');
    if(chunk.model)model=chunk.model;
    if(chunk.usage&&typeof chunk.usage==='object')usage=chunk.usage;
    const ch=chunk.choices?.[0];if(!ch)return;
    sawChoice=true;
    const delta=ch.delta||{};
    if(finishReason&&(delta.content||delta.reasoning_content||delta.tool_calls?.length))throw protocolError('模型在结束消息后追加内容');
    if(ch.finish_reason){if(finishReason&&ch.finish_reason!==finishReason)throw protocolError('模型流式结束状态冲突');finishReason=ch.finish_reason}
    if(typeof delta.reasoning_content==='string'&&delta.reasoning_content){reasoning+=delta.reasoning_content;emit('reasoning',delta.reasoning_content)}
    if(typeof delta.content==='string'&&delta.content){content+=delta.content;emit('content',delta.content)}
    if(Array.isArray(delta.tool_calls))for(const tc of delta.tool_calls){
      const idx=Number.isInteger(tc?.index)?tc.index:calls.size;
      if(idx<0||idx>127)throw protocolError('流式工具调用编号越界');
      const c=calls.get(idx)||{id:'',type:'function',function:{name:'',arguments:''}};
      if(tc.id)c.id+=String(tc.id);
      if(tc.type)c.type=String(tc.type);
      if(tc.function?.name)c.function.name+=String(tc.function.name);
      if(tc.function?.arguments)c.function.arguments+=String(tc.function.arguments);
      calls.set(idx,c);
    }
  }
  function line(rawLine){
    const s=rawLine.replace(/\r$/,'');
    if(!s){processEvent();return}
    if(s.startsWith('data:'))data.push(s.slice(5).replace(/^ /,''));
  }
  try{
    for(;;){
      const {done,value}=await reader.read();if(done)break;
      buf+=decoder.decode(value,{stream:true});
      const lines=buf.split('\n');buf=lines.pop()||'';
      for(const l of lines)line(l);
    }
    buf+=decoder.decode();if(buf)line(buf);
    processEvent();
    if(!sawChoice||(!doneMarker&&!finishReason))throw protocolError('模型流提前结束，缺少正常结束标记',true);
    const toolCalls=[...calls].sort((a,b)=>a[0]-b[0]).map(([,v])=>v);
    const message={role:'assistant',content:content||(toolCalls.length?null:''),...(reasoning?{reasoning_content:reasoning}:{}),...(toolCalls.length?{tool_calls:toolCalls}:{})};
    finishReason=finishReason||(toolCalls.length?'tool_calls':'stop');
    validateAssistantMessage(message,finishReason);
    return {model,message,finishReason,usage};
  }finally{
    try{await reader.cancel()}catch{}
    reader.releaseLock();
  }
}

export class LlmClient {
  constructor(cfg = {}, logger = null) {
    this.cfg = cfg;
    this.logger = logger;
  }

  getModelConfig() {
    const m = this.cfg.model || {};
    return {
      baseUrl: String(m.baseUrl || 'https://api.deepseek.com/v1').replace(/\/+$/, ''),
      model: String(m.model || 'dsv4.1').trim() || 'dsv4.1',
      apiKey: String(m.apiKey || process.env.STELLAR_LITE_API_KEY || process.env.DEEPSEEK_API_KEY || '').trim(),
      temperature: Number.isFinite(Number(m.temperature)) ? Number(m.temperature) : 0.7,
      maxTokens: Number(m.maxTokens) > 0 ? Number(m.maxTokens) : 2048,
      timeoutMs: Number(m.timeoutMs) > 0 ? Number(m.timeoutMs) : 90000,
      reasoningEffort: normalizeReasoningEffort(m.reasoningEffort),
    };
  }

  _buildChatRequest({ messages = [], tools = [], temperature, maxTokens, reasoningEffort } = {}) {
    const mc = this.getModelConfig();
    if (!mc.apiKey) {
      throw Object.assign(
        new Error('尚未配置模型 API Key（可在 Stellar Lite 控制台「大脑与上下文」设置，或设定环境变量 DEEPSEEK_API_KEY / STELLAR_LITE_API_KEY）'),
        { code: 'model.missing_api_key', status: 0, retryAfter: 0, attempts: 0, retryable: false, hint: '前往控制台或 config.json 填写模型 API Key' },
      );
    }

    const endpoint = `${mc.baseUrl}/chat/completions`;
    const body = {
      model: mc.model,
      messages,
      temperature: temperature ?? mc.temperature,
      max_tokens: maxTokens ?? mc.maxTokens,
    };
    if (Array.isArray(tools) && tools.length) {
      body.tools = tools;
      body.tool_choice = 'auto';
    }
    const effort = reasoningEffort !== undefined
      ? normalizeReasoningEffort(reasoningEffort)
      : mc.reasoningEffort;
    if (effort) {
      body.reasoning_effort = effort;
    }
    return { mc, endpoint, body };
  }


  chat(opts={}) { return this._request(opts,false); }

  chatStream(opts={}) { return this._request(opts,true); }

  async _request({messages=[],tools=[],temperature,maxTokens,reasoningEffort,signal,retryDelaysMs,onDelta=null,onReasoning=null,prepareAttempt=null},stream) {
    const backoffSchedule=Array.isArray(retryDelaysMs)?retryDelaysMs:[500,1500];
    const maxAttempts=backoffSchedule.length+1;
    const aborted=attempts=>Object.assign(new Error('模型请求已取消'),{code:'model.aborted',status:0,retryAfter:0,attempts,retryable:false});
    let lastErr;
    for(let attempt=1;attempt<=maxAttempts;attempt++){
      if(signal?.aborted)throw aborted(attempt-1);
      let reqArgs={messages,tools,temperature,maxTokens,reasoningEffort};
      if(typeof prepareAttempt==='function'){
        let next;
        try{next=await prepareAttempt({attempt,maxAttempts,stream})}
        catch(err){
          const wrapped=err instanceof Error?err:new Error(String(err));
          wrapped.code||='model.authorization_revoked';wrapped.retryable=false;wrapped.attempts??=attempt-1;throw wrapped;
        }
        if(next===false)throw Object.assign(new Error('模型请求授权已撤销，已中止'),{code:'model.authorization_revoked',status:0,retryAfter:0,attempts:attempt-1,retryable:false,authRevoked:true});
        if(next&&typeof next==='object')reqArgs={...reqArgs,...next};
      }
      if(signal?.aborted)throw aborted(attempt-1);
      const {mc,endpoint,body}=this._buildChatRequest(reqArgs);
      if(stream){body.stream=true;body.stream_options={include_usage:true}}
      const ctrl=new AbortController(),requestSignal=signal?AbortSignal.any([signal,ctrl.signal]):ctrl.signal;
      const timer=setTimeout(()=>ctrl.abort(Object.assign(new Error(`模型请求超时(${mc.timeoutMs}ms)`),{isTimeout:true})),mc.timeoutMs);
      let status=0,retryAfter=0,emittedAny=false;
      const emit=(kind,text)=>{
        if(typeof text!=='string'||!text)return;
        emittedAny=true;
        try{(kind==='reasoning'?onReasoning:onDelta)?.(text)}catch{}
      };
      try{
        const res=await fetch(endpoint,{method:'POST',headers:{'content-type':'application/json',...(stream?{accept:'text/event-stream, application/json'}:{}),authorization:`Bearer ${mc.apiKey}`},body:JSON.stringify(body),signal:requestSignal});
        status=res.status;retryAfter=status===429?parseRetryAfterMs(res.headers?.get?.('retry-after')):0;
        if(!res.ok){
          const rawText=await res.text(),retryable=isRetryableStatus(status);
          throw Object.assign(new Error(`模型接口报错 HTTP ${status}: ${rawText.slice(0,300)}`),{code:'model.upstream_failed',status,retryAfter,retryable,hint:retryable?'上游暂时拥堵或异常，可稍后重试':'请检查模型名称、BaseURL 与 API Key 权限'});
        }
        const ctype=String(res.headers?.get?.('content-type')||'').toLowerCase();
        const result=stream&&!ctype.includes('application/json')&&typeof res.body?.getReader==='function'
          ?await parseSseReply(res,mc.model,emit):await parseJsonReply(res,mc.model,stream?emit:null);
        if(signal?.aborted)throw aborted(attempt);
        return {...result,attempts:attempt};
      }catch(err){
        const wrapped=err instanceof Error?err:new Error(String(err));
        if(signal?.aborted)throw aborted(attempt);
        if(!wrapped.code||wrapped.code==='AbortError')wrapped.code='model.upstream_failed';
        wrapped.status??=status;wrapped.retryAfter??=retryAfter;
        wrapped.hint||='检查网络连通性、模型服务状态或稍后重试';wrapped.attempts=attempt;
        if(emittedAny)wrapped.retryable=false;
        lastErr=wrapped;
        const effectiveMax=isTimeoutError(wrapped)?Math.min(maxAttempts,2):maxAttempts;
        if(attempt<effectiveMax&&isRetryableError(wrapped)){
          const waitMs=Math.min(5000,Math.max(0,(wrapped.retryAfter||backoffSchedule[attempt-1]||500)+Math.floor(Math.random()*200)));
          this.logger?.warn('brain','llm.retry',{attempt,maxAttempts:effectiveMax,status:wrapped.status||0,waitMs,error:wrapped.message});
          // Release this attempt's timer before waiting for the next one.
          clearTimeout(timer);
          await sleepAbortable(waitMs,signal);
          continue;
        }
        throw wrapped;
      }finally{clearTimeout(timer)}
    }
    throw lastErr;
  }
}
