// FFmpeg 顺序解码为很小的 RGB24 原始帧，并逐帧带出 showinfo 的显示时间戳（VFR 保留原始帧，不按 CFR 补帧）。
// 这是低分辨率「变化扫描」引擎，不落盘、不整片缓存原始帧；真正做视觉理解前由调用方另取少量关键帧。
import { spawn as nodeSpawn, execFile as nodeExecFile } from 'node:child_process';

export const FFMPEG_ENGINE_VERSION = 'ffmpeg-scan-1';

function wakeAll(waiters) { const ws = waiters.splice(0); for (const w of ws) w(); }
function errText(err) { return String(err?.message || err || 'unknown error').slice(0, 500); }
function numArg(n) { return String(Math.round(Number(n) * 1e6) / 1e6); }

function runProcess(execFileFn, bin, args, { timeoutMs = 30000, maxBuffer = 256 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    execFileFn(bin, args, { timeout: timeoutMs, maxBuffer, windowsHide: true, encoding: 'utf8' }, (err, stdout, stderr) => {
      if (err) { const e = new Error(errText(err)); e.code = err.code; e.stderr = String(stderr || '').slice(-4000); e.stdout = String(stdout || '').slice(-2000); reject(e); return; }
      resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

export function createFfmpegEngine({
  ffmpegBin = 'ffmpeg',
  width = 32,
  height = 18,
  spawnFn = nodeSpawn,
  execFileFn = nodeExecFile,
  maxQueuedFrames = 180,
  stderrTailChars = 5000,
  timeoutMs = 0,
} = {}) {
  const baseWidth = Math.max(1, Math.round(Number(width) || 32));
  const baseHeight = Math.max(1, Math.round(Number(height) || 18));

  async function* scanRange({ file, startSec = 0, endSec, width: wArg, height: hArg, maxFps = null } = {}) {
    if (!file || typeof file !== 'string') throw new Error('ffmpeg scanRange 需要本地文件路径');
    const w = Math.max(1, Math.round(Number(wArg) || baseWidth));
    const h = Math.max(1, Math.round(Number(hArg) || baseHeight));
    const frameSize = w * h * 3;
    const start = Math.max(0, Number(startSec) || 0);
    const end = Number.isFinite(Number(endSec)) ? Math.max(start, Number(endSec)) : null;
    const args = ['-hide_banner', '-nostdin', '-loglevel', 'info'];
    if (start > 0) args.push('-ss', numArg(start));
    if (end !== null && end > start) args.push('-t', numArg(end - start));
    args.push('-i', file, '-map', '0:v:0', '-an', '-sn', '-dn');
    const vf = (maxFps ? `fps=${Number(maxFps)},` : '') + `scale=${w}:${h}:flags=area,format=rgb24,showinfo`;
    args.push('-vf', vf, '-fps_mode', 'passthrough', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1');

    const ff = spawnFn(ffmpegBin, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let leftover = Buffer.alloc(0);
    const rawFrames = [];
    const timestamps = [];
    const waiters = [];
    let stderrPending = '';
    let stderrTail = '';
    let ended = false;
    let spawnError = null;
    let exitInfo = null;
    let totalFramesSeen = 0;
    let timeoutHandle = null;
    function wake() { wakeAll(waiters); }
    function failAll(fn) { for (const w of waiters.splice(0)) w(fn); }
    let closeResolve; const closePromise = new Promise((r) => { closeResolve = r; });
    function finalizeEnd() { if (ended) return; ended = true; wake(); closeResolve(); }
    if (timeoutMs > 0) timeoutHandle = setTimeout(() => { try { ff.kill(); } catch {} finalizeEnd(); }, timeoutMs);
    try {
      ff.stdout.on('data', (chunk) => {
        let buf = leftover.length ? Buffer.concat([leftover, chunk]) : chunk;
        let off = 0;
        while (buf.length - off >= frameSize) {
          rawFrames.push(Buffer.from(buf.subarray(off, off + frameSize)));
          off += frameSize;
          totalFramesSeen += 1;
        }
        leftover = off < buf.length ? Buffer.from(buf.subarray(off)) : Buffer.alloc(0);
        if (rawFrames.length >= maxQueuedFrames) { try { ff.stdout.pause(); } catch {} }
        wake();
      });
      ff.stderr.on('data', (chunk) => {
        const text = chunk.toString('utf8');
        stderrTail = (stderrTail + text).slice(-stderrTailChars);
        stderrPending += text;
        const lines = stderrPending.split(/\r?\n/);
        stderrPending = lines.pop() || '';
        for (const line of lines) {
          if (!line.includes('Parsed_showinfo') || !line.includes('pts_time:')) continue;
          const m = /pts_time:\s*(-?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)/.exec(line);
          if (m) { const pts = Number(m[1]); if (Number.isFinite(pts)) timestamps.push(pts); }
        }
        wake();
      });
      ff.on('error', (err) => { spawnError = err; finalizeEnd(); });
      ff.on('close', (code, signal) => { exitInfo = { code, signal }; finalizeEnd(); });

      while (true) {
        while (timestamps.length && rawFrames.length) {
          const pts = timestamps.shift();
          const pixels = rawFrames.shift();
          try { ff.stdout.resume(); } catch {}
          yield { timeSec: Math.max(0, start + pts), ptsSec: pts, pixels, width: w, height: h };
        }
        if (ended) break;
        await new Promise((resolve) => waiters.push(resolve));
      }
      if (spawnError) { const e = new Error('无法启动 ffmpeg：' + errText(spawnError)); e.code = spawnError.code || 'ffmpeg_spawn_failed'; throw e; }
      const code = exitInfo?.code;
      const sig = exitInfo?.signal;
      if (exitInfo && code !== 0) {
        const e = new Error(`ffmpeg 解码失败（exit ${code}${sig ? ', signal ' + sig : ''}）：${stderrTail.replace(/\s+/g, ' ').trim().slice(-320)}`);
        e.code = 'ffmpeg_failed'; e.exitCode = code; e.signal = sig || null; throw e;
      }
      if (!exitInfo) { const e = new Error('ffmpeg 进程未正常结束'); e.code = 'ffmpeg_no_exit'; throw e; }
      if (timestamps.length !== rawFrames.length || leftover.length > 0 || rawFrames.length > 0) {
        const e = new Error(`ffmpeg 帧与时间戳不匹配（frames=${totalFramesSeen}, pendingFrames=${rawFrames.length}, pendingPts=${timestamps.length}, leftoverBytes=${leftover.length}）`);
        e.code = 'ffmpeg_stream_mismatch'; throw e;
      }
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle);
      if (!ended) {
        try { ff.kill(); } catch {}
        await Promise.race([closePromise, new Promise((r) => setTimeout(r, 1500))]);
      }
      try { ff.stdout?.removeAllListeners(); ff.stderr?.removeAllListeners(); } catch {}
    }
  }

  async function extractKeyframe({ file, timeSec = 0, outPath, maxWidth = 640, quality = 4 } = {}) {
    if (!file || !outPath) throw new Error('extractKeyframe 需要 file 和 outPath');
    const t = Math.max(0, Number(timeSec) || 0);
    const args = ['-hide_banner', '-nostdin', '-loglevel', 'error', '-y', '-ss', numArg(t), '-i', file, '-frames:v', '1', '-an', '-vf', `scale='min(${Math.max(64, Number(maxWidth) || 640)},iw)':-2`, '-q:v', String(quality), outPath];
    let res;
    try { res = await runProcess(execFileFn, ffmpegBin, args, { timeoutMs: 30000 }); }
    catch (err) { const e = new Error('ffmpeg 取关键帧失败：' + errText(err)); e.code = 'ffmpeg_keyframe_failed'; throw e; }
    let st; try { st = (await import('node:fs')).statSync(outPath); } catch { st = null; }
    if (!st || !st.isFile() || st.size <= 0) { const e = new Error('ffmpeg 未产生有效关键帧：' + String(res?.stderr || '').slice(-300)); e.code = 'ffmpeg_keyframe_empty'; throw e; }
    return { ok: true, file: outPath, timeSec: t, bytes: st.size };
  }

  async function detectSilence({ file, startSec = 0, endSec, noiseDb = -35, minSilenceSec = 0.5 } = {}) {
    if (!file) throw new Error('detectSilence 需要 file');
    const start = Math.max(0, Number(startSec) || 0);
    const end = Number.isFinite(Number(endSec)) ? Math.max(start, Number(endSec)) : null;
    const args = ['-hide_banner', '-nostdin', '-loglevel', 'info'];
    if (start > 0) args.push('-ss', numArg(start));
    if (end !== null && end > start) args.push('-t', numArg(end - start));
    args.push('-i', file, '-vn', '-sn', '-dn', '-af', `silencedetect=noise=${Number(noiseDb) || -35}dB:d=${Number(minSilenceSec) || 0.5}`, '-f', 'null', '-');
    let stdout = '', stderr = '';
    try { ({ stdout, stderr } = await runProcess(execFileFn, ffmpegBin, args, { timeoutMs: 120000, maxBuffer: 4 * 1024 * 1024 })); }
    catch (err) {
      const msg = String(err?.stderr || err?.message || err);
      if (/does not contain any stream|matches no streams|Output file .* does not contain any stream|Invalid data found when processing input/i.test(msg)) return { ok: false, code: 'no_audio', error: '视频没有可读取的音轨：' + msg.slice(-240) };
      return { ok: false, code: 'silence_detect_failed', error: '静音检测失败：' + errText(err) };
    }
    const silent = [];
    let open = null;
    for (const line of stderr.split(/\r?\n/)) {
      if (!line.includes('silence_')) continue;
      const ms = /silence_start:\s*(-?(?:\d+(?:\.\d*)?|\.\d+))/.exec(line);
      if (ms && open === null) { open = Math.max(start, start + Number(ms[1])); continue; }
      const me = /silence_end:\s*(-?(?:\d+(?:\.\d*)?|\.\d+))/.exec(line);
      if (me && open !== null) { const e = Math.min(end ?? Infinity, Math.max(open, start + Number(me[1]))); if (e > open) silent.push({ startSec: open, endSec: e }); open = null; }
    }
    if (open !== null && end !== null && end > open) silent.push({ startSec: open, endSec: end });
    return { ok: true, silent, noiseDb, minSilenceSec, startSec: start, ...(end !== null ? { endSec: end } : {}) };
  }

  return { name: 'ffmpeg', version: FFMPEG_ENGINE_VERSION, ffmpegBin, scanRange, extractKeyframe, detectSilence };
}

export function scanEngineInfo(engine) { return String(engine?.version || engine?.name || 'injected'); }
