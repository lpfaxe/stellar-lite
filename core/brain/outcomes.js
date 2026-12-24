import { createHash } from 'node:crypto';

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const volatile = new Set(['now','elapsedMs','durationMs','fetchedAt','requestId','timestamp','checkedAt','__visionImages']);
function stable(v, depth = 0) {
  if (depth > 8) return null;
  if (Array.isArray(v)) return v.slice(0, 150).map(x => stable(x, depth+1));
  if (!v || typeof v !== 'object') return v;
  return Object.fromEntries(Object.keys(v).sort().filter(k => !volatile.has(k)).map(k => [k,stable(v[k],depth+1)]));
}

// Only digests are retained. Scope repeats to autonomous reads by session and target.
export class OutcomeTracker {
  constructor() { this.seen = new Map(); }
  classify({tool,action,args,result:r,session,autonomous,readOnly,now=Date.now()}) {
    if (r?.pendingApproval || r?.status === 'unknown' || r?.unknown === true) return 'uncertain';
    if (r?.skipped || r?.simulated || r?.dryRun || r?.deduped) return 'skipped';
    if (r?.ok === false || r?.success === false || r?.sent === false) return 'failed';
    if (tool === 'tool_help' || (tool === 'memory' && ['regions','catalog'].includes(action))) return 'passive';
    if (!readOnly) return 'progress';
    if (r?.found === false || r?.changed === false || r?.newCount === 0 || r?.count === 0 ||
        (Array.isArray(r) && !r.length) || ['items','results','entries'].some(k => Array.isArray(r?.[k]) && !r[k].length)) return 'empty';
    if (!autonomous) return 'progress';
    const key = hash([session,tool,action,stable(args?.params || args)]);
    const digest = hash(stable(r ?? null));
    const prev = this.seen.get(key);
    if (prev && prev.digest === digest && now-prev.at < 6*3600000) return 'repeat';
    this.seen.delete(key);
    this.seen.set(key,{digest,at:now});
    if (this.seen.size > 512) this.seen.delete(this.seen.keys().next().value);
    return 'progress';
  }
}

export function efficiency(rows) {
  const groups = new Map(), tools = new Map();
  for (const r of rows) {
    const label = r.activity || r.category;
    const g = groups.get(label) || { label, turns:0, cost:0, useful:0, noChange:0, failed:0, hit:0, miss:0, modelMs:0, ms:0, timed:0, calls:0 };
    groups.set(label,g);
    g.turns++;
    g.cost += r.totalCostCny || 0;
    g.hit += r.totalUsage?.cacheHit || 0;
    g.miss += r.totalUsage?.cacheMiss || 0;
    g.calls += r.rounds?.length || 0;
    g.modelMs += (r.rounds || []).reduce((n,x)=>n+(x.durationMs||0),0);
    if (r.durationMs != null) { g.ms+=r.durationMs; g.timed++; }
    if (r.failed) g.failed++;
    const trace = r.tools || [];
    if (trace.some(t=>t.outcome==='progress')) g.useful++;
    else if (trace.some(t=>t.outcome)) g.noChange++;
    for (const t of trace) {
      const name = t.tool+'.'+t.action;
      const v = tools.get(name) || { name,calls:0,failed:0,repeat:0,chars:0,ms:0 };
      tools.set(name,v);
      v.calls++; v.chars+=t.resultChars||0; v.ms+=t.durationMs||0;
      if (!t.ok) v.failed++;
      if (['repeat','empty'].includes(t.outcome)) v.repeat++;
    }
  }
  return { count:rows.length, groups:[...groups.values()].sort((a,b)=>b.cost-a.cost),
    tools:[...tools.values()].sort((a,b)=>b.chars-a.chars).slice(0,30) };
}
