// Download only URLs selected from the verified detail json, with per-hop policy,
// byte-range streaming (no whole-file buffer), private per-role storage and atomic install.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { safeFetchResource } from '../../../core/security/safe-fetch.js';
import { ensurePrivateTree } from '../../../core/video/private-root.js';
import { probeLocalMedia } from '../../../core/video/watch-flow.js';
import { DouyinError, isAllowedMediaUrl } from './parse.js';

export const DOUYIN_SOURCE_TTL_MS = 24 * 3600 * 1000;
export const DOUYIN_MAX_SOURCE_BYTES = 160 * 1024 * 1024;
const CHUNK = 4 * 1024 * 1024;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36 Edg/159.0.0.0';
const safeSeg = (s) => String(s || 'default').replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 80) || 'default';

export async function sha256File(file) {
  return await new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256'); const s = fs.createReadStream(file);
    s.on('data', (d) => h.update(d)); s.on('end', () => resolve(h.digest('hex'))); s.on('error', reject);
  });
}

export function douyinMediaPolicy(urlLike) {
  let u; try { u = urlLike instanceof URL ? urlLike : new URL(String(urlLike)); } catch { throw new DouyinError('douyin.media_host_not_allowed', '媒体地址格式无效，已停止'); }
  if (u.protocol !== 'https:' || !isAllowedMediaUrl(u.href)) throw new DouyinError('douyin.media_host_not_allowed', '媒体跳转到未实测放行的域名，已在发请求前停止');
  return true;
}

function parseContentRange(v) {
  const m = String(v || '').match(/^bytes\s+(\d+)-(\d+)\/(\d+)$/i);
  if (!m) return null;
  return { start: Number(m[1]), end: Number(m[2]), total: Number(m[3]) };
}

export class DouyinSourceStore {
  constructor({ rootDir, roleId, now = () => Date.now(), safeFetchResourceImpl = safeFetchResource, probeMediaFn = probeLocalMedia, ensurePrivateTreeImpl = ensurePrivateTree, maxSourceBytes = DOUYIN_MAX_SOURCE_BYTES, sourceTtlMs = DOUYIN_SOURCE_TTL_MS, fetchTimeoutMs = 30000, logger = null } = {}) {
    if (!rootDir) throw new Error('DouyinSourceStore requires rootDir');
    this.rootDir = path.resolve(rootDir);
    this.roleId = safeSeg(roleId || 'default');
    this.now = now; this.safeFetchResourceImpl = safeFetchResourceImpl; this.probeMediaFn = probeMediaFn; this.ensurePrivateTreeImpl = ensurePrivateTreeImpl;
    this.maxSourceBytes = Math.max(1024, Number(maxSourceBytes) || DOUYIN_MAX_SOURCE_BYTES); this.sourceTtlMs = sourceTtlMs; this.fetchTimeoutMs = fetchTimeoutMs; this.logger = logger;
    this._inflight = new Map();
  }

  _dir(videoId) { return path.join(this.rootDir, 'douyin-sources', this.roleId, safeSeg(videoId)); }

  async _readCache(videoId, dir) {
    let meta; try { meta = JSON.parse(await fsp.readFile(path.join(dir, 'source.json'), 'utf8')); } catch { return null; }
    if (!meta || meta.version !== 1 || meta.videoId !== videoId || meta.roleId !== this.roleId) return null;
    if (this.now() - Number(meta.verifiedAt || 0) > this.sourceTtlMs) return null;
    if (!meta.file || path.basename(meta.file) !== meta.file) return null;
    const file = path.join(dir, meta.file);
    try { const st = await fsp.stat(file); if (!st.isFile() || st.size !== Number(meta.bytes)) return null; } catch { return null; }
    let hash; try { hash = await sha256File(file); } catch { return null; }
    if (hash !== meta.hash) return null;
    return { file, hash, rootDir: this.rootDir, roleId: this.roleId, videoId, durationSec: Number(meta.durationSec) || 0, width: meta.width || null, height: meta.height || null, hasAudio: meta.hasAudio === true, sizeBytes: Number(meta.bytes) || 0, cached: true, refreshed: false };
  }

  async _fetchRange(url, start, end, baseHeaders) {
    const range = 'bytes=' + start + '-' + end;
    const headers = { ...baseHeaders, range, 'accept-encoding': 'identity' };
    const res = await this.safeFetchResourceImpl(url, { maxBytes: Math.min(CHUNK, end - start + 1) + 1024, timeoutMs: this.fetchTimeoutMs, urlPolicy: douyinMediaPolicy, headers });
    const ct = String(res.headers?.['content-type'] || res.headers?.['Content-Type'] || '').toLowerCase();
    if (res.statusCode === 206) {
      const cr = parseContentRange(res.headers?.['content-range'] || res.headers?.['Content-Range']);
      if (!cr || cr.start !== start || cr.end !== Math.min(end, cr.total - 1) || cr.end < cr.start || !(cr.total > 0)) throw new DouyinError('douyin.media_range_invalid', '媒体分片响应的范围不匹配，拒绝继续');
      return { buffer: res.buffer || Buffer.alloc(0), total: cr.total, status: 206, contentType: ct };
    }
    if (res.statusCode === 200 && start === 0) {
      const len = Number(res.headers?.['content-length'] || res.buffer?.length || 0);
      if (len > CHUNK) throw new DouyinError('douyin.media_range_unsupported', '媒体源未按 Range 返回分片且文件过大，无法在限额内下载');
      return { buffer: res.buffer || Buffer.alloc(0), total: res.buffer?.length || 0, status: 200, contentType: ct };
    }
    throw new DouyinError('douyin.media_http_error', '媒体下载失败 HTTP ' + res.statusCode);
  }

  _freeBytes(dir) {
    try { const st = fs.statfsSync(dir); const free = Number(st.bavail) * Number(st.bsize); return Number.isFinite(free) ? free : null; } catch { return null; }
  }

  async _download(videoId, urls, meta, dir) {
    let lastErr = null;
    for (const url of urls) {
      if (!isAllowedMediaUrl(url)) continue;
      const tmp = path.join(dir, '.download-' + process.pid + '-' + crypto.randomBytes(6).toString('hex') + '.part');
      let fh = null;
      try {
        await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
        fh = await fsp.open(tmp, 'wx', 0o600);
        const hash = crypto.createHash('sha256');
        const headers = { 'user-agent': UA, referer: 'https://www.douyin.com/video/' + videoId, accept: 'video/mp4,video/*;q=0.9,*/*;q=0.5' };
        let offset = 0; let total = -1; let contentType = ''; let first = true;
        while (first || offset < total) {
          if (offset > this.maxSourceBytes) throw new DouyinError('douyin.source_too_large', '视频超过 160 MiB 限额');
          const end = Math.min(offset + CHUNK - 1, first ? CHUNK - 1 : total - 1);
          const r = await this._fetchRange(url, offset, end, headers);
          if (first) {
            contentType = r.contentType; total = r.total;
            if (!(total > 0) || total > this.maxSourceBytes) throw new DouyinError('douyin.source_too_large', '视频大小超过限额或未知');
            if (!/^video\//i.test(r.contentType)) throw new DouyinError('douyin.media_not_video', '媒体响应不是视频类型（可能是 HTML/挑战页）');
            const free = this._freeBytes(dir); if (free !== null && free < Math.max(128 * 1024 * 1024, total * 2)) throw new DouyinError('douyin.low_disk', '剩余磁盘不足（需要至少 2 倍视频大小且不低于 128 MiB）');
            if (/^\s*</.test(r.buffer.slice(0, 32).toString('utf8'))) throw new DouyinError('douyin.media_not_video', '媒体响应看起来是 HTML 而非视频');
            first = false;
          }
          if (offset + r.buffer.length > total) throw new DouyinError('douyin.media_range_invalid', '媒体分片超出声明总长');
          await fh.write(r.buffer, 0, r.buffer.length, offset); hash.update(r.buffer); offset += r.buffer.length;
          if (r.status === 200 && offset < total) throw new DouyinError('douyin.media_range_unsupported', '媒体源不支持 Range 分块下载');
          if (r.status === 200) break;
        }
        await fh.close(); fh = null;
        if (offset !== total) throw new DouyinError('douyin.source_truncated', '视频下载不完整（截断）');
        const info = await this.probeMediaFn(tmp, {});
        if (!info || info.available === false || info.hasVideo !== true) throw new DouyinError('douyin.media_no_video', '下载文件没有可用视频流：' + String(info?.code || 'video.no_stream'));
        const expectedDur = Number(meta.durationSec) || 0; const dur = Number(info.durationSec) || 0;
        if (expectedDur > 0 && dur > 0 && Math.abs(dur - expectedDur) > Math.max(1.5, expectedDur * 0.05)) throw new DouyinError('douyin.media_mismatch', '下载视频时长与作品元数据不一致，拒绝使用可疑内容');
        const digest = hash.digest('hex');
        const finalName = 'source-' + digest.slice(0, 16) + '.mp4'; const finalFile = path.join(dir, finalName);
        try { await fsp.rename(tmp, finalFile); } catch (e) { if (['EEXIST','EPERM','EACCES'].includes(e.code)) { await fsp.rm(finalFile,{force:true}); await fsp.rename(tmp, finalFile); } else throw e; }
        const out = { file: finalFile, hash: digest, rootDir: this.rootDir, roleId: this.roleId, videoId, durationSec: dur || expectedDur, width: info.width || null, height: info.height || null, hasAudio: info.hasAudio === true, sizeBytes: total, cached: false, refreshed: true };
        const written = { version: 1, videoId, roleId: this.roleId, file: finalName, hash: digest, bytes: total, durationSec: out.durationSec, width: out.width, height: out.height, hasAudio: out.hasAudio, verifiedAt: this.now() };
        const metaTmp = path.join(dir, '.source-' + process.pid + '-' + crypto.randomBytes(6).toString('hex') + '.json');
        await fsp.writeFile(metaTmp, JSON.stringify(written)); await fsp.rename(metaTmp, path.join(dir, 'source.json'));
        return out;
      } catch (err) {
        lastErr = err;
        if (fh) { try { await fh.close(); } catch {} }
        try { await fsp.unlink(tmp); } catch {}
        if (['douyin.low_disk','douyin.source_too_large','douyin.media_not_video','douyin.media_range_unsupported','douyin.cancelled'].includes(err?.code)) break;
      }
    }
    throw lastErr || new DouyinError('douyin.media_download_failed', '未能从放行的视频地址下载到有效视频');
  }

  async acquire({ videoId, urls = [], meta = {}, refresh = false, signal = null } = {}) {
    if (!videoId || !/^\d{6,25}$/.test(String(videoId))) throw new DouyinError('douyin.invalid_video_id', '作品 ID 无效');
    const dir = this._dir(videoId);
    const key = this.roleId + '|' + videoId + '|' + (refresh === true ? 'refresh' : 'cache');
    if (this._inflight.has(key)) return await this._inflight.get(key);
    const task = (async () => {
      if (signal?.aborted) throw new DouyinError('douyin.cancelled', '已取消');
      if (!refresh) { const hit = await this._readCache(videoId, dir); if (hit) return hit; }
      await this.ensurePrivateTreeImpl(dir);
      await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
      const list = [...new Set((Array.isArray(urls) ? urls : []).filter(isAllowedMediaUrl))];
      if (!list.length) throw new DouyinError('douyin.video_source_unavailable', '没有实测放行的可用视频地址');
      if (signal?.aborted) throw new DouyinError('douyin.cancelled', '已取消');
      return await this._download(videoId, list, meta, dir);
    })();
    this._inflight.set(key, task);
    try { return await task; } finally { this._inflight.delete(key); }
  }

  // Save a user-provided (trusted QQ attachment) byte stream in the same per-role private area.
  // Identity is the bytes' SHA-256, never a fabricated Douyin work id/author.
  async saveBuffer({ buffer, fileName = 'video.mp4', signal = null } = {}) {
    if (!Buffer.isBuffer(buffer) || !buffer.length) throw new DouyinError('attachment.empty', '视频附件为空或读取失败');
    if (buffer.length > this.maxSourceBytes) throw new DouyinError('douyin.source_too_large', '视频附件超过大小限额');
    if (signal?.aborted) throw new DouyinError('douyin.cancelled', '已取消');
    const digest = crypto.createHash('sha256').update(buffer).digest('hex');
    const dir = path.join(this.rootDir, 'attachments', this.roleId, digest.slice(0, 24));
    const key = this.roleId + '|attachment|' + digest;
    if (this._inflight.has(key)) return await this._inflight.get(key);
    const task = (async () => {
      await this.ensurePrivateTreeImpl(dir);
      await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
      const finalFile = path.join(dir, 'source.mp4');
      try {
        const st = await fsp.stat(finalFile);
        if (st.isFile() && st.size === buffer.length && (await sha256File(finalFile)) === digest) {
          const cachedProbe = await this.probeMediaFn(finalFile, {});
          if (cachedProbe && cachedProbe.available !== false && cachedProbe.hasVideo === true) return { file: finalFile, hash: digest, rootDir: this.rootDir, roleId: this.roleId, durationSec: Number(cachedProbe.durationSec) || 0, width: cachedProbe.width || null, height: cachedProbe.height || null, hasAudio: cachedProbe.hasAudio === true, sizeBytes: buffer.length, cached: true, refreshed: false };
        }
      } catch {}
      const tmp = path.join(dir, '.attach-' + process.pid + '-' + crypto.randomBytes(6).toString('hex') + '.part');
      let fh = null;
      try {
        fh = await fsp.open(tmp, 'wx', 0o600); await fh.write(buffer, 0, buffer.length, 0); await fh.close(); fh = null;
        if (signal?.aborted) throw new DouyinError('douyin.cancelled', '已取消');
        const info = await this.probeMediaFn(tmp, {});
        if (!info || info.available === false || info.hasVideo !== true) throw new DouyinError('attachment.no_video', '视频附件没有可用视频流：' + String(info?.code || 'video.no_stream'));
        if (!(Number(info.durationSec) > 0)) throw new DouyinError('attachment.duration_unavailable', '无法读取视频附件时长');
        try { await fsp.rename(tmp, finalFile); } catch (e) { if (['EEXIST','EPERM','EACCES'].includes(e.code)) { await fsp.rm(finalFile,{force:true}); await fsp.rename(tmp, finalFile); } else throw e; }
        return { file: finalFile, hash: digest, rootDir: this.rootDir, roleId: this.roleId, durationSec: Number(info.durationSec) || 0, width: info.width || null, height: info.height || null, hasAudio: info.hasAudio === true, sizeBytes: buffer.length, cached: false, refreshed: false };
      } catch (err) { if (fh) { try { await fh.close(); } catch {} } try { await fsp.unlink(tmp); } catch {} throw err; }
    })();
    this._inflight.set(key, task);
    try { return await task; } finally { this._inflight.delete(key); }
  }
}
