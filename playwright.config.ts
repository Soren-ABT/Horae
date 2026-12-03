import { defineConfig } from '@playwright/test';
export default defineConfig({
  testDir: './tests/e2e',
  timeout: 60000,
  workers: 1,
  fullyParallel: false,
  globalSetup: './tests/e2e/global-setup.ts',
  use: { trace: 'retain-on-failure' },
  reporter: process.env.HORAE_E2E_REPORT
    ? [['list'], ['json', { outputFile: process.env.HORAE_E2E_REPORT }]]
    : 'list',
});
