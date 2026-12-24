import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteJson } from '../config.js';
import { appendRotatedJsonl } from '../tail-jsonl.js';
import { normalizeAutonomyConfig, localDayKey } from '../autonomy/store.js';
import { WRITE_ACTIONS } from '../town/api.js';

// 统一执行治理：模型只能提出动作，来源（主人 / 自主 / 定时）与宿主上下文决定权限和额度。
// 这里保存的是计数与不含正文的审计，不保存模型参数、消息文本或任何凭证。
export class ExecutionGovernor {
  constructor({ stateDir, getConfig = () => ({}), logger = null, now = () => Date.now(), stopCheck = null } = {}) {
    this.stateDir = stateDir || path.join(process.cwd(), 'data', 'state');
    this.stateFile = path.join(this.stateDir, 'execution-governor.json');
    this.auditFile = path.join(this.stateDir, 'governor-audit.jsonl');
    this.stopFile = path.join(this.stateDir, 'emergency-stop.json');
    this.getConfig = getConfig;
    this.logger = logger;
    this.now = typeof now === 'function' ? now : () => Date.now();
    this.stopCheck = typeof stopCheck === 'function' ? stopCheck : null;
    this.state = null;
    fs.mkdirSync(this.stateDir, { recursive: true });
  }

  setStopCheck(fn) {
    this.stopCheck = typeof fn === 'function' ? fn : null;
  }

  assertRunning() {
    let stopped = false;
    try {
      if (this.stopCheck) stopped = Boolean(this.stopCheck());
      if (!stopped && fs.existsSync(this.stopFile)) {
        const d = JSON.parse(fs.readFileSync(this.stopFile, 'utf8'));
        stopped = Boolean(d?.stopped);
      }
    } catch { stopped = true; } // 急停文件存在但读不出来时也按停止处理，治理不能失败开放。
    if (stopped) {
      const err = new Error('执行治理拒绝：系统处于紧急停止状态');
      err.code = 'governance_stopped';
      throw err;
    }
  }

  principalOf(ctx = {}) {
    if (ctx?.autonomySelf === true || ctx?.executionSource === 'autonomy' || ctx?.executionPrincipal === 'autonomy') return 'autonomy';
    if (ctx?.executionSource === 'scheduled' || ctx?.executionSource === 'proactive' || ctx?.executionPrincipal === 'scheduled') return 'scheduled';
    return 'owner';
  }

  _emptyState(day) { return { version: 1, day, counts: {}, totals: {} }; }

  _load(now = this.now()) {
    const day = localDayKey(now);
    if (!this.state) {
      this.state = this._emptyState(day);
      try {
        if (fs.existsSync(this.stateFile)) {
          const d = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
          this.state = {
            version: 1,
            day: String(d?.day || day),
            counts: d?.counts && typeof d.counts === 'object' ? d.counts : {},
            totals: d?.totals && typeof d.totals === 'object' ? d.totals : {},
          };
        }
      } catch (err) {
        this.logger?.warn?.('governance', 'state.read_failed', { error: err?.message ?? String(err) });
        this.state = this._emptyState(day);
      }
    }
    if (this.state.day !== day) this.state = this._emptyState(day);
    return this.state;
  }

  _save() { atomicWriteJson(this.stateFile, this.state); }

  _limit(raw, fallback) {
    if (raw === undefined || raw === null || raw === '') return fallback;
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
  }

  _spec(bucket, totalLimit, extra = {}) {
    return { bucket, totalLimit: this._limit(totalLimit, null), ...extra };
  }

  // 只有工具中心认定的写动作才进入治理；读动作不受外发额度限制（急停仍由 invoke 统一负责）。
  policyFor(tool, args = {}, principal = 'owner', ctx = {}) {
    if (principal === 'owner') return null;
    const cfg = this.getConfig() || {};
    const ac = normalizeAutonomyConfig(cfg.autonomy);
    const g = cfg.governance && typeof cfg.governance === 'object' ? cfg.governance : {};
    const lim = (name, fallback) => this._limit(g[name], fallback);
    const act = String(args?.action || '').trim().toLowerCase();
    // Opt-in life loop owns outward contact/drafts and metadata exploration. The legacy
    // research fallback remains read-only for outward/social/video actions: it cannot
    // sidestep a durable receipt or acquire unapproved video/music material.
    if (principal==='autonomy' && cfg.life?.actionLoop?.enabled===true && ctx.sessionKey==='autonomy:free') {
      if ((tool==='qq' && ['send','reply_and_finish','send_image','send_file','sticker_send','share_card','ask_owner'].includes(act)) ||
          (tool==='qzone' && ['post','react','delete','video_watch','watch_video'].includes(act)) ||
          (tool==='bili' && !['status','feed','search'].includes(act))) {
        return {deny:true,reason:'life_action_control_required'};
      }
    }

    // M3：工作台账只允许主人操作；模型身份只能向自己已绑定的 run 提交报告。
    if (tool === 'work') {
      if (principal === 'autonomy' && ctx?.workRunId && ctx?.workItemId && act === 'report') return { bucket: 'work.report', auditOnly: true };
      return { deny: true, reason: 'work_owner_only' };
    }
    // QQ 读取依赖具体会话，不是工作运行的工作面；禁止其全部动作，避免未来新增出口绕过限次。
    if (principal === 'autonomy' && ctx?.workRunId && tool === 'qq') return { deny: true, reason: 'work_run_outward_action_disabled' };
    let spec = null;
    if (tool === 'qzone') {
      if (act === 'post') spec = this._spec('qzone.post', lim('autonomyDailyQzonePosts', this._limit(cfg.qzone?.autonomyDailyPosts, 2)));
      else if (act === 'react') {
        const type = String(args?.type || 'like').toLowerCase();
        if (type === 'comment') spec = this._spec('qzone.comment', lim('autonomyDailyQzoneComments', this._limit(cfg.qzone?.autonomyDailyComments, 5)));
        else if (type === 'like') spec = this._spec('qzone.like', lim('autonomyDailyQzoneLikes', this._limit(cfg.qzone?.autonomyDailyLikes, 10)));
      } else if (act === 'delete') spec = { deny: true, reason: 'qzone_delete_owner_only' };
    } else if (tool === 'bili') {
      if (act === 'comment_post') spec = this._spec('bili.comment', lim('autonomyDailyBiliComments', this._limit(cfg.bili?.autonomyDailyComments, 5)));
      else if (act === 'dynamic_post' || act === 'daily_dynamic' || act === 'share_dynamic') spec = this._spec('bili.dynamic', lim('autonomyDailyBiliDynamics', this._limit(cfg.bili?.autonomyDailyDynamics, this._limit(cfg.bili?.autonomyDailyPosts, 2))));
      else if (act === 'triple') spec = this._spec('bili.triple', lim('autonomyDailyBiliTriples', this._limit(cfg.bili?.autonomyDailyTriples, 1)));
      else if (act === 'dm') spec = this._spec('bili.dm', lim('autonomyDailyBiliDms', this._limit(cfg.bili?.autonomyDailyDms, 2)));
      else if (act === 'danmaku') spec = this._spec('bili.danmaku', lim('autonomyDailyBiliDanmaku', this._limit(cfg.bili?.autonomyDailyDanmaku, 3)));
      else if (act === 'fav') spec = this._spec('bili.fav', lim('autonomyDailyBiliFavs', this._limit(cfg.bili?.autonomyDailyFavs, 3)));
      else if (act === 'report') spec = this._spec('bili.report', lim('autonomyDailyBiliReports', this._limit(cfg.bili?.autonomyDailyReports, 1)));
      else if (act === 'comment_del') spec = { deny: true, reason: 'bili_delete_owner_only' };
    } else if (tool === 'town' && WRITE_ACTIONS.includes(act)) {
      spec = this._spec('town.write', lim('autonomyDailyTownWrites', this._limit(cfg.town?.autonomyDailyWrites, 10)));
    } else if (tool === 'office') {
      // Office 产物写入受管根目录：只限生成次数，读模板/清单不受限（急停仍统一生效）。
      if (act === 'create') spec = this._spec('office.create', lim('autonomyDailyOfficeCreates', this._limit(cfg.office?.autonomyDailyCreates, 5)));
      else if (act === 'delete' || act === 'publish' || act === 'send') spec = { deny: true, reason: 'office_action_owner_only' };
    }
    // M3：工作 run 仅可检索/生成受管产物并提交报告；任何外发/写外部动作在通用闸处拒绝。
    if (principal === 'autonomy' && ctx?.workRunId && spec) {
      if (!(tool === 'office' && act === 'create')) return { deny: true, reason: 'work_run_outward_action_disabled' };
    }
    if (!spec) return null;
    if (principal === 'scheduled' && !spec.deny) return { ...spec, auditOnly: true };
    return spec;
  }

  _audit(entry) {
    try {
      fs.mkdirSync(this.stateDir, { recursive: true });
      appendRotatedJsonl(this.auditFile, JSON.stringify({ at: new Date(this.now()).toISOString(), ...entry }), { maxBytes: 5 * 1024 * 1024 });
    } catch (err) {
      this.logger?.warn?.('governance', 'audit.write_failed', { error: err?.message ?? String(err) });
    }
  }

  _deny({ principal, tool, action, target, bucket = '', reason, used, limit }) {
    this._audit({ principal, tool, action, target: String(target || '').slice(0, 100), bucket, verdict: 'denied', reason, used, limit });
    const err = new Error('执行治理拒绝：' + reason + (limit !== undefined ? '（今日 ' + used + '/' + limit + '）' : ''));
    err.code = 'governance_denied';
    throw err;
  }

  _reserve(spec, principal, target) {
    const st = this._load();
    const bucket = spec.bucket;
    const countKey = bucket + '|' + String(target || '');
    const totalUsed = Number(st.totals[bucket]) || 0;
    const targetUsed = Number(st.counts[countKey]) || 0;
    const targetLimit = spec.perTargetLimit !== undefined && spec.perTargetLimit !== null ? spec.perTargetLimit : spec.totalLimit;
    if (targetLimit !== null && targetLimit !== undefined && targetUsed >= targetLimit) {
      return { ok: false, reason: 'target_daily_cap', used: targetUsed, limit: targetLimit, bucket, totalUsed, totalLimit: spec.totalLimit };
    }
    if (spec.totalLimit !== null && spec.totalLimit !== undefined && totalUsed >= spec.totalLimit) {
      return { ok: false, reason: 'total_daily_cap', used: totalUsed, limit: spec.totalLimit, bucket, totalUsed, totalLimit: spec.totalLimit };
    }
    st.counts[countKey] = targetUsed + 1;
    st.totals[bucket] = totalUsed + 1;
    this._save();
    return { ok: true, bucket, target: String(target || ''), countKey, day: st.day };
  }

  _rollback(ticket) {
    if (!ticket?.ok) return;
    const st = this._load();
    if (st.day !== ticket.day) return;
    const n = Number(st.counts[ticket.countKey]) || 0;
    if (n <= 1) delete st.counts[ticket.countKey]; else st.counts[ticket.countKey] = n - 1;
    const t = Number(st.totals[ticket.bucket]) || 0;
    if (t <= 1) delete st.totals[ticket.bucket]; else st.totals[ticket.bucket] = t - 1;
    this._save();
  }

  _effective(result) {
    if (!result || typeof result !== 'object') return true;
    // 发送结果未知（可能已送达）时额度已经真实消耗：保留配额，不能像“明确失败”一样回滚后鼓励重试。
    if (result.deliveryPending === true) return true;
    if (result.ok === false || result.dryRun === true || result.simulated === true || result.skipped === true || result.pendingApproval === true || result.sent === false) return false;
    return true;
  }

  _qqSpec() {
    const ac = normalizeAutonomyConfig(this.getConfig()?.autonomy);
    const g = this.getConfig()?.governance && typeof this.getConfig().governance === 'object' ? this.getConfig().governance : {};
    return {
      bucket: 'qq.outbound',
      perTargetLimit: this._limit(g.autonomyDailyQQPerPerson, ac.maxPerPersonPerDay),
      totalLimit: this._limit(g.autonomyDailyQQTotal, ac.maxTotalPerDay),
    };
  }

  async _governed(spec, principal, fn, meta) {
    let ticket = null;
    if (principal === 'autonomy' && !spec.auditOnly) {
      ticket = this._reserve(spec, principal, meta.target);
      if (!ticket.ok) this._deny({ ...meta, principal, bucket: spec.bucket, reason: ticket.reason, used: ticket.used, limit: ticket.limit });
    }
    try {
      const result = await fn();
      const effective = this._effective(result);
      if (ticket && effective) {
        const st = this._load();
        const pending = result && typeof result === 'object' && result.deliveryPending === true;
        this._audit({ ...meta, principal, bucket: spec.bucket, verdict: pending ? 'pending' : 'allowed', ...(pending ? { reason: String(result.code || 'delivery_unknown').slice(0, 80) } : {}), count: Number(st.counts[ticket.countKey]) || 0, limit: spec.totalLimit });
      } else if (ticket) {
        this._rollback(ticket);
        this._audit({ ...meta, principal, bucket: spec.bucket, verdict: 'skipped', reason: 'no_effective_action' });
      } else {
        this._audit({ ...meta, principal, bucket: spec.bucket || '', verdict: effective ? 'allowed' : 'skipped' });
      }
      return result;
    } catch (err) {
      if (ticket) this._rollback(ticket);
      this._audit({ ...meta, principal, bucket: spec.bucket || '', verdict: 'failed', reason: String(err?.code || 'handler_error').slice(0, 80) });
      throw err;
    }
  }

  async invoke(tool, args = {}, ctx = {}, fn) {
    if (typeof fn !== 'function') throw new Error('ExecutionGovernor.invoke 需要执行函数');
    this.assertRunning();
    const principal = this.principalOf(ctx);
    if (principal === 'owner') return await fn(args || {}, ctx || {});
    const clean = { ...(args || {}) };
    delete clean.force; // 来源由宿主钉死；模型参数不能把自主/定时动作升级为主人操作。
    const action = String(clean.action || clean.params?.action || '').trim().toLowerCase();
    const target = String(ctx?.peerId || ctx?.conversationKey || ctx?.sessionKey || '').slice(0, 100);
    const meta = { tool, action, target };
    const spec = this.policyFor(tool, clean, principal, ctx || {});
    const scoped = principal === 'autonomy'
      ? { ...(ctx || {}), isOwner: false, trusted: false, autonomySelf: true, executionPrincipal: 'autonomy' }
      : { ...(ctx || {}), executionPrincipal: 'scheduled' };
    if (spec?.deny) this._deny({ ...meta, principal, bucket: '', reason: spec.reason });
    if (spec) return await this._governed(spec, principal, () => fn(clean, scoped), meta);
    return await fn(clean, scoped);
  }

  // QQ 等底层出口在实际发送每一份内容前调用：只对实际成功的发送计数，share 的卡片+链接各算一条。
  async runSend(ctx = {}, meta = {}, fn) {
    if (typeof fn !== 'function') throw new Error('ExecutionGovernor.runSend 需要发送函数');
    this.assertRunning();
    const principal = this.principalOf(ctx);
    if (principal === 'owner') return await fn();
    const action = String(meta.kind || 'message');
    const target = String(meta.target || '').slice(0, 100);
    if (principal==='autonomy' && this.getConfig()?.life?.actionLoop?.enabled===true && ctx.sessionKey==='autonomy:free') {
      this._deny({tool:'qq',action,target,principal,bucket:'',reason:'life_action_control_required'});
    }
    if (principal === 'autonomy' && ctx?.workRunId) {
      this._deny({ tool: 'qq', action, target, principal, bucket: '', reason: 'work_run_outward_action_disabled' });
    }
    if (principal === 'autonomy') return await this._governed(this._qqSpec(), principal, fn, { tool: 'qq', action, target });
    try {
      const result = await fn();
      this._audit({ tool: 'qq', action, target, principal, bucket: 'qq.outbound', verdict: this._effective(result) ? 'allowed' : 'skipped' });
      return result;
    } catch (err) {
      this._audit({ tool: 'qq', action, target, principal, bucket: 'qq.outbound', verdict: 'failed', reason: String(err?.code || 'send_error').slice(0, 80) });
      throw err;
    }
  }

  status(now = this.now()) {
    const st = this._load(now);
    return { day: st.day, counts: { ...st.counts }, totals: { ...st.totals }, stop: Boolean(this.stopCheck ? this.stopCheck() : false) };
  }
}
