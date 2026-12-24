// Use an explicit test-only Python or the platform default; no runtime data access.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const python = process.env.STELLAR_TEST_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
const result = spawnSync(python, [fileURLToPath(new URL('./test-console-real-ui.py', import.meta.url))], { stdio: 'inherit', windowsHide: true, env: { ...process.env, PYTHONIOENCODING: 'utf-8' } });
if (result.error) console.error('Install Python/Playwright or set STELLAR_TEST_PYTHON:', result.error.message);
process.exitCode = result.status ?? 1;
