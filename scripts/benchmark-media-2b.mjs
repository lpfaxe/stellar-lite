import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { transcribeAudioChunks } from '../core/media/chunked-transcribe.js';
import { MediaCache } from '../core/media/media-cache.js';
import { runLocalOcrFrames } from '../core/media/ocr-local.js';
import { mergeMediaEvidence, normalizeEvidenceText } from '../core/media/evidence-merge.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const round = (n, digits = 3) => Number(Number(n).toFixed(digits));

export const BENCHMARK_SCENARIOS = [
  { id: 'flash_INSTANT', description: '瞬短口播：旧粗粒度 VAD 丢弃 <0.75s 片段', durationSec: 16, truth: [
    { id: 'flash-1', type: 'asr', startSec: 4.0, endSec: 4.25, text: '闪现的短句' },
    { id: 'flash-2', type: 'asr', startSec: 10.0, endSec: 12.0, text: '正常速度的一句话' },
  ] },
  { id: 'visual_BOARD', description: '画面独有文字：旧 ASR-only 不识别屏幕字', durationSec: 12, truth: [
    { id: 'visual-1', type: 'asr', startSec: 1.0, endSec: 3.0, text: '开场白' },
    { id: 'visual-2', type: 'ocr', startSec: 4.0, endSec: 5.0, text: '画面字幕限时五折' },
  ] },
  { id: 'lecture_LONG', description: '长课 48s：旧 30s 单次截止漏掉后段', durationSec: 48, truth: [
    { id: 'lecture-1', type: 'asr', startSec: 2.0, endSec: 6.0, text: '课程导入' },
    { id: 'lecture-2', type: 'asr', startSec: 35.0, endSec: 40.0, text: '第三十分钟后的重点' },
  ] },
  { id: 'dialogue_OVERLAP', description: '重叠对话：旧单说话人基线丢掉重叠句', durationSec: 18, oldOverlapDrop: true, truth: [
    { id: 'dialogue-1', type: 'asr', startSec: 1.0, endSec: 2.0, text: '甲说你好' },
    { id: 'dialogue-2', type: 'asr', startSec: 1.8, endSec: 3.0, text: '乙说最近怎么样' },
    { id: 'dialogue-3', type: 'asr', startSec: 12.0, endSec: 14.0, text: '旁白说明' },
  ] },
  { id: 'quick_RAPID', description: '快速短句：旧 VAD 合并/漏掉碎片', durationSec: 10, truth: [
    { id: 'quick-1', type: 'asr', startSec: 5.0, endSec: 5.2, text: '快来' },
    { id: 'quick-2', type: 'asr', startSec: 5.25, endSec: 5.45, text: '真的' },
    { id: 'quick-3', type: 'asr', startSec: 5.5, endSec: 5.8, text: '只有一下' },
  ] },
  { id: 'silent_GAP', description: '长静音后的口播：旧 30s 截止漏掉', durationSec: 40, truth: [
    { id: 'silent-1', type: 'asr', startSec: 2.0, endSec: 4.0, text: '安静的开头' },
    { id: 'silent-2', type: 'asr', startSec: 33.0, endSec: 35.0, text: '沉默之后的一句' },
  ] },
  { id: 'boundary_CUT', description: '跨旧 10s 采样边界的句子：旧无重叠切分丢句', durationSec: 16, truth: [
    { id: 'boundary-1', type: 'asr', startSec: 2.0, endSec: 4.0, text: '开头' },
    { id: 'boundary-2', type: 'asr', startSec: 9.6, endSec: 10.8, text: '跨过旧采样边界' },
  ] },
  { id: 'vfr_TIMECODE', description: '可变帧率：旧估算时码漂移大，且忽略画面字', durationSec: 16, truth: [
    { id: 'vfr-1', type: 'asr', startSec: 5.0, endSec: 6.0, text: '可变帧率下的话' },
    { id: 'vfr-2', type: 'ocr', startSec: 11.0, endSec: 12.0, text: '画面提示' },
  ] },
  { id: 'easter_EGG', description: '彩蛋字幕与提示音：旧不识别 OCR 且漏短音', durationSec: 12, truth: [
    { id: 'easter-1', type: 'asr', startSec: 1.0, endSec: 1.2, text: '叮' },
    { id: 'easter-2', type: 'ocr', startSec: 7.2, endSec: 8.0, text: '彩蛋字幕' },
  ] },
  { id: 'storyboard_CAPTIONS', description: '分镜画面文字两处：旧关键帧稀疏且无 OCR 证据', durationSec: 20, truth: [
    { id: 'storyboard-1', type: 'asr', startSec: 4.0, endSec: 6.0, text: '这里讲分镜' },
    { id: 'storyboard-2', type: 'ocr', startSec: 2.0, endSec: 2.6, text: '分镜上的字' },
    { id: 'storyboard-3', type: 'ocr', startSec: 14.0, endSec: 14.5, text: '第二处画面字' },
  ] },
  { id: 'interrupt_RESUME', description: '分块中断后续跑：新命中缓存，旧重算全部', durationSec: 40, interrupt: true, truth: [
    { id: 'interrupt-1', type: 'asr', startSec: 2.0, endSec: 4.0, text: '被打断前的话' },
    { id: 'interrupt-2', type: 'ocr', startSec: 12.0, endSec: 13.0, text: '中断后的画面字' },
    { id: 'interrupt-3', type: 'asr', startSec: 31.0, endSec: 34.0, text: '恢复后续上的话' },
  ] },
];

const BILLING = { paidApiCalls: 0, paidCostCny: 0, costKnown: false, totalCostCny: null, localComputeCost: 'unknown', note: '合成基准只调用注入的本地模拟器，无付费 API；本地 CPU/电力成本未知，不记为 0 元。' };

// Model of the legacy single-pass, ASR-only path. It is a synthetic baseline,
// not a measurement of any particular remote vendor.
function runLegacyModel(scenario) {
  const truth = scenario.truth;
  const captured = [];
  for (const ev of truth) {
    if (ev.type !== 'asr') continue;
    if (ev.startSec >= 30 || ev.endSec > 30) continue;
    const dur = ev.endSec - ev.startSec;
    if (dur < 0.75) continue;
    if (Math.floor(ev.startSec / 10) !== Math.floor((ev.endSec - 1e-6) / 10)) continue;
    if (scenario.oldOverlapDrop) {
      const overlapsOther = truth.some((o) => o !== ev && o.type === 'asr' && Math.min(ev.endSec, o.endSec) - Math.max(ev.startSec, o.startSec) > 0.1);
      if (overlapsOther) continue;
    }
    const drift = 0.85;
    captured.push({ id: ev.id, type: 'asr', text: ev.text, startSec: round(ev.startSec + drift), endSec: round(ev.endSec + drift) });
  }
  const capturedIds = new Set(captured.map((e) => e.id));
  const missed = truth.filter((e) => !capturedIds.has(e.id)).map((e) => ({ scenarioId: scenario.id, ...e }));
  return { captured, missed, localAsrCalls: 1, localOcrCalls: 0 };
}

function summarizeSide({ capturedCount, truthCount, missed, firstAnswerLatencyMs, totalMs, peakMemoryBytes, rssDeltaBytes, timecode, cacheDeltaBytes, modelCalls, repeat, billing }) {
  return {
    recall: truthCount ? round(capturedCount / truthCount, 6) : 0, capturedCount, truthCount, missed,
    firstAnswerLatencyMs: round(firstAnswerLatencyMs), totalMs: round(totalMs),
    peakMemoryBytes, rssDeltaBytes, timecode,
    cacheDeltaBytes, modelCalls, repeat, billing,
  };
}

function combineTimecode(items) {
  let samples = 0; let sumAbs = 0; let sumSigned = 0; let maxAbs = 0;
  for (const t of items) {
    const n = Number(t?.samples) || 0;
    if (!n) continue;
    samples += n; sumAbs += (Number(t.meanAbsMs) || 0) * n; sumSigned += (Number(t.meanSignedMs) || 0) * n; maxAbs = Math.max(maxAbs, Number(t.maxAbsMs) || 0);
  }
  return { samples, meanAbsMs: samples ? round(sumAbs / samples) : 0, meanSignedMs: samples ? round(sumSigned / samples) : 0, maxAbsMs: round(maxAbs) };
}

export async function runMedia2bSyntheticBenchmark(options = {}) {
  const startedAt = new Date().toISOString();
  const ownsWorkDir = !options.workDir;
  const workDir = path.resolve(options.workDir || fs.mkdtempSync(path.join(os.tmpdir(), 'stellar-media-2b-bench-')));
  fs.mkdirSync(workDir, { recursive: true });
  const syntheticSource = path.join(workDir, 'synthetic-source.wav');
  if (!fs.existsSync(syntheticSource)) fs.writeFileSync(syntheticSource, Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(128)]));
  const cache = new MediaCache({ cacheDir: path.join(workDir, 'cache'), roleId: 'bench', getFreeBytes: () => 20 * 1024 * 1024 * 1024, softLimitBytes: 256 * 1024 * 1024 });
  const scenarios = [];
  for (const scenario of BENCHMARK_SCENARIOS) scenarios.push(await runScenario(scenario, cache, syntheticSource));
  const aggregate = { old: aggregateSide(scenarios, 'old'), new: aggregateSide(scenarios, 'new') };
  const report = {
    schema: 'stellar-lite-media-2b-benchmark-v1', synthetic: true, generatedAt: new Date().toISOString(), startedAt,
    environment: { node: process.version, platform: process.platform, arch: process.arch, note: '合成事件与注入的本地模拟器；不是真实模型质量基准。' },
    methodology: {
      old: '旧路径模型：单次整段、仅口播 ASR、30s 截止、<0.75s 丢弃、10s 非重叠边界丢句、可选重叠对话丢弃、约 850ms 时码漂移、无缓存。',
      new: '新路径：20–30s 分块 + 1s 重叠去重、MediaCache 分块缓存、OCR 帧证据与字幕分源合并、冲突保留。',
      cost: '无付费 API 调用；本地计算成本未知，totalCostCny=null，不把本地成本记为 0。',
      timing: '实际 wall clock（含每次分块/OCR 的少量模拟计算延迟）；内存为 process.memoryUsage 采样。',
    },
    budget: { paidApiCny: 0, paidApiCalls: 0, note: '未调用任何付费接口；本地成本未知。' },
    aggregate, scenarios,
  };
  if (options.writeReport !== false) {
    const outDir = options.reportDir || path.join(workDir, 'reports');
    fs.mkdirSync(outDir, { recursive: true });
    report.reportPath = path.join(outDir, 'benchmark-media-2b.json');
    fs.writeFileSync(report.reportPath, JSON.stringify(report, null, 2) + '\n');
  }
  if (ownsWorkDir && options.keepWorkDir !== true && options.writeReport === true) { /* keep generated report for caller */ }
  report.workDir = workDir;
  return report;
}

async function runScenario(scenario, cache, syntheticSource) {
  const truth = scenario.truth;
  const durationSec = scenario.durationSec;
  // ---------- legacy synthetic baseline ----------
  const oldMem0 = process.memoryUsage(); let oldPeak = oldMem0.rss;
  const oldT0 = performance.now();
  await sleep(scenario.oldLatencyMs ?? 4);
  const legacy = runLegacyModel(scenario);
  oldPeak = Math.max(oldPeak, process.memoryUsage().rss);
  const oldTotal = performance.now() - oldT0;
  const oldTruthById = new Map(truth.map((e) => [e.id, e]));
  let oldAbsSum = 0; let oldSignedSum = 0; let oldMaxAbs = 0;
  for (const c of legacy.captured) {
    const tr = oldTruthById.get(c.id); const diff = (c.startSec - tr.startSec) * 1000;
    oldAbsSum += Math.abs(diff); oldSignedSum += diff; oldMaxAbs = Math.max(oldMaxAbs, Math.abs(diff));
  }
  const oldTimecode = { samples: legacy.captured.length, meanAbsMs: legacy.captured.length ? round(oldAbsSum / legacy.captured.length) : 0, meanSignedMs: legacy.captured.length ? round(oldSignedSum / legacy.captured.length) : 0, maxAbsMs: round(oldMaxAbs) };
  const oldModelCalls = { localAsrCalls: legacy.localAsrCalls, localOcrCalls: 0, remoteModelCalls: 0, paidVisionCalls: 0, total: legacy.localAsrCalls };
  const oldRepeat = { duplicateLocalAsrCalls: legacy.localAsrCalls, cacheHits: 0, paidApiCalls: 0 };
  const oldSide = summarizeSide({ capturedCount: legacy.captured.length, truthCount: truth.length, missed: legacy.missed, firstAnswerLatencyMs: oldTotal, totalMs: oldTotal, peakMemoryBytes: oldPeak, rssDeltaBytes: oldPeak - oldMem0.rss, timecode: oldTimecode, cacheDeltaBytes: 0, modelCalls: oldModelCalls, repeat: oldRepeat, billing: { ...BILLING } });

  // ---------- new local chunked pipeline ----------
  const newMem0 = process.memoryUsage(); let newPeak = newMem0.rss;
  const cacheBefore = await cache.stats();
  const cacheIdentity = { contentVersion: 'bench-v1:' + scenario.id, cid: 'synthetic-' + scenario.id, scope: 'private', roleId: 'bench' };
  let asrHookCalls = 0; let ocrHookCalls = 0; let failedOnce = false; let firstAnswerAt = null;
  const asrTruth = truth.filter((e) => e.type === 'asr');
  const runAsr = async (chunkPath, language, ctx) => {
    asrHookCalls += 1;
    await sleep(1);
    if (firstAnswerAt === null) firstAnswerAt = performance.now();
    if (scenario.interrupt && !failedOnce && ctx.chunk.index === 1) { failedOnce = true; return { ok: false, error: 'synthetic interrupt at chunk 1' }; }
    const c = ctx.chunk; const segments = [];
    for (const ev of asrTruth) {
      const s = Math.max(ev.startSec, c.startSec); const e = Math.min(ev.endSec, c.endSec);
      if (e > s + 1e-6) segments.push({ startSec: round(s - c.startSec, 3), endSec: round(e - c.startSec, 3), text: ev.text });
    }
    return { ok: true, text: segments.map((s) => s.text).join(' '), segments };
  };
  const runPipeline = () => transcribeAudioChunks({
    filePath: syntheticSource, durationSec, language: 'zh', cache, cacheIdentity,
    cfg: { audio: { chunked: { chunkSec: 24, overlapSec: 1, timeoutMs: 10000 } } },
    extractChunk: async ({ outPath }) => outPath, runCommand: runAsr,
  });
  const newT0 = performance.now();
  let firstResult = await runPipeline();
  let resumed = false; let resumeAsrCalls = 0;
  if (scenario.interrupt) {
    if (!firstResult.partial) throw new Error('synthetic interrupt scenario did not produce a partial first pass');
    const beforeResumeCalls = asrHookCalls;
    const second = await runPipeline();
    resumeAsrCalls = asrHookCalls - beforeResumeCalls;
    firstResult = second;
    resumed = second.ok === true && second.stats.cacheHits > 0;
  }
  if (!firstResult.ok) throw new Error('synthetic new pipeline failed for ' + scenario.id + ': ' + JSON.stringify(firstResult.chunks?.map((c) => c.error || c.status)));
  newPeak = Math.max(newPeak, process.memoryUsage().rss);
  // OCR hook (local only) + provenance-preserving merge.
  const ocrTruth = truth.filter((e) => e.type === 'ocr');
  const frames = ocrTruth.map((ev, i) => ({ frameId: scenario.id + '-f' + i, timeSec: round((ev.startSec + ev.endSec) / 2, 3), startSec: ev.startSec, endSec: ev.endSec, imageSha256: 'bench:' + scenario.id + ':' + i, text: ev.text }));
  let ocrRes = { ok: true, evidence: [], stats: { backendCalls: 0 } };
  if (frames.length) {
    ocrRes = await runLocalOcrFrames(frames, { runFrame: async (frame) => { ocrHookCalls += 1; await sleep(1); return { ok: true, text: frame.text, confidence: 0.9 }; }, cfg: { media: { ocr: { localHook: 'synthetic' } } } });
  }
  const merged = mergeMediaEvidence({ subtitles: [], asr: firstResult.segments, ocr: ocrRes.evidence });
  const newEvidence = [...merged.dialogue, ...merged.screenText];
  newPeak = Math.max(newPeak, process.memoryUsage().rss);
  const newTotal = performance.now() - newT0;
  const cacheAfter = await cache.stats();
  const cacheDeltaBytes = cacheAfter.bytes - cacheBefore.bytes;
  let newAbsSum = 0; let newSignedSum = 0; let newMaxAbs = 0; let newSamples = 0;
  const newMissed = [];
  for (const tr of truth) {
    const want = normalizeEvidenceText(tr.text);
    const match = newEvidence.find((e) => normalizeEvidenceText(e.text) === want);
    if (!match) { newMissed.push({ scenarioId: scenario.id, ...tr }); continue; }
    const diff = (match.startSec - tr.startSec) * 1000;
    newSamples += 1; newAbsSum += Math.abs(diff); newSignedSum += diff; newMaxAbs = Math.max(newMaxAbs, Math.abs(diff));
  }
  const newTimecode = { samples: newSamples, meanAbsMs: newSamples ? round(newAbsSum / newSamples) : 0, meanSignedMs: newSamples ? round(newSignedSum / newSamples) : 0, maxAbsMs: round(newMaxAbs) };
  const firstLatency = firstAnswerAt === null ? newTotal : firstAnswerAt - newT0;
  // Repeat complete query: should be served from chunk cache.
  const callsBeforeRepeat = asrHookCalls;
  const repeatRes = await runPipeline();
  if (!repeatRes.ok) throw new Error('synthetic repeat failed for ' + scenario.id);
  const duplicateAsrCalls = asrHookCalls - callsBeforeRepeat;
  const newModelCalls = { localAsrCalls: callsBeforeRepeat, localOcrCalls: ocrHookCalls, remoteModelCalls: 0, paidVisionCalls: 0, total: callsBeforeRepeat + ocrHookCalls, byCache: 'local backend hook calls excluding cache-only repeat' };
  const newRepeat = { duplicateLocalAsrCalls: duplicateAsrCalls, cacheHits: repeatRes.stats.cacheHits, paidApiCalls: 0, repeatOk: repeatRes.ok };
  const newSide = summarizeSide({ capturedCount: truth.length - newMissed.length, truthCount: truth.length, missed: newMissed, firstAnswerLatencyMs: firstLatency, totalMs: newTotal, peakMemoryBytes: newPeak, rssDeltaBytes: newPeak - newMem0.rss, timecode: newTimecode, cacheDeltaBytes, modelCalls: newModelCalls, repeat: newRepeat, billing: { ...BILLING } });
  newSide.resumed = resumed;
  newSide.asrCalls = { firstPass: firstResult.stats.asrCalls, resumeOnly: resumeAsrCalls };
  newSide.chunkStats = firstResult.stats;
  newSide.coverage = firstResult.coverage;
  newSide.ocrStats = ocrRes.stats;
  newSide.conflicts = merged.conflicts.length;
  return { id: scenario.id, description: scenario.description, durationSec, truthCount: truth.length, old: oldSide, new: newSide };
}

function aggregateSide(scenarios, side) {
  const truthCount = scenarios.reduce((s, x) => s + x.truthCount, 0);
  const capturedCount = scenarios.reduce((s, x) => s + x[side].capturedCount, 0);
  const missed = scenarios.flatMap((x) => x[side].missed);
  const timecode = combineTimecode(scenarios.map((x) => x[side].timecode));
  const modelCalls = {};
  for (const key of ['localAsrCalls', 'localOcrCalls', 'remoteModelCalls', 'paidVisionCalls', 'total']) modelCalls[key] = scenarios.reduce((s, x) => s + (Number(x[side].modelCalls?.[key]) || 0), 0);
  const repeat = { duplicateLocalAsrCalls: scenarios.reduce((s, x) => s + (Number(x[side].repeat?.duplicateLocalAsrCalls) || 0), 0), cacheHits: scenarios.reduce((s, x) => s + (Number(x[side].repeat?.cacheHits) || 0), 0), paidApiCalls: scenarios.reduce((s, x) => s + (Number(x[side].repeat?.paidApiCalls) || 0), 0) };
  return summarizeSide({
    capturedCount, truthCount, missed,
    firstAnswerLatencyMs: scenarios.reduce((s, x) => s + x[side].firstAnswerLatencyMs, 0),
    totalMs: scenarios.reduce((s, x) => s + x[side].totalMs, 0),
    peakMemoryBytes: Math.max(...scenarios.map((x) => x[side].peakMemoryBytes)),
    rssDeltaBytes: Math.max(...scenarios.map((x) => x[side].rssDeltaBytes)),
    timecode,
    cacheDeltaBytes: scenarios.reduce((s, x) => s + x[side].cacheDeltaBytes, 0),
    modelCalls, repeat, billing: { ...BILLING },
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const reportDir = args.find((a) => a.startsWith('--report-dir='))?.split('=').slice(1).join('=');
  const bench = await runMedia2bSyntheticBenchmark({ writeReport: true, reportDir: reportDir || path.resolve('reports') });
  console.log(JSON.stringify({ reportPath: bench.reportPath, scenarios: bench.scenarios.length, aggregate: {
    old: { recall: bench.aggregate.old.recall, missed: bench.aggregate.old.missed.length, firstAnswerLatencyMs: bench.aggregate.old.firstAnswerLatencyMs, totalMs: bench.aggregate.old.totalMs, timecode: bench.aggregate.old.timecode, repeat: bench.aggregate.old.repeat },
    new: { recall: bench.aggregate.new.recall, missed: bench.aggregate.new.missed.length, firstAnswerLatencyMs: bench.aggregate.new.firstAnswerLatencyMs, totalMs: bench.aggregate.new.totalMs, timecode: bench.aggregate.new.timecode, cacheDeltaBytes: bench.aggregate.new.cacheDeltaBytes, repeat: bench.aggregate.new.repeat, modelCalls: bench.aggregate.new.modelCalls },
  }, budget: bench.budget }, null, 2));
}
