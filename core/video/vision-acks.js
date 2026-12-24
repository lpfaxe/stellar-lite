// One-shot acknowledgements for image inputs. A token is registered only after
// selectTimelineVisuals records a pending model input; AgentLoop acknowledges it
// only after a model response that still actually contained the images.
import crypto from 'node:crypto';
const pending = new Map();
const TTL_MS = 15 * 60 * 1000;
function purge(now = Date.now()) { for (const [k, v] of pending) if (!v || v.expiresAt <= now) pending.delete(k); }
export function registerVisionAck(callback, { ttlMs = TTL_MS, now = Date.now } = {}) {
  if (typeof callback !== 'function') return '';
  purge();
  const token = 'vack-' + crypto.randomBytes(12).toString('hex');
  pending.set(token, { callback, expiresAt: Number(now()) + Math.max(1000, Number(ttlMs) || TTL_MS) });
  return token;
}
export function acknowledgeVisionAck(token) {
  purge();
  const rec = pending.get(String(token || '')); if (!rec) return false;
  pending.delete(String(token));
  try { rec.callback(); return true; } catch { return false; }
}
export function pendingVisionAckCount() { purge(); return pending.size; }
export function clearVisionAcks() { pending.clear(); }
