import fs from 'node:fs';
import path from 'node:path';

const SECRET_VALUE_RE = /(sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|Bearer\s+[A-Za-z0-9._-]{12,}|SESSDATA=[A-Za-z0-9%,._-]{10,}|bili_jct=[A-Za-z0-9]{10,}|fbo_[A-Za-z0-9_-]{8,})/gi;

export function redactSecrets(text) {
  return String(text ?? '').replace(SECRET_VALUE_RE, (m) => {
    const low = m.toLowerCase();
    if (low.startsWith('bearer ')) return 'Bearer ***REDACTED***';
    if (low.startsWith('sessdata=')) return 'SESSDATA=***REDACTED***';
    if (low.startsWith('bili_jct=')) return 'bili_jct=***REDACTED***';
    return `${m.slice(0, 4)}***REDACTED***`;
  });
}

export function createLogger(logsDir) {
  const safeDir = logsDir;
  fs.mkdirSync(safeDir, { recursive: true });

  function write(channel, level, event, detail = {}) {
    const file = path.join(safeDir, `${channel}.jsonl`);
    let cleanDetail = {};
    try {
      cleanDetail = JSON.parse(redactSecrets(JSON.stringify(detail)));
    } catch {
      cleanDetail = { raw: redactSecrets(String(detail)) };
    }
    const line = JSON.stringify({
      at: new Date().toISOString(),
      ts: Date.now(),
      level,
      event,
      ...cleanDetail,
    });
    try {
      fs.appendFileSync(file, line + '\n', 'utf8');
    } catch {
      // 日志写失败不阻断业务链路
    }
  }

  return {
    info: (channel, event, detail) => write(channel, 'info', event, detail),
    warn: (channel, event, detail) => write(channel, 'warn', event, detail),
    error: (channel, event, detail) => write(channel, 'error', event, detail),
    audit: (event, detail) => write('audit', 'audit', event, detail),
    readRecent(channel = 'brain', limit = 100) {
      const safeChannel = String(channel || 'brain').replace(/[^a-zA-Z0-9_-]/g, '');
      const file = path.join(safeDir, `${safeChannel}.jsonl`);
      if (!fs.existsSync(file)) return [];
      const raw = fs.readFileSync(file, 'utf8');
      const lines = raw.trim().split(/\r?\n/).filter(Boolean);
      return lines.slice(-Math.max(1, Math.min(500, limit))).reverse().map((l) => {
        try { return JSON.parse(l); } catch { return { raw: l }; }
      });
    },
  };
}
