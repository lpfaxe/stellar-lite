import { ReminderService } from './service.js';
export class ReminderRunner {
  constructor({ service, getConfig = null, logger = null } = {}) {
    this.service = service; this.getConfig = typeof getConfig === 'function' ? getConfig : () => ({}); this.logger = logger;
    this._timer = null; this._running = false; this._stopped = true;
  }
  _tickMs() { const n = Number(this.getConfig()?.reminders?.tickMs); return Number.isFinite(n) ? Math.max(1000, Math.min(3600000, Math.trunc(n))) : 15000; }
  start() {
    if (!this._stopped) return;
    this._stopped = false; this._schedule(800);
  }
  _schedule(ms) {
    if (this._stopped) return;
    this._timer = setTimeout(() => { this._run().catch(() => {}); }, ms);
    try { this._timer.unref?.(); } catch {}
  }
  async _run() {
    if (this._stopped || this._running) return;
    this._running = true;
    try { const r = await this.service.tick(); if (r?.ok && r.claimed > 0) this.logger?.info?.('reminders', 'runner.tick', { claimed: r.claimed, sent: r.sent, retried: r.retried, failed: r.failed, unknown: r.unknown }); }
    catch (err) { this.logger?.warn?.('reminders', 'runner.error', { error: String(err?.message || err).slice(0, 120) }); }
    finally { this._running = false; if (!this._stopped) this._schedule(this._tickMs()); }
  }
  stop() { this._stopped = true; if (this._timer) { clearTimeout(this._timer); this._timer = null; } }
}
