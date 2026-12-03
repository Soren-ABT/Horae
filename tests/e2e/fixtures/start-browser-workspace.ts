import { _electron as electron, expect } from '@playwright/test';
import { createRequire } from 'node:module';
import { resolve, join } from 'node:path';
import { build } from 'vite';
const require = createRequire(import.meta.url);
export async function startBrowserWorkspace(root: string, external = false) {
  await build({
    configFile: false,
    logLevel: 'error',
    build: {
      target: 'node24',
      minify: false,
      outDir: root,
      emptyOutDir: false,
      lib: {
        entry: resolve('tests/e2e/fixtures/browser-workspace-harness.ts'),
        formats: ['cjs'],
        fileName: () => 'fixture.cjs',
      },
      rolldownOptions: { external: ['electron', /^node:/] },
    },
  });
  const application = await electron.launch({
    executablePath: require('electron'),
    args: [join(root, 'fixture.cjs')],
    env: {
      ...process.env,
      HORAE_BROWSER_FIXTURE: join(root, 'profile'),
      HORAE_BROWSER_ASSETS: resolve('apps/desktop/browser-assets'),
      HORAE_BROWSER_EXTERNAL: external ? '1' : '0',
    },
  });
  const app = application;
  await expect.poll(() => app.evaluate(() => !!(globalThis as any).fixture)).toBe(true);
  return app;
}
