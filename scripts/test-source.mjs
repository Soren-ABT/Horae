import { execFileSync } from 'node:child_process';

// The checkout profile leaves the historical comparisons to pnpm test:all.
execFileSync(
  process.execPath,
  ['node_modules/vitest/vitest.mjs', 'run', ...process.argv.slice(2)],
  {
    env: { ...process.env, HORAE_TEST_INPUTS: 'checkout' },
    stdio: 'inherit',
  },
);
