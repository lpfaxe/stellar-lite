import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { transcribeAudioChunks } from '../../core/media/chunked-transcribe.js';

const execFileAsync = promisify(execFile);

export const AUDIO_FILE_EXTS = new Set([
  '.mp3', '.wav', '.m4a', '.aac', '.flac', '.ogg', '.opus', '.wma', '.amr', '.silk',
]);

export const DEFAULT_VOICE_MAX_BYTES = 20 * 1024 * 1024;
export const DEFAULT_VOICE_KEEP = 80;

const AUDIO_MIME_BY_EXT = {
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.flac': 'audio/flac',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/opus',
  '.wma': 'audio/x-ms-wma',
  '.amr': 'audio/amr',
  '.silk': 'audio/silk',
};

export function audioExtOf(name = '') {
  return path.extname(String(name || '').trim()).toLowerCase();
}

export function isAudioFileName(name = '') {
  return AUDIO_FILE_EXTS.has(audioExtOf(name));
}

export function audioMimeOf(name = '') {
  return AUDIO_MIME_BY_EXT[audioExtOf(name)] || 'application/octet-stream';
}

export function isSilkBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 7) return false;
  return buf.subarray(0, 16).includes('#!SILK');
}

export function isWavBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return false;
  return buf.subarray(0, 4).toString('ascii') === 'RIFF'
    && buf.subarray(8, 12).toString('ascii') === 'WAVE';
}

function voiceNameOk(raw = '') {
  const s = String(raw || '').trim();
  if (!s || s.length > 220) return '';
  if (/[\\/:]/.test(s) || s.includes('..')) return '';
  return s;
}

/**
 * 从 OneBot record 段提取传给网关 get_record 的纯文件名候选列表（去重）。
 */
export function voiceGatewayCandidates(seg = {}) {
  const out = [];
  const push = (val) => {
    const clean = voiceNameOk(val);
    if (clean && !out.includes(clean)) out.push(clean);
  };
  push(seg.fileId || seg.file_id || seg.id || '');
  const f = String(seg.file || '').trim();
  if (f && !f.startsWith('base64://') && !/^https?:\/\//i.test(f)) {
    push(path.basename(f));
  }
  for (const uKey of ['url', 'fileUrl', 'file_url']) {
    const rawUrl = String(seg[uKey] || '').trim();
    if (/^https?:\/\//i.test(rawUrl)) {
      try {
        const parsed = new URL(rawUrl);
        const base = path.basename(parsed.pathname || '');
        if (base) push(base);
      } catch {}
    }
  }
  return out;
}

export function cleanupVoiceDir(voiceDir, maxKeep = DEFAULT_VOICE_KEEP) {
  if (!voiceDir || !fs.existsSync(voiceDir)) return 0;
  const keep = Math.max(1, Number(maxKeep) || DEFAULT_VOICE_KEEP);
  const rows = [];
  for (const name of fs.readdirSync(voiceDir)) {
    const full = path.join(voiceDir, name);
    try {
      const st = fs.statSync(full);
      if (st.isFile()) rows.push({ full, mtimeMs: st.mtimeMs });
    } catch {}
  }
  if (rows.length <= keep) return 0;
  rows.sort((a, b) => b.mtimeMs - a.mtimeMs);
  let removed = 0;
  for (const item of rows.slice(keep)) {
    try {
      fs.unlinkSync(item.full);
      removed += 1;
    } catch {}
  }
  return removed;
}

export function saveVoiceBuffer(paths, buf, { prefix = 'qq', ext = '.wav', maxBytes = DEFAULT_VOICE_MAX_BYTES, maxKeep = DEFAULT_VOICE_KEEP } = {}) {
  if (!Buffer.isBuffer(buf) || !buf.length) {
    throw new Error('音频内容为空');
  }
  const cap = Math.max(1024, Number(maxBytes) || DEFAULT_VOICE_MAX_BYTES);
  if (buf.length > cap) {
    throw new Error(`音频文件过大（${(buf.length / 1048576).toFixed(1)} MB），超出 ${(cap / 1048576).toFixed(1)} MB 上限`);
  }
  const voiceDir = path.join(paths.mediaDir, 'voice');
  fs.mkdirSync(voiceDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14);
  const rand = Math.random().toString(16).slice(2, 8);
  const safePrefix = String(prefix || 'qq').replace(/[^a-z0-9_-]/gi, '') || 'qq';
  const safeExt = ext && String(ext).startsWith('.') ? String(ext).toLowerCase() : `.${String(ext || 'wav').replace(/[^a-z0-9]/gi, '')}`;
  const fileName = `${safePrefix}-${stamp}-${rand}${safeExt}`;
  const target = path.join(voiceDir, fileName);
  fs.writeFileSync(target, buf, { mode: 0o600 });
  try { fs.chmodSync(target, 0o600); } catch {}
  cleanupVoiceDir(voiceDir, maxKeep);
  return { file: target, fileName, bytes: buf.length, ext: safeExt };
}

export function extractRecordTextResult(res) {
  if (!res) return '';
  if (typeof res === 'string') return res.trim();
  const cand = res.text ?? res.result ?? res.wording ?? res.data?.text ?? res.data?.result ?? '';
  return String(cand || '').trim();
}

export async function transcodeVoiceViaGateway(onebot, candidates = []) {
  if (!onebot || typeof onebot.getRecord !== 'function') return null;
  for (const cand of candidates) {
    if (!cand) continue;
    try {
      const res = await onebot.getRecord(cand, 'wav');
      const b64 = String(res?.base64 || res?.data?.base64 || '').trim();
      if (!b64) continue;
      const buf = Buffer.from(b64.replace(/^data:[^,]+,/, ''), 'base64');
      if (!buf.length || isSilkBuffer(buf)) continue;
      return { buffer: buf, candidate: cand, isWav: isWavBuffer(buf) };
    } catch {}
  }
  return null;
}

export async function transcribeViaOpenAiApi({
  buffer,
  fileName = 'audio.wav',
  mime = 'audio/wav',
  asrCfg = {},
  language = 'zh',
  fetchImpl = fetch,
} = {}) {
  const baseUrl = String(asrCfg.baseUrl || '').trim().replace(/\/+$/, '');
  const apiKey = String(asrCfg.apiKey || '').trim();
  if (!baseUrl || !apiKey) {
    throw new Error('尚未配置 audio.asr.baseUrl 或 audio.asr.apiKey');
  }
  const model = String(asrCfg.model || 'FunAudioLLM/SenseVoiceSmall').trim() || 'FunAudioLLM/SenseVoiceSmall';
  const timeoutMs = Math.max(5000, Math.min(180_000, Number(asrCfg.timeoutMs) || 45_000));
  const form = new FormData();
  form.append('file', new Blob([buffer], { type: mime || 'application/octet-stream' }), fileName || 'audio.wav');
  form.append('model', model);
  if (language) form.append('language', String(language));

  const res = await fetchImpl(`${baseUrl}/audio/transcriptions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${apiKey}` },
    body: form,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const raw = await res.text();
  let parsed = null;
  try { parsed = JSON.parse(raw); } catch {}
  if (!res.ok) {
    const errMsg = parsed?.error?.message || parsed?.message || raw.slice(0, 240);
    throw new Error(`ASR 接口 HTTP ${res.status}: ${errMsg || '请求失败'}`);
  }
  const text = String(parsed?.text ?? (parsed ? '' : raw)).trim();
  if (!text) {
    throw new Error('ASR 接口未返回有效转写文本');
  }
  return { text, model };
}

export async function transcribeAudio({
  buffer = null,
  filePath = '',
  fileName = '',
  cfg = {},
  paths = null,
  language = '',
  onebot = null,
  messageId = '',
  isRecord = false,
  voiceCandidates = [],
  fetchImpl = fetch,
} = {}) {
  const audioCfg = cfg?.audio || {};
  if (audioCfg.enabled === false) {
    return { ok: false, code: 'audio.disabled', error: '音频转写功能已在配置中关闭', hint: '请在 config.json 将 audio.enabled 设为 true。' };
  }
  const lang = String(language || audioCfg.asr?.language || 'zh').trim();

  // 1) QQ 语音优先走 SnowLuma 服务端 get_record_text（免本地模型/免额外配置）
  if (isRecord && onebot && messageId && typeof onebot.getRecordText === 'function') {
    try {
      const rt = await onebot.getRecordText(messageId);
      const text = extractRecordTextResult(rt);
      if (text) {
        return {
          ok: true,
          provider: 'snowluma:get_record_text',
          text,
          savedFile: filePath || '',
          format: 'qq_record',
          bytes: Buffer.isBuffer(buffer) ? buffer.length : 0,
        };
      }
    } catch {}
  }

  let workingBuf = Buffer.isBuffer(buffer) ? buffer : null;
  let savedFile = filePath || '';
  let resolvedName = fileName || (savedFile ? path.basename(savedFile) : 'audio.wav');

  if (!workingBuf && savedFile && fs.existsSync(savedFile)) {
    workingBuf = fs.readFileSync(savedFile);
  }
  if (!workingBuf || !workingBuf.length) {
    return {
      ok: false,
      code: 'audio.empty',
      error: '未取到有效音频数据',
      hint: isRecord ? '可以让对方重发语音，或改用文字。' : '请确认文件链接未过期或文件不为空。',
    };
  }

  // 2) 裸 SILK 语音自动请 SnowLuma 网关转 WAV
  if (isSilkBuffer(workingBuf)) {
    const gw = await transcodeVoiceViaGateway(onebot, voiceCandidates);
    if (gw?.buffer) {
      workingBuf = gw.buffer;
      resolvedName = `${path.basename(resolvedName, path.extname(resolvedName)) || 'qq'}.wav`;
      if (paths?.mediaDir) {
        const saved = saveVoiceBuffer(paths, workingBuf, {
          prefix: 'qq',
          ext: '.wav',
          maxBytes: audioCfg.maxBytes,
          maxKeep: audioCfg.maxKeepFiles,
        });
        savedFile = saved.file;
      }
    } else {
      return {
        ok: false,
        code: 'audio.silk_untranscoded',
        error: '该语音为 QQ 裸 SILK 编码且网关未能转成 WAV',
        hint: '请确认 SnowLuma 网关支持 get_record(out_format="wav") / get_record_text，或请对方重发 / 打字。',
        savedFile,
        bytes: workingBuf.length,
        format: 'silk',
      };
    }
  }

  const ext = audioExtOf(resolvedName) || (isWavBuffer(workingBuf) ? '.wav' : '.mp3');
  if (!savedFile && paths?.mediaDir) {
    const saved = saveVoiceBuffer(paths, workingBuf, {
      prefix: isRecord ? 'qq' : 'file',
      ext,
      maxBytes: audioCfg.maxBytes,
      maxKeep: audioCfg.maxKeepFiles,
    });
    savedFile = saved.file;
    resolvedName = saved.fileName;
  }

  // 2.5) 可选本机分块转写（CPU-first）：只有显式配置 audio.chunked / localCmd 才进入。
  // 本地服务只接受回环地址；本路径不调用远端付费 ASR，也不自动安装任何模型或依赖。
  const chunkedCfg = audioCfg.chunked;
  const chunkedConfigured = Boolean(chunkedCfg && typeof chunkedCfg === 'object' && chunkedCfg.enabled !== false
    && (chunkedCfg.serviceUrl || chunkedCfg.localCmd || audioCfg.localCmd || chunkedCfg.enabled === true));
  if (chunkedConfigured) {
    let chunkSource = savedFile;
    let chunkTempDir = '';
    if (!chunkSource || !fs.existsSync(chunkSource)) {
      chunkTempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stellar-audio-chunked-'));
      chunkSource = path.join(chunkTempDir, 'source' + (ext || '.wav'));
      fs.writeFileSync(chunkSource, workingBuf, { mode: 0o600 });
    }
    try {
      const localResult = await transcribeAudioChunks({
        filePath: chunkSource, cfg, language: lang,
        serviceUrl: chunkedCfg.serviceUrl, localCmd: chunkedCfg.localCmd || audioCfg.localCmd,
        timeoutMs: chunkedCfg.timeoutMs, chunkSec: chunkedCfg.chunkSec, overlapSec: chunkedCfg.overlapSec,
        fetchImpl,
      });
      if (localResult.ok) {
        return { ...localResult, chunked: true, savedFile, format: ext.replace(/^\./, ''), bytes: workingBuf.length };
      }
      let error = '本机分块音频转写失败';
      let hint = '检查 audio.chunked 的本机服务或命令；缺失依赖时本机转写保持不可用，不会自动切换到付费接口。';
      if (localResult.code === 'audio.local_cmd_missing') {
        error = '配置的本机音频转写命令不存在';
        hint = '检查 audio.localCmd 路径；也可以改用回环地址的 audio.chunked.serviceUrl。本模块不会自动安装或下载模型。';
      } else if (localResult.code === 'audio.local_unavailable') {
        error = '尚未配置可用的本机分块音频转写后端';
        hint = '配置 audio.localCmd、audio.chunked.localCmd 或回环地址的 audio.chunked.serviceUrl；不会调用远程付费 ASR。';
      } else if (String(localResult.code || '').includes('loopback')) {
        error = '本机分块转写服务必须使用回环地址（127.0.0.1 / localhost / ::1）';
        hint = 'audio.chunked.serviceUrl 仅接受 loopback 的 HTTP(S) 地址。';
      } else if (localResult.code === 'audio.duration_unavailable') {
        error = '无法读取音频时长，不能分块转写';
        hint = '需要本机 ffprobe 可用，且音频可读；不会自动下载依赖。';
      }
      return { ...localResult, chunked: true, savedFile, format: ext.replace(/^\./, ''), bytes: workingBuf.length, error, hint, available: localResult.available !== false ? true : false };
    } finally {
      if (chunkTempDir) { try { fs.rmSync(chunkTempDir, { recursive: true, force: true }); } catch {} }
    }
  }

  // 3) 兼容 OpenAI / SiliconFlow / Groq 的 HTTP ASR 接口（如 SenseVoiceSmall / Whisper）
  const asrCfg = audioCfg.asr || {};
  if (asrCfg.baseUrl && asrCfg.apiKey) {
    const asrRes = await transcribeViaOpenAiApi({
      buffer: workingBuf,
      fileName: resolvedName,
      mime: audioMimeOf(resolvedName),
      asrCfg,
      language: lang,
      fetchImpl,
    });
    return {
      ok: true,
      provider: 'asr:http',
      model: asrRes.model,
      text: asrRes.text,
      savedFile,
      format: ext.replace(/^\./, ''),
      bytes: workingBuf.length,
    };
  }

  // 4) 可选本机命令转写（仅读取配置中的可执行路径，通过 execFile 参数数组传参，不经过 shell）
  const localCmd = String(audioCfg.localCmd || '').trim();
  if (localCmd && savedFile) {
    const { stdout } = await execFileAsync(localCmd, [savedFile, lang], { timeout: 60_000, maxBuffer: 1024 * 1024 });
    const text = String(stdout || '').trim();
    if (!text) {
      return {
        ok: false,
        code: 'audio.local_cmd_empty',
        error: '本机音频转写命令执行完成但输出为空',
        hint: '检查 audio.localCmd 脚本的标准输出是否返回转写文本。',
        savedFile,
        bytes: workingBuf.length,
      };
    }
    return {
      ok: true,
      provider: 'asr:local_cmd',
      text,
      savedFile,
      format: ext.replace(/^\./, ''),
      bytes: workingBuf.length,
    };
  }

  return {
    ok: false,
    code: 'audio.asr_not_configured',
    savedFile,
    bytes: workingBuf.length,
    format: ext.replace(/^\./, ''),
    error: '已收到并保存音频，但尚未配置音频转写后端（audio.asr）',
    hint: 'QQ 语音需 SnowLuma 开启 get_record_text；mp3/音频文件请在 config.json 的 audio.asr 配置 Whisper/SenseVoice 兼容接口（baseUrl + apiKey + model），或设置环境变量 STELLAR_ASR_BASE_URL / STELLAR_ASR_API_KEY。',
  };
}
