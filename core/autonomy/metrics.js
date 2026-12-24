// 每角色自主观测：仅从各自脱敏日志聚合；零分母返回 null，不假造 0%。
import { buildActivityQuality } from './activity-quality.js';
const DAY=24*3600_000;
const round=(v,n=4)=>Number((Number(v)||0).toFixed(n));
export function percentile95(values=[]) {
  const xs=values.map(Number).filter(v=>Number.isFinite(v)&&v>=0).sort((a,b)=>a-b); if(!xs.length) return null;
  const idx=Math.ceil(0.95*xs.length)-1; return round(xs[Math.max(0,Math.min(xs.length-1,idx))],1);
}
export function buildAutonomyMetrics(entries=[], {now=Date.now(),windowDays=7,ownerChatLatencies=[],role='',life=null,budgetCounts=null,notes=null,skipCounts=null,backoffMs=null,recoveryMs=null,details=null}={}) {
  const days=Math.max(1,Math.min(30,Number(windowDays)||7)); const at=Number(now)||Date.now(); const from=at-days*DAY; const wantRole=String(role||'');
  const rows=(Array.isArray(entries)?entries:[]).filter(e=>e&&e.decision==='dispatched'&&e.outcome&&Number(e.at)>=from&&Number(e.at)<=at&&(!wantRole||String(e.role||'')===wantRole));
  const modelTurns=rows.filter(e=>Number(e.modelCalls)>0); const progress=rows.filter(e=>e.outcome==='progress'); const decisions=rows.filter(e=>e.outcome==='decision');
  const invalid=modelTurns.filter(e=>e.outcome!=='progress'&&e.outcome!=='decision');
  const noChange=rows.filter(e=>['no_action','acted','no_progress'].includes(e.outcome)); const failed=rows.filter(e=>e.outcome==='failed'); const unknown=rows.filter(e=>e.outcome==='unknown');
  const freeRows=rows.filter(e=>e.mode==='free');
  const byTurn=new Map(); for(const e of freeRows){ const k=String(e.turnId||'')||('anonymous:'+e.at+':'+e.projectId); if(!byTurn.has(k)) byTurn.set(k,e); }
  const turns=[...byTurn.values()]; const effective=turns.filter(e=>['progress','decision'].includes(e.outcome)); const progressOnly=turns.filter(e=>e.outcome==='progress'); const idle=turns.filter(e=>['no_action','acted','no_progress'].includes(e.outcome));
  const requestCount=rows.reduce((n,e)=>n+(Number(e.modelCalls)||0),0); const spent=rows.reduce((n,e)=>n+(Number(e.costCny)||0),0);
  let crossDayProjects=0; let duplicateEvidence=0; try { const all=Array.isArray(life?.data?.interests)?life.data.interests:[]; const want=String(role||''); for(const r of all){ if(want&&String(r.roleId||'')!==want) continue; const daysVerified=new Map(); for(const u of Array.isArray(r.updates)?r.updates:[]){ if(u&&u.verified===true&&Number(u.at)>0){ const dk=new Date(Number(u.at)).toLocaleDateString('en-CA'); if(!daysVerified.has(dk)) daysVerified.set(dk,new Set()); for(const ref of Array.isArray(u.evidenceRefs)?u.evidenceRefs:[]) daysVerified.get(dk).add(String(ref)); } } const dates=[...daysVerified.keys()]; if(dates.length>=2){ let same=false; const seen=new Set(); for(const d of dates){ const refs=[...daysVerified.get(d)]; if(refs.some(x=>seen.has(x))) same=true; for(const x of refs) seen.add(x); } if(!same) crossDayProjects+=1; } } duplicateEvidence=Number(life?.data?.workStats?.duplicateEvidenceReceipts)||0; } catch {}
  const v2={
    startedFreeTurns:turns.length,
    effectiveTurns:effective.length,
    effectiveTurnRate:turns.length?round(effective.length/turns.length):null,
    pureProgressTurns:progressOnly.length,pureProgressRate:turns.length?round(progressOnly.length/turns.length):null,
    idleTurns:idle.length,idleRate:turns.length?round(idle.length/turns.length):null,
    crossDayContinuationProjects:crossDayProjects,
    duplicateEvidenceReceipts:duplicateEvidence,
    costPerEffectiveTurn:effective.length?round(spent/effective.length,6):null,
    requestCount,
    proactiveSends:budgetCounts&&Number.isFinite(Number(budgetCounts.outboundConfirmed))?Number(budgetCounts.outboundConfirmed):null,
    sampleNote:turns.length?'':'暂无样本（已启动自由轮次为0）',
  };
  const quality=buildActivityQuality(entries,{now:at,windowDays:days,role:wantRole,life,notes,skipCounts,details,...(backoffMs!==null?{backoffMs}:{}),...(recoveryMs!==null?{recoveryMs}:{})});
  return { ok:true, quality, role:String(rows[0]?.role||''), windowDays:days, from, to:at, generatedAt:at,
    v2,
    turns:rows.length, modelTurns:modelTurns.length, modelCalls:modelTurns.reduce((s,e)=>s+(Number(e.modelCalls)||0),0), costCny:round(modelTurns.reduce((s,e)=>s+(Number(e.costCny)||0),0),6),
    progressTurns:progress.length, decisionTurns:decisions.length, invalidWakes:invalid.length, invalidWakeRate:modelTurns.length?round(invalid.length/modelTurns.length):null,
    noChangeTurns:noChange.length, failureTurns:failed.length, unknownTurns:unknown.length, ownerChatP95Ms:percentile95(ownerChatLatencies), ownerChatSamples:Array.isArray(ownerChatLatencies)?ownerChatLatencies.length:0,
    note:'无效唤醒率 = 有模型请求且既无宿主核验进展也无有效新决定的自由回合 / 有模型请求的自由回合；零分母无样本。v2有效轮次率 = 去重自由回合中宿主核验有progress或合法decision的轮次 / 已启动自由回合；同一轮两种产出只算一个有效轮次。' };
}
