import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteJson } from '../config.js';
import { partsOf } from '../time-format.js';
import { cleanForSessionSummary, isNoiseOnlyText } from '../memory/text-cleaner.js';

function safeFileKey(sessionKey) {
  return String(sessionKey || 'default').replace(/[^a-zA-Z0-9_.-]/g, '_');
}

function formatHistoryStamp(ms) {
  const p = partsOf(ms);
  const pad2 = (n) => String(n).padStart(2, '0');
  return `[${pad2(p.mo)}-${pad2(p.da)} ${pad2(p.H)}:${pad2(p.Mi)}] `;
}

/**
 * 折叠距离现在超过 keepRecentToolTurns 轮的较长工具结果，保留磁盘原件、大幅降低后续重放 Token。
 * 当 bucketSize > 1 时按水桶批处理边界折叠（多轮内保持历史前缀字节恒定，最大化 KV-Cache 命中）。
 */
export function prepareHistoryForModel(messages = [], { keepRecentToolTurns = 2, collapseThreshold = 400, bucketSize = 1 } = {}) {
  const list = Array.isArray(messages) ? messages : [];
  if (!list.length) return [];

  const userIndices = [];
  for (let i = 0; i < list.length; i += 1) {
    if (list[i]?.role === 'user') userIndices.push(i);
  }
  const bSize = Math.max(1, Number(bucketSize) || 1);
  const eligibleUsers = Math.max(0, userIndices.length - keepRecentToolTurns);
  const foldUsersCount = bSize > 1 ? Math.floor(eligibleUsers / bSize) * bSize : eligibleUsers;
  const recentCutoffIdx = foldUsersCount > 0 ? userIndices[foldUsersCount] : 0;

  // 建立 tool_call_id -> toolName 映射
  const idToTool = new Map();
  for (const m of list) {
    if (m?.role === 'assistant' && Array.isArray(m.tool_calls)) {
      for (const tc of m.tool_calls) {
        if (tc?.id) idToTool.set(tc.id, String(tc.function?.name || 'tool'));
      }
    }
  }

  return list.map((m, idx) => {
    const raw = m && typeof m === 'object' ? m : {};
    const hasAt = Object.prototype.hasOwnProperty.call(raw, 'at');
    const msgAt = raw.at;
    let out = raw;
    if (hasAt) {
      const { at: _removed, ...rest } = raw;
      out = rest;
    }
    if (
      out.role === 'user'
      && Number.isFinite(Number(msgAt))
      && Number(msgAt) > 0
      && typeof out.content === 'string'
      && !/^\[\d{2}-\d{2} \d{2}:\d{2}\]/.test(out.content)
    ) {
      out = { ...out, content: `${formatHistoryStamp(msgAt)}${out.content}` };
    }
    if (idx < recentCutoffIdx && out?.role === 'tool' && typeof out.content === 'string' && out.content.length > collapseThreshold) {
      const toolName = idToTool.get(out.tool_call_id) || 'tool';
      return {
        ...out,
        content: `[已折叠历史工具结果(${toolName})，原长 ${out.content.length} 字，如需细节请重新调用]`,
      };
    }
    return out;
  });
}

export class SessionStore {
  constructor(sessionsDir) {
    this.dir = sessionsDir;
    fs.mkdirSync(this.dir, { recursive: true });
  }

  _file(sessionKey) {
    return path.join(this.dir, `${safeFileKey(sessionKey)}.json`);
  }

  load(sessionKey) {
    const file = this._file(sessionKey);
    if (!fs.existsSync(file)) {
      return {
        sessionKey,
        summary: '',
        messages: [],
        updatedAt: 0,
        compactedCount: 0,
      };
    }
    try {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      return {
        sessionKey,
        summary: String(data.summary || ''),
        messages: Array.isArray(data.messages) ? data.messages : [],
        updatedAt: Number(data.updatedAt) || 0,
        compactedCount: Number(data.compactedCount) || 0,
      };
    } catch {
      return { sessionKey, summary: '', messages: [], updatedAt: 0, compactedCount: 0 };
    }
  }

  save(sessionKey, state) {
    const next = {
      sessionKey,
      summary: String(state.summary || ''),
      messages: Array.isArray(state.messages) ? state.messages : [],
      updatedAt: Date.now(),
      compactedCount: Number(state.compactedCount) || 0,
    };
    atomicWriteJson(this._file(sessionKey), next);
    return next;
  }

  /**
   * 水桶式批量压缩：达到 highWater（默认 40 条）才一次性截断回 lowWater（默认 14 条），
   * 期间保持前缀连续不变，避免滑窗每轮变化击穿 KV-Cache。
   */
  appendMessages(sessionKey, newMsgs = [], { highWater = 40, lowWater = 14 } = {}) {
    const st = this.load(sessionKey);
    for (const m of newMsgs) {
      if (m && m.role) st.messages.push(m);
    }
    const hi = Math.max(12, Number(highWater) || 40);
    const lo = Math.max(4, Math.min(hi - 4, Number(lowWater) || 14));
    if (st.messages.length >= hi) {
      const dropCount = st.messages.length - lo;
      const dropped = st.messages.slice(0, dropCount);
      const keep = st.messages.slice(dropCount);
      while (keep.length && keep[0].role === 'tool') {
        dropped.push(keep.shift());
      }
      const snippets = dropped
        .filter((m) => (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim())
        .map((m) => {
          const clean = cleanForSessionSummary(m.content, { maxChars: 60 });
          if (!clean || isNoiseOnlyText(clean)) return '';
          return `${m.role === 'user' ? '收' : '答'}:${clean}`;
        })
        .filter(Boolean)
        .slice(-8);
      if (snippets.length) {
        const prevParts = String(st.summary || '')
          .split('；')
          .map((s) => s.trim())
          .filter((s) => s && !/^mode\]/.test(s) && !s.includes('[CQ:json'));
        const mergedParts = [...prevParts, ...snippets];
        while (mergedParts.length > 1 && mergedParts.join('；').length > 600) {
          mergedParts.shift();
        }
        const joined = mergedParts.join('；');
        st.summary = joined.length > 600 ? joined.slice(0, 600) : joined;
      }
      st.messages = keep;
      st.compactedCount += dropped.length;
    }
    return this.save(sessionKey, st);
  }

  reset(sessionKey) {
    const file = this._file(sessionKey);
    if (fs.existsSync(file)) fs.unlinkSync(file);
    return { ok: true };
  }

  listSessions() {
    if (!fs.existsSync(this.dir)) return [];
    const out = [];
    for (const name of fs.readdirSync(this.dir)) {
      if (!name.endsWith('.json')) continue;
      try {
        const data = JSON.parse(fs.readFileSync(path.join(this.dir, name), 'utf8'));
        out.push({
          sessionKey: data.sessionKey || name.slice(0, -5),
          messageCount: Array.isArray(data.messages) ? data.messages.length : 0,
          compactedCount: Number(data.compactedCount) || 0,
          updatedAt: Number(data.updatedAt) || 0,
        });
      } catch {}
    }
    return out.sort((a, b) => b.updatedAt - a.updatedAt);
  }
}
