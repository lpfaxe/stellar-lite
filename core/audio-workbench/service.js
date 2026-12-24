import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { AudioWorkbenchStore } from './store.js';
import { analyzeWavPcm } from './acoustics.js';
import { normalizeTranscript, validateEditedSegments, buildExport, AUDIO_EVIDENCE_VERSION } from './evidence.js';
import { managedRecognition, resolveManagedModelRoot } from '../media/managed-models.js';
import { transcribeAudioChunks } from '../media/chunked-transcribe.js';
import { probeLocalMediaCapabilities, isLoopbackUrl } from '../media/local-capabilities.js';

const execFileAsync = promisify(execFile);
export const AW_VERSION = 'audio-workbench-1';
export const DEFAULT_MAX_UPLOAD_BYTES = 200 * 1024 * 1024;
export const DEFAULT_MAX_DURATION_SEC = 2 * 3600;
const MAX_HARD_UPLOAD_BYTES = 512 * 1024 * 1024;
const MAX_HARD_DURATION_SEC = 8 * 3600;

export const AUDIO_EXTS = new Set(['.mp3', '.wav', '.m4a', '.aac', '.flac', '.ogg', '.opus', '.wma', '.amr']);
export const VIDEO_EXTS = new Set(['.mp4', '.mov', '.mkv', '.webm', '.m4v', '.avi']);
const MIME_BY_EXT = {
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.flac': 'audio/flac', '.ogg': 'audio/ogg', '.opus': 'audio/ogg', '.wma': 'audio/x-ms-wma', '.amr': 'audio/amr',
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime', '.mkv': 'video/x-matroska', '.webm': 'video/webm', '.avi': 'video/x-msvideo',
};
const ASSET_EXT = new Set(['.jpg', '.jpeg', '.png', '.wav', '.mp3']);

export function awError(code, message, status = 400) { const e = new Error(message); e.code = code; e.status = status; return e; }
function round3(v) { return Math.round(Number(v) * 1000) / 1000; }
function niceError(e) { return { code: String(e?.code || 'audio_workbench_error').slice(0, 80), error: String(e?.message || e || '操作失败').replace(/\s+/g, ' ').slice(0, 600) }; }
function cleanOriginalName(raw) { const base = String(raw || '').replace(/\\/g, '/').split('/').pop() || ''; return base.replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, '_').trim().slice(0, 180) || 'recording'; }

export function parseMediaProbe(probe) {
  const streams = Array.isArray(probe?.streams) ? probe.streams : [];
  const audio = streams.find((s) => s && s.codec_type === 'audio');
  if (!audio) return { hasAudio: false, hasVideo: false };
  const video = streams.find((s) => s && s.codec_type === 'video' && !(s.disposition && s.disposition.attached_pic));
  const durationSec = Number(probe?.format?.duration) || Number(audio.duration) || Number(video?.duration) || 0;
  return { hasAudio: true, hasVideo: Boolean(video), durationSec, width: Number(video?.width) || 0, height: Number(video?.height) || 0, sampleRate: Number(audio.sample_rate) || 0, channels: Number(audio.channels) || 0 };
}

function publicJob(j) { return { id: j.id, recordingId: j.recordingId, kind: j.kind, status: j.status, stage: j.stage, progress: j.progress, createdAt: j.createdAt, startedAt: j.startedAt, finishedAt: j.finishedAt, errorCode: j.errorCode, error: j.error, params: j.params, result: j.result }; }

export class AudioWorkbenchService {
  constructor({ paths, getConfig, logger = null, now = () => Date.now(), fetchImpl = null, managedRecognitionImpl = managedRecognition, rootDir = null, store = null } = {}) {
    if (!paths) throw new Error('AudioWorkbenchService requires paths');
    if (typeof getConfig !== 'function') throw new Error('AudioWorkbenchService requires getConfig');
    this.paths = paths; this.getConfig = getConfig; this.logger = logger; this.now = now;
    this.fetchImpl = fetchImpl || globalThis.fetch;
    this.managedRecognitionImpl = managedRecognitionImpl;
    this.rootDir = path.resolve(rootDir || path.join(paths.dataDir, 'audio-workbench'));
    this.mediaDir = path.join(this.rootDir, 'media'); this.workDir = path.join(this.rootDir, 'work'); this.framesDir = path.join(this.rootDir, 'frames'); this.stemsDir = path.join(this.rootDir, 'stems');
    for (const d of [this.rootDir, this.mediaDir, this.workDir, this.framesDir, this.stemsDir]) fs.mkdirSync(d, { recursive: true });
    this.store = store || new AudioWorkbenchStore({ filePath: path.join(this.rootDir, 'workbench.db'), now });
    this.closed = false; this.controller = new AbortController(); this._tail = Promise.resolve();
    try { this.store.recoverInterrupted(); } catch (err) { this.logger?.warn?.('audio-workbench', 'recover_failed', { error: String(err?.message || err).slice(0, 160) }); }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    try { this.controller.abort(); } catch {}
    try { this.store.close(); } catch {}
  }

  _cfg() { try { return this.getConfig() || {}; } catch { return {}; } }
  _limits() {
    const w = this._cfg().audioWorkbench || {};
    const mu = Number(w.maxUploadBytes); const md = Number(w.maxDurationSec);
    return {
      maxUploadBytes: Number.isFinite(mu) && mu > 0 ? Math.min(MAX_HARD_UPLOAD_BYTES, Math.max(1024, Math.floor(mu))) : DEFAULT_MAX_UPLOAD_BYTES,
      maxDurationSec: Number.isFinite(md) && md > 0 ? Math.min(MAX_HARD_DURATION_SEC, Math.max(10, Math.floor(md))) : DEFAULT_MAX_DURATION_SEC,
    };
  }
  _ffmpegPath() { const c = this._cfg(); return c.media?.ffmpeg || c.videoWatch?.ffmpeg || 'ffmpeg'; }
  _ffprobePath() { const c = this._cfg(); return c.media?.ffprobe || c.videoWatch?.ffprobe || 'ffprobe'; }
  _modelRoot() { const raw = String(this._cfg().audioWorkbench?.modelsDir || process.env.STELLAR_AW_MODEL_ROOT || '').trim(); return raw && path.isAbsolute(raw) ? path.normalize(raw) : ''; }
  _modelState() {
    const r = this._modelRoot();
    const has = (...p) => { try { return Boolean(r) && fs.statSync(path.join(r, ...p)).isFile(); } catch { return false; } };
    const yamnet = has('yamnet.onnx');
    const clap = has('clap', 'audio.onnx') && has('clap', 'text.onnx') && has('clap', 'tokenizer.json') && has('clap', 'preprocessor_config.json');
    const htdemucs = has('htdemucs.onnx');
    const speakers = has('speakers', 'segmentation.onnx') && has('speakers', 'embedding.onnx');
    return { root: r, yamnet: { available: yamnet, label: 'YAMNet' }, clap: { available: clap, label: 'CLAP' }, htdemucs: { available: htdemucs, label: 'HTDemucs' }, speakers: { available: speakers, label: '匿名说话人分段' } };
  }
  _threads() { const c = this._cfg(); const n = Number(c.audioWorkbench?.threads ?? c.media?.resources?.cpuThreads ?? 2); return Math.max(1, Math.min(4, Number.isFinite(n) ? Math.trunc(n) : 2)); }
  _pythonPath() { const raw = String(this._cfg().audioWorkbench?.python || process.env.STELLAR_AW_PYTHON || '').trim(); return raw && path.isAbsolute(raw) ? path.normalize(raw) : ''; }
  _modelScriptPath() { return fileURLToPath(new URL('../../scripts/audio-workbench-model.py', import.meta.url)); }
  async _runModelPy(args, { timeoutMs = 180000 } = {}) {
    const py = this._pythonPath(); if (!py || !fs.existsSync(py)) throw awError('python_missing', '未找到本地模型 Python；请配置 audioWorkbench.python 或 STELLAR_AW_PYTHON', 503);
    const root = this._modelRoot(); if (!root) throw awError('model_missing', '请配置 audioWorkbench.modelsDir 或 STELLAR_AW_MODEL_ROOT', 503);
    const env = { ...process.env, STELLAR_AW_MODEL_ROOT: root, STELLAR_AW_FFMPEG: this._ffmpegPath() };
    let stdout = '';
    try { ({ stdout } = await execFileAsync(py, [this._modelScriptPath(), ...args], { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024, windowsHide: true, env })); }
    catch (err) { const detail = String(err?.stderr || err?.message || '模型执行失败').replace(/\s+/g, ' ').trim().slice(-450); throw awError('model_failed', '本地音频模型执行失败：' + detail, 502); }
    let obj = null;
    for (const line of String(stdout).trim().split(/\r?\n/).filter(Boolean).reverse()) { if (!line.trim().startsWith('{')) continue; try { obj = JSON.parse(line); break; } catch {} }
    if (!obj || obj.ok !== true) throw awError('model_failed', '本地音频模型没有返回有效结果', 502);
    return obj;
  }
  async _ensureWav16(rec) {
    const wavPath = path.join(this.workDir, rec.id, 'audio16k.wav');
    try { if (fs.statSync(wavPath).size > 44) return wavPath; } catch {}
    await fsp.mkdir(path.dirname(wavPath), { recursive: true });
    await this._exec(this._ffmpegPath(), ['-y', '-v', 'error', '-i', this._abs(rec.relPath), '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', wavPath], { timeoutMs: 600000, label: 'ffmpeg 抽取音轨', code: 'audio.extract_failed' });
    return wavPath;
  }

  publicRecording(rec) {
    if (!rec) return null;
    return {
      id: rec.id, title: rec.title, originalName: rec.originalName, ext: rec.ext, mime: rec.mime, sizeBytes: rec.sizeBytes, sha256: rec.sha256,
      durationSec: rec.durationSec, hasAudio: rec.hasAudio, hasVideo: rec.hasVideo, width: rec.width, height: rec.height, sampleRate: rec.sampleRate, channels: rec.channels,
      status: rec.status, error: rec.error, createdAt: rec.createdAt, updatedAt: rec.updatedAt, analyzedAt: rec.analyzedAt, transcriptRevision: rec.transcriptRevision,
      mediaUrl: '/api/audio-workbench/recordings/' + encodeURIComponent(rec.id) + '/media',
    };
  }

  listRecordings() { return { ok: true, recordings: this.store.listRecordings().map((r) => this.publicRecording(r)) }; }

  async status() {
    const cfg = this._cfg();
    let caps = null; try { caps = await probeLocalMediaCapabilities({ cfg }); } catch {}
    const mm = cfg.videoWatch?.managedModels || {};
    const managedRoot = resolveManagedModelRoot();
    const asrFile = managedRoot ? path.join(managedRoot, 'models', 'sensevoice-small-int8', 'model.int8.onnx') : '';
    let asrFileOk = false; try { asrFileOk = Boolean(asrFile) && fs.statSync(asrFile).isFile(); } catch {}
    const models = this._modelState(); const limits = this._limits();
    return {
      ok: true, version: AW_VERSION, role: path.basename(this.paths.dataDir || '') || '', counts: { recordings: this.store.countRecordings(), activeJobs: this.store.listActiveJobs().length },
      limits,
      capabilities: {
        ffmpeg: { available: Boolean(caps?.ffmpeg?.available), version: caps?.ffmpeg?.version || '' },
        ffprobe: { available: Boolean(caps?.ffprobe?.available), version: caps?.ffprobe?.version || '' },
        asr: { available: Boolean(mm.enabled && mm.asr !== false && asrFileOk), label: 'SenseVoiceSmall INT8（托管）', managed: Boolean(mm.enabled && mm.asr !== false) },
        events: { available: Boolean(caps?.events?.ok), label: 'CED 音效 + MidashengLM 声景', note: caps?.events?.note || '', asrCapable: Boolean(caps?.events?.asrCapable) },
        search: { yamnet: models.yamnet, clap: models.clap }, separation: { htdemucs: models.htdemucs }, speakers: models.speakers,
      },
    };
  }

  _rel(abs) { return path.relative(this.rootDir, abs).split(path.sep).join('/'); }
  _abs(rel) { const out = path.resolve(this.rootDir, String(rel || '').replace(/\\/g, '/')); if (out !== this.rootDir && !out.startsWith(this.rootDir + path.sep)) throw awError('bad_path', '非法路径', 400); return out; }

  async _exec(file, args, opts = {}) {
    try { return await execFileAsync(file, args, { encoding: 'utf8', windowsHide: true, timeout: opts.timeoutMs || 60000, maxBuffer: opts.maxBuffer || 8 * 1024 * 1024 }); }
    catch (err) { const tail = String(err?.stderr || err?.message || '').trim().slice(-600); throw Object.assign(new Error((opts.label || '媒体命令') + '失败：' + tail), { code: opts.code || 'media_command_failed' }); }
  }

  async importRecording({ name, stream, expectedBytes = null } = {}) {
    if (this.closed) throw awError('workbench_closed', '音频工作台已停止', 503);
    const originalName = cleanOriginalName(name);
    const ext = path.extname(originalName).toLowerCase();
    if (!AUDIO_EXTS.has(ext) && !VIDEO_EXTS.has(ext)) throw awError('unsupported_media', '不支持的媒体后缀：' + (ext || '(无)'), 400);
    if (!stream) throw awError('upload_missing', '缺少上传内容', 400);
    const limits = this._limits();
    if (Number.isFinite(Number(expectedBytes)) && Number(expectedBytes) > limits.maxUploadBytes) throw awError('upload_too_large', '文件超过上传上限 ' + limits.maxUploadBytes + ' 字节', 413);
    const id = 'aw-' + this.now().toString(36) + '-' + crypto.randomBytes(4).toString('hex');
    await fsp.mkdir(this.mediaDir, { recursive: true });
    const tmp = path.join(this.mediaDir, '.' + id + '.incoming');
    const finalPath = path.join(this.mediaDir, id + ext);
    let out = null; let size = 0; const hash = crypto.createHash('sha256');
    try {
      out = fs.createWriteStream(tmp, { flags: 'wx' });
      const source = Buffer.isBuffer(stream) ? [stream] : stream;
      for await (const chunk of source) {
        const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        size += b.length;
        if (size > limits.maxUploadBytes) throw awError('upload_too_large', '文件超过上传上限 ' + limits.maxUploadBytes + ' 字节', 413);
        hash.update(b);
        if (!out.write(b)) await new Promise((resolve, reject) => { out.once('drain', resolve); out.once('error', reject); });
      }
      await new Promise((resolve, reject) => { out.once('error', reject); out.end(resolve); });
      out = null;
      if (!size) throw awError('empty_upload', '上传内容为空', 400);
      let probeJson;
      try { const r = await this._exec(this._ffprobePath(), ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', tmp], { timeoutMs: 30000, label: 'ffprobe 检查媒体', code: 'media_probe_failed' }); probeJson = JSON.parse(r.stdout || '{}'); }
      catch (err) { if (err?.code === 'media_probe_failed') throw awError('media_unreadable', '无法识别该音视频文件：' + String(err.message).slice(0, 200), 400); throw err; }
      const info = parseMediaProbe(probeJson);
      if (!info.hasAudio) throw awError('audio_track_missing', '文件里没有可用音轨', 400);
      if (!Number.isFinite(info.durationSec) || info.durationSec <= 0) throw awError('duration_unknown', '无法读取音频时长', 400);
      if (info.durationSec > limits.maxDurationSec) throw awError('duration_too_long', '音频超过时长上限 ' + limits.maxDurationSec + ' 秒', 400);
      await fsp.rename(tmp, finalPath);
      const rec = this.store.createRecording({
        id, title: originalName.replace(/\.[^.]+$/, '') || originalName, originalName, ext, mime: MIME_BY_EXT[ext] || 'application/octet-stream',
        relPath: this._rel(finalPath), sizeBytes: size, sha256: hash.digest('hex'), durationSec: round3(info.durationSec), hasAudio: true,
        hasVideo: info.hasVideo, width: info.width, height: info.height, sampleRate: info.sampleRate, channels: info.channels, status: 'imported', error: '',
        createdAt: this.now(), updatedAt: this.now(), transcriptOriginal: [], transcriptRevised: null, transcriptRevision: 0, evidence: null,
      });
      return this.publicRecording(rec);
    } catch (err) {
      if (out) { try { out.destroy(); } catch {} }
      try { await fsp.unlink(tmp); } catch {}
      try { if (!this.store.getRecording(id)) await fsp.unlink(finalPath); } catch {}
      throw err;
    }
  }

  _recordingOrThrow(id) { const rec = this.store.getRecording(id); if (!rec) throw awError('recording_not_found', '未找到该录音', 404); return rec; }

  getRecordingDetail(id) {
    const rec = this._recordingOrThrow(id);
    const original = rec.transcriptOriginal || [];
    const revised = rec.transcriptRevised == null ? original : rec.transcriptRevised;
    return { ok: true, recording: this.publicRecording(rec), evidence: rec.evidence || null, transcript: { original, revised, revision: rec.transcriptRevision || 0 }, jobs: this.store.listJobsForRecording(rec.id, 12).map(publicJob) };
  }

  getJob(id) { const job = this.store.getJob(id); if (!job) throw awError('job_not_found', '未找到该任务', 404); return { ok: true, job: publicJob(job) }; }

  async deleteRecording(id) {
    const rec = this._recordingOrThrow(id);
    for (const p of [this._abs(rec.relPath), path.join(this.workDir, id), path.join(this.framesDir, id), path.join(this.stemsDir, id)]) { try { await fsp.rm(p, { recursive: true, force: true }); } catch (err) { throw awError('delete_failed', '删除录音文件失败：' + String(err.message || err).slice(0, 200), 500); } }
    this.store.deleteRecording(id);
    return { ok: true };
  }

  async _probeFile(file) { const { stdout } = await this._exec(this._ffprobePath(), ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file], { timeoutMs: 30000, label: 'ffprobe', code: 'media_probe_failed' }); return JSON.parse(stdout || '{}'); }

  _progress(jobId, stage, progress) { try { this.store.updateJob(jobId, { status: 'running', stage, progress: Math.max(0, Math.min(1, Number(progress) || 0)) }); } catch {} }

  _enqueue(fn) {
    const next = this._tail.then(() => fn(), () => fn()).catch((err) => { this.logger?.warn?.('audio-workbench', 'job_chain_error', { error: String(err?.message || err).slice(0, 200) }); });
    this._tail = next;
    return next;
  }
  _newId(prefix) { return prefix + '-' + this.now().toString(36) + '-' + crypto.randomBytes(4).toString('hex'); }

  startAnalysis(id, { withEvents = true, withFrames = true, language = '', transcribe = true } = {}) {
    if (this.closed) throw awError('workbench_closed', '音频工作台已停止', 503);
    const rec = this._recordingOrThrow(id);
    const active = this.store.findActiveJob(id, 'analyze'); if (active) return { ok: true, reused: true, job: publicJob(active) };
    const job = this.store.createJob({ id: this._newId('awjob'), recordingId: id, kind: 'analyze', status: 'queued', stage: 'queued', progress: 0, createdAt: this.now(), errorCode: '', error: '', params: { withEvents: withEvents !== false, withFrames: withFrames !== false, language: String(language || '').slice(0, 20), transcribe: transcribe !== false }, result: {} });
    this.store.updateRecording(id, { status: 'analyzing', error: '' });
    this._enqueue(() => this._runAnalyzeJob(job.id));
    return { ok: true, reused: false, job: publicJob(job) };
  }

  async _runAnalyzeJob(jobId) {
    const job = this.store.getJob(jobId); if (!job) return;
    const recId = job.recordingId;
    const started = this.now();
    this.store.updateJob(jobId, { status: 'running', startedAt: started, stage: 'extract', progress: 0.01 });
    let rec = this.store.getRecording(recId);
    try {
      if (!rec) throw awError('recording_not_found', '未找到该录音', 404);
      if (this.closed) throw awError('workbench_closed', '音频工作台已停止', 503);
      const opts = job.params || {};
      const wavPath = path.join(this.workDir, rec.id, 'audio16k.wav');
      await fsp.mkdir(path.dirname(wavPath), { recursive: true });
      await this._exec(this._ffmpegPath(), ['-y', '-v', 'error', '-i', this._abs(rec.relPath), '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', wavPath], { timeoutMs: 600000, label: 'ffmpeg 抽取音轨', code: 'audio.extract_failed' });
      this._progress(jobId, 'acoustics', 0.08);
      const acoustics = await analyzeWavPcm({ wavPath, ffmpeg: this._ffmpegPath(), signal: this.controller.signal });
      this._progress(jobId, 'transcribe', 0.2);
      const warnings = []; let rawAsr = null; let transcript = null; let asrError = null;
      if (opts.transcribe !== false) {
        try { rawAsr = await this._transcribe(rec, wavPath, opts.language || '', jobId); transcript = normalizeTranscript(rawAsr.segments || [], rec.durationSec); if (!transcript.length) { asrError = awError('asr_empty', '本地转写没有返回可用文本', 502); warnings.push({ code: 'asr_empty', message: '转写未完成：本地转写没有返回可用文本', stage: 'transcribe' }); } }
        catch (err) { asrError = err; warnings.push({ code: String(err?.code || 'asr_failed'), message: '转写未完成：' + String(err?.message || err).slice(0, 300), stage: 'transcribe' }); this.logger?.warn?.('audio-workbench', 'asr_failed', { id: rec.id, error: String(err?.message || err).slice(0, 200) }); }
      } else { warnings.push({ code: 'asr_skipped', message: '本次分析未运行转写（transcribe=false）', stage: 'transcribe' }); }
      if (rawAsr && rawAsr.ok === false && rawAsr.partial === true && transcript?.length) warnings.push({ code: 'asr_partial', message: '转写仅完成部分分块；覆盖范围见 stats/coverage', stage: 'transcribe' });
      if (transcript && transcript.length) this.store.updateRecording(rec.id, { transcriptOriginal: transcript, transcriptRevised: transcript, transcriptRevision: 0 });
      const transcriptRun = { ok: Boolean(rawAsr && rawAsr.ok === true && transcript && transcript.length), partial: Boolean(rawAsr?.partial), provider: rawAsr?.provider || '', model: this._firstModel(rawAsr), coverage: rawAsr?.coverage || null, stats: rawAsr?.stats || null, error: asrError ? String(asrError.message || asrError).slice(0, 500) : '', code: asrError ? String(asrError.code || 'asr_failed') : '' };

      this._progress(jobId, 'speakers', 0.44);
      const models = this._modelState();
      let speakersState = { ok: false, status: models.speakers.available ? 'not_run' : 'unavailable', method: models.speakers.available ? 'sherpa-onnx' : 'none', reason: models.speakers.available ? '匿名说话人模型已配置但尚未运行' : '未安装匿名说话人模型；当前不区分说话人（降级，不推断身份）', segments: [] };
      if (models.speakers.available) {
        try {
          const sp = await this._runModelPy(['diarize', '--audio', wavPath, '--threads', String(this._threads()), '--threshold', String(Number(this._cfg().audioWorkbench?.speakerThreshold) || 0.5)], { timeoutMs: 300000 });
          speakersState = { ...sp, ok: true, status: 'ready', reason: '匿名声纹分段（模型估计，可能有误；字母不代表真实身份）' };
        } catch (err) {
          speakersState = { ...speakersState, ok: false, status: 'unavailable', reason: '匿名说话人模型执行失败，已降级：' + String(err?.message || err).slice(0, 220), segments: [] };
          warnings.push({ code: 'speakers_failed', message: speakersState.reason, stage: 'speakers' });
        }
      }
      this._progress(jobId, 'events', 0.58);
      let eventsResult = { ok: false, skipped: true, events: [], captions: [], errors: [] };
      if (opts.withEvents !== false) { try { eventsResult = await this._analyzeEvents(rec, wavPath, jobId); } catch (err) { eventsResult = { ok: false, events: [], captions: [], errors: [{ code: String(err?.code || 'events_failed'), error: String(err?.message || err).slice(0, 500) }] }; } if (!eventsResult.ok) warnings.push({ code: 'audio_events_failed', message: eventsResult.errors?.[0]?.error || eventsResult.error || '8792 音效/声景分析未完全成功', stage: 'events' }); }
      const eventTimes = eventsResult.events.map((e) => Number(e.peakSec) || (Number(e.startSec ?? 0) + Number(e.endSec ?? 0)) / 2).filter((t) => Number.isFinite(t) && t >= 0 && t < rec.durationSec);
      this._progress(jobId, 'frames', 0.8);
      let visual = { available: Boolean(rec.hasVideo), keyframes: [], ok: !rec.hasVideo, error: '' };
      if (rec.hasVideo && opts.withFrames !== false) {
        try { const fr = await this._extractFrames(rec, eventTimes); visual = { available: true, keyframes: fr.keyframes, ok: true, error: '' }; }
        catch (err) { visual.error = String(err?.message || err).slice(0, 500); warnings.push({ code: 'frames_failed', message: '视频关键帧未能抽取：' + visual.error.slice(0, 250), stage: 'frames' }); }
      } else if (!rec.hasVideo) visual = { available: false, keyframes: [], ok: true, error: '' };
      const importantWarnings = warnings.filter((w) => w.code !== 'asr_skipped');
      const status = transcript && transcript.length && transcriptRun.ok && !importantWarnings.length ? (rec.hasVideo && visual.ok === false ? 'partial' : 'ready') : 'partial';
      const evidence = {
        version: AUDIO_EVIDENCE_VERSION, recordingId: rec.id, generatedAt: new Date(this.now()).toISOString(), durationSec: rec.durationSec,
        runs: { transcript: transcriptRun, acoustics: { ok: true, method: 'node-pcm-rms-v1' }, events: { ok: Boolean(eventsResult.ok), skipped: Boolean(eventsResult.skipped), chunks: eventsResult.chunks || 0, errors: eventsResult.errors || [] }, frames: { ok: visual.ok !== false, count: visual.keyframes?.length || 0, error: visual.error || '' }, speakers: { ok: Boolean(speakersState.ok), status: speakersState.status, reason: speakersState.reason || '', count: speakersState.segments?.length || 0 } },
        warnings, transcript: rawAsr && transcript ? { provider: rawAsr.provider || '', model: this._firstModel(rawAsr), coverage: rawAsr.coverage || null, stats: rawAsr.stats || null, segments: transcript } : null,
        acoustics, events: eventsResult.events || [], captions: eventsResult.captions || [], visual, speakers: speakersState,
      };
      this.store.updateRecording(rec.id, { status, evidence, analyzedAt: this.now(), error: warnings.length ? warnings[0].message.slice(0, 500) : '' });
      this.store.updateJob(jobId, { status: 'done', stage: 'done', progress: 1, finishedAt: this.now(), result: { status, transcriptSegments: transcript?.length || 0, events: evidence.events.length, captions: evidence.captions.length, keyframes: visual.keyframes?.length || 0, warnings: warnings.map((w) => w.code) } });
    } catch (err) {
      const info = niceError(err);
      this.logger?.warn?.('audio-workbench', 'analyze_failed', { id: recId, code: info.code, error: info.error.slice(0, 200) });
      try { this.store.updateJob(jobId, { status: 'failed', stage: 'failed', finishedAt: this.now(), errorCode: info.code, error: info.error }); } catch {}
      try { const latest = this.store.getRecording(recId); this.store.updateRecording(recId, { status: latest?.evidence ? 'partial' : 'failed', error: info.error }); } catch {}
    }
  }

  _firstModel(raw) { for (const s of raw?.segments || []) { if (s?.model) return String(s.model); } for (const c of raw?.chunks || []) if (c?.model) return String(c.model); return String(raw?.model || ''); }

  async _transcribe(rec, wavPath, language, jobId) {
    const cfg = this._cfg();
    const managed = this.managedRecognitionImpl ? this.managedRecognitionImpl(cfg, { signal: this.controller.signal }) : null;
    const worker = managed ? await managed('asr', true) : null;
    if (!worker) throw awError('asr_not_configured', '未启用本地托管 SenseVoice（videoWatch.managedModels.asr）', 503);
    const signal = worker.signal ? AbortSignal.any([this.controller.signal, worker.signal]) : this.controller.signal;
    const res = await transcribeAudioChunks({
      cfg, filePath: wavPath, durationSec: rec.durationSec, language: language || cfg.audio?.asr?.language || 'zh', signal,
      runCommand: (p, lang) => worker.run(p, lang), ffmpegPath: this._ffmpegPath(), threads: Number(cfg.media?.resources?.cpuThreads) || 2,
      onCheckpoint: (cp) => { const total = Math.max(1, cp.totalChunks); const done = (cp.completedChunkIndexes?.length || 0) + (cp.failedChunkIndexes?.length || 0); this._progress(jobId, 'transcribe', 0.2 + 0.35 * done / total); },
    });
    return res;
  }

  async _analyzeEvents(rec, wavPath, jobId) {
    const cfg = this._cfg(); const ev = cfg.audio?.events || {};
    if (ev.enabled === false) return { ok: false, skipped: true, events: [], captions: [], errors: [{ code: 'audio_events.disabled', error: '音效与声景识别未启用（audio.events.enabled=false）' }] };
    const base = String(ev.workerUrl || 'http://127.0.0.1:8792').replace(/\/+$/, '');
    if (!isLoopbackUrl(base)) throw awError('events_worker_loopback_required', '音效 Worker 必须使用回环地址', 500);
    const duration = Number(rec.durationSec) || 0; const chunkSec = 50; const total = Math.max(1, Math.ceil(duration / chunkSec));
    const timeoutMs = Math.max(1000, Math.min(900000, Number(ev.timeoutMs) || 120000));
    const includeSed = ev.includeSed !== false; const includeCaption = ev.includeCaption !== false;
    const tmpDir = await fsp.mkdtemp(path.join(this.rootDir, 'tmp-events-'));
    const events = []; const captions = []; const errors = [];
    try {
      for (let i = 0; i < total; i++) {
        const startSec = i * chunkSec; const len = Math.min(chunkSec, Math.max(0.1, duration - startSec));
        let file = wavPath;
        if (total > 1) { file = path.join(tmpDir, 'chunk-' + String(i).padStart(3, '0') + '.wav'); await this._exec(this._ffmpegPath(), ['-y', '-v', 'error', '-ss', String(startSec), '-t', String(len), '-i', wavPath, '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', file], { timeoutMs: 120000, label: 'ffmpeg 切片', code: 'events_slice_failed' }); }
        try {
          const audioBase64 = (await fsp.readFile(file)).toString('base64');
          const body = JSON.stringify({ jobId: jobId + '-e' + i, audioBase64, format: 'wav', prompt: '', maxDurationSec: Math.max(1, Math.min(60, Math.ceil(len))), includeSed, includeCaption });
          const signal = AbortSignal.any([this.controller.signal, AbortSignal.timeout(timeoutMs)]);
          const res = await this.fetchImpl(base + '/analyze', { method: 'POST', headers: { 'content-type': 'application/json' }, body, signal });
          let j = null; try { j = await res.json(); } catch {}
          if (!res.ok || !j || j.ok !== true) throw new Error('8792 HTTP ' + res.status + ' ' + String(j?.error || j?.code || 'bad response').slice(0, 200));
          for (const e of Array.isArray(j.events) ? j.events : []) {
            const st = startSec + (Number(e.startSec) || 0); const en = startSec + (Number(e.endSec) || 0); const pk = e.peakSec != null ? startSec + Number(e.peakSec) : (st + en) / 2;
            events.push({ startSec: round3(Math.max(0, Math.min(duration, st))), endSec: round3(Math.max(0, Math.min(duration, en))), peakSec: round3(Math.max(0, Math.min(duration, pk))), label: String(e.label || ''), labelZh: String(e.labelZh || e.label || ''), maxScore: Number(e.maxScore) || 0, avgScore: Number(e.avgScore) || 0, confidence: String(e.confidence || 'suspected'), source: 'ced' });
          }
          if (String(j.caption || '').trim()) captions.push({ startSec: round3(startSec), endSec: round3(Math.min(duration, startSec + len)), text: String(j.caption).trim().slice(0, 8000), summaryText: String(j.summaryText || '').trim().slice(0, 12000), background: Array.isArray(j.background) ? j.background.slice(0, 12) : [], model: j.engines?.caption || 'mispeech/midashenglm-0.6b' });
        } catch (err) { errors.push({ code: String(err?.code || 'events_chunk_failed'), error: '第 ' + (i + 1) + '/' + total + ' 段音效分析失败：' + String(err?.message || err).slice(0, 300) }); }
        this._progress(jobId, 'events', 0.58 + 0.2 * (i + 1) / total);
      }
    } finally { try { await fsp.rm(tmpDir, { recursive: true, force: true }); } catch {} }
    events.sort((a, b) => a.startSec - b.startSec || b.maxScore - a.maxScore);
    return { ok: errors.length === 0, partial: errors.length > 0 && (events.length > 0 || captions.length > 0), events, captions, errors, chunks: total, skipped: false };
  }

  async _extractFrames(rec, eventTimes = []) {
    const dir = path.join(this.framesDir, rec.id); await fsp.rm(dir, { recursive: true, force: true }); await fsp.mkdir(dir, { recursive: true });
    const duration = rec.durationSec; const media = this._abs(rec.relPath);
    const n = duration < 10 ? 4 : 12; const cand = [];
    for (const t of (eventTimes || []).slice(0, 8)) if (t >= 0 && t < duration) cand.push({ tSec: round3(t), reason: 'event' });
    for (let i = 0; i < n; i++) cand.push({ tSec: round3((i + 0.5) * duration / n), reason: 'interval' });
    cand.sort((a, b) => a.tSec - b.tSec); const picked = []; const minGap = Math.max(0.15, duration / 500);
    for (const c of cand) { if (c.tSec < 0.02) continue; if (picked.some((p) => Math.abs(p.tSec - c.tSec) < minGap)) continue; picked.push(c); if (picked.length >= 24) break; }
    const keyframes = []; let lastErr = '';
    for (let i = 0; i < picked.length; i++) {
      const name = 'frame-' + String(i).padStart(4, '0') + '.jpg'; const out = path.join(dir, name);
      try { await this._exec(this._ffmpegPath(), ['-y', '-v', 'error', '-ss', picked[i].tSec.toFixed(3), '-i', media, '-frames:v', '1', '-vf', 'scale=960:540:force_original_aspect_ratio=decrease', '-q:v', '4', out], { timeoutMs: 30000, label: 'ffmpeg 抽帧', code: 'frames_extract_failed' }); if (fs.existsSync(out) && fs.statSync(out).size > 0) keyframes.push({ tSec: picked[i].tSec, file: name, reason: picked[i].reason }); }
      catch (err) { lastErr = String(err.message || err).slice(-300); }
    }
    if (!keyframes.length) throw awError('frames_failed', '未抽出任何关键帧' + (lastErr ? '：' + lastErr : ''), 502);
    return { ok: true, keyframes };
  }

  startSearch(id, { method = 'yamnet', query = '', startSec = null, endSec = null, topK = 8 } = {}) {
    if (this.closed) throw awError('workbench_closed', '音频工作台已停止', 503);
    const rec = this._recordingOrThrow(id);
    const m = String(method || '').toLowerCase();
    const models = this._modelState();
    if (m !== 'yamnet' && m !== 'clap') throw awError('search_method_invalid', 'method 仅支持 yamnet 或 clap', 400);
    if (m === 'yamnet' && !models.yamnet.available) throw awError('model_missing', 'YAMNet 模型尚未安装', 503);
    if (m === 'clap' && !models.clap.available) throw awError('model_missing', 'CLAP 模型尚未安装', 503);
    const active = this.store.findActiveJob(id, 'search'); if (active) return { ok: true, reused: true, job: publicJob(active) };
    const params = { method: m, topK: Math.max(1, Math.min(20, Math.trunc(Number(topK) || 8))) };
    if (m === 'yamnet') {
      const s = Number(startSec); const e = Number(endSec);
      if (!Number.isFinite(s) || !Number.isFinite(e) || e <= s || s < 0 || e > rec.durationSec + 0.01) throw awError('search_range_invalid', '请提供录音范围内的有效示例起止时间', 400);
      params.startSec = round3(s); params.endSec = round3(e);
    } else {
      const q = String(query || '').trim().slice(0, 300); if (!q) throw awError('search_query_empty', '请输入要搜索的声音描述', 400);
      params.query = q;
    }
    const job = this.store.createJob({ id: this._newId('awjob'), recordingId: id, kind: 'search', status: 'queued', stage: 'queued', progress: 0, createdAt: this.now(), errorCode: '', error: '', params, result: {} });
    this._enqueue(() => this._runSearchJob(job.id));
    return { ok: true, reused: false, job: publicJob(job) };
  }

  startSeparation(id) {
    if (this.closed) throw awError('workbench_closed', '音频工作台已停止', 503);
    const rec = this._recordingOrThrow(id);
    if (!this._modelState().htdemucs.available) throw awError('model_missing', 'HTDemucs 模型尚未安装', 503);
    const maxSec = Math.max(10, Number(this._cfg().audioWorkbench?.maxSeparateSec) || 900);
    if (rec.durationSec > maxSec) throw awError('separation_too_long', '人声/伴奏分离首版仅支持不超过 ' + maxSec + ' 秒的录音', 400);
    const active = this.store.findActiveJob(id, 'separation'); if (active) return { ok: true, reused: true, job: publicJob(active) };
    const job = this.store.createJob({ id: this._newId('awjob'), recordingId: id, kind: 'separation', status: 'queued', stage: 'queued', progress: 0, createdAt: this.now(), errorCode: '', error: '', params: {}, result: {} });
    this._enqueue(() => this._runSeparationJob(job.id));
    return { ok: true, reused: false, job: publicJob(job) };
  }

  async _runSearchJob(jobId) {
    const job = this.store.getJob(jobId); if (!job) return;
    const recId = job.recordingId; this.store.updateJob(jobId, { status: 'running', startedAt: this.now(), stage: job.params.method === 'yamnet' ? 'yamnet' : 'clap', progress: 0.05 });
    try {
      const rec = this.store.getRecording(recId); if (!rec) throw awError('recording_not_found', '未找到该录音', 404);
      if (this.closed) throw awError('workbench_closed', '音频工作台已停止', 503);
      let res;
      if (job.params.method === 'yamnet') {
        const wavPath = await this._ensureWav16(rec); this._progress(jobId, 'yamnet-search', 0.15);
        res = await this._runModelPy(['yamnet', '--audio', wavPath, '--ref-start', String(job.params.startSec), '--ref-end', String(job.params.endSec), '--top-k', String(job.params.topK), '--threads', String(this._threads())], { timeoutMs: 600000 });
      } else {
        this._progress(jobId, 'clap-search', 0.15);
        res = await this._runModelPy(['clap', '--audio', this._abs(rec.relPath), '--query', String(job.params.query), '--top-k', String(job.params.topK), '--threads', String(this._threads())], { timeoutMs: 900000 });
      }
      const item = { id: jobId, kind: 'search', createdAt: this.now(), params: job.params, ...res };
      const latest = this.store.getRecording(recId) || rec; const ev = latest.evidence && typeof latest.evidence === 'object' ? latest.evidence : {};
      const searches = Array.isArray(ev.searches) ? ev.searches.slice(-11) : []; searches.push(item);
      this.store.updateRecording(recId, { evidence: { ...ev, searches } });
      this.store.updateJob(jobId, { status: 'done', stage: 'done', progress: 1, finishedAt: this.now(), result: item });
    } catch (err) {
      const info = niceError(err); this.logger?.warn?.('audio-workbench', 'search_failed', { id: jobId, code: info.code, error: info.error.slice(0, 200) });
      try { this.store.updateJob(jobId, { status: 'failed', stage: 'failed', finishedAt: this.now(), errorCode: info.code, error: info.error }); } catch {}
    }
  }

  async _runSeparationJob(jobId) {
    const job = this.store.getJob(jobId); if (!job) return;
    const recId = job.recordingId; this.store.updateJob(jobId, { status: 'running', startedAt: this.now(), stage: 'separate', progress: 0.05 });
    try {
      const rec = this.store.getRecording(recId); if (!rec) throw awError('recording_not_found', '未找到该录音', 404);
      if (this.closed) throw awError('workbench_closed', '音频工作台已停止', 503);
      const outDir = path.join(this.stemsDir, rec.id);
      await fsp.rm(outDir, { recursive: true, force: true }); await fsp.mkdir(outDir, { recursive: true });
      const res = await this._runModelPy(['separate', '--audio', this._abs(rec.relPath), '--out-dir', outDir, '--threads', String(this._threads())], { timeoutMs: 1800000 });
      const stems = (res.stems || []).map((s) => ({ ...s, url: '/api/audio-workbench/recordings/' + encodeURIComponent(rec.id) + '/assets/' + encodeURIComponent(s.file) }));
      for (const s of stems) { const st = fs.statSync(path.join(outDir, s.file)); if (!st.isFile() || st.size <= 44) throw awError('separation_empty', '分离输出文件不完整：' + s.file, 502); }
      const item = { id: jobId, ok: true, createdAt: this.now(), method: res.method, model: res.model, durationSec: res.durationSec, sampleRate: res.sampleRate, stems, note: res.note || '' };
      this.store.updateRecording(recId, { evidence: { ...(rec.evidence || {}), separation: item } });
      this.store.updateJob(jobId, { status: 'done', stage: 'done', progress: 1, finishedAt: this.now(), result: item });
    } catch (err) {
      const info = niceError(err); this.logger?.warn?.('audio-workbench', 'separation_failed', { id: jobId, code: info.code, error: info.error.slice(0, 200) });
      try { this.store.updateJob(jobId, { status: 'failed', stage: 'failed', finishedAt: this.now(), errorCode: info.code, error: info.error }); } catch {}
    }
  }

  saveTranscript(id, { baseRevision, segments } = {}) {
    const rec = this._recordingOrThrow(id);
    if (!Number.isInteger(Number(baseRevision)) || Number(baseRevision) !== (rec.transcriptRevision || 0)) throw awError('revision_conflict', '转写已被其他操作更新，请刷新后重试', 409);
    const checked = validateEditedSegments(segments, rec.durationSec); if (!checked.ok) throw awError(checked.code, checked.error, 400);
    const revision = (rec.transcriptRevision || 0) + 1;
    this.store.updateRecording(id, { transcriptRevised: checked.segments, transcriptRevision: revision });
    return { ok: true, transcript: { original: rec.transcriptOriginal || [], revised: checked.segments, revision }, recording: this.publicRecording(this.store.getRecording(id)) };
  }

  resetTranscript(id, { baseRevision } = {}) {
    const rec = this._recordingOrThrow(id);
    if (baseRevision !== undefined && Number(baseRevision) !== (rec.transcriptRevision || 0)) throw awError('revision_conflict', '转写已被其他操作更新，请刷新后重试', 409);
    if (!Array.isArray(rec.transcriptOriginal) || !rec.transcriptOriginal.length) throw awError('no_transcript', '当前录音还没有可恢复的原稿', 409);
    const revision = (rec.transcriptRevision || 0) + 1; const original = rec.transcriptOriginal;
    this.store.updateRecording(id, { transcriptRevised: original, transcriptRevision: revision });
    return { ok: true, transcript: { original, revised: original, revision }, recording: this.publicRecording(this.store.getRecording(id)) };
  }

  exportRecording(id, format) {
    const rec = this._recordingOrThrow(id);
    const f = String(format || '').toLowerCase(); if (!['srt', 'txt', 'md', 'markdown'].includes(f)) throw awError('export_format_invalid', 'format 仅支持 srt/txt/md', 400);
    const segments = rec.transcriptRevised == null ? (rec.transcriptOriginal || []) : rec.transcriptRevised;
    const out = buildExport(f, segments, rec.title || rec.originalName || '音频转写'); if (!out) throw awError('export_format_invalid', '不支持的导出格式', 400);
    const base = String(rec.title || 'transcript').replace(/[\\/:*?"<>|\r\n]+/g, '_').trim().slice(0, 80) || 'transcript';
    return { ...out, filename: base + out.ext };
  }

  getMediaFile(id) {
    const rec = this._recordingOrThrow(id); const abs = this._abs(rec.relPath); let st; try { st = fs.statSync(abs); } catch { throw awError('media_missing', '媒体文件不存在', 404); } if (!st.isFile()) throw awError('media_missing', '媒体文件不存在', 404);
    return { absPath: abs, size: st.size, mime: rec.mime || 'application/octet-stream', filename: rec.originalName || path.basename(abs) };
  }

  getAssetFile(id, name) {
    const rec = this._recordingOrThrow(id);
    if (!/^[A-Za-z0-9._-]{1,120}$/.test(String(name || '')) || String(name).includes('..')) throw awError('asset_name_invalid', '非法资源名', 400);
    if (!ASSET_EXT.has(path.extname(String(name)).toLowerCase())) throw awError('asset_name_invalid', '非法资源类型', 400);
    for (const dir of [path.join(this.framesDir, rec.id), path.join(this.stemsDir, rec.id)]) {
      const abs = path.join(dir, String(name)); if (abs !== path.resolve(dir, String(name)) || !abs.startsWith(this.rootDir + path.sep)) continue;
      try { const st = fs.statSync(abs); if (st.isFile()) return { absPath: abs, size: st.size, mime: path.extname(abs).toLowerCase() === '.wav' ? 'audio/wav' : path.extname(abs).toLowerCase() === '.mp3' ? 'audio/mpeg' : 'image/jpeg', filename: String(name) }; } catch {}
    }
    throw awError('asset_not_found', '资源不存在', 404);
  }
}
