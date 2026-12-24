import { sendJson } from '../http-util.js';
import { memoryLinks } from '../../core/memory/links.js';

export async function handleMemoryLinksRoutes({ req, res, url, app }) {
  if (url.pathname !== '/api/memory/links') return false;
  res.setHeader('Cache-Control', 'private, no-store');
  if (req.method !== 'GET') return sendJson(res, 405, { ok:false, message:'仅可查看' });
  const id = url.searchParams.get('id') || '';
  const type = url.searchParams.get('type') || 'topic';
  if (id.length > 128 || !['topic','fact'].includes(type) || url.searchParams.has('ownerId')) {
    return sendJson(res, 400, { ok:false, message:'请选择当前实例中的话题或事实' });
  }
  try {
    const result = memoryLinks(app.memoryService.db(), app.getConfig().ownerQQ, { type, id });
    if (!result) return sendJson(res, 404, { ok:false, message:'未找到可查看的记忆' });
    return sendJson(res, 200, { ok:true, ...result });
  } catch (err) {
    app.logger?.warn?.('memory', 'links.failed', { code: err?.code || 'query_failed' });
    return sendJson(res, 500, { ok:false, message:'读取记忆关系失败，请核对数据库版本及索引。' });
  }
}
