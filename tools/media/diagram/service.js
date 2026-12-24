// QQ 可视化服务：受控规格 → 字体自检 → 版式合成 → 受限 Worker PNG → 隔离作品索引/版本。
import crypto from 'node:crypto';
import { VisualError } from './errors.js';
import { validateVisualSpec, normalizePresentation, presentationOverrideFromArgs, stableStringify } from './spec.js';
import { composeVisual, altTextFor } from './templates.js';
import { ensureVisualFonts, resolveVisualFonts } from './fonts.js';
import { renderVisualPng } from './render-png.js';

const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const clone = (v) => JSON.parse(JSON.stringify(v));
export function visualConfig(getConfig) {
  const v = (getConfig && getConfig().qqVisuals) || {};
  return {
    enabled: v.enabled === true,
    editTtlHours: Number.isFinite(Number(v.editTtlHours)) ? Math.max(1, Number(v.editTtlHours)) : 24,
    artifactTtlDays: Number.isFinite(Number(v.artifactTtlDays)) ? Math.max(1, Number(v.artifactTtlDays)) : 7,
    maxConcurrent: Math.max(1, Math.min(4, Number(v.maxConcurrent) || 1)),
    renderTimeoutMs: Math.max(1000, Math.min(60000, Number(v.renderTimeoutMs) || 15000)),
    maxOutputBytes: Number(v.maxOutputBytes) > 0 ? Math.min(8 * 1024 * 1024, Number(v.maxOutputBytes)) : 3 * 1024 * 1024,
    width: 1080,
    maxHeight: Math.max(640, Math.min(2400, Number(v.maxHeight) || 1920)),
  };
}
export function visualConversation(ctx = {}) {
  const c = String(ctx.conversationKey || ctx.sessionKey || '').trim();
  return c;
}
export class VisualService {
  constructor({ store, getConfig, fontResolver = resolveVisualFonts, renderer = renderVisualPng, logger = null } = {}) {
    if (!store) throw new Error('VisualService 需要作品存储');
    this.store = store;
    this.getConfig = getConfig || store.getConfig;
    this.fontResolver = fontResolver;
    this.renderer = renderer;
    this.logger = logger;
    this._createChain = Promise.resolve();
  }
  _withCreateLock(fn) {
    const prev = this._createChain;
    let release;
    this._createChain = new Promise((res) => { release = res; });
    return prev.then(fn).finally(() => release());
  }
  roleOf(ctx) { return this.store.roleOf(ctx, this.getConfig()); }
  conversationOf(ctx) { const c = visualConversation(ctx); if (!c) throw new VisualError('NO_ACCESS', '作品不可用', '只能在有明确会话上下文的地方生成或修改自己的作品。'); return c; }
  _dupResult(dup, role, conversation) {
    const rev = dup.revision;
    return {
      ok: true, artifactId: dup.record.artifactId, revision: rev.revision, width: rev.width, height: rev.height, bytes: rev.bytes,
      alt: rev.alt, warnings: [...(rev.warnings || [])], kind: rev.kind, title: rev.title, deduplicated: true,
    };
  }
  /** 生成或修改一张图；始终无外发副作用。 */
  async createVisual({ args = {}, ctx = {} }) {
    const cfg = visualConfig(this.getConfig);
    if (!cfg.enabled) throw new VisualError('VISUALS_DISABLED', 'QQ 可视化新功能尚未开启', '在配置里把 qqVisuals.enabled 设为 true 后重启/加载配置；旧的三类绘图不受影响。');
    const role = this.roleOf(ctx);
    const conversation = this.conversationOf(ctx);
    const started = Date.now();
    return await this._withCreateLock(async () => {
      const specInputProvided = args.spec !== undefined && args.spec !== null;
      let wantRevise = false, targetId = '';
      if (args.useLast !== undefined && typeof args.useLast !== 'boolean') throw new VisualError('INVALID_FIELD', 'useLast 必须是 true/false');
      wantRevise = args.useLast === true;
      for (const k of ['artifactId', 'revisionOf']) if (args[k] !== undefined && args[k] !== null && args[k] !== '') {
        if (typeof args[k] !== 'string' && typeof args[k] !== 'number') throw new VisualError('INVALID_FIELD', k + ' 必须是作品编号字符串');
        const val = String(args[k]).trim();
        if (val === 'last') wantRevise = true;
        else { wantRevise = true; targetId = val; }
      }
      let base = null;
      if (wantRevise) {
        const found = this.store.findEditableBase({ role, conversation, artifactId: targetId });
        if (!found.ok) {
          if (found.reason === 'EXPIRED') throw new VisualError('EXPIRED', '上一张图已超过 24 小时可修改时限', '请重新生成一张图。');
          if (found.reason === 'NO_ACCESS') throw new VisualError('NO_ACCESS', '作品不可用', '只能在当前会话修改最近一张图。');
          if (found.reason === 'NOT_EDITABLE') throw new VisualError('NOT_EDITABLE', '这张图已不是最近可修改的版本', '先查看上一张图，或重新生成。');
          throw new VisualError('NO_LAST_VISUAL', '当前会话没有可修改的上一张图', '先调用 diagram_visual 生成一张，或提供完整 spec 生成新图。');
        }
        base = { artifactId: found.record.artifactId, revision: found.revision.revision, record: found.record, prevRevision: found.revision };
      }
      let spec;
      if (specInputProvided) spec = validateVisualSpec(args.spec);
      else if (base) spec = clone(base.prevRevision.spec);
      else throw new VisualError('MISSING_SPEC', 'diagram_visual 需要 spec 对象', '传入 {version:1,kind,title,...}；修改上一张图时可省略 spec 仅改版式。');
      const override = presentationOverrideFromArgs(args);
      const presentation = normalizePresentation(spec.kind, override, base ? base.prevRevision.presentation : null);
      const specHash = sha256(stableStringify(spec));
      const presentationHash = sha256(stableStringify(presentation));
      const semanticHash = sha256(stableStringify(spec));
      const dup = this.store.findDuplicate({ role, conversation, specHash, presentationHash });
      if (dup) return this._dupResult(dup, role, conversation);
      const fonts = await ensureVisualFonts(this.fontResolver);
      const composed = composeVisual(spec, presentation);
      if (composed.height > cfg.maxHeight) throw new VisualError('TOO_DENSE', '图形高度超过上限 ' + cfg.maxHeight + ' 像素', '精简内容或拆成两张图。');
      const rendered = await this.renderer(composed.svg, { width: cfg.width, fontFiles: fonts.files, fontFamily: fonts.family, timeoutMs: cfg.renderTimeoutMs, maxConcurrent: cfg.maxConcurrent });
      const buf = rendered.buffer;
      if (!Buffer.isBuffer(buf) || buf.length < 12 || buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4e || buf[3] !== 0x47) throw new VisualError('RENDER_FAILED', '渲染结果不是有效 PNG', '请重试；若持续失败检查 resvg。');
      if (buf.length > cfg.maxOutputBytes) throw new VisualError('TOO_LARGE', '生成的 PNG 超过单图大小上限（' + cfg.maxOutputBytes + ' 字节）', '减少节点/数据点或简化文字后重试。');
      const alt = altTextFor(spec);
      const saved = this.store.saveRevision({
        role, conversation, base: base ? { artifactId: base.artifactId, revision: base.revision } : null,
        spec, specHash, presentation, presentationHash, semanticHash, buffer: buf, width: rendered.width, height: rendered.height,
        warnings: composed.warnings, alt, editTtlMs: cfg.editTtlHours * 3600 * 1000, artifactTtlMs: cfg.artifactTtlDays * 24 * 3600 * 1000,
      });
      const rev = saved.revision;
      try { this.logger?.info?.('visuals', 'artifact.ready', { artifactId: saved.record.artifactId, revision: rev.revision, kind: rev.kind, width: rev.width, height: rev.height, bytes: rev.bytes, status: 'ready', durationMs: Date.now() - started }); } catch {}
      return { ok: true, artifactId: saved.record.artifactId, revision: rev.revision, width: rev.width, height: rev.height, bytes: rev.bytes, alt: rev.alt, warnings: [...rev.warnings], kind: rev.kind, title: rev.title };
    });
  }
  getLast({ ctx = {} }) {
    const cfg = visualConfig(this.getConfig);
    if (!cfg.enabled) throw new VisualError('VISUALS_DISABLED', 'QQ 可视化新功能尚未开启');
    return this.store.getLast({ role: this.roleOf(ctx), conversation: this.conversationOf(ctx) });
  }
  clearLast({ ctx = {} }) {
    const cfg = visualConfig(this.getConfig);
    if (!cfg.enabled) throw new VisualError('VISUALS_DISABLED', 'QQ 可视化新功能尚未开启');
    return this.store.clearLast({ role: this.roleOf(ctx), conversation: this.conversationOf(ctx) });
  }
}

/** 工具层统一回传：VisualError 只给 code/hint/error，不暴露路径或原始 SVG。 */
export function visualErrorPayload(err) {
  const code = err && err.code ? String(err.code) : 'VISUAL_FAILED';
  const hint = err && err.hint ? String(err.hint) : '检查 spec 后重试；也可以改用文字说明。';
  const error = err && err.message ? String(err.message).slice(0, 300) : '可视化处理失败';
  return { ok: false, code, hint, error };
}
