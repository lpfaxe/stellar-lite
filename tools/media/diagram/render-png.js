// 可视化 PNG 渲染客户端：每个任务放进独立 Worker，超时真正 terminate；有界并发排队。
import { Worker } from 'node:worker_threads';
import { VisualError } from './errors.js';
import { assertSafeSvg } from './render.js';

// 一个进程内共享的并发闸门：避免同时拉起过多 resvg 实例。
const limiter = { active: 0, queue: [], max: 1 };
async function withSlot(maxConcurrent, fn) {
  const max = Math.max(1, Math.min(4, Math.round(Number(maxConcurrent) || 1)));
  limiter.max = max;
  if (limiter.active >= limiter.max) await new Promise((resolve) => limiter.queue.push(resolve));
  limiter.active += 1;
  try { return await fn(); }
  finally {
    limiter.active -= 1;
    while (limiter.queue.length && limiter.active < limiter.max) { limiter.active += 1; const next = limiter.queue.shift(); next(); }
  }
}

export async function renderVisualPng(svg, { width = 1080, fontFiles = [], fontFamily = '', timeoutMs = 15000, maxConcurrent = 1 } = {}) {
  assertSafeSvg(svg);
  const ms = Math.max(10, Math.min(60000, Math.round(Number(timeoutMs) || 15000)));
  return await withSlot(maxConcurrent, async () => {
    return await new Promise((resolve, reject) => {
      let settled = false;
      let worker;
      const finish = (fn, value) => { if (settled) return; settled = true; clearTimeout(timer); try { worker.terminate().catch(() => {}); } catch {} fn(value); };
      try {
        worker = new Worker(new URL('./visual-worker.js', import.meta.url), {
          workerData: { svg, width, fontFiles: Array.isArray(fontFiles) ? fontFiles.slice(0, 8) : [], fontFamily: String(fontFamily || '') },
          resourceLimits: { maxOldGenerationSizeMb: 256, maxYoungGenerationSizeMb: 64, stackSizeMb: 4 },
          execArgv: [],
        });
      } catch (err) {
        reject(new VisualError('RENDER_FAILED', '无法启动绘图渲染线程：' + (err && err.message ? err.message : String(err)), '检查 Node worker_threads 是否可用。'));
        return;
      }
      const timer = setTimeout(async () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { await worker.terminate(); } catch {}
        reject(new VisualError('RENDER_TIMEOUT', '绘图渲染超时（超过 ' + ms + ' 毫秒）', '内容过于复杂或渲染资源不足；精简内容或减少图幅后重试。'));
      }, ms);
      worker.once('message', (msg) => {
        if (!msg || msg.ok !== true) {
          const code = msg && msg.code ? String(msg.code) : 'RENDER_FAILED';
          finish(reject, new VisualError(code === 'RENDER_UNAVAILABLE' ? 'RENDER_UNAVAILABLE' : 'RENDER_FAILED', '绘图渲染失败：' + String((msg && msg.message) || '未知错误'), '检查版式/字体或稍后重试。'));
          return;
        }
        const buf = Buffer.isBuffer(msg.png) ? msg.png : Buffer.from(msg.png);
        finish(resolve, { buffer: buf, width: Number(msg.width) || 0, height: Number(msg.height) || 0 });
      });
      worker.once('error', (err) => {
        finish(reject, new VisualError('RENDER_FAILED', '绘图渲染线程出错：' + (err && err.message ? err.message : String(err)), '请重试；若持续失败检查字体与渲染组件。'));
      });
      worker.once('exit', (code) => {
        if (!settled) finish(reject, new VisualError('RENDER_FAILED', '绘图渲染线程意外退出（退出码 ' + code + '）', '请重试；若持续失败检查字体与渲染组件。'));
      });
    });
  });
}
