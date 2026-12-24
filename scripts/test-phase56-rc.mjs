#!/usr/bin/env node
/**
 * Phase 5/6 RC 离线专项总入口（目标 3 分钟内复核核心不变量）。
 *
 * 用法：
 *   node --no-warnings scripts/test-phase56-rc.mjs
 *
 * 说明：
 *   - 仅运行本地/隔离模拟测试，不触碰生产数据目录、正式进程、真实 QQ 或付费模型。
 *   - 第一阶段对全部 9 个新副脑模块、5 个改动核心/触发文件、5 个新增测试脚本执行 `node --check`。
 *   - 第二阶段以有界并发（默认 4）运行 5 个副脑专项脚本 + 5 个第四阶段/视频/边界基线脚本。
 *   - 全部语法校验与 10/10 测试脚本退出码为 0 时打印 `PHASE56_RC_ENTRY_OK` 并以 0 退出。
 */

import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

const SYNTAX_TARGETS = [
  // 10 new core subbrain modules + safe-fetch
  'core/security/safe-fetch.js',
  'core/brain/subbrains/shared.js',
  'core/brain/subbrains/qq-file-fetch.js',
  'core/brain/subbrains/material-registry.js',
  'core/brain/subbrains/doc-worker.mjs',
  'core/brain/subbrains/doc-subbrain.js',
  'core/brain/subbrains/video-subbrain.js',
  'core/brain/subbrains/search-subbrain.js',
  'core/brain/subbrains/table-subbrain.js',
  'core/brain/subbrains/orchestrator.js',
  'core/brain/subbrains/index.js',
  // 6 modified core/trigger files
  'core/app.js',
  'core/brain/llm-client.js',
  'core/brain/agent-loop.js',
  'core/brain/context-assembler.js',
  'core/brain/text-helper.js',
  'triggers/qq-ws.js',
  // 7 new test scripts
  'scripts/test-subbrain-doc.mjs',
  'scripts/test-subbrain-video.mjs',
  'scripts/test-subbrain-search.mjs',
  'scripts/test-subbrain-table.mjs',
  'scripts/test-subbrain-orchestrator.mjs',
  'scripts/test-subbrain-rc2-security.mjs',
  'scripts/test-subbrain-rc3-hardening.mjs',
];

const TEST_SUITES = [
  'scripts/test-subbrain-doc.mjs',
  'scripts/test-subbrain-video.mjs',
  'scripts/test-subbrain-search.mjs',
  'scripts/test-subbrain-table.mjs',
  'scripts/test-subbrain-orchestrator.mjs',
  'scripts/test-subbrain-rc2-security.mjs',
  'scripts/test-subbrain-rc3-hardening.mjs',
  'scripts/test-text-helper.mjs',
  'scripts/test-vela-aside.mjs',
  'scripts/test-vela-latency.mjs',
  'scripts/test-video-watch-wiring.mjs',
  'scripts/test-phase2b4-boundaries.mjs',
];

const CONCURRENCY = Math.max(1, Math.min(4, Number(process.env.PHASE56_RC_CONCURRENCY) || 4));
const SUITE_TIMEOUT_MS = 150_000;

function runNode(args, timeoutMs = 30_000) {
  return new Promise((resolve) => {
    const start = Date.now();
    let stdout = '';
    let stderr = '';
    let timedOut = false;

    const child = spawn(process.execPath, args, {
      cwd: ROOT,
      env: { ...process.env },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
    }, timeoutMs);

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({
        code: -1,
        signal: null,
        timedOut,
        elapsedMs: Date.now() - start,
        stdout,
        stderr: `${stderr}\n${err.message}`.trim(),
      });
    });

    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({
        code: timedOut ? -2 : (code ?? -1),
        signal,
        timedOut,
        elapsedMs: Date.now() - start,
        stdout,
        stderr,
      });
    });
  });
}

function lastNonEmptyLine(text) {
  const lines = String(text || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  return lines.length > 0 ? lines[lines.length - 1] : '(empty)';
}

function tailLines(text, maxLines = 25) {
  const lines = String(text || '')
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter((l) => l.length > 0);
  return lines.slice(-maxLines).join('\n');
}

async function runPool(items, limit, worker) {
  const results = new Array(items.length);
  let nextIdx = 0;

  async function runOne() {
    while (true) {
      const idx = nextIdx++;
      if (idx >= items.length) return;
      results[idx] = await worker(items[idx], idx);
    }
  }

  const workers = Array.from({ length: Math.min(limit, items.length) }, () => runOne());
  await Promise.all(workers);
  return results;
}

async function main() {
  const wallStart = Date.now();
  console.log(`=== Phase 5/6 RC Offline Verification Entry (concurrency=${CONCURRENCY}) ===`);
  console.log(`Node: ${process.version} | Root: ${ROOT}`);

  // Stage 1: node --check syntax validation
  const syntaxResults = await runPool(SYNTAX_TARGETS, CONCURRENCY, async (relPath) => {
    const res = await runNode(['--check', relPath], 20_000);
    return { file: relPath, ...res };
  });

  const syntaxPassed = syntaxResults.filter((r) => r.code === 0).length;
  const syntaxFailed = syntaxResults.filter((r) => r.code !== 0);
  console.log(`\n[Stage 1] Syntax checks (node --check): ${syntaxPassed}/${syntaxResults.length} passed`);
  for (const r of syntaxFailed) {
    console.error(`  FAIL ${r.file} (exit=${r.code}, ${r.elapsedMs}ms)`);
    if (r.stderr) console.error(tailLines(r.stderr, 15));
  }

  // Stage 2: 10 offline suites
  console.log(`\n[Stage 2] Running ${TEST_SUITES.length} offline suites (node --no-warnings)...`);
  const suiteResults = await runPool(TEST_SUITES, CONCURRENCY, async (script) => {
    const res = await runNode(['--no-warnings', script], SUITE_TIMEOUT_MS);
    return {
      script,
      ...res,
      summary: lastNonEmptyLine(res.code === 0 ? res.stdout : (res.stderr || res.stdout)),
    };
  });

  const suitesPassed = suiteResults.filter((r) => r.code === 0).length;
  const suitesFailed = suiteResults.filter((r) => r.code !== 0);

  console.log('\n| Suite | Exit | Elapsed (ms) | Summary |');
  console.log('|---|---:|---:|---|');
  for (const r of suiteResults) {
    const statusLabel = r.timedOut ? 'TIMEOUT' : String(r.code);
    const safeSummary = r.summary.replace(/\|/g, '\\|');
    console.log(`| ${r.script} | ${statusLabel} | ${r.elapsedMs} | ${safeSummary} |`);
  }

  for (const r of suitesFailed) {
    console.error(`\n--- FAILURE DETAIL: ${r.script} (exit=${r.code}, timedOut=${r.timedOut}) ---`);
    if (r.stdout) console.error('[stdout tail]\n' + tailLines(r.stdout, 25));
    if (r.stderr) console.error('[stderr tail]\n' + tailLines(r.stderr, 25));
  }

  const wallElapsedMs = Date.now() - wallStart;
  console.log(
    `\nTotals: syntax=${syntaxPassed}/${syntaxResults.length} | suites=${suitesPassed}/${suiteResults.length} | wall=${wallElapsedMs}ms (${(wallElapsedMs / 1000).toFixed(2)}s)`
  );

  if (syntaxFailed.length > 0 || suitesFailed.length > 0) {
    console.error('PHASE56_RC_ENTRY_FAIL');
    process.exitCode = 1;
    return;
  }

  console.log('PHASE56_RC_ENTRY_OK');
}

main().catch((err) => {
  console.error('PHASE56_RC_ENTRY_ERROR:', err?.stack || err?.message || err);
  process.exitCode = 1;
});
