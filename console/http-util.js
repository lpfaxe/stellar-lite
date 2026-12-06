import fs from 'node:fs';
import path from 'node:path';

export function applySecurityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'",
  );
}

export function sendJson(res, status, data) {
  if (res.headersSent) return true;
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(body);
  return true;
}

export function sendHtml(res, status, html) {
  if (res.headersSent) return true;
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(html);
  return true;
}

export async function readJsonBody(req, maxBytes = 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw Object.assign(new Error('请求体超过大小限制'), { statusCode: 413 });
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw Object.assign(new Error('JSON 格式错误'), { statusCode: 400 });
  }
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
};

export function serveStaticFile(res, publicDir, reqPath) {
  const rel = reqPath === '/' ? 'index.html' : String(reqPath || '').replace(/^\/+/, '');
  const resolved = path.resolve(publicDir, rel);
  const rootReal = path.resolve(publicDir);
  if (!resolved.startsWith(rootReal + path.sep) && resolved !== rootReal) {
    res.writeHead(403);
    return res.end('Forbidden');
  }
  let realTarget = resolved;
  try {
    const st = fs.statSync(resolved);
    if (st.isDirectory()) {
      res.writeHead(404);
      return res.end('Not Found');
    }
    const realRoot = fs.realpathSync(rootReal);
    realTarget = fs.realpathSync(resolved);
    if (!realTarget.startsWith(realRoot + path.sep) && realTarget !== realRoot) {
      res.writeHead(403);
      return res.end('Forbidden');
    }
  } catch {
    res.writeHead(404);
    return res.end('Not Found');
  }
  const ext = path.extname(realTarget).toLowerCase();
  const stream = fs.createReadStream(realTarget);
  let headersWritten = false;
  stream.on('open', () => {
    headersWritten = true;
    res.writeHead(200, {
      'content-type': MIME[ext] || 'application/octet-stream',
      'cache-control': 'no-store',
    });
    stream.pipe(res);
  });
  stream.on('error', (err) => {
    if (!headersWritten && !res.headersSent) {
      res.writeHead(err?.code === 'ENOENT' ? 404 : 500, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(err?.code === 'ENOENT' ? 'Not Found' : 'Static File Read Error');
    } else {
      res.destroy(err);
    }
  });
  return undefined;
}
