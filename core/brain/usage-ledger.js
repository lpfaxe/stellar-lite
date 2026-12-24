import fs from 'node:fs';
import path from 'node:path';
import { priceUsage, peakNote, ratesAt, DEFAULT_PRICE_TABLE, totalTokensOf } from './model-prices.js';

export const HARD_DAILY_LIMIT_CNY = 1.5;

export function effectiveDailyLimit(cfg = {}) {
  const configured = Number(cfg?.budget?.dailyCny);
  const configuredHard = Number(cfg?.budget?.hardDailyCny);
  const hardCap = Number.isFinite(configuredHard) && configuredHard > 0
    ? Math.min(HARD_DAILY_LIMIT_CNY, configuredHard)
    : HARD_DAILY_LIMIT_CNY;
  const base = Number.isFinite(configured) && configured > 0 ? configured : hardCap;
  return Math.min(hardCap, base);
}

export function localDayKey(at = Date.now()) {
  const d = new Date(at);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export function openaiUsageToBuckets(raw = {}) {
  const hit = Number(
    raw.prompt_cache_hit_tokens
    ?? raw.prompt_tokens_details?.cached_tokens
    ?? raw.cacheReadTokens
    ?? raw.cacheHit
    ?? 0,
  ) || 0;
  let miss = Number(raw.prompt_cache_miss_tokens ?? raw.uncachedInputTokens ?? raw.cacheMiss ?? -1);
  if (miss < 0) {
    const promptTotal = Number(raw.prompt_tokens ?? raw.inputTokens ?? 0) || 0;
    miss = Math.max(0, promptTotal - hit);
  }
  const output = Number(raw.completion_tokens ?? raw.outputTokens ?? raw.output ?? 0) || 0;
  const cacheWrite = Number(raw.cacheWriteTokens ?? raw.cacheWrite ?? 0) || 0;
  return {
    cacheMiss: Math.max(0, Math.round(miss)),
    cacheHit: Math.max(0, Math.round(hit)),
    cacheWrite: Math.max(0, Math.round(cacheWrite)),
    output: Math.max(0, Math.round(output)),
    reasoning: Math.max(0, Math.round(Number(raw.completion_tokens_details?.reasoning_tokens ?? raw.reasoningTokens ?? 0) || 0)),
  };
}

export class UsageLedger {
  constructor(stateDir, cfg = {}) {
    this.stateDir = stateDir;
    this.file = path.join(stateDir, 'token-usage.jsonl');
    this.cfg = cfg;
    this._summaryCache = null;
  }

  monthFile(at = Date.now()) {
    const d = new Date(at);
    const ym = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
    return path.join(this.stateDir, `token-usage-${ym}.jsonl`);
  }

  _recentFiles(now = Date.now()) {
    const d = new Date(now);
    const curMonth = this.monthFile(now);
    const prevDate = new Date(d.getFullYear(), d.getMonth() - 1, 1);
    const prevMonth = this.monthFile(prevDate.getTime());
    return [...new Set([prevMonth, curMonth, this.file])];
  }

  record({ spendKind = '', sessionKey = 'unknown', category = 'other', peerId = '', model = 'dsv4.1', usage = {}, at = Date.now(), ownerChat = false } = {}) {
    const buckets = openaiUsageToBuckets(usage);
    const { rates, cost } = priceUsage(buckets, { model, at });
    const entry = {
      at,
      day: localDayKey(at),
      hour: new Date(at).getHours(),
      sessionKey,
      category,
      ...(spendKind ? { spendKind } : {}),
      peerId: String(peerId || ''),
      ownerChat: ownerChat === true,
      model,
      peak: Boolean(rates.peak),
      buckets,
      tokens: totalTokensOf(buckets),
      costCny: Number(cost.total.toFixed(6)),
      costDetail: {
        cacheHit: Number(cost.cacheHit.toFixed(6)),
        cacheMiss: Number(cost.cacheMiss.toFixed(6)),
        output: Number(cost.output.toFixed(6)),
      },
    };
    try {
      const targetFile = this.monthFile(at);
      fs.mkdirSync(path.dirname(targetFile), { recursive: true });
      fs.appendFileSync(targetFile, JSON.stringify(entry) + '\n', 'utf8');
    } catch {}
    if (this._summaryCache && this._summaryCache.day === entry.day) {
      const s = this._summaryCache.summary;
      const c = Number(entry.costCny) || 0;
      const cat = s.byCategory[entry.category] !== undefined ? entry.category : 'other';
      s.totalCostCny = Number((s.totalCostCny + c).toFixed(6));
      s.totalTokens += entry.tokens;
      s.byCategory[cat] = (s.byCategory[cat] || 0) + c;
      s.bySession[entry.sessionKey] = (s.bySession[entry.sessionKey] || 0) + c;
      if (entry.peerId) s.byPeer[entry.peerId] = (s.byPeer[entry.peerId] || 0) + c;
      if (entry.ownerChat) {
        s.ownerChatCostCny = Number((s.ownerChatCostCny + c).toFixed(6));
      } else {
        s.limitedCostCny = Number((s.limitedCostCny + c).toFixed(6));
        s.limitedByCategory[cat] = (s.limitedByCategory[cat] || 0) + c;
        if (entry.peerId) s.limitedByPeer[entry.peerId] = (s.limitedByPeer[entry.peerId] || 0) + c;
      }
      s.ratio = s.dailyLimitCny > 0 ? s.limitedCostCny / s.dailyLimitCny : 0;
      s.buckets.cacheMiss += entry.buckets.cacheMiss;
      s.buckets.cacheHit += entry.buckets.cacheHit;
      s.buckets.cacheWrite += entry.buckets.cacheWrite;
      s.buckets.output += entry.buckets.output;
      const totIn = s.buckets.cacheHit + s.buckets.cacheMiss;
      s.cacheHitRate = totIn > 0 ? Number((s.buckets.cacheHit / totIn).toFixed(4)) : 0;
      if (s.hourly[entry.hour]) {
        s.hourly[entry.hour].costCny += c;
        s.hourly[entry.hour].tokens += entry.tokens;
      }
      s.turns += 1;
      this._summaryCache.at = at;
    } else {
      this._summaryCache = null;
    }
    return entry;
  }

  _readFileLines(filePath) {
    if (!fs.existsSync(filePath)) return [];
    const lines = fs.readFileSync(filePath, 'utf8').trim().split(/\r?\n/).filter(Boolean);
    const out = [];
    for (const line of lines) {
      try { out.push(JSON.parse(line)); } catch {}
    }
    return out;
  }

  readAll(now = Date.now()) {
    const out = [];
    for (const file of this._recentFiles(now)) {
      out.push(...this._readFileLines(file));
    }
    return out;
  }

  _isOwnerChatRecord(row) {
    if (!row || typeof row !== 'object') return false;
    if (typeof row.ownerChat === 'boolean') return row.ownerChat;
    // 旧账本没有 ownerChat 字段：只把明确属于主人私聊的 QQ 记录归为免限额。
    const ownerQQ = String(this.cfg?.ownerQQ || '');
    return Boolean(ownerQQ)
      && row.category === 'qq'
      && row.sessionKey === 'owner:private'
      && String(row.peerId || '') === ownerQQ;
  }

  todaySummary(now = Date.now(), { fresh = false } = {}) {
    const today = localDayKey(now);
    if (!fresh && this._summaryCache && this._summaryCache.day === today && Math.abs(now - this._summaryCache.at) < 30_000) {
      return this._summaryCache.summary;
    }

    const allRows = this.readAll(now);
    const rows = allRows.filter((r) => r.day === today);
    const byCategory = { qq: 0, bili: 0, other: 0 };
    const limitedByCategory = { qq: 0, bili: 0, other: 0 };
    const bySession = {};
    const byPeer = {};
    const limitedByPeer = {};
    const buckets = { cacheMiss: 0, cacheHit: 0, cacheWrite: 0, output: 0 };
    let totalCost = 0;
    let ownerChatCost = 0;
    let limitedCost = 0;
    let totalTokens = 0;

    for (const r of rows) {
      const c = Number(r.costCny) || 0;
      totalCost += c;
      totalTokens += Number(r.tokens) || 0;
      const cat = byCategory[r.category] !== undefined ? r.category : 'other';
      byCategory[cat] += c;
      bySession[r.sessionKey] = (bySession[r.sessionKey] || 0) + c;
      if (r.peerId) byPeer[r.peerId] = (byPeer[r.peerId] || 0) + c;
      if (this._isOwnerChatRecord(r)) {
        ownerChatCost += c;
      } else {
        limitedCost += c;
        limitedByCategory[cat] += c;
        if (r.peerId) limitedByPeer[String(r.peerId)] = (limitedByPeer[String(r.peerId)] || 0) + c;
      }
      if (r.buckets) {
        buckets.cacheMiss += Number(r.buckets.cacheMiss) || 0;
        buckets.cacheHit += Number(r.buckets.cacheHit) || 0;
        buckets.cacheWrite += Number(r.buckets.cacheWrite) || 0;
        buckets.output += Number(r.buckets.output) || 0;
      }
    }

    const hourly = Array.from({ length: 24 }, (_, h) => ({ hour: h, costCny: 0, tokens: 0 }));
    const cutoff = now - 24 * 3600 * 1000;
    for (const r of allRows) {
      if (r.at >= cutoff && Number.isInteger(r.hour) && hourly[r.hour]) {
        hourly[r.hour].costCny += Number(r.costCny) || 0;
        hourly[r.hour].tokens += Number(r.tokens) || 0;
      }
    }

    const totalInput = buckets.cacheHit + buckets.cacheMiss;
    const cacheHitRate = totalInput > 0 ? buckets.cacheHit / totalInput : 0;
    const nowRates = ratesAt(this.cfg.model?.model || 'dsv4.1', now, DEFAULT_PRICE_TABLE);
    const dailyLimit = effectiveDailyLimit(this.cfg);

    const summary = {
      day: today,
      totalCostCny: Number(totalCost.toFixed(6)),
      ownerChatCostCny: Number(ownerChatCost.toFixed(6)),
      limitedCostCny: Number(limitedCost.toFixed(6)),
      dailyLimitCny: dailyLimit,
      ratio: dailyLimit > 0 ? limitedCost / dailyLimit : 0,
      totalTokens,
      cacheHitRate: Number(cacheHitRate.toFixed(4)),
      buckets,
      byCategory,
      limitedByCategory,
      bySession,
      byPeer,
      limitedByPeer,
      hourly,
      peak: Boolean(nowRates.peak),
      peakNote: peakNote(DEFAULT_PRICE_TABLE),
      turns: rows.length,
    };
    this._summaryCache = { day: today, at: now, summary };
    return summary;
  }

  checkBudget(category = 'other', peerId = '', { ownerChat = false, now = Date.now() } = {}) {
    const sum = this.todaySummary(now);
    if (ownerChat === true) {
      return { allowed: true, exempt: true, summary: sum };
    }
    const budget = this.cfg.budget || {};
    const hardLimit = effectiveDailyLimit(this.cfg);
    // 旧测试桩只有 total/byCategory/byPeer 时按旧口径回退；新账本一律使用剔除主人聊天后的口径。
    const limitedCost = Number.isFinite(sum.limitedCostCny) ? sum.limitedCostCny : sum.totalCostCny;
    const limitedByCategory = sum.limitedByCategory || sum.byCategory || {};
    const limitedByPeer = sum.limitedByPeer || sum.byPeer || {};
    if (hardLimit > 0 && limitedCost >= hardLimit) {
      return { allowed: false, hard: true, reason: `今日硬性预算（¥${hardLimit}）已用尽（已花 ¥${limitedCost.toFixed(2)}），程序已中止后续模型调用` };
    }
    const catLimit = category === 'qq' ? budget.qqDailyCny : (category === 'bili' ? budget.biliDailyCny : budget.otherDailyCny);
    if (catLimit > 0 && (limitedByCategory[category] || 0) >= catLimit) {
      return { allowed: false, reason: `今日 ${category} 通道预算（¥${catLimit}）已达上限` };
    }
    const nonAdminCap = Number(this.cfg.qq?.tokenGuard?.nonAdminDailyCostCNY) || 0;
    if (peerId && String(peerId) !== String(this.cfg.ownerQQ || '') && nonAdminCap > 0 && (limitedByPeer[peerId] || 0) >= nonAdminCap) {
      return { allowed: false, reason: `非主人单人每日聊天预算（¥${nonAdminCap}）已用尽`, silent: true };
    }
    return { allowed: true, summary: sum };
  }

  recentCacheSummary(days = 7, now = Date.now()) {
    const spanDays = Math.max(1, Math.min(31, Number(days) || 7));
    const cutoff = now - spanDays * 86_400_000;
    const rows = this.readAll(now).filter((r) => Number(r?.at) >= cutoff);
    let totalCostCny = 0;
    let totalTokens = 0;
    let cacheHit = 0;
    let cacheMiss = 0;
    let output = 0;
    const sessionMap = new Map();

    for (const r of rows) {
      const c = Number(r.costCny) || 0;
      const t = Number(r.tokens) || 0;
      const hit = Number(r.buckets?.cacheHit) || 0;
      const miss = Number(r.buckets?.cacheMiss) || 0;
      const out = Number(r.buckets?.output) || 0;
      totalCostCny += c;
      totalTokens += t;
      cacheHit += hit;
      cacheMiss += miss;
      output += out;

      const sk = String(r.sessionKey || 'unknown');
      let s = sessionMap.get(sk);
      if (!s) {
        s = { sessionKey: sk, calls: 0, costCny: 0, cacheHit: 0, cacheMiss: 0, output: 0 };
        sessionMap.set(sk, s);
      }
      s.calls += 1;
      s.costCny += c;
      s.cacheHit += hit;
      s.cacheMiss += miss;
      s.output += out;
    }

    const totalIn = cacheHit + cacheMiss;
    const topSessions = [...sessionMap.values()]
      .map((s) => {
        const sIn = s.cacheHit + s.cacheMiss;
        return {
          ...s,
          costCny: Number(s.costCny.toFixed(4)),
          cacheHitRate: sIn > 0 ? Number((s.cacheHit / sIn).toFixed(4)) : 0,
        };
      })
      .sort((a, b) => b.costCny - a.costCny || b.calls - a.calls)
      .slice(0, 10);

    return {
      days: spanDays,
      calls: rows.length,
      costCny: Number(totalCostCny.toFixed(4)),
      totalTokens,
      cacheHit,
      cacheMiss,
      output,
      cacheHitRate: totalIn > 0 ? Number((cacheHit / totalIn).toFixed(4)) : 0,
      topSessions,
    };
  }
}
