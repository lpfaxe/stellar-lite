import fs from 'node:fs';
import path from 'node:path';
import { appendRotatedJsonl } from '../tail-jsonl.js';

const minute = 60000;
const slots = 7 * 24 * 60;
const monitors = new WeakMap();

export function summarizeAvailability(samples, now = Date.now()) {
  const end = Math.floor(now / minute);
  let up = 0, observed = 0, faults = 0, last = null, began = null, restoredMinutes = 0, restored = 0;
  for (let i = end - slots + 1; i <= end; i++) {
    const active = samples.get(i);
    if (typeof active !== 'boolean') {
      // A sampling gap (including process downtime) is not evidence of network loss.
      last = null;
      began = null;
      continue;
    }
    if (i > end - 1440) {
      observed++;
      if (active) up++;
    }
    if (!active && last === true) { faults++; began = i; }
    if (active && began !== null) {
      restoredMinutes += i - began;
      restored++;
      began = null;
    }
    last = active;
  }
  return {
    observed, faults, recovered: restored,
    availability24: observed ? Number((100 * up / observed).toFixed(2)) : null,
    meanRecoveryMinutes: restored ? Number((restoredMinutes / restored).toFixed(1)) : null,
    downSince: began === null ? null : began * minute,
  };
}

function recentSamples(dir, now) {
  const samples = new Map();
  const begin = Math.floor(now / minute) - slots;
  for (const name of ['ws-health.1.jsonl', 'ws-health.jsonl']) {
    const file = path.join(dir, name);
    if (!fs.existsSync(file)) continue;
    if (fs.statSync(file).size > 1024 * 1024) throw new Error('采样日志超过上限');
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      if (!line) continue;
      let item;
      try { item = JSON.parse(line); } catch { continue; }
      if (Array.isArray(item) && Number.isInteger(item[0]) && item[0] > begin && typeof item[1] === 'boolean') {
        samples.set(item[0], item[1]);
      }
    }
  }
  return samples;
}

export function startHealthMonitor(app) {
  if (monitors.has(app)) return monitors.get(app).stop;
  let samples;
  try { samples = recentSamples(app.paths.logsDir, Date.now()); }
  catch { app.logger?.warn('system','health.history.unavailable'); samples = new Map(); }
  const state = { samples, persistenceError: false };
  function tick() {
    try {
      const ws = app.qqWs.status();
      if (!ws.enabled) return;
      const slot = Math.floor(Date.now() / minute);
      const up = Boolean(ws.connected && !ws.stale);
      samples.set(slot, up);
      for (const key of samples.keys()) { if (key > slot - slots) break; samples.delete(key); }
      appendRotatedJsonl(path.join(app.paths.logsDir, 'ws-health.jsonl'), JSON.stringify([slot,up]), { maxBytes: 256 * 1024, keep: 1 });
      state.persistenceError = false;
    } catch {
      if (!state.persistenceError) app.logger?.warn('system', 'health.sampling.failed');
      state.persistenceError = true;
    }
  }
  // Avoid counting a new process's initial handshake as an outage.
  const timer = setInterval(tick, minute);
  timer.unref();
  state.stop = () => { clearInterval(timer); monitors.delete(app); };
  monitors.set(app, state);
  return state.stop;
}

export function availabilityFor(app) {
  const state = monitors.get(app);
  return { ...summarizeAvailability(state?.samples || new Map()), sampling: Boolean(state), persistenceError: Boolean(state?.persistenceError) };
}
