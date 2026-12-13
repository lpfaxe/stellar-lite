export const HABIT_DEFAULTS = Object.freeze({
  strength: 0.2,
  inhibition: 0,
  reps: 0,
  lastAt: 0,
  lastContext: '',
});

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, Number(value) || 0));
}

export function normalizeHabit(raw = {}) {
  const source = raw && typeof raw === 'object' ? raw : {};
  return {
    strength: clamp(source.strength ?? HABIT_DEFAULTS.strength, 0, 1),
    inhibition: clamp(source.inhibition ?? HABIT_DEFAULTS.inhibition, 0, 1),
    reps: Math.max(0, Number(source.reps) || 0),
    lastAt: Number(source.lastAt) || 0,
    lastContext: String(source.lastContext || '').slice(0, 200),
  };
}

export function reinforceHabit(habit, { amount = 0.14, context = '', now = Date.now() } = {}) {
  const h = normalizeHabit(habit);
  const a = clamp(amount, 0.01, 0.5);
  return {
    ...h,
    strength: clamp(h.strength + a * (1 - h.strength), 0, 1),
    reps: h.reps + 1,
    lastAt: now,
    lastContext: String(context || h.lastContext || '').slice(0, 200),
  };
}

export function punishHabit(habit, { amount = 0.28, now = Date.now() } = {}) {
  const h = normalizeHabit(habit);
  const a = clamp(amount, 0.01, 0.6);
  return {
    ...h,
    inhibition: clamp(h.inhibition + a * (1 - h.inhibition), 0, 1),
    strength: clamp(h.strength - 0.03, 0, 1),
    lastAt: now,
  };
}

export function decayHabit(habit, now = Date.now(), { inhibitionHalfLifeDays = 7, strengthHalfLifeDays = 30 } = {}) {
  const h = normalizeHabit(habit);
  const dt = Math.max(0, now - (h.lastAt || now));
  const inhFactor = Math.pow(0.5, dt / Math.max(1, inhibitionHalfLifeDays * 86_400_000));
  const strFactor = Math.pow(0.5, dt / Math.max(1, strengthHalfLifeDays * 86_400_000));
  return {
    ...h,
    inhibition: clamp(h.inhibition * inhFactor, 0, 1),
    strength: clamp(0.2 + (h.strength - 0.2) * strFactor, 0, 1),
    lastAt: now,
  };
}

export function habitProbability(habit, { cue = 0.5, mood = 0 } = {}) {
  const h = normalizeHabit(habit);
  const c = clamp(cue, 0, 1);
  const m = clamp(mood, -1, 1);
  const z = 4 * (0.6 * h.strength - 1.2 * h.inhibition + 0.2 * c + 0.2 * m - 0.1);
  return 1 / (1 + Math.exp(-z));
}

export function habitPromptLine(habit, { cue = 0.5, mood = 0 } = {}) {
  const h = normalizeHabit(habit);
  return '习惯强度 ' + h.strength.toFixed(2) + '，抑制 ' + h.inhibition.toFixed(2) + '，当前概率 ' + habitProbability(h, { cue, mood }).toFixed(2);
}
