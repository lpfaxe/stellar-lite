import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { atomicWriteJson } from '../config.js';
import { cleanForSessionSummary, isNoiseOnlyText } from '../memory/text-cleaner.js';
import { estimateHistorySuffixTokens } from './context-assembler.js';
import {hotSessionView} from '../memory/memory-access.js';

function safeFileKey(sessionKey) {
  return String(sessionKey || 'default').replace(/[^a-zA-Z0-9_.-]/g, '_');
}

function hasNonEmptyAssistantContent(m) {
  if (!m || typeof m !== 'object') return false;
  if (typeof m.content === 'string' && m.content.trim().length > 0) return true;
  if (Array.isArray(m.content) && m.content.some((p) => p?.type === 'text' && String(p.text || '').trim().length > 0)) return true;
  return false;
}

/**
 * 清理孤儿 assistant.tool_calls 与悬空 role=tool 消息，保证发给模型或落盘的历史始终成对。
 * 对健康历史原样透传（保留对象引用与原始字节，不影响 KV-Cache 前缀）。
 */
export function sanitizeToolCallPairs(messages = []) {
  const list = Array.isArray(messages) ? messages : [];
  const cleanList = [];
  const stats = { droppedAssistant: 0, strippedAssistant: 0, droppedTool: 0 };
  for (let i = 0; i < list.length; i += 1) {
    const m = list[i];
    if (m?.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
      const expectedIds = m.tool_calls.map((tc) => String(tc?.id || '').trim()).filter(Boolean);
      const expectedSet = new Set(expectedIds);
      const toolMsgs = [];
      const matchedIds = new Set();
      let j = i + 1;
      while (j < list.length && list[j]?.role === 'tool') {
        const tm = list[j];
        toolMsgs.push(tm);
        const tid = String(tm?.tool_call_id || '').trim();
        if (tid) matchedIds.add(tid);
        j += 1;
      }
      const complete = expectedIds.length === m.tool_calls.length && expectedSet.size === expectedIds.length && expectedIds.every((id) => matchedIds.has(id));
      if (complete) {
        cleanList.push(m);
        for (const tm of toolMsgs) {
          const tid = String(tm?.tool_call_id || '').trim();
          if (expectedSet.has(tid)) {
            expectedSet.delete(tid); // accept exactly one response for each call
            cleanList.push(tm);
          } else {
            stats.droppedTool += 1;
          }
        }
      } else {
        stats.droppedTool += toolMsgs.length;
        if (hasNonEmptyAssistantContent(m)) {
          const copy = { ...m };
          delete copy.tool_calls;
          cleanList.push(copy);
          stats.strippedAssistant += 1;
        } else {
          stats.droppedAssistant += 1;
        }
      }
      i = j - 1;
    } else if (m?.role === 'tool') {
      stats.droppedTool += 1;
    } else {
      cleanList.push(m);
    }
  }
  return { messages: cleanList, stats };
}

/**
 * P0：准备回放历史时只剥离内部元数据（at/eventText）并剔除孤儿 tool_calls/tool 配对，绝不改写健康 role/content。
 * 文件里原有的完整 user 文本或其他旧格式都按原字节回放；压缩只在回合开始、达到 token 压力时执行。
 */
export function prepareHistoryForModel(messages = [], { statsOut = null } = {}) {
  const list = Array.isArray(messages) ? messages : [];
  if (!list.length) {
    if (statsOut && typeof statsOut === 'object') {
      statsOut.droppedAssistant = 0;
      statsOut.strippedAssistant = 0;
      statsOut.droppedTool = 0;
    }
    return [];
  }
  const stripped = list.map((m) => {
    if (!m || typeof m !== 'object') return {};
    const hasAt = Object.prototype.hasOwnProperty.call(m, 'at');
    const hasEventText = Object.prototype.hasOwnProperty.call(m, 'eventText');
    if(!hasAt&&!hasEventText&&!Object.prototype.hasOwnProperty.call(m,'historyScope'))return m;
    const {at:_at,eventText:_eventText,historyScope:_scope,...out}=m;
    return out;
  });
  const { messages: cleanList, stats } = sanitizeToolCallPairs(stripped);
  if (statsOut && typeof statsOut === 'object') {
    statsOut.droppedAssistant = stats.droppedAssistant;
    statsOut.strippedAssistant = stats.strippedAssistant;
    statsOut.droppedTool = stats.droppedTool;
  }
  return cleanList;
}

function summaryParts(summary) {
  return String(summary || '')
    .split('；')
    .map((s) => s.trim())
    .filter((s) => s && !/^mode\]/.test(s) && !s.includes('[CQ:json'));
}

function summarySnippet(m) {
  if (!m || (m.role !== 'user' && m.role !== 'assistant')) return '';
  let text = '';
  if (m.role === 'user') {
    if (typeof m.eventText === 'string' && m.eventText.trim()) text = m.eventText;
    else if (typeof m.content === 'string') text = m.content;
  } else if (typeof m.content === 'string') {
    text = m.content;
  }
  if (!text.trim()) return '';
  const clean = cleanForSessionSummary(text, { maxChars: 60 });
  if (!clean || isNoiseOnlyText(clean)) return '';
  return `${m.role === 'user' ? '收' : '答'}:${clean}`;
}

function mergeSummary(prevSummary, snippets) {
  if (!snippets.length) return String(prevSummary || '').slice(0, 600);
  const mergedParts = [...summaryParts(prevSummary), ...snippets];
  while (mergedParts.length > 1 && mergedParts.join('；').length > 600) mergedParts.shift();
  const joined = mergedParts.join('；');
  return joined.length > 600 ? joined.slice(0, 600) : joined;
}

export class SessionStore {
  constructor(sessionsDir) {
    this.dir = sessionsDir;
    fs.mkdirSync(this.dir, { recursive: true });
  }

  _legacyFile(key) { return path.join(this.dir, `${safeFileKey(key)}.json`); }

  _file(sessionKey) {
    const key=String(sessionKey || 'default');
    // Keep established canonical names (and housekeeping rules); all other new
    // keys use a case-safe namespace disjoint from legacy filenames.
    const canonical=/^(owner:private|console:chat|qq:(private|group):[0-9]+)$/.test(key);
    const hashed=path.join(this.dir,'~'+createHash('sha256').update(key).digest('hex')+'.json');
    if (fs.existsSync(hashed)) return hashed;
    const legacy=this._legacyFile(key);
    if (canonical) {
      if (!fs.existsSync(legacy)) return legacy;
      const old=this._read(legacy);
      return !old.sessionKey || old.sessionKey===key ? legacy : hashed;
    }
    // Reuse an unambiguous pre-existing session, never consume another key's
    // file. Refuse ambiguous damaged legacy rows instead of guessing.
    if (key.length<=180 && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(safeFileKey(key)) && fs.existsSync(legacy)) {
      const old=this._read(legacy);
      if(old.sessionKey===key)return legacy;
    }
    return hashed;
  }

  _read(file) {
    try {
      const data=JSON.parse(fs.readFileSync(file,'utf8'));
      if (!data || typeof data!=='object' || !Array.isArray(data.messages)) throw Error('invalid session record');
      return data;
    } catch(err) {
      throw Object.assign(new Error('会话文件损坏或不可读取；原文件已保留，未继续写入'),{code:'session_corrupt',cause:err});
    }
  }

  load(sessionKey) {
    const file=this._file(sessionKey);
    const data=fs.existsSync(file)?this._read(file):{messages:[]};
    if(data.sessionKey && data.sessionKey!==String(sessionKey||'default')) throw Object.assign(new Error('会话身份不一致'),{code:'session_identity_mismatch'});
    return {sessionKey,summary:String(data.summary||''),summaryFromAt:Number(data.summaryFromAt)||0,messages:data.messages,updatedAt:Number(data.updatedAt)||0,compactedCount:Number(data.compactedCount)||0};
  }

  save(sessionKey, state) {
    const file=this._file(sessionKey);
    if(fs.existsSync(file)){const prior=this._read(file);if(prior.sessionKey&&prior.sessionKey!==String(sessionKey||'default'))throw Error('会话身份不一致');}
    const next={sessionKey,summary:String(state.summary||''),summaryFromAt:Number(state.summaryFromAt)||0,messages:Array.isArray(state.messages)?state.messages:[],updatedAt:Date.now(),compactedCount:Number(state.compactedCount)||0};
    atomicWriteJson(file,next);
    return next;
  }

  /** P1：运行中只追加，绝不按条数或固定轮数改写已经发送过的历史前缀。 */
  appendMessages(sessionKey, newMsgs = []) {
    const st = this.load(sessionKey);
    for (const m of newMsgs) {
      if (m && m.role) st.messages.push(m);
    }
    return this.save(sessionKey, st);
  }

  /** 多模态鉴权回退时，最后一次成功发出的文本才是以后的回放正文。保留 eventText 供摘要使用。 */
  replaceLastUserContent(sessionKey, content) {
    const st = this.load(sessionKey);
    for (let i = st.messages.length - 1; i >= 0; i -= 1) {
      if (st.messages[i]?.role === 'user') {
        st.messages[i] = { ...st.messages[i], content };
        this.save(sessionKey, st);
        return true;
      }
    }
    return false;
  }

  /**
   * P1：只在回合开始、完整请求估算达到阈值时丢最老的完整 turn。
   * 一次丢到阈值以下（默认 60%）后才允许再次增长；留下最新一个 turn；
   * 仅从 user turn 边界切，绝不留下孤立的 tool 或 tool_calls。
   */
  compactForPressure(sessionKey, { baseTokens = 0, thresholdTokens = 40000, targetRatio = 0.6, reserveTokens = 512 } = {}) {
    const st = this.load(sessionKey);
    const base = Math.max(0, Number(baseTokens) || 0);
    const threshold = Math.max(0, Number(thresholdTokens) || 40000);
    const ratio = Math.min(0.9, Math.max(0.1, Number(targetRatio) || 0.6));
    const reserve = Math.max(0, Number(reserveTokens) || 0);
    const suffixTokens=estimateHistorySuffixTokens(st.messages);
    const beforeHistoryTokens=suffixTokens[0];
    const beforeTokens = base + beforeHistoryTokens;
    const unchanged = {
      compacted: false, beforeTokens, afterTokens: beforeTokens, beforeHistoryTokens, afterHistoryTokens: beforeHistoryTokens,
      thresholdTokens: threshold, targetTokens: null, droppedCount: 0, keptCount: st.messages.length,
    };
    if (!(threshold > 0) || beforeTokens < threshold) return { ...unchanged, reason: 'below_threshold' };
    const targetTokens = Math.max(Math.floor(threshold * ratio), base + reserve);
    if (targetTokens >= threshold) return { ...unchanged, reason: 'base_over_budget', targetTokens };

    const list = st.messages;
    const boundaries = [];
    for (let i = 0; i < list.length; i += 1) {
      if (i === 0 || (list[i]?.role === 'user' && list[i - 1]?.role !== 'tool')) boundaries.push(i);
    }
    const newestTurnStart = boundaries.length ? boundaries[boundaries.length - 1] : 0;
    let cut = 0;
    for (const i of boundaries) {
      if (i <= 0 || i > newestTurnStart) continue;
      const afterHistoryTokens = suffixTokens[i];
      if (base + afterHistoryTokens <= targetTokens) { cut = i; break; }
    }
    if (!cut) return { ...unchanged, reason: 'recent_turn_exceeds_target', targetTokens };

    const dropped = list.slice(0, cut);
    const keep = list.slice(cut);
    const hot=hotSessionView({...st,messages:dropped});
    const snippets=hot.messages.map(summarySnippet).filter(Boolean).slice(-8);
    const summary=mergeSummary(hot.summary,snippets);
    const dates=hot.messages.map(m=>Number(m.at)||0).filter(Boolean);if(hot.summary&&hot.summaryFromAt)dates.push(hot.summaryFromAt);
    const summaryFromAt=dates.length?Math.min(...dates):0;
    const afterHistoryTokens = suffixTokens[cut];
    const afterTokens = base + afterHistoryTokens;
    const next = this.save(sessionKey, { ...st, summary,summaryFromAt,messages:keep,compactedCount: (Number(st.compactedCount) || 0) + dropped.length });
    return {
      compacted: true, reason: 'pressure', beforeTokens, afterTokens, beforeHistoryTokens, afterHistoryTokens,
      thresholdTokens: threshold, targetTokens, droppedCount: dropped.length, keptCount: keep.length, summaryChars: String(next.summary || '').length,
    };
  }

  reset(sessionKey) {
    const file = this._file(sessionKey);
    if (fs.existsSync(file)) { const old=this._read(file); if(old.sessionKey && old.sessionKey!==String(sessionKey||'default')) throw Error('会话身份不一致'); fs.unlinkSync(file); }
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
