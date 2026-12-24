// Batch4 live telemetry (per role): bounded skip counters and sanitized per-turn observation metadata.
// Only IDs, hashes, hostnames and action names are persisted; never prompts, args, note bodies or full URLs.
import fs from 'node:fs';
import path from 'node:path';
import { noteEvidenceId } from './activity-quality.js';
const DAY = 24 * 3600_000;
const FILE = 'activity-telemetry.json';
const dayKey = (at) => new Date(at).toLocaleDateString('en-CA');
const text = (v, max = 160) => typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '';
const safeToken = (v, max = 160) => { const s = text(v, max); return /^[A-Za-z0-9_.:\-@]{1,180}$/.test(s) ? s : ''; };
const safeHash = (v) => /^[a-f0-9]{64}$/.test(String(v || '')) ? String(v) : '';
const VIEW_TOOLS = new Set(['web', 'notes', 'bili', 'qzone', 'tieba', 'memory', 'artifacts', 'files', 'web_search', 'web_fetch']);
const VIEW_ACTION = /^(read|fetch|search|list|get|look|today|hot|feeds?|watch_list|view|open|query|crawl)(_|$)/i;
const emptyState = (role) => ({ version: 1, role, updatedAt: 0, days: {}, turns: {} });
const normalizeDay = (raw) => ({ budgetSkips: Math.max(0, Math.floor(Number(raw?.budgetSkips) || 0)), quietSkips: Math.max(0, Math.floor(Number(raw?.quietSkips) || 0)), lastAt: Number(raw?.lastAt) || 0 });
const normalizeTurn = (raw) => ({ at: Number(raw?.at) || 0, projectId: safeToken(raw?.projectId, 80), fragments: Array.isArray(raw?.fragments) ? raw.fragments.slice(0, 16).map(f => ({ ref: safeToken(f?.ref, 160), label: text(f?.label, 180) })).filter(f => f.ref) : [], notes: Array.isArray(raw?.notes) ? raw.notes.slice(0, 12).map(n => ({ id: safeToken(n?.id, 100), title: text(n?.title, 120), action: safeToken(n?.action, 40), beforeHash: safeHash(n?.beforeHash), afterHash: safeHash(n?.afterHash), evidenceId: safeToken(n?.evidenceId, 40) })).filter(n => n.id) : [], corrections: Array.isArray(raw?.corrections) ? raw.corrections.slice(0, 12).map(c => ({ ref: safeToken(c?.ref, 160), contentDigest: safeHash(c?.contentDigest) })).filter(c => c.ref) : [], correction: raw?.correction === true });

function collectReceipts(info) {
  const trace = Array.isArray(info?.toolTrace) ? info.toolTrace : []; const out = []; const seen = new Set();
  for (const t of trace) for (const r of Array.isArray(t?.hostReceipts) ? t.hostReceipts : []) { if (!r || typeof r !== 'object') continue; const k = r.receiptId || JSON.stringify([r.tool, r.action, r.resourceKind, r.resourceId, r.afterHash, r.at]); if (!seen.has(k)) { seen.add(k); out.push(r); } }
  for (const r of Array.isArray(info?.hostReceipts) ? info.hostReceipts : []) { if (!r || typeof r !== 'object') continue; const k = r.receiptId || JSON.stringify([r.tool, r.action, r.resourceKind, r.resourceId, r.afterHash, r.at]); if (!seen.has(k)) { seen.add(k); out.push(r); } }
  return out;
}

/** Pure extraction for tests: only safe refs/hashes/action names, capped, no raw content. */
export function extractTurnObservation(info = {}, result = null, { life = null, turnId = '', now = Date.now() } = {}) {
  const receipts = collectReceipts(info); const fragments = []; const seenFrag = new Set();
  const addFrag = (ref, label) => { const r = safeToken(ref, 160); if (!r || seenFrag.has(r) || fragments.length >= 16) return; seenFrag.add(r); fragments.push({ ref: r, label: text(label, 180) || r }); };
  for (const r of receipts) {
    for (const host of Array.isArray(r?.inspection?.sources) ? r.inspection.sources : []) { const h = safeToken(host, 120).toLowerCase(); if (/^[a-z0-9.-]{1,120}$/.test(h)) addFrag('source:' + h, '查看来源 ' + h); }
    if (r?.resourceKind === 'observation' && r?.status === 'ok' && r?.persisted !== true) {
      const tool = safeToken(r?.tool, 40).toLowerCase(); const action = safeToken(r?.action, 50).toLowerCase();
      if (VIEW_TOOLS.has(tool) && VIEW_ACTION.test(action)) addFrag('tool:' + tool + '.' + action, tool + '.' + action + '（只读动作，未保存原文片段）');
    }
  }
  const notes = []; const seenNote = new Set();
  for (const r of receipts) {
    if (r?.resourceKind !== 'document' || r?.persisted !== true || r?.status !== 'ok') continue;
    const rid = String(r?.resourceId || ''); if (!rid.startsWith('notes:')) continue; const id = safeToken(rid.slice(6), 100); if (!id) continue;
    const afterHash = safeHash(r?.afterHash); const beforeHash = safeHash(r?.beforeHash); const key = id + '|' + afterHash; if (seenNote.has(key)) continue; seenNote.add(key);
    notes.push({ id, title: text(r?.title || r?.noteTitle || (r?.afterContent && typeof r.afterContent === 'object' ? r.afterContent.title : ''), 120), action: safeToken(r?.action || '', 40), beforeHash, afterHash, evidenceId: afterHash ? noteEvidenceId(id, afterHash) : '' });
  }
  const pid = safeToken(result?.projectId || info?.projectId || info?.autonomyProjectId || '', 80);
  const interest = pid ? (Array.isArray(life?.data?.interests) ? life.data.interests.find(i => i && i.id === pid) : null) : null;
  const corrections = []; const seenCorr = new Set();
  const ledger = interest?.progression?.evidenceLedger;
  if (ledger && typeof ledger === 'object' && turnId) { for (const e of Object.values(ledger)) { if (!e || e.runId !== turnId || e.kind !== 'correction') continue; const ref = safeToken(e.ref, 160); if (!ref || seenCorr.has(ref)) continue; seenCorr.add(ref); corrections.push({ ref, contentDigest: safeHash(e.contentDigest) }); } }
  const explicitCorrection = (Array.isArray(result?.outcomes) && result.outcomes.includes('correction')) || receipts.some(r => r && (r.outcome === 'correction' || r.kind === 'correction' || r.correction === true));
  const id = safeToken(turnId || info?.autonomyTurnId || info?.turnId || '', 100);
  return { turnId: id, at: Number(now) || Date.now(), projectId: pid, fragments, notes, corrections, correction: explicitCorrection || corrections.length > 0 };
}

export class ActivityTelemetry {
  constructor({ stateDir = '', role = '', now = () => Date.now(), maxDays = 14, maxTurns = 120, life = null } = {}) { this.stateDir = stateDir; this.role = String(role || ''); this.now = typeof now === 'function' ? now : () => Date.now(); this.maxDays = Math.max(1, Number(maxDays) || 14); this.maxTurns = Math.max(10, Number(maxTurns) || 120); this.life = life; }
  file() { return path.join(this.stateDir, FILE); }
  _read() {
    try { const raw = JSON.parse(fs.readFileSync(this.file(), 'utf8')); if (!raw || raw.version !== 1 || (raw.role && this.role && raw.role !== this.role)) return null; const st = emptyState(this.role || raw.role || ''); for (const [k, v] of Object.entries(raw.days || {})) if (/^\d{4}-\d{2}-\d{2}$/.test(k)) st.days[k] = normalizeDay(v); for (const [k, v] of Object.entries(raw.turns || {})) { const t = safeToken(k, 100); if (t) st.turns[t] = normalizeTurn(v); } st.updatedAt = Number(raw.updatedAt) || 0; return st; } catch { return null; }
  }
  _trim(st, at) {
    const oldestDay = dayKey(at - this.maxDays * DAY); for (const k of Object.keys(st.days)) if (k < oldestDay) delete st.days[k];
    const cutoff = at - this.maxDays * DAY; let rows = Object.entries(st.turns).filter(([, v]) => v.at >= cutoff && v.at <= at + 60000).sort((a, b) => b[1].at - a[1].at);
    if (rows.length > this.maxTurns) rows = rows.slice(0, this.maxTurns); st.turns = Object.fromEntries(rows);
  }
  _write(st, at) { st.updatedAt = at; this._trim(st, at); fs.mkdirSync(this.stateDir, { recursive: true }); const file = this.file(); const tmp = file + '.' + process.pid + '.tmp'; const json = JSON.stringify(st); try { fs.writeFileSync(tmp, json); fs.renameSync(tmp, file); } catch (err) { try { fs.writeFileSync(file, json); } finally { try { fs.rmSync(tmp, { force: true }); } catch {} } } }
  recordSkip(reason, { at = this.now() } = {}) {
    const key = ['quiet_hours', 'quiet'].includes(reason) ? 'quietSkips' : ['budget', 'total_daily_cap', 'budget_wait'].includes(reason) ? 'budgetSkips' : ''; if (!key) return null;
    const ts = Number(at) || this.now(); const st = this._read() || emptyState(this.role); const day = dayKey(ts); const cur = st.days[day] || { budgetSkips: 0, quietSkips: 0, lastAt: 0 }; cur[key] += 1; cur.lastAt = Math.max(Number(cur.lastAt) || 0, ts); st.days[day] = cur; this._write(st, ts); return { kind: key, day, count: cur[key] };
  }
  recordTurn(info = {}, result = null, { at = this.now() } = {}) {
    const turnId = safeToken(info?.autonomyTurnId || info?.turnId || '', 100); if (!turnId) return null;
    const detail = extractTurnObservation(info, result, { life: this.life, turnId, now: at }); delete detail.turnId;
    const st = this._read() || emptyState(this.role); st.turns[turnId] = normalizeTurn(detail); this._write(st, Number(at) || this.now()); return st.turns[turnId];
  }
  view({ now = this.now(), windowDays = 7 } = {}) {
    const st = this._read(); if (!st) return null; const days = Math.max(1, Math.min(30, Number(windowDays) || 7)); const at = Number(now) || this.now(); const from = at - days * DAY; const toDay = dayKey(at); const fromDay = dayKey(from); let budgetSkips = 0, quietSkips = 0, observedDays = 0;
    for (const [k, v] of Object.entries(st.days)) if (k >= fromDay && k <= toDay) { budgetSkips += v.budgetSkips; quietSkips += v.quietSkips; observedDays += 1; }
    const details = {}; for (const [k, v] of Object.entries(st.turns)) if (v.at >= from && v.at <= at) details[k] = v;
    return { ok: true, role: this.role || st.role, budgetSkips, quietSkips, observedDays, skipCounts: { budgetSkips, quietSkips }, details, turnsObserved: Object.keys(details).length };
  }
}
export function readActivityTelemetry({ stateDir = '', role = '', now = Date.now(), windowDays = 7 } = {}) { if (!stateDir) return null; try { return new ActivityTelemetry({ stateDir, role, now: () => now }).view({ now, windowDays }); } catch { return null; } }
export function activityTelemetryFile(stateDir) { return path.join(stateDir, FILE); }
