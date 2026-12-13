#!/usr/bin/env node
/**
 * 在「快照工作目录」上跑一次记忆维护（切分 + 情景维护 + 做梦/复核/侧写）。
 *
 * 设计约束：
 *   1. 只碰记忆库与 state/contacts.json，不启动 QQ、B站、小镇、控制台；
 *   2. 服务器与本地共用同一份代码；本地也能直接跑（--work 指向本地数据目录）用于演练；
 *   3. 失败必须带 code/hint 返回，不准静默：模型没有 key、JSON 坏掉、写盘失败都要看得见。
 *
 * 用法：
 *   node scripts/maint/run-once.mjs --work <目录> [--out <结果库>] [--jobs dream,review,profile] [--json]
 */
import fs from 'node:fs';
import path from 'node:path';
import { characterPaths, createPaths } from '../../core/paths.js';
import { readConfig } from '../../core/config.js';
import { createLogger } from '../../core/logger.js';
import { LlmClient } from '../../core/brain/llm-client.js';
import { MemoryService } from '../../core/memory/service.js';
import { codedError, snapshotDb } from './lib.mjs';

const DEFAULT_JOBS = ['dream', 'review', 'profile'];

function parseArgs(argv = []) {
  const out = { work: '', out: '', jobs: DEFAULT_JOBS, force: false, json: false, windowHour: 0, windowMinute: 0, now: 0, character: '' };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--work') out.work = String(argv[++i] || '');
    else if (a === '--out') out.out = String(argv[++i] || '');
    else if (a === '--jobs') out.jobs = String(argv[++i] || '').split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--force') out.force = true;
  else if (a === '--character') out.character = String(argv[++i] || '').trim();
    else if (a === '--json') out.json = true;
    else if (a === '--window-hour') out.windowHour = Number(argv[++i]) || 0;
    else if (a === '--window-minute') out.windowMinute = Number(argv[++i]) || 0;
    else if (a === '--now') out.now = Number(argv[++i]) || 0;
  }
  return out;
}

/**
 * @returns {Promise<{ok:boolean, code?:string, error?:string, hint?:string, dbFile?:string, outDbFile?:string, jobs?:string[], result?:object, usage?:{in:number,out:number,calls:number}}>}
 */
export async function runMaintenanceOnce({
  workDir,
  outDbFile = '',
  jobs = DEFAULT_JOBS,
  force = false,
  json = false,
  windowHour = 0,
  windowMinute = 0,
  now = 0,
  character = '',
  log = () => {},
} = {}) {
  const startedAt = Date.now();
  const at = Number(now) > 0 ? Number(now) : startedAt;
  const work = path.resolve(String(workDir || ''));
  const wantDream = jobs.includes('dream');
  const wantReview = jobs.includes('review');
  const wantProfile = jobs.includes('profile');
  const paths = createPaths(work);
  // readConfig 在缺文件时会写一份默认配置，所以「有没有配置」必须在读之前判断
  const hadConfig = fs.existsSync(paths.configFile);
  const cfg = readConfig(paths);
  if (character) cfg.characterId = character;
  const logger = createLogger(paths.logsDir);
  const usage = { in: 0, out: 0, calls: 0 };

  // 角色推断：没有 config.json 时不能静默落到默认角色（会维护一个刚新建的空库，等于没维护）
  const listCharsWithDb = () => {
    const root = paths.charactersDir;
    if (!fs.existsSync(root)) return [];
    return fs.readdirSync(root, { withFileTypes: true })
      .filter((d) => d.isDirectory() && fs.existsSync(path.join(root, d.name, 'memory', 'memory.db')))
      .map((d) => d.name);
  };
  if (!hadConfig) {
    const candidates = listCharsWithDb();
    if (candidates.length === 1) {
      cfg.characterId = candidates[0];
    } else if (candidates.length === 0) {
      return {
        ok: false,
        code: 'maint.character-unknown',
        error: '工作目录里没有 config.json，也没有任何记忆库：' + work,
        hint: '把本地 data/config.json 与 characters/<id>/memory/memory.db 一起传上来再跑',
        dbFile: '',
        outDbFile: '',
        jobs: [],
        usage,
      };
    } else {
      return {
        ok: false,
        code: 'maint.character-ambiguous',
        error: '工作目录里有多份记忆库（' + candidates.join(' / ') + '），但缺少 config.json 无法确定用哪个',
        hint: '把本地 data/config.json 一起传上来（里面写着 characterId），或先用 --character 指定',
        dbFile: '',
        outDbFile: '',
        jobs: [],
        usage,
      };
    }
  }

  const expectedDbFile = characterPaths(paths, cfg.characterId || 'deepseek').memoryDbFile;
  if (!fs.existsSync(expectedDbFile)) {
    const candidates = listCharsWithDb();
    return {
      ok: false,
      code: 'maint.db-missing',
      error: '角色 ' + String(cfg.characterId || '') + ' 的记忆库不存在：' + expectedDbFile,
      hint: candidates.length
        ? '工作目录里有这些角色的库：' + candidates.join(' / ') + '；把 config.json 的 characterId 改成其中之一'
        : '把 characters/<id>/memory/memory.db 传上来再跑',
      dbFile: expectedDbFile,
      outDbFile: '',
      jobs: [],
      usage,
    };
  }

  const llm = new LlmClient(cfg, logger);

  if ((wantDream || wantReview || wantProfile) && !llm.getModelConfig().apiKey) {
    return {
      ok: false,
      code: 'model.missing_api_key',
      error: '服务器上没有可用的模型 API Key，做梦/复核/侧写无法进行',
      hint: '在服务器的 ' + path.join(work, 'config.json') + ' 写入 model.apiKey，或设置环境变量 DEEPSEEK_API_KEY 后重跑',
      dbFile: '',
      outDbFile: '',
      jobs: [],
      usage,
    };
  }

  const askDream = async (promptOrOpts) => {
    const isObj = promptOrOpts && typeof promptOrOpts === 'object';
    const systemText = isObj && promptOrOpts.system
      ? String(promptOrOpts.system)
      : '你是记忆整理引擎，只按要求的 JSON 或摘要格式精简提炼过去对话，不输出多余解释。';
    const userText = isObj ? String(promptOrOpts.user || '') : String(promptOrOpts || '');
    const maxTokens = isObj && Number(promptOrOpts.maxTokens) > 0
      ? Number(promptOrOpts.maxTokens)
      : Math.max(1024, Number(cfg.model?.maxTokens) || 2048);
    const reasoningEffort = isObj && promptOrOpts.reasoningEffort !== undefined ? promptOrOpts.reasoningEffort : undefined;
    const resp = await llm.chat({
      messages: [
        { role: 'system', content: systemText },
        { role: 'user', content: userText },
      ],
      temperature: 0.3,
      maxTokens,
      reasoningEffort,
    });
    usage.calls += 1;
    usage.in += Number(resp.usage?.prompt_tokens || resp.usage?.input_tokens || 0);
    usage.out += Number(resp.usage?.completion_tokens || resp.usage?.output_tokens || 0);
    return String(resp.message?.content || '');
  };

  const svc = new MemoryService(paths, cfg, logger);
  let dbFile = svc.dbFile;
  let result = null;
  try {
    result = await svc.runMaintenance({
      ask: (wantDream || wantReview || wantProfile) ? askDream : null,
      log,
      runDreamJob: wantDream,
      runReviewJob: wantReview,
      runProfileJob: wantProfile,
      force: Boolean(force),
      now: at,
      contactsFile: path.join(paths.stateDir, 'contacts.json'),
      window: {
        hour: Number.isFinite(Number(windowHour)) ? Number(windowHour) : 0,
        minute: Number.isFinite(Number(windowMinute)) ? Number(windowMinute) : 0,
        days: Number(cfg.memory?.window?.days) || 3,
      },
    });
  } catch (error) {
    return {
      ok: false,
      code: error?.code || 'maint.run-failed',
      error: String(error?.message ?? error),
      hint: '看服务器上的 data/logs/maint.log 或本次 stdout；本地记忆库未被改动',
      dbFile,
      outDbFile: '',
      jobs: [],
      usage,
    };
  } finally {
    try { svc.close(); } catch {}
  }
  dbFile = svc.dbFile;

  let snapshot = null;
  if (outDbFile) {
    try {
      snapshot = snapshotDb({ srcDbFile: dbFile, outFile: path.resolve(String(outDbFile)) });
    } catch (error) {
      return {
        ok: false,
        code: error?.code || 'maint.snapshot-failed',
        error: String(error?.message ?? error),
        hint: error?.hint || '检查结果目录权限与磁盘空间',
        dbFile,
        outDbFile: '',
        jobs: [],
        usage,
      };
    }
  }

  const dream = result?.dream || null;
  const sceneError = dream?.scene && dream.scene.ok === false ? String(dream.scene.error || dream.scene.skipped || '') : '';
  const review = result?.review || null;
  const profile = result?.profile || null;
  const failedJob = [dream, review, profile].find((j) => j && j.ok === false && !j.skipped);
  return {
    ok: !failedJob,
    code: failedJob ? 'maint.job-failed' : '',
    error: failedJob ? String(failedJob.error || failedJob.skipped || 'unknown') : '',
    hint: failedJob ? '作业已写成 failed 状态，下一轮会重试；如持续失败先看模型通道与 JSON 输出' : '',
    dbFile,
    outDbFile: snapshot?.outFile || '',
    outBytes: snapshot?.bytes ?? 0,
    outHash: snapshot?.sha256 || '',
    jobs: [wantDream && 'dream', wantReview && 'review', wantProfile && 'profile'].filter(Boolean),
    // 已知遗留：情景阶段失败不会阻止 dream 记 done（见 docs/PITFALLS），这里必须显式报出来
    warnings: sceneError ? ['scene-failed:' + sceneError] : [],
    result: {
      split: result?.split || null,
      sceneMaint: result?.sceneMaint || null,
      dream: dream ? { ok: dream.ok, skipped: dream.skipped || '', topics: dream.topics || 0, scenes: dream.scene?.scenes || 0, sceneError } : null,
      review: review ? { ok: review.ok, skipped: review.skipped || '' } : null,
      profile: profile ? { ok: profile.ok, skipped: profile.skipped || '' } : null,
      backlog: result?.backlog ?? 0,
    },
    usage,
    durationMs: Date.now() - startedAt,
  };
}

const isMain = Boolean(process.argv[1] && path.resolve(process.argv[1]).toLowerCase().endsWith(path.join('scripts', 'maint', 'run-once.mjs').toLowerCase()));
if (isMain) {
  const args = parseArgs(process.argv.slice(2));
  const log = args.json ? () => {} : (line) => console.log(line);
  runMaintenanceOnce({ ...args, workDir: args.work, outDbFile: args.out, log })
    .then((res) => {
      if (args.json) {
        console.log(JSON.stringify(res));
        process.exit(res.ok ? 0 : 2);
      }
      console.log('[maint] ' + (res.ok ? '完成' : '失败') + '（' + (res.durationMs / 1000).toFixed(1) + 's）');
      if (res.error) console.error('[maint] ' + res.code + ' · ' + res.error);
      if (res.hint) console.error('[maint] 下一步：' + res.hint);
      if (res.outDbFile) console.log('[maint] 结果库：' + res.outDbFile + '（' + res.outBytes + ' B）');
      process.exit(res.ok ? 0 : 2);
    })
    .catch((err) => {
      const payload = { ok: false, code: err?.code || 'maint.crash', error: String(err?.message ?? err), hint: err?.hint || '看本次 stdout' };
      if (args.json) console.log(JSON.stringify(payload));
      else console.error('[maint] ' + payload.code + ' · ' + payload.error);
      process.exit(1);
    });
}

export { parseArgs };
