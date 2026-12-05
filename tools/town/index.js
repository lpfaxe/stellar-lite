import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteJson } from '../../core/config.js';
import { assertOutboundSafe } from '../../core/security/guards.js';

export function createTownTool({ paths, getConfig }) {
  const townFile = path.join(paths.stateDir, 'town-state.json');

  function load() {
    if (!fs.existsSync(townFile)) return { logs: [], album: [], location: '海岸码头' };
    try { return JSON.parse(fs.readFileSync(townFile, 'utf8')); } catch { return { logs: [], album: [], location: '海岸码头' }; }
  }

  return async function executeTown(args = {}, ctx = {}) {
    const cfg = getConfig();
    if (!cfg.town?.enabled) {
      return { enabled: false, note: '鱼缸小镇功能当前未开启（可在控制台开启）。' };
    }
    const act = String(args.action || 'status').trim().toLowerCase();
    const st = load();

    if (act === 'status' || act === 'snapshot') {
      return { enabled: true, location: st.location, recentLogs: (st.logs || []).slice(0, 10) };
    }
    if (act === 'recall') {
      if (!ctx.isOwner && !ctx.trusted) throw new Error('只有主人/受信任会话可召回小镇细节');
      const q = String(args.query || '').toLowerCase();
      return { items: (st.logs || []).filter((x) => !q || JSON.stringify(x).toLowerCase().includes(q)).slice(0, 12) };
    }
    if (act === 'act') {
      const text = String(args.text || '').trim();
      if (!text) throw new Error('act 需要 text');
      assertOutboundSafe(text, { protectedIds: cfg.ownerQQ ? [cfg.ownerQQ] : [], surface: '鱼缸小镇动作' });
      st.logs = [{ at: Date.now(), text: text.slice(0, 300), location: args.location || st.location }, ...(st.logs || [])].slice(0, 80);
      if (args.location) st.location = String(args.location).slice(0, 40);
      atomicWriteJson(townFile, st);
      return { ok: true, location: st.location, entry: st.logs[0] };
    }
    if (act === 'album') {
      return { items: st.album || [] };
    }
    throw new Error(`未知 town 动作：${act}`);
  };
}
