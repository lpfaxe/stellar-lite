import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { handleLifeRoutes } from '../console/routes/life.js';
import { renderLifeActions, actionRequest } from '../console/public/js/pages/life-actions.js';

const snapshot={ok:true,enabled:true,mode:'active',publishEnabled:false,nextAt:Date.now()+60000,counts:{observed:1,drafts:1,contactConfirmed:1,contactUnknown:2,contactFailed:0,positive:1,negative:0,replies:0},observations:[{title:'<img src=x onerror=1>',url:'javascript:alert(1)',kind:'bili',watched:false}],drafts:[{id:'d"<',text:'<script>draft</script>',status:'pending'}],notifications:[{id:'n1',status:'confirmed'},{id:'n2',status:'unknown'}]};
let calls=[];
const app={lifeActionLoop:{snapshot:()=>snapshot,approveDraft:async p=>(calls.push(['publish',p]),{ok:true}),recordExplicitFeedback:async p=>(calls.push(['feedback',p]),{ok:true})},updateConfig(p){calls.push(['config',p]);return p;}};
async function req(method,body,opts={}){
  let status,out;const res={headersSent:false,writeHead(s){status=s},end(x){out=JSON.parse(String(x));}};
  const request=Readable.from(body===undefined?[]:[Buffer.from(JSON.stringify(body))]);request.method=method;
  let gated=0; const auth={requireLocalOrAllowedWrite(){gated++;if(opts.deny){res.writeHead(403);res.end(JSON.stringify({ok:false}));return false;}return true;}};
  const handled=await handleLifeRoutes({req:request,res,url:new URL('http://127.0.0.1/api/life/actions'),app:opts.app??app,auth});
  assert.equal(handled,true);
  return {status,body:out,gated};
}
let x=await req('GET');assert.equal(x.status,200);assert.deepEqual(x.body,snapshot);assert.equal(x.gated,0);
x=await req('GET',undefined,{app:{}});assert.equal(x.body.enabled,false);assert.equal(x.body.mode,'off');
calls=[];x=await req('POST',{action:'enableControlled',confirm:true},{deny:true});assert.equal(x.status,403);assert.deepEqual(calls,[]);assert.equal(x.gated,1);
x=await req('POST',{action:'enableControlled'});assert.equal(x.status,400);assert.deepEqual(calls,[]);
x=await req('POST',{action:'enableControlled',confirm:true});assert.equal(x.status,200);assert.deepEqual(calls,[['config',{life:{actionLoop:{enabled:true,mode:'active',browseEnabled:true,contactEnabled:true,draftEnabled:true,publishEnabled:false}}}]]);
calls=[];x=await req('POST',{action:'disable',confirm:true});assert.equal(x.status,200);assert.deepEqual(calls,[['config',{life:{actionLoop:{enabled:false,contactEnabled:false}}}]]);
calls=[];x=await req('POST',{action:'publishDraft',id:'d1'});assert.equal(x.status,400);assert.deepEqual(calls,[]);
x=await req('POST',{action:'publishDraft',id:'d1',confirm:true});assert.equal(x.status,200);assert.deepEqual(calls,[['publish',{id:'d1',confirmed:true}]]);
calls=[];x=await req('POST',{action:'feedback',id:'n1',kind:'positive',confirm:true});assert.equal(x.status,200);assert.deepEqual(calls,[['feedback',{id:'n1',kind:'positive',confirmed:true}]]);
x=await req('POST',{action:'feedback',id:'n1',kind:'arbitrary',confirm:true});assert.equal(x.status,400);
x=await req('POST',{action:'enableControlled',confirm:true},{app:{lifeActionLoop:{},updateConfig(){throw new Error('private_token=bad')}}});assert.equal(x.status>=400,true);assert.ok(!JSON.stringify(x.body).includes('private_token'));
const html=renderLifeActions(snapshot);assert.match(html,/生活行动/);assert.match(html,/未观看/);assert.match(html,/回执未知/);assert.match(html,/&lt;script&gt;draft&lt;\/script&gt;/);assert.ok(!html.includes('<script>'));assert.ok(!html.includes('href="javascript:'));assert.doesNotMatch(html,/data-life-action="publishDraft"/);assert.match(html,/data-life-action="feedback"/);assert.doesNotMatch(html,/data-life-action="feedback"[^>]*data-id="n2"/);
assert.match(renderLifeActions({...snapshot,publishEnabled:true}),/data-life-action="publishDraft"/);
assert.match(renderLifeActions(null),/不可用/);
assert.match(renderLifeActions({...snapshot,lastAction:{kind:'contact',status:'unknown',at:Date.now()}}),/最近行动：主人联系 · 回执未知/);
assert.deepEqual(actionRequest('enableControlled'),{action:'enableControlled',confirm:true});
assert.deepEqual(actionRequest('feedback','n1','negative'),{action:'feedback',id:'n1',kind:'negative',confirm:true});
calls=[];x=await req('POST',{action:'setTopics',topics:['化学实验','Python 3','化学实验'],confirm:true});assert.equal(x.status,200);assert.deepEqual(calls,[['config',{life:{actionLoop:{publicTopics:['化学实验','Python 3']}}}]]);
calls=[];for(const topics of [['https://bad.example'],['QQ 123456'],['123-456'],['@private'],['x'],['x'.repeat(41)],Array(11).fill('化学')]){x=await req('POST',{action:'setTopics',topics,confirm:true});assert.equal(x.status,400);assert.deepEqual(calls,[]);}
x=await req('POST',{action:'setTopics',topics:[]});assert.equal(x.status,400);assert.deepEqual(calls,[]);
x=await req('POST',{action:'setTopics',topics:[],confirm:true});assert.equal(x.status,200);assert.deepEqual(calls,[['config',{life:{actionLoop:{publicTopics:[]}}}]]);
assert.match(renderLifeActions({...snapshot,publicTopics:['化学实验','Python 3']}),/化学实验/);
assert.match(renderLifeActions({...snapshot,publicTopics:[]}),/公开兴趣主题/);
assert.deepEqual(actionRequest('setTopics',['化学实验']),{action:'setTopics',topics:['化学实验'],confirm:true});
calls=[];x=await req('POST',{action:'allowDraftPublication',confirm:true},{deny:true});assert.equal(x.status,403);assert.deepEqual(calls,[]);
x=await req('POST',{action:'allowDraftPublication'});assert.equal(x.status,400);assert.deepEqual(calls,[]);
x=await req('POST',{action:'allowDraftPublication',confirm:true,qzoneRight:1});assert.equal(x.status,200);assert.deepEqual(calls,[['config',{life:{actionLoop:{publishEnabled:true}}}]]);
calls=[];x=await req('POST',{action:'disableDraftPublication',confirm:true});assert.equal(x.status,200);assert.deepEqual(calls,[['config',{life:{actionLoop:{publishEnabled:false}}}]]);
assert.match(renderLifeActions(snapshot),/data-life-action="allowDraftPublication"/);
assert.match(renderLifeActions({...snapshot,publishEnabled:true}),/data-life-action="disableDraftPublication"/);
assert.deepEqual(actionRequest('allowDraftPublication'),{action:'allowDraftPublication',confirm:true});
assert.deepEqual(actionRequest('disableDraftPublication'),{action:'disableDraftPublication',confirm:true});
console.log('life-action-panel: API gates, controlled config, escaped UI, draft and feedback verified');
