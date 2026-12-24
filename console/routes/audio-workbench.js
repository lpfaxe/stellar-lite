import fs from 'node:fs';
import { sendJson, readJsonBody } from '../http-util.js';

function fail(res, err) {
  const status = Number(err?.status || err?.statusCode) || 500;
  const message = String(err?.message || err || '音频工作台操作失败');
  if (!res.headersSent) return sendJson(res, status, { ok: false, code: String(err?.code || 'audio_workbench_error'), error: message, message });
  return true;
}
function dec(v) { try { return decodeURIComponent(v); } catch { return v; } }
function parseRange(header, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header || '').trim());
  if (!m) return null;
  const a = m[1] === '' ? null : Number(m[1]); const b = m[2] === '' ? null : Number(m[2]);
  if (a === null && b === null) return null;
  if (a === null) { const n = Number(b); if (!Number.isFinite(n) || n <= 0) return null; return { start: Math.max(0, size - n), end: size - 1 }; }
  if (!Number.isFinite(a) || a < 0 || a >= size) return null;
  const end = b === null ? size - 1 : Math.min(b, size - 1);
  if (!Number.isFinite(end) || end < a) return null;
  return { start: a, end };
}
function sendFile(req, res, info) {
  let st; try { st = fs.statSync(info.absPath); } catch { return sendJson(res, 404, { ok: false, error: '文件不存在' }); }
  const size = st.size; const rangeHeader = req.headers.range;
  const range = rangeHeader ? parseRange(rangeHeader, size) : null;
  if (rangeHeader && !range) { res.writeHead(416, { 'Content-Range': 'bytes */' + size, 'Cache-Control': 'no-store' }); res.end(); return true; }
  const start = range ? range.start : 0; const end = range ? range.end : size - 1; const length = size ? end - start + 1 : 0;
  const headers = { 'Content-Type': info.mime || 'application/octet-stream', 'Content-Length': String(length), 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Disposition': 'inline' };
  if (range) headers['Content-Range'] = 'bytes ' + start + '-' + end + '/' + size;
  res.writeHead(range ? 206 : 200, headers);
  if (req.method === 'HEAD' || !length) { res.end(); return true; }
  const stream = fs.createReadStream(info.absPath, { start, end });
  stream.on('error', () => { try { res.destroy(); } catch {} });
  res.on('close', () => { try { stream.destroy(); } catch {} });
  stream.pipe(res); return true;
}

export async function handleAudioWorkbenchRoutes({ req, res, url, app, auth }) {
  const p = url.pathname || '';
  if (!(p === '/api/audio-workbench' || p.startsWith('/api/audio-workbench/'))) return false;
  const svc = app.audioWorkbench;
  if (!svc) return false;
  const method = String(req.method || 'GET').toUpperCase();
  try {
    if (p === '/api/audio-workbench/status' && method === 'GET') return sendJson(res, 200, await svc.status());
    if (p === '/api/audio-workbench/recordings' && method === 'GET') return sendJson(res, 200, svc.listRecordings());
    if (p === '/api/audio-workbench/import' && method === 'POST') {
      if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
      const len = req.headers['content-length'] ? Number(req.headers['content-length']) : null;
      const rec = await svc.importRecording({ name: url.searchParams.get('name') || 'recording', stream: req, expectedBytes: len });
      return sendJson(res, 201, { ok: true, recording: rec });
    }
    let m = /^\/api\/audio-workbench\/jobs\/([^/]+)$/.exec(p);
    if (m && method === 'GET') return sendJson(res, 200, svc.getJob(dec(m[1])));
    m = /^\/api\/audio-workbench\/recordings\/([^/]+)$/.exec(p);
    if (m && method === 'GET') return sendJson(res, 200, svc.getRecordingDetail(dec(m[1])));
    if (m && method === 'DELETE') {
      if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
      return sendJson(res, 200, await svc.deleteRecording(dec(m[1])));
    }
    m = /^\/api\/audio-workbench\/recordings\/([^/]+)\/analyze$/.exec(p);
    if (m && method === 'POST') {
      if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
      const body = await readJsonBody(req, 64 * 1024);
      return sendJson(res, 202, svc.startAnalysis(dec(m[1]), { withEvents: body.withEvents !== false, withFrames: body.withFrames !== false, language: String(body.language || ''), transcribe: body.transcribe !== false }));
    }
    m = /^\/api\/audio-workbench\/recordings\/([^/]+)\/transcript$/.exec(p);
    if (m && method === 'POST') {
      if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
      const body = await readJsonBody(req, 8 * 1024 * 1024);
      return sendJson(res, 200, svc.saveTranscript(dec(m[1]), { baseRevision: body.baseRevision, segments: body.segments }));
    }
    m = /^\/api\/audio-workbench\/recordings\/([^/]+)\/transcript\/reset$/.exec(p);
    if (m && method === 'POST') {
      if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
      const body = await readJsonBody(req, 64 * 1024);
      return sendJson(res, 200, svc.resetTranscript(dec(m[1]), { baseRevision: body.baseRevision }));
    }
    m = /^\/api\/audio-workbench\/recordings\/([^/]+)\/export$/.exec(p);
    if (m && (method === 'GET' || method === 'HEAD')) {
      const out = svc.exportRecording(dec(m[1]), url.searchParams.get('format') || 'txt');
      const len = Buffer.byteLength(out.body, 'utf8'); const ascii = out.filename.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '_');
      res.writeHead(200, { 'Content-Type': out.mime, 'Content-Length': String(len), 'Content-Disposition': 'attachment; filename="' + ascii + '"; filename*=UTF-8\'\'' + encodeURIComponent(out.filename), 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
      if (method === 'HEAD') res.end(); else res.end(out.body); return true;
    }
    m = /^\/api\/audio-workbench\/recordings\/([^/]+)\/search$/.exec(p);
    if (m && method === 'POST') {
      if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
      const body = await readJsonBody(req, 64 * 1024);
      return sendJson(res, 202, svc.startSearch(dec(m[1]), { method: body.method, query: body.query, startSec: body.startSec, endSec: body.endSec, topK: body.topK }));
    }
    m = /^\/api\/audio-workbench\/recordings\/([^/]+)\/separate$/.exec(p);
    if (m && method === 'POST') {
      if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
      await readJsonBody(req, 64 * 1024);
      return sendJson(res, 202, svc.startSeparation(dec(m[1])));
    }
    m = /^\/api\/audio-workbench\/recordings\/([^/]+)\/media$/.exec(p);
    if (m && (method === 'GET' || method === 'HEAD')) return sendFile(req, res, svc.getMediaFile(dec(m[1])));
    m = /^\/api\/audio-workbench\/recordings\/([^/]+)\/assets\/([^/]+)$/.exec(p);
    if (m && (method === 'GET' || method === 'HEAD')) return sendFile(req, res, svc.getAssetFile(dec(m[1]), dec(m[2])));
    if (p.startsWith('/api/audio-workbench/')) return sendJson(res, 404, { ok: false, code: 'not_found', error: '未知的音频工作台接口' });
    return false;
  } catch (err) { return fail(res, err); }
}
