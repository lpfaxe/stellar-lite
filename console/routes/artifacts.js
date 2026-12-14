import { sendJson, readJsonBody } from '../http-util.js';

// 受管产物的控制面：所有接口都在控制台登录门槛之后；下载走鉴权，不暴露磁盘绝对路径。
function statusFor(err) {
  const code = String(err?.code || '');
  if (code === 'artifact_not_found' || code === 'artifact_version_not_found' || code === 'artifact_file_missing' || code === 'delivery_not_found') return 404;
  if (code === 'delivery_in_progress' || code === 'delivery_not_pending' || code === 'artifact_version_conflict' || code === 'artifact_store_corrupt' || code === 'artifact_deliveries_corrupt' || code === 'artifact_integrity_error') return 409;
  if (code === 'invalid_artifact_id' || code === 'invalid_artifact_version' || code === 'invalid_delivery_id' || code === 'invalid_delivery_resolution') return 400;
  if (String(err?.statusCode || '') === '413') return 413;
  return 400;
}
function sendErr(res, err, fallbackCode = 'artifact_route_error') {
  const out = { ok: false, code: err?.code || fallbackCode, error: err?.message || String(err) };
  if (err?.details && typeof err.details === 'object' && err.details.existingDeliveryId) out.existingDeliveryId = err.details.existingDeliveryId;
  return sendJson(res, statusFor(err), out);
}
function asciiFallback(name, version) {
  const s = String(name || '').replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_').slice(0, 100);
  return /\.xlsx$/i.test(s) ? s : `artifact-v${Number(version) || 1}.xlsx`;
}

export async function handleArtifactsRoutes({ req, res, url, app, auth }) {
  const p = url.pathname;
  if (p !== '/api/artifacts' && !p.startsWith('/api/artifacts/')) return false;
  const store = app.artifacts;
  if (!store) return sendJson(res, 503, { ok: false, code: 'artifact_store_unavailable', error: '受管产物库尚未启用' });
  try {
    if (p === '/api/artifacts' && req.method === 'GET') {
      const artifacts = await store.list();
      return sendJson(res, 200, { ok: true, count: artifacts.length, artifacts });
    }
    const resolveM = /^\/api\/artifacts\/deliveries\/([^/]+)\/resolve$/.exec(p);
    if (resolveM && req.method === 'POST') {
      if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
      const body = await readJsonBody(req, 16 * 1024);
      const deliveryId = decodeURIComponent(resolveM[1]);
      const decision = String(body.decision || '').trim().toLowerCase();
      if (decision !== 'confirmed' && decision !== 'failed') return sendJson(res, 400, { ok: false, code: 'invalid_delivery_resolution', error: 'decision 只能填 confirmed 或 failed' });
      const delivery = await store.resolveDelivery(deliveryId, decision);
      app.logger?.audit?.('artifacts.delivery.resolved', { deliveryId, decision, actor: 'owner_console' });
      return sendJson(res, 200, { ok: true, delivery });
    }
    const downloadM = /^\/api\/artifacts\/([^/]+)\/download$/.exec(p);
    if (downloadM && (req.method === 'GET' || req.method === 'HEAD')) {
      const id = decodeURIComponent(downloadM[1]);
      const vRaw = url.searchParams.get('version');
      const version = vRaw === null || vRaw === '' ? undefined : vRaw;
      const out = await store.readForDownload(id, version);
      res.writeHead(200, {
        'Content-Type': out.artifact.mime_type || 'application/octet-stream',
        'Content-Length': String(out.bytes.length),
        'Content-Disposition': `attachment; filename="${asciiFallback(out.filename, out.artifact.version)}"; filename*=UTF-8''${encodeURIComponent(out.filename)}`,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'X-Artifact-Sha256': out.sha256,
      });
      res.end(req.method === 'HEAD' ? undefined : out.bytes);
      return true;
    }
    const detailM = /^\/api\/artifacts\/([^/]+)$/.exec(p);
    if (detailM && req.method === 'GET') {
      const id = decodeURIComponent(detailM[1]);
      const detail = await store.get(id);
      return sendJson(res, 200, { ok: true, ...detail });
    }
    return sendJson(res, 405, { ok: false, code: 'method_not_allowed', error: '产物接口不支持该请求方法或路径' });
  } catch (err) {
    return sendErr(res, err);
  }
}
