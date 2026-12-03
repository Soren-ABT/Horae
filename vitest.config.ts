import { defineConfig } from 'vitest/config';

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
          exclude: lifecycleSpecs,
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
