import { statSync } from 'node:fs';
import { strict as assert } from 'node:assert';
import { defineConfig } from 'vitest/config';

const archiveSpecs = [
  'context-request-oracle',
  'navigation-adaptive-sort',
  'navigation-legacy-projection',
  'navigation-narrow-page',
  'read-ledger-equivalence',
  'storage-application-compatibility',
  'user-context-compatibility',
  'workspace-publication-old-writer',
].map((name) => 'tests/' + name + '.test.ts');

const checkout = process.env.HORAE_TEST_INPUTS === 'checkout';
if (checkout) {
  for (const path of archiveSpecs)
    assert(statSync(path).isFile(), 'Missing archive suite: ' + path);
  console.log(
    'Source checkout. Run pnpm test:all with the original snapshots for the archived comparisons.',
    archiveSpecs,
  );
}

// These fixtures assert real wall-clock deadlines across multiple actor/host
// processes. Run them after CPU-heavy corpus tests, keeping every deadline intact.
const lifecycleSpecs = [
  'tests/evaluation-host.test.ts',
  'tests/workspace-runner.test.ts',
  'tests/user-task-runner.test.ts',
  'tests/lifecycle-long-task.test.ts',
];

export default defineConfig({
  test: {
    testTimeout: 20000,
    hookTimeout: 20000,
    maxWorkers: 3,
    projects: [
      {
        extends: true,
        test: {
          name: 'parallel',
          include: ['tests/**/*.test.ts'],
          exclude: checkout ? [...lifecycleSpecs, ...archiveSpecs] : lifecycleSpecs,
          sequence: { groupOrder: 0 },
        },
      },
      {
        extends: true,
        test: {
          name: 'runtime-lifecycle',
          include: lifecycleSpecs,
          maxWorkers: 1,
          fileParallelism: false,
          sequence: { groupOrder: 1 },
        },
      },
    ],
  },
});
