import { assertOutboundSafe } from '../../core/security/guards.js';
import { WRITE_ACTIONS } from '../../core/town/api.js';
import { createTownAlbumActions, canInspectTownAlbum } from '../../core/town/album-share.js';

// 鱼缸小镇工具：走真实的小镇接口（core/town/api.js → 插件的 town-client）。
// 旧版本这里是只读本地 town-state.json 的假实现，模型调 status/act 永远只改本地日志，
// 所以「小镇内部功能」看起来永远不可用（2026-12-05 用户实测发现）。

const ALIAS = {
  snapshot: 'status',
  recall: 'visits',
};
const TOWN_WRITE_SET = new Set(WRITE_ACTIONS);

export function createTownTool({ paths, getConfig, townApi, townBridge, getBridge, onebot, governor } = {}) {
  const albumAction = createTownAlbumActions({ stateDir: paths?.stateDir, getConfig, townApi, onebot, governor });
  return async function executeTown(args = {}, ctx = {}) {
    const cfg = getConfig();
    if (!cfg.town?.enabled) {
      return { enabled: false, note: '鱼缸小镇功能当前未开启（可在控制台开启）。' };
    }
    const raw = String(args.action || 'status').trim().toLowerCase();
    const act = ALIAS[raw] || raw;

    if (!townApi) {
      return { ok: false, code: 'town_api_missing', error: '小镇接口没有装配', hint: '检查 core/app.js 的 createTownApi 接线。' };
    }

    if (act === 'album') {
      const denied={ok:false,code:'town_album_owner_only',error:'相册清单含私有图片编号，仅向本人或受控自主回合提供。'};
      if (!canInspectTownAlbum(ctx, cfg)) return denied;
      const identity=c=>[c?.ownerQQ,c?.console?.instanceId,c?.characterId].map(v=>String(v??'')).join('|');
      const initial=identity(cfg), list=await townApi.call(act,args), fresh=getConfig();
      return fresh?.town?.enabled===true && identity(fresh)===initial && canInspectTownAlbum(ctx,fresh) ? list : denied;
    }

    if (act === 'album_get' || act === 'album_send') return albumAction(act, args, ctx);

    if (act === 'status') {
      const bridgeRef = typeof getBridge === 'function' ? getBridge() : townBridge;
      const bridge = bridgeRef?.status ? bridgeRef.status() : null;
      const town = await townApi.call('status', args);
      return { enabled: true, bridge, town };
    }

    if (TOWN_WRITE_SET.has(act)) {
      if (ctx && ctx.isOwner === false && !ctx.autonomySelf) {
        throw new Error('权限不足：鱼缸小镇会改动状态或消费的写动作仅限主人会话执行');
      }
      const w = args.world && typeof args.world === 'object' ? args.world : {};
      const outTexts = [args.text, args.message, args.content, w.text, w.say, w.note, w.msg, w.body]
        .map((v) => String(v ?? '').trim())
        .filter(Boolean);
      if (outTexts.length) {
        assertOutboundSafe(outTexts.join('\n'), {
          protectedIds: cfg.ownerQQ ? [cfg.ownerQQ] : [],
          surface: '鱼缸小镇动作',
        });
      }
    }

    return townApi.call(act, args);
  };
}
