import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { isOwnerVoiceContext } from '../../core/voice/service.js';
import { assertPathInside } from '../../core/security/guards.js';
import { AUDIO_EXTS, VIDEO_EXTS } from '../../core/audio-workbench/service.js';

export const AUDIO_WORKBENCH_TOOL_SPEC = {
  name: 'audio_workbench',
  category: 'media',
  categoryLabel: '媒体与文档',
  categoryDesc: '媒体与文档：文件柜、文档、音频转写、音频证据工作台、绘图与图片夹',
  subGroup: 'media.audio_workbench',
  subLabel: '音频证据工作台',
  overview: 'audio_workbench: Cetus/Vela 的本地音频证据工作台（仅主人私聊/控制台）。查状态/录音库、读取带时间转写与声学/事件/关键帧/说话人等证据；从文件柜或媒体目录导入音频/视频，启动本地分析、YAMNet/CLAP 搜声、HTDemucs 人声/伴奏分离；可修订转写并导出 SRT/TXT/MD。先用 tool_help(topic="audio_workbench") 查参数，再用 tool_use(tool="audio_workbench", action=..., params=...)。分析/搜声/分离是异步任务，用 job 查询进度和结果。',
  description: 'Cetus/Vela 的本地音频证据工作台：状态、录音证据、转写修订/导出、导入、分析、搜声、分轨（主人私聊/控制台）。',
  actions: ['status', 'list', 'get', 'job', 'import', 'analyze', 'save_transcript', 'reset_transcript', 'search', 'separate', 'export'],
  example: '{"action":"status"}',
  firstUseNotice: '【音频工作台】仅主人私聊/控制台；只访问当前角色自己的角色库（Cetus 或 Vela，互不可见），不能跨角色或读任意路径。先 status/list；import 的 path 只接受文件柜(filesDir)或媒体目录(mediaDir)里的音频/视频。analyze/search/separate 为异步，必须用 job(id) 或 get 查看结果，不能把 queued 当成完成。get 默认返回精简证据摘要，full=true 才含完整原始 evidence（可能很长）。修订前先 get 取得 revision，并用 baseRevision 提交；搜声/分离结果和说话人分段均为模型估计，须保留不确定性说明。',
  parameters: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['status', 'list', 'get', 'job', 'import', 'analyze', 'save_transcript', 'reset_transcript', 'search', 'separate', 'export'], description: '要执行的动作' },
      id: { type: 'string', description: '录音 id（get、analyze、save_transcript、reset_transcript、search、separate、export）或任务 id（job）' },
      limit: { type: 'integer', description: 'list 时最多返回多少条录音，默认 20，范围 1-100' },
      full: { type: 'boolean', description: 'get 时 true 返回完整原始 evidence（含声学逐帧、全部事件），默认 false 只返回摘要' },
      path: { type: 'string', description: 'import 时音频/视频路径，须位于当前角色 filesDir 或 mediaDir；也支持相对 filesDir/mediaDir 的路径' },
      name: { type: 'string', description: 'import 时显示的文件名（可选，默认取 path 的 basename）' },
      withEvents: { type: 'boolean', description: 'analyze 是否运行 8792 音效/声景事件与字幕描述，默认 true' },
      withFrames: { type: 'boolean', description: 'analyze 是否对视频抽关键帧，默认 true' },
      transcribe: { type: 'boolean', description: 'analyze 是否运行本地托管 SenseVoice 转写，默认 true' },
      language: { type: 'string', description: 'analyze 转写语言，默认 zh；如 zh/en/yue/ja/ko/auto' },
      baseRevision: { type: 'integer', description: '修订/恢复原稿时的当前转写版本号，先 get 获取' },
      segments: { type: 'array', description: '修订后的转写段数组：[{id?,startSec,endSec,text}]（save_transcript 必填）', items: { type: 'object' } },
      method: { type: 'string', enum: ['yamnet', 'clap'], description: 'search 方法：yamnet 搜相似声；clap 用文字描述搜声' },
      query: { type: 'string', description: 'search 为 clap 时的声音描述（<=300 字）' },
      startSec: { type: 'number', description: 'search 为 yamnet 时参考片段起点（秒）' },
      endSec: { type: 'number', description: 'search 为 yamnet 时参考片段终点（秒）' },
      topK: { type: 'integer', description: 'search 返回候选数，默认 8，范围 1-20' },
      format: { type: 'string', enum: ['srt', 'txt', 'md'], description: 'export 格式，默认 txt' },
    },
    required: ['action'],
  },
};

/* Both Stellar Lite roles expose the tool; each app wires its own per-role service and paths. */
const AUDIO_WORKBENCH_ROLES = new Set(['cetus', 'vela']);
export function shouldExposeAudioWorkbenchTool(cfg = {}) {
  const role = String(cfg?.console?.instanceId || cfg?.characterId || '').trim().toLowerCase();
  return AUDIO_WORKBENCH_ROLES.has(role);
}

function errResult(err) {
  return { ok: false, code: String(err?.code || 'audio_workbench_error').slice(0, 80), error: String(err?.message || err || '音频工作台操作失败').replace(/\s+/g, ' ').slice(0, 700) };
}

function toBool(value, fallback = true) {
  if (value === undefined || value === null) return fallback;
  if (typeof value === 'boolean') return value;
  const s = String(value).trim().toLowerCase();
  if (['0', 'false', 'no', 'off'].includes(s)) return false;
  if (['1', 'true', 'yes', 'on'].includes(s)) return true;
  return fallback;
}

function jobSummary(j) {
  if (!j || typeof j !== 'object') return j;
  return { id: j.id, recordingId: j.recordingId, kind: j.kind, status: j.status, stage: j.stage, progress: j.progress, createdAt: j.createdAt, startedAt: j.startedAt, finishedAt: j.finishedAt, errorCode: j.errorCode, error: j.error, params: j.params };
}

function digestSearch(s) {
  if (!s || typeof s !== 'object') return s;
  return { ...s, results: Array.isArray(s.results) ? s.results.slice(0, 20) : s.results };
}

function digestEvidence(ev) {
  if (!ev || typeof ev !== 'object') return null;
  const ac = ev.acoustics && typeof ev.acoustics === 'object' ? ev.acoustics : null;
  const events = Array.isArray(ev.events) ? ev.events.slice() : [];
  const captions = Array.isArray(ev.captions) ? ev.captions : [];
  const keyframes = Array.isArray(ev.visual?.keyframes) ? ev.visual.keyframes : [];
  const speakerSeg = Array.isArray(ev.speakers?.segments) ? ev.speakers.segments : [];
  const searches = Array.isArray(ev.searches) ? ev.searches.slice(-3) : [];
  const recId = ev.recordingId || '';
  return {
    version: ev.version, recordingId: recId, generatedAt: ev.generatedAt, durationSec: ev.durationSec,
    runs: ev.runs || null, warnings: Array.isArray(ev.warnings) ? ev.warnings : [],
    transcript: ev.transcript ? { provider: ev.transcript.provider || '', model: ev.transcript.model || '', coverage: ev.transcript.coverage || null, stats: ev.transcript.stats || null, segmentCount: Array.isArray(ev.transcript.segments) ? ev.transcript.segments.length : 0 } : null,
    acoustics: ac ? { summary: ac.summary || null, thresholds: ac.thresholds || null, silences: Array.isArray(ac.silences) ? ac.silences.slice(0, 40) : [], silencesOmitted: Array.isArray(ac.silences) ? Math.max(0, ac.silences.length - 40) : 0, note: '声学为 Node PCM RMS/自相关测量（16k mono; 100ms 帧; 音高为粗估）；完整逐帧数据用 get full=true。' } : null,
    events: { total: events.length, top: events.sort((a, b) => Number(b.maxScore || 0) - Number(a.maxScore || 0)).slice(0, 24), note: '按置信分从高到低最多展示 24 条；其余用 full=true。' },
    captions: { total: captions.length, items: captions.slice(0, 24), note: '声景描述由本机模型生成，只是线索，不是确定事实。' },
    visual: ev.visual ? { available: Boolean(ev.visual.available), ok: ev.visual.ok !== false, error: ev.visual.error || '', total: keyframes.length, keyframes: keyframes.slice(0, 24).map((f) => ({ tSec: f.tSec, file: f.file, reason: f.reason || '', url: '/api/audio-workbench/recordings/' + encodeURIComponent(recId) + '/assets/' + encodeURIComponent(f.file || '') })) } : null,
    speakers: ev.speakers ? { ok: Boolean(ev.speakers.ok), status: ev.speakers.status || '', method: ev.speakers.method || '', reason: ev.speakers.reason || '', note: ev.speakers.note || '', total: speakerSeg.length, segments: speakerSeg.slice(0, 200) } : null,
    searches: searches.map(digestSearch),
    separation: ev.separation ? { ...ev.separation, stems: Array.isArray(ev.separation.stems) ? ev.separation.stems.slice(0, 12).map((s) => ({ key: s.key, label: s.label, file: s.file, url: s.url, durationSec: s.durationSec })) : [] } : null,
  };
}

function errCode(code, error, extra = {}) { return { ok: false, code, error, ...extra }; }

function importPath(raw, paths) {
  const s = String(raw || '').trim();
  if (!s) return '';
  const roots = [paths.filesDir, paths.mediaDir].filter(Boolean);
  if (!roots.length) return '';
  if (path.isAbsolute(s)) return assertPathInside(s, roots);
  for (const root of roots) {
    const candidate = assertPathInside(path.join(root, s), roots);
    try { if (fs.statSync(candidate).isFile()) return candidate; } catch {}
  }
  return assertPathInside(path.join(roots[0], s), roots);
}

export function createAudioWorkbenchTool({ service, paths } = {}) {
  if (!service) throw new Error('createAudioWorkbenchTool 需要 AudioWorkbenchService');
  if (!paths) throw new Error('createAudioWorkbenchTool 需要 paths');
  return async function audioWorkbenchTool(args = {}, ctx = {}) {
    try {
      if (!isOwnerVoiceContext(ctx)) return errCode('audio_workbench_owner_only', '权限不足：音频工作台仅限主人在主人私聊或控制台（direct owner chat/console）使用；群聊、非主人、自主与定时上下文不可调用。');
      const a = args && typeof args === 'object' ? args : {};
      const action = String(a.action || '').trim().toLowerCase();
      const id = String(a.id || '').trim();
      if (action === 'status') return await service.status();
      if (action === 'list') {
        const got = await service.listRecordings();
        const limit = Math.max(1, Math.min(100, Math.trunc(Number(a.limit) || 20)));
        const all = Array.isArray(got.recordings) ? got.recordings : [];
        return { ok: true, total: all.length, limit, recordings: all.slice(0, limit) };
      }
      if (action === 'get') {
        if (!id) return errCode('audio_workbench_missing_id', 'get 需要录音 id（先用 list 查看）');
        const d = await service.getRecordingDetail(id);
        return { ok: true, recording: d.recording, transcript: d.transcript, evidence: toBool(a.full, false) ? d.evidence : digestEvidence(d.evidence), jobs: (d.jobs || []).map(jobSummary), full: toBool(a.full, false) };
      }
      if (action === 'job') {
        if (!id) return errCode('audio_workbench_missing_id', 'job 需要任务 id');
        return await service.getJob(id);
      }
      if (action === 'import') {
        const raw = String(a.path || '').trim();
        if (!raw) return errCode('audio_workbench_missing_path', 'import 需要 path：当前角色文件柜(filesDir)或媒体目录(mediaDir)下的音频/视频路径');
        let abs;
        try { abs = importPath(raw, paths); } catch (e) { return errCode('import_path_rejected', String(e?.message || e || '路径不在允许范围')); }
        let st; try { st = await fsp.stat(abs); } catch { return errCode('import_source_missing', '未找到该文件或路径不是可读文件'); }
        if (!st.isFile()) return errCode('import_source_missing', '导入源不是文件');
        const ext = path.extname(abs).toLowerCase();
        if (!AUDIO_EXTS.has(ext) && !VIDEO_EXTS.has(ext)) return errCode('import_type_unsupported', '不支持的音频/视频扩展名：' + (ext || '(无)') + '；可用 audio/video 常见格式（mp3 wav m4a aac flac ogg opus wma amr / mp4 mov mkv webm m4v avi）');
        const rec = await service.importRecording({ name: String(a.name || path.basename(abs)), stream: fs.createReadStream(abs), expectedBytes: st.size });
        return { ok: true, recording: rec, hint: '已导入。使用 action="analyze" id="' + rec.id + '" 启动证据分析。' };
      }
      if (action === 'analyze') {
        if (!id) return errCode('audio_workbench_missing_id', 'analyze 需要录音 id（先用 list 查看）');
        const r = await service.startAnalysis(id, { withEvents: toBool(a.withEvents, true), withFrames: toBool(a.withFrames, true), transcribe: toBool(a.transcribe, true), language: String(a.language || '') });
        return { ...r, hint: r.job && r.job.id ? ('异步任务 ' + r.job.id + '；用 action="job" id="' + r.job.id + '" 查询进度，完成后用 action="get" id="' + id + '" 读取转写与证据。' + (r.reused ? ' 已复用正在运行的同类任务。' : '')) : '' };
      }
      if (action === 'save_transcript') {
        if (!id) return errCode('audio_workbench_missing_id', 'save_transcript 需要录音 id');
        if (!Number.isInteger(Number(a.baseRevision))) return errCode('audio_workbench_missing_revision', 'save_transcript 需要 baseRevision（先 get 查看 transcript.revision）');
        return await service.saveTranscript(id, { baseRevision: a.baseRevision, segments: a.segments });
      }
      if (action === 'reset_transcript') {
        if (!id) return errCode('audio_workbench_missing_id', 'reset_transcript 需要录音 id');
        return await service.resetTranscript(id, { baseRevision: a.baseRevision });
      }
      if (action === 'search') {
        if (!id) return errCode('audio_workbench_missing_id', 'search 需要录音 id');
        const r = await service.startSearch(id, { method: a.method, query: a.query, startSec: a.startSec, endSec: a.endSec, topK: a.topK });
        return { ...r, hint: r.job && r.job.id ? ('搜声任务 ' + r.job.id + '；用 action="job" id="' + r.job.id + '" 查询结果（results 含 startSec/endSec/score，可回听核对）。') : '' };
      }
      if (action === 'separate') {
        if (!id) return errCode('audio_workbench_missing_id', 'separate 需要录音 id');
        const r = await service.startSeparation(id);
        return { ...r, hint: r.job && r.job.id ? ('分离任务 ' + r.job.id + '；用 action="job" id="' + r.job.id + '" 查询结果（stems 的 url 可试听/下载）。') : '' };
      }
      if (action === 'export') {
        if (!id) return errCode('audio_workbench_missing_id', 'export 需要录音 id');
        const fmt = String(a.format || 'txt').toLowerCase();
        const out = await service.exportRecording(id, fmt);
        return { ok: true, format: fmt, filename: out.filename, mime: out.mime, chars: out.body.length, text: out.body };
      }
      return errCode('audio_workbench_unknown_action', '未知的 audio_workbench action：' + (action || '(空)') + '。可用 action: status, list, get, job, import, analyze, save_transcript, reset_transcript, search, separate, export');
    } catch (err) {
      return errResult(err);
    }
  };
}
