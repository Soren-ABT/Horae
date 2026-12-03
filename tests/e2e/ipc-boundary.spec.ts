import { test, expect, _electron as electron, type ElectronApplication } from '@playwright/test';
import { createRequire } from 'node:module';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { createDesktopController } from '../../dist/packages/control/src/index.js';

const require = createRequire(import.meta.url);

/**
 * Boot smoke test for the IPC boundary.
 *
 * `horae:invoke` was rewritten to return an envelope and the dispatch switch was
 * moved into a separate function. Unit tests cover the envelope shape and the
 * four-list parity, but neither can tell you whether the app still starts: a
 * broken handler makes every renderer call reject with `undefined`.
 *
 * This spec therefore exercises exactly the paths that cross the new boundary —
 * a read, a settings write with optimistic concurrency, a conflict, and a typed
 * push event — and nothing else, so it stays fast enough to run on every change.
 */
test('desktop boots and the enveloped IPC boundary carries reads, writes and events', async () => {
  test.setTimeout(120000);
  const directory = mkdtempSync(join(tmpdir(), 'horae-ipc-smoke-'));
  const dataDir = join(directory, 'runtime');
  let application: ElectronApplication | undefined;
  try {
    application = await electron.launch({
      executablePath: require('electron') as string,
      args: [resolve('apps/desktop')],
      cwd: resolve('.'),
      env: {
        ...process.env,
        HORAE_E2E: '1',
        HORAE_DATA_DIR: dataDir,
        HORAE_ELECTRON_USER_DATA: join(directory, 'chromium'),
        HORAE_NODE_PATH: process.execPath,
      },
    });
    const running = application;
    running.process().once('exit', () => {
      for (const stream of running.process().stdio) stream?.destroy();
    });
    const page = await running.firstWindow();
    await page.waitForLoadState('domcontentloaded');
    // 1. A read that crosses control → daemon → worker returns data, not undefined.
    await expect
      .poll(() => page.evaluate(() => window.horae.getSnapshot().then((value) => value.backend)))
      .toBe('native-pipe');

    const bounded = await page.evaluate(() => window.horae.readDesktop({ limit: 20 }));
    expect(bounded.bootstrap.backend).toBe('native-pipe');
    expect(bounded.navigation.conversations.length).toBeLessThanOrEqual(20);
    expect(bounded.view).toBeNull();
    expect(bounded.configurationHash).toMatch(/^[a-f0-9]{64}$/);
    const unchanged = await page.evaluate(
      (hash) => window.horae.readDesktop({ knownConfigurationHash: hash }),
      bounded.configurationHash,
    );
    expect(unchanged.navigation.projects).toBeNull();
    expect(unchanged.navigation.presets).toBeNull();
    const project = await page.evaluate(() =>
      window.horae.createNavigationProject({
        id: 'bounded-read-project',
        name: '目录失效验证项目',
        roots: [],
        primaryRootId: null,
      }),
    );
    await expect(
      page.locator('.project-name').filter({ hasText: '目录失效验证项目' }),
    ).toBeVisible();
    const changed = await page.evaluate(
      (hash) => window.horae.readDesktop({ knownConfigurationHash: hash }),
      bounded.configurationHash,
    );
    expect(changed.configurationHash).not.toBe(bounded.configurationHash);
    expect(changed.navigation.projects).toMatchObject([{ id: project.id, name: project.name }]);
    await page.evaluate(
      (project) =>
        window.horae.deleteNavigationProject({
          projectId: project.id,
          expectedRevision: project.revision,
        }),
      project,
    );
    await expect(page.locator('.project-name').filter({ hasText: '目录失效验证项目' })).toHaveCount(
      0,
    );

    // 2. A write with the optimistic revision succeeds and bumps the revision.
    const written = await page.evaluate(async () => {
      const before = await window.horae.getSettings();
      const after = await window.horae.patchSettings(
        { appearance: { uiScale: 1.1, codeSize: 14, motion: 'reduced' } },
        before.revision,
      );
      return { before: before.revision, after: after.revision, values: after.values };
    });
    expect(written.after).toBe(written.before + 1);
    expect(written.values.appearance).toMatchObject({ uiScale: 1.1, codeSize: 14 });

    // The error belongs to the page's realm, after both Electron boundaries.
    const conflict = await page.evaluate(async () => {
      try {
        await window.horae.patchSettings({ appearance: { uiScale: 1 } }, 1);
        return 'accepted';
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        return { code: 'code' in error ? error.code : null, message: error.message };
      }
    });
    expect(conflict).toEqual({
      code: 'SETTINGS_VERSION_CONFLICT',
      message: expect.stringContaining('设置已被其他页面修改'),
    });

    // 4. A malformed payload is refused before it reaches a handler.
    const invalid = await page.evaluate(async () => {
      try {
        await window.horae.patchSettings({ 'Bad Key': 1 }, undefined);
        return 'accepted';
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    });
    expect(invalid).toMatch(/不合法|SETTINGS_KEY_INVALID/);
    const detail = await page.evaluate(async () => {
      try {
        await window.horae.readDesktop({ limit: 0 });
        return null;
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        return {
          code: 'code' in error ? error.code : null,
          details: 'details' in error ? error.details : null,
        };
      }
    });
    expect(detail).toMatchObject({
      code: 'INVALID_INPUT',
      details: {
        issues: expect.arrayContaining([expect.objectContaining({ path: expect.any(Array) })]),
      },
    });

    // 5. The push channel delivers a typed event with a payload.
    const event = await page.evaluate(
      () =>
        new Promise<{ type?: string; revision?: number }>((done) => {
          const off = window.horae.onEvent((payload) => {
            off();
            done({ type: payload.type, revision: payload.payload?.revision });
          });
          void window.horae.patchSettings({ appearance: { uiScale: 1.25 } });
          window.setTimeout(() => {
            off();
            done({});
          }, 8000);
        }),
    );
    expect(event.type).toBe('settings.changed');
    expect(event.revision).toBeGreaterThan(0);

    // 6. Reset reports the local mirrors the renderer has to clear itself.
    const reset = await page.evaluate(() => window.horae.resetSettings());
    expect(reset.snapshot.values).toEqual({});
    expect(reset.clearLocalKeys).toContain('horae.appearance.v1');
  } finally {
    if (application) {
      const closed = application.waitForEvent('close');
      await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.close());
      await closed;
      application = undefined;
    }
    if (
      dirname(resolve(directory)) !== resolve(tmpdir()) ||
      !basename(directory).startsWith('horae-ipc-smoke-')
    )
      throw new Error('UNSAFE_TEST_CLEANUP');
    // A background daemon may still hold a handle on Windows. A failed cleanup
    // must never mask the real assertion failure above it.
    try {
      if (existsSync(join(dataDir, 'control-endpoint.json'))) {
        const controller = await createDesktopController({ dataDir, backend: 'native' });
        try {
          await controller.shutdown();
        } finally {
          await controller.close();
        }
      }
      rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch (cleanupFailure) {
      process.stderr.write(`ipc-boundary left ${directory}: ${String(cleanupFailure)}\n`);
    }
  }
});
