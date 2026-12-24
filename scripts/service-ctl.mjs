// Instance-scoped Windows service controller for Stellar Lite.
// No command guesses a role from node.exe, process paths, ports or the old defaults.
export * from './local-runtime.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCli } from './local-runtime.mjs';

const isMain = Boolean(process.argv[1] && path.resolve(process.argv[1]).toLowerCase() === path.resolve(fileURLToPath(import.meta.url)).toLowerCase());
if (isMain) {
  runCli().then((result) => { console.log(result?.text || JSON.stringify(result, null, 2)); }).catch((err) => {
    console.error('[service-ctl:' + (err?.code || 'error') + '] ' + (err?.message ?? err));
    process.exitCode = 1;
  });
}
