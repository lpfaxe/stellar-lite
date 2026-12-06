import fs from 'node:fs';
import { sendJson, readJsonBody } from '../http-util.js';
import { createImageStore, mediaTypeOf } from '../../core/media/image-store.js';

let cached = null;
function storeOf(app) {
  if (!cached || cached.app !== app) cached = { app, store: createImageStore({ paths: app.paths, getConfig: app.getConfig }) };
  return cached.store;
}

export async function handleMediaRoutes({ req, res, url, app, auth }) {
  const store = storeOf(app);

  if (url.pathname === '/api/media/images' && req.method === 'GET') {
    const u = store.usage();
    return sendJson(res, 200, {
      ok: true,
      dir: u.dir,
      bytes: u.bytes,
      count: u.count,
      maxBytes: u.maxBytes,
      usedRatio: u.maxBytes ? Number((u.bytes / u.maxBytes).toFixed(4)) : 0,
      files: store.list(),
    });
  }

  if (url.pathname === '/api/media/images/file' && req.method === 'GET') {
    const name = String(url.searchParams.get('name') || '');
    let info;
    try {
      info = store.read(name);
    } catch (e) {
      return sendJson(res, 404, { ok: false, code: e?.code || 'not_found', error: e?.message || '图片不存在' });
    }
    let buf;
    try { buf = fs.readFileSync(info.abs); } catch { return sendJson(res, 500, { ok: false, error: '读取失败' }); }
    res.writeHead(200, {
      'Content-Type': mediaTypeOf(info.name),
      'Content-Length': String(buf.length),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(buf);
    return true;
  }

  if (url.pathname === '/api/media/images/delete' && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    const body = await readJsonBody(req);
    const name = String(body.name || '').trim();
    if (!name) return sendJson(res, 400, { ok: false, code: 'bad_name', error: '缺少 name' });
    let r;
    try { r = store.remove(name); } catch (e) {
      return sendJson(res, 400, { ok: false, code: e?.code || 'delete_failed', error: e?.message || String(e) });
    }
    return sendJson(res, r.ok ? 200 : 404, r);
  }

  return false;
}
