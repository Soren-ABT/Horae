import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const runner = fileURLToPath(new URL('../node_modules/vitest/vitest.mjs', import.meta.url));
const result = spawnSync(
  process.execPath,
  [
    runner,
    'run',
    'tests/harness-performance.test.ts',
    '--maxWorkers=1',
    '--execArgv=--expose-gc',
    '--silent=false',
  ],
  {
    cwd: root,
    stdio: 'inherit',
    windowsHide: true,
    env: { ...process.env, HORAE_BATCH6_PERFORMANCE: '1' },
  },
);
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
