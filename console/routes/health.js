import { sendJson } from '../http-util.js';
import { collectHealth } from '../../core/health/probe.js';

const cache = new WeakMap();
export async function handleHealthRoutes({ req, res, url, app }) {
  if (url.pathname !== '/api/health-plus') return false;
  if (req.method !== 'GET') return sendJson(res,405,{ok:false,message:'仅允许读取'});
  let entry = cache.get(app);
  if (!entry || Date.now() - entry.at > 8000) {
    entry = { at:Date.now(), promise:collectHealth(app) };
    cache.set(app,entry);
  }
  try {
    const data = await entry.promise;
    return sendJson(res,200,data);
  } catch {
    cache.delete(app);
    return sendJson(res,503,{ok:false,message:'暂时无法读取健康状态，请稍后重试'});
  }
}
