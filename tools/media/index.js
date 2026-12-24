import { createDouyinBrowserTool } from './douyin/browser-browse.js';
import fs from 'node:fs';
import path from 'node:path';
import { assertPathInside } from '../../core/security/guards.js';
import { safeFetch, safeFetchBuffer } from '../../core/security/safe-fetch.js';
import { listCabinetNames, saveToCabinet, readCabinetPreview } from './file-cabinet.js';
import { extractDocument, MAX_LARGE_INPUT_BYTES, inspectPdfBuffer } from './doc-extract.js';
import { pdfOutline, pdfReadDeep, pdfExtractFigure } from './pdf-deep.js';
import { preloadWebImages, pickWebImages } from './webimg-sheet.js';
import { isAudioFileName, transcribeAudio } from './audio-transcribe.js';
import { analyzeAudioEvents, probeAudioEventsHealth } from './audio-events.js';
import { plotFunction } from './diagram/function-plot.js';
import { plotCurve } from './diagram/curve-plot.js';
import { drawMindmap } from './diagram/mindmap.js';
import { renderSvgToPng } from './diagram/render.js';
import { VisualArtifactStore } from './diagram/artifacts.js';
import { VisualService, visualErrorPayload } from './diagram/service.js';
import { createImageStore } from '../../core/media/image-store.js';
import { DouyinService } from './douyin/service.js';
import { createDouyinSourceProvider } from './douyin/provider.js';

const BING_NOISE_RE = /(?:bing\.com\/sa\/simg\/|facebook_sharing|r\.bing\.com\/)/i;

export function extractBingImageUrls(html = '', limit = 5) {
  const cap = Math.max(1, Math.min(20, Number(limit) || 5));
  const body = String(html || '');
  const clean = (raw) => String(raw || '').replace(/&amp;/gi, '&').replace(/\\u002f/gi, '/').trim();
  const isCandidate = (u) => /^https?:\/\//i.test(u) && !BING_NOISE_RE.test(u);

  const murls = [];
  for (const m of body.matchAll(/murl&quot;:&quot;(https?:\/\/[^"\s<>]+?)&quot;/gi)) {
    const u = clean(m[1]);
    if (isCandidate(u)) murls.push(u);
  }
  for (const m of body.matchAll(/"murl":"(https?:\/\/[^"]+)"/gi)) {
    const u = clean(m[1]);
    if (isCandidate(u)) murls.push(u);
  }
  const uniqueMurls = [...new Set(murls)];
  if (uniqueMurls.length) return uniqueMurls.slice(0, cap);

  const generic = (body.match(/https?:\/\/[^"'\s<>]+\.(?:jpg|jpeg|png|webp)(?:\?[^"'\s<>]*)?/gi) || [])
    .map(clean)
    .filter(isCandidate);
  return [...new Set(generic)].slice(0, cap);
}

const OWNER_ONLY_MEDIA_ACTIONS = new Set([
  'files_list',
  'files_read',
  'files_save',
  'doc_read',
  'pdf_read',
  'pdf_check',
  'pdf_outline',
  'pdf_figure',
  'spill_read',
  'audio_transcribe',
  'audio_events',
  'image_save',
  'image_delete',
  'vlog_status',
]);

export function createMediaTool({ paths, getConfig, spillStore = null, visualArtifacts = null, visualFontResolver = undefined, visualRenderer = undefined, visualLogger = null, douyinService = null, douyinProvider = null, douyinBrowserRunner = null }) {
  const browseDouyin = createDouyinBrowserTool({ paths, getConfig, runner: douyinBrowserRunner, getAttachmentBuffer: (ref, ctx) => getDouyin().readAttachmentForFrames(ref, ctx) });
  const images = getConfig ? createImageStore({ paths, getConfig }) : null;
  const webimgDir = path.join(paths.mediaDir, 'webimg');
  fs.mkdirSync(webimgDir, { recursive: true });
  fs.mkdirSync(paths.filesDir, { recursive: true });
  let visuals = null;
  const getVisuals = () => {
    if (visuals) return visuals;
    const store = visualArtifacts || new VisualArtifactStore({ root: path.join(paths.mediaDir, 'visuals'), getConfig, logger: visualLogger });
    visuals = new VisualService({ store, getConfig, fontResolver: visualFontResolver, renderer: visualRenderer, logger: visualLogger });
    return visuals;
  };
  let douyin = douyinService;
  const getDouyin = () => {
    if (douyin) return douyin;
    douyin = new DouyinService({ paths, getConfig, logger: visualLogger, sourceProvider: douyinProvider || createDouyinSourceProvider({ paths, getConfig, logger: visualLogger }) });
    return douyin;
  };

  return async function executeMedia(args = {}, ctx = {}) {
    const act = String(args.action || '').trim().toLowerCase();
    if (act === 'files_list' || act === 'files_read' || act === 'files_save') {
      const execSource = String(ctx?.executionSource || '').trim().toLowerCase();
      const execPrincipal = String(ctx?.executionPrincipal || '').trim().toLowerCase();
      if (
        !ctx
        || ctx.isOwner !== true
        || ctx.autonomySelf === true
        || Boolean(String(ctx.workRunId || '').trim())
        || ctx.inboxTriage === true
        || ['autonomy', 'scheduled', 'proactive', 'work'].includes(execSource)
        || ['autonomy', 'scheduled'].includes(execPrincipal)
      ) {
        throw new Error('权限不足：文件柜操作仅限主人会话执行');
      }
    }
    if (OWNER_ONLY_MEDIA_ACTIONS.has(act) && ctx && ctx.isOwner === false) {
      throw new Error('权限不足：文件柜、文档读取与图片夹写入/删除仅限主人会话执行');
    }

    if (act === 'image_list') {
      if (!images) return { ok: false, code: 'images_off', error: '图片夹未装配', hint: '检查 core/app.js 是否传入 getConfig。' };
      const u = images.usage();
      return { ok: true, dir: u.dir, bytes: u.bytes, count: u.count, maxBytes: u.maxBytes, files: images.list() };
    }

    if (act === 'image_save') {
      if (!images) return { ok: false, code: 'images_off', error: '图片夹未装配', hint: '同上。' };
      try {
        if (args.url) {
          const img = await safeFetchBuffer(String(args.url), 20 * 1024 * 1024);
          return { ok: true, ...images.saveBuffer(img.buffer, { name: args.name, mediaType: '' }) };
        }
        if (args.base64) {
          const buf = Buffer.from(String(args.base64).replace(/^data:[^,]+,/, ''), 'base64');
          return { ok: true, ...images.saveBuffer(buf, { name: args.name, mediaType: String(args.mediaType || '') }) };
        }
        if (args.path) return { ok: true, ...images.saveFile(String(args.path), { name: args.name }) };
        return { ok: false, code: 'bad_args', error: 'image_save 需要 url / base64 / path 之一', hint: '或先用 webimg_search(download=true)。' };
      } catch (err) {
        return { ok: false, code: err?.code || 'image_save_failed', error: err?.message || String(err), hint: err?.hint || '在控制台「图片夹」看用量再决定删哪张。' };
      }
    }

    if (act === 'image_delete') {
      if (!images) return { ok: false, code: 'images_off', error: '图片夹未装配', hint: '同上。' };
      return images.remove(String(args.name || ''));
    }

    if (act === 'files_list') {
      return { dir: paths.filesDir, files: listCabinetNames(paths.filesDir) };
    }

    if (act === 'files_read') {
      return readCabinetPreview(paths.filesDir, args.name);
    }

    if (act === 'files_save') {
      const name = String(args.name || '').trim();
      const content = String(args.text ?? args.content ?? '');
      if (!name || !content) throw new Error('files_save 需要 name 与 text');
      return saveToCabinet(paths.filesDir, name, Buffer.from(content, 'utf8'), { by: 'stellar', note: args.note || '' });
    }

    if (act === 'diagram_function') {
      const r = plotFunction(args);
      const out = await renderSvgToPng(r.svg, { width: r.width, prefix: 'function' });
      return { ok: true, file: out.file, width: out.width, height: out.height, bytes: out.bytes, meta: r.meta };
    }

    if (act === 'diagram_curve') {
      const r = plotCurve(args);
      const out = await renderSvgToPng(r.svg, { width: r.width, prefix: 'curve' });
      return { ok: true, file: out.file, width: out.width, height: out.height, bytes: out.bytes, meta: r.meta };
    }

    if (act === 'diagram_mindmap') {
      const r = drawMindmap(args.tree, { width: args.width, height: args.height });
      const out = await renderSvgToPng(r.svg, { width: r.width, prefix: 'mindmap' });
      return { ok: true, file: out.file, width: out.width, height: out.height, bytes: out.bytes, meta: r.meta };
    }

    // V1–V3：受控 QQ 可视化（生成无外发副作用；模型只拿回不透明编号与尺寸/描述）。
    if (act === 'diagram_visual') {
      try { return await getVisuals().createVisual({ args, ctx }); }
      catch (err) { return visualErrorPayload(err); }
    }

    if (act === 'diagram_last') {
      try { return getVisuals().getLast({ ctx }); }
      catch (err) { return visualErrorPayload(err); }
    }

    if (act === 'diagram_clear_last') {
      try { return getVisuals().clearLast({ ctx }); }
      catch (err) { return visualErrorPayload(err); }
    }

    if (act === 'webimg_list') {
      const names = fs.readdirSync(webimgDir).filter((n) => /\.(png|jpe?g|webp|gif)$/i.test(n));
      return { dir: webimgDir, count: names.length, files: names.slice(0, 30) };
    }

    if (act === 'webimg_search') {
      const q = String(args.query || '').trim();
      if (!q) throw new Error('webimg_search 需要 query');
      const url = `https://cn.bing.com/images/search?q=${encodeURIComponent(q)}&form=HDRSC2`;
      const page = await safeFetch(url, 300000);
      const urls = extractBingImageUrls(page.body, args.preload === true ? Math.max(12, Math.min(24, Number(args.n) || 16)) : (Number(args.n) || 5));
      if (args.preload === true) {
        return await preloadWebImages({
          query: q,
          urls,
          webimgDir,
          maxItems: Math.min(16, Number(args.n) || 12),
        });
      }
      const downloaded = [];
      if (args.download === true && urls.length) {
        for (let i = 0; i < Math.min(2, urls.length); i += 1) {
          try {
            const img = await safeFetchBuffer(urls[i], 4 * 1024 * 1024);
            const fname = `img-${Date.now()}-${i + 1}.jpg`;
            fs.writeFileSync(path.join(webimgDir, fname), img.buffer);
            downloaded.push(path.join(webimgDir, fname));
            try { images?.saveBuffer(img.buffer, { name: fname }); } catch { /* 图片夹满时仍然保留 webimg 缓存 */ }
          } catch {}
        }
      }
      return { query: q, candidates: urls, downloaded };
    }

    if (act === 'webimg_preload') {
      const q = String(args.query || '').trim();
      let urls = Array.isArray(args.urls) ? args.urls : [];
      if (!urls.length) {
        if (!q) throw new Error('webimg_preload 需要提供 query 或 urls');
        const url = `https://cn.bing.com/images/search?q=${encodeURIComponent(q)}&form=HDRSC2`;
        const page = await safeFetch(url, 300000);
        urls = extractBingImageUrls(page.body, Math.max(12, Math.min(24, Number(args.n) || 16)));
      }
      return await preloadWebImages({
        query: q,
        urls,
        webimgDir,
        maxItems: Math.min(16, Number(args.n) || 12),
      });
    }

    if (act === 'webimg_pick') {
      return pickWebImages({
        batchId: String(args.batchId || ''),
        indices: args.indices,
        webimgDir,
        images,
        saveToImages: args.saveToImages === true,
      });
    }

    if (act === 'spill_read') {
      if (!spillStore) {
        return { ok: false, code: 'spill_unavailable', error: '超长文本缓存区未启用' };
      }
      return spillStore.read({
        id: args.id || args.spillId || '',
        filePath: args.path || '',
        offset: args.offset,
        maxChars: args.maxChars,
      });
    }

    if (act === 'pdf_check') {
      const rawPath = String(args.path || (args.name ? path.join(paths.filesDir, path.basename(String(args.name))) : '')).trim();
      if (!rawPath) throw new Error('pdf_check 需要提供 path 或文件柜文件名 name');
      const file = assertPathInside(rawPath, [paths.filesDir, paths.mediaDir]);
      const stat = fs.statSync(file);
      if (stat.size > MAX_LARGE_INPUT_BYTES) {
        throw new Error(`文件过大（${(stat.size / 1048576).toFixed(1)} MB），超出 ${Math.round(MAX_LARGE_INPUT_BYTES / 1048576)} MB 上限`);
      }
      const buf = fs.readFileSync(file);
      const res = await inspectPdfBuffer(buf, {
        samplePages: Number(args.samplePages) || 5,
        inlineMaxPages: Number(args.inlineMaxPages) || 10,
        inlineMaxChars: Number(args.inlineMaxChars) || 6000,
      });
      return { file, ...res };
    }

    if (act === 'pdf_outline') {
      const rawPath = String(args.path || (args.name ? path.join(paths.filesDir, path.basename(String(args.name))) : '')).trim();
      if (!rawPath) throw new Error('pdf_outline 需要提供 path 或文件柜文件名 name');
      const file = assertPathInside(rawPath, [paths.filesDir, paths.mediaDir]);
      const cfg = getConfig ? getConfig() : {};
      const out = await pdfOutline(file, { paths, cfg, ocr: args.ocr || 'auto' });
      return { file, ...out };
    }

    if (act === 'pdf_figure') {
      const rawPath = String(args.path || (args.name ? path.join(paths.filesDir, path.basename(String(args.name))) : '')).trim();
      if (!rawPath) throw new Error('pdf_figure 需要提供 path 或文件柜文件名 name');
      const file = assertPathInside(rawPath, [paths.filesDir, paths.mediaDir]);
      const cfg = getConfig ? getConfig() : {};
      const res = await pdfExtractFigure(file, {
        paths,
        cfg,
        chapter: args.chapter,
        page: args.page,
        figure: args.figure || '',
        ocr: args.ocr || 'auto',
      });
      return { sourceFile: file, ...res };
    }

    if (act === 'doc_read' || act === 'pdf_read') {
      const rawPath = String(args.path || (args.name ? path.join(paths.filesDir, path.basename(String(args.name))) : '')).trim();
      if (!rawPath) throw new Error(`${act} 需要提供 path 或文件柜文件名 name`);
      const file = assertPathInside(rawPath, [paths.filesDir, paths.mediaDir]);
      const cfg = getConfig ? getConfig() : {};
      const useDeepPdf = act === 'pdf_read' && (
        args.chapter !== undefined
        || Boolean(args.pages)
        || (args.ocr !== undefined && args.ocr !== 'off')
      );
      if (useDeepPdf) {
        const deep = await pdfReadDeep(file, {
          paths,
          cfg,
          chapter: args.chapter,
          pages: args.pages || '',
          startPage: args.startPage,
          endPage: args.endPage,
          maxChars: Number(args.maxChars) || 12000,
          ocr: args.ocr || 'auto',
        });
        if (deep.ok && deep.clipped && spillStore && deep.fullText) {
          const sp = spillStore.write(deep.fullText, { tool: 'media', action: act, file: path.basename(file) });
          return {
            ok: true,
            file,
            kind: 'pdf',
            totalPages: deep.totalPages,
            startPage: deep.startPage,
            endPage: deep.endPage,
            ocrUsed: deep.ocrUsed,
            ocrProvider: deep.ocrProvider,
            chars: deep.chars,
            clipped: true,
            spillId: sp.id,
            spillHint: `正文共 ${sp.totalChars} 字已落盘，调用 media(action="spill_read", id="${sp.id}", offset=${deep.text.length}, maxChars=8000) 可分段续读。`,
            text: deep.text,
          };
        }
        if (deep.ok) {
          const { fullText: _ft, ...rest } = deep;
          return { file, kind: 'pdf', ...rest };
        }
        return { file, kind: 'pdf', ...deep };
      }

      const res = await extractDocument({
        filePath: file,
        maxChars: Number(args.maxChars) || 12000,
        maxPages: Number(args.maxPages) || 15,
        maxRows: Number(args.maxRows) || 250,
        startPage: args.startPage,
        endPage: args.endPage,
      });
      if (!res.ok) {
        if (res.suspectScan && act === 'pdf_read' && args.ocr !== 'off') {
          const deep = await pdfReadDeep(file, {
            paths,
            cfg,
            startPage: args.startPage,
            endPage: args.endPage,
            maxChars: Number(args.maxChars) || 12000,
            ocr: args.ocr || 'auto',
          });
          if (deep.ok) {
            const { fullText: _ft, ...rest } = deep;
            return { file, kind: 'pdf', ...rest };
          }
        }
        if (res.suspectScan) {
          return {
            ok: false,
            file,
            kind: res.kind,
            kindLabel: res.kindLabel,
            suspectScan: true,
            meta: res.meta,
            error: res.error,
            hint: res.hint,
          };
        }
        throw new Error(res.error || '文档解析失败');
      }
      let spillMeta = {};
      if (res.clipped && spillStore && res.fullText) {
        const sp = spillStore.write(res.fullText, { tool: 'media', action: act, file: path.basename(file) });
        spillMeta = {
          spillId: sp.id,
          spillHint: `文档共 ${sp.totalChars} 字已落盘，调用 media(action="spill_read", id="${sp.id}", offset=${res.text.length}, maxChars=8000) 可分段续读。`,
        };
      }
      return {
        ok: true,
        file,
        kind: res.kind,
        kindLabel: res.kindLabel,
        chars: res.chars,
        clipped: res.clipped,
        ...spillMeta,
        meta: res.meta,
        ...(res.suspectScan ? { suspectScan: true, warning: res.warning, hint: res.hint } : {}),
        text: res.text,
      };
    }

    if (act === 'douyin_browse' || act === 'douyin_browser_watch') return browseDouyin(act, args, ctx);

    if (act === 'douyin_watch' || act === 'douyin_query') {
      const svc = getDouyin();
      try {
        return act === 'douyin_watch' ? await svc.watch(args, ctx) : await svc.query(args, ctx);
      } catch (err) {
        return { ok: false, platform: 'douyin', action: act, code: String(err?.code || 'douyin.error'), error: String(err?.message || err || '抖音操作失败').replace(/\s+/g, ' ').slice(0, 500) };
      }
    }

    if (act === 'douyin_read') {
      const rawUrl = String(args.url || args.text || '').match(/https?:\/\/[^\s"'<>]+/)?.[0];
      if (!rawUrl) throw new Error('未检测到抖音链接');
      const u = new URL(rawUrl);
      if (!/(?:^|\.)(douyin\.com|iesdouyin\.com)$/i.test(u.hostname)) {
        throw new Error('douyin_read 仅允许 douyin.com / iesdouyin.com 域名');
      }
      const page = await safeFetch(rawUrl, 60000);
      const title = page.body.match(/<title[^>]*>([^<]+)<\/title>/i)?.[1] || '';
      const desc = page.body.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)["']/i)?.[1] || '';
      return { url: page.url, title, desc };
    }

    if (act === 'audio_status') {
      const cfg = getConfig ? getConfig() : {};
      const audioCfg = cfg.audio || {};
      const voiceDir = path.join(paths.mediaDir, 'voice');
      let files = [];
      let totalBytes = 0;
      if (fs.existsSync(voiceDir)) {
        for (const n of fs.readdirSync(voiceDir)) {
          const p = path.join(voiceDir, n);
          try {
            const st = fs.statSync(p);
            if (st.isFile()) {
              files.push(n);
              totalBytes += st.size;
            }
          } catch {}
        }
      }
      const eventsHealth = await probeAudioEventsHealth({ cfg });
      return {
        ok: true,
        enabled: audioCfg.enabled !== false,
        asrConfigured: Boolean(audioCfg.asr?.baseUrl && audioCfg.asr?.apiKey),
        asrBaseUrl: audioCfg.asr?.baseUrl || '',
        asrModel: audioCfg.asr?.model || '',
        localCmdConfigured: Boolean(audioCfg.localCmd),
        eventsEnabled: Boolean(eventsHealth.enabled),
        eventsWorkerUrl: eventsHealth.workerUrl || '',
        eventsWorkerHealthy: Boolean(eventsHealth.ok),
        eventsWorkerReachable: Boolean(eventsHealth.reachable),
        eventsWorkerDetail: eventsHealth,
        voiceDir,
        voiceFiles: files.length,
        voiceBytes: totalBytes,
      };
    }

    if (act === 'audio_transcribe') {
      const cfg = getConfig ? getConfig() : {};
      const rawPath = String(args.path || (args.name ? path.join(paths.filesDir, path.basename(String(args.name))) : '')).trim();
      if (!rawPath) throw new Error('audio_transcribe 需要提供 path 或文件柜文件名 name');
      const file = assertPathInside(rawPath, [paths.filesDir, paths.mediaDir]);
      if (!isAudioFileName(file)) {
        throw new Error(`不支持的音频后缀：${path.extname(file) || '无'}（支持 mp3/wav/m4a/aac/flac/ogg/opus/wma/amr）`);
      }
      const tr = await transcribeAudio({
        filePath: file,
        fileName: path.basename(file),
        cfg,
        paths,
        language: args.language || '',
      });
      if (args.withEvents === true) {
        const audioEvents = await analyzeAudioEvents({
          filePath: file,
          fileName: path.basename(file),
          cfg,
          prompt: String(args.prompt || ''),
          maxDurationSec: args.maxDurationSec,
        });
        return { ...tr, audioEvents };
      }
      return tr;
    }

    if (act === 'audio_events') {
      const cfg = getConfig ? getConfig() : {};
      const rawPath = String(args.path || (args.name ? path.join(paths.filesDir, path.basename(String(args.name))) : '')).trim();
      if (!rawPath) throw new Error('audio_events 需要提供 path 或文件柜文件名 name');
      const file = assertPathInside(rawPath, [paths.filesDir, paths.mediaDir]);
      if (!isAudioFileName(file)) {
        throw new Error(`不支持的音频后缀：${path.extname(file) || '无'}（支持 mp3/wav/m4a/aac/flac/ogg/opus/wma/amr）`);
      }
      return await analyzeAudioEvents({
        filePath: file,
        fileName: path.basename(file),
        cfg,
        prompt: String(args.prompt || ''),
        maxDurationSec: args.maxDurationSec,
        includeSed: args.includeSed,
        includeCaption: args.includeCaption,
      });
    }

    if (act === 'vlog_status') {
      const vlogFile = path.join(paths.stateDir, 'vlog-queue.json');
      if (!fs.existsSync(vlogFile)) return { items: [] };
      return JSON.parse(fs.readFileSync(vlogFile, 'utf8'));
    }

    throw new Error(`未知 media 动作：${act}`);
  };
}
