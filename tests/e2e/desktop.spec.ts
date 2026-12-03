import { evidenceDirectory } from './helpers/evidence.js';
import { verifyComposerSettings } from './helpers/composer-settings.js';
import {
  test,
  expect,
  _electron as electron,
  type ElectronApplication,
  type Page,
} from '@playwright/test';
import { createRequire } from 'node:module';
import { createHash, randomUUID } from 'node:crypto';
import { KernelClient } from '../../dist/packages/kernel/src/index.js';
import { DesktopService } from '../../dist/packages/control/src/service.js';
import { canonicalJson } from '../../packages/contracts/src/index.js';
import { seedResourcePool } from '../helpers/desktop-resources.js';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { createDesktopController } from '../../dist/packages/control/src/index.js';
import type { DesktopApi } from '../../apps/desktop/src/shared/types.js';

const require = createRequire(import.meta.url);
test('real desktop task/evidence flow, secure settings, and independent background reconnect', async () => {
  test.setTimeout(180000);
  const root = resolve('.');
  const evidence = evidenceDirectory('desktop');
  const directory = mkdtempSync(join(tmpdir(), 'horae-desktop-e2e-'));
  const dataDir = join(directory, 'runtime');
  const projectDirectory = join(directory, 'readonly-project');
  mkdirSync(join(projectDirectory, 'src'), { recursive: true });
  writeFileSync(join(projectDirectory, 'README.md'), 'Initial captured project text.');
  writeFileSync(join(projectDirectory, '.env'), 'FAKE_PROJECT_SECRET=offline-test-only');
  for (let index = 0; index < 53; index++)
    writeFileSync(
      join(projectDirectory, 'src', `note-${String(index).padStart(2, '0')}.ts`),
      `export const value = ${index};`,
    );
  let application: ElectronApplication | undefined;
  const launch = async () => {
    const launched = await electron.launch({
      executablePath: require('electron') as string,
      args: [resolve('apps/desktop')],
      cwd: root,
      env: {
        ...process.env,
        HORAE_E2E: '1',
        HORAE_DATA_DIR: dataDir,
        HORAE_ELECTRON_USER_DATA: join(directory, 'chromium'),
        HORAE_NODE_PATH: process.execPath,
      },
    });
    // Playwright launches Electron through cmd.exe on Windows with five pipes.
    // A detached background process can keep inherited pipe handles alive after
    // the shell and Electron exit. Release only our local ends after OS exit;
    // this allows Playwright's close event to reflect the completed UI shutdown.
    launched.process().once('exit', () => {
      for (const stream of launched.process().stdio) stream?.destroy();
    });
    return launched;
  };
  const closeWindow = async (running: ElectronApplication) => {
    const closed = running.waitForEvent('close');
    await running.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0]?.close();
    });
    await closed;
  };
  const capture = async (running: ElectronApplication, page: Page, name: string) => {
    await page.evaluate(async () => {
      // Hidden Chromium can pause animation timelines. Finish finite visual
      // transitions only for capture; normal UI motion remains enabled.
      for (const animation of document.getAnimations()) animation.finish();
      await new Promise<void>((done) =>
        requestAnimationFrame(() => requestAnimationFrame(() => done())),
      );
    });
    const result = await running.evaluate(async ({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0]!;
      const image = await window.capturePage(undefined, { stayHidden: true });
      return {
        png: image.toPNG().toString('base64'),
        size: image.getSize(),
        visible: window.isVisible(),
      };
    });
    expect(result.visible).toBe(false);
    expect(result.size.width).toBeGreaterThan(700);
    expect(result.size.height).toBeGreaterThan(600);
    writeFileSync(join(evidence, name + '.png'), Buffer.from(result.png, 'base64'));
  };
  try {
    // Seed a paused, frozen SINGLE task without issuing a model request. The UI
    // then reconnects to a genuine detached daemon, not an in-renderer fixture.
    const seedClient = await KernelClient.open(dataDir);
    const seedService = new DesktopService(seedClient, dataDir, () => {}, undefined, true, {
      modelFetch: async () => {
        throw new Error('UNEXPECTED_MODEL_CALL');
      },
    });
    try {
      const catalog = await seedResourcePool(seedService, {
        id: 'desktop-offline',
        model: 'offline-root',
        endpoint: 'https://desktop-offline.invalid/v1',
        maxSteps: 4,
      });
      const input = {
        requestId: randomUUID(),
        taskId: randomUUID(),
        goal: '为一个长期科研项目梳理假设、证据和验证步骤。',
        mode: 'coding',
        expectedResourcesRevision: catalog.revision,
        hardConstraints: [
          { id: 'no-fabrication', text: '缺少资料时不要编造引用。' },
          { id: 'separate-observation', text: '将观察与结论分开。' },
        ],
      };
      const opened = await seedClient.request<{
        result: { view: import('../../packages/kernel/src/engine.js').TaskView };
      }>('control.resourceTaskOpen', {
        id: input.requestId,
        hash: createHash('sha256')
          .update(canonicalJson({ method: 'desktop.createAndStartResourceTask', input }))
          .digest('hex'),
        input,
      });
      await seedService.handle('desktop.pauseUserTask', {
        taskId: input.taskId,
        expectedRevision: opened.result.view.task.revision,
      });
      const snapshot = (await seedService.handle('desktop.importProjectSnapshot', {
        rootPath: projectDirectory,
      })) as { id: string };
      const current = await seedClient.view(input.taskId);
      await seedService.handle('desktop.bindUserProject', {
        taskId: input.taskId,
        expectedRevision: current.task.revision,
        snapshotId: snapshot.id,
      });
    } finally {
      await seedService.drain();
      await seedClient.close();
    }
    application = await launch();
    let page = await application.firstWindow();
    // Keep rendering frames for screenshots while the E2E window stays hidden.
    await application.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0]!.webContents.setBackgroundThrottling(false);
    });
    await expect(page.getByRole('button', { name: '发送并开始', exact: true })).toBeDisabled();
    const boundary = await page.evaluate(() => ({
      require: typeof (window as any).require,
      process: typeof (window as any).process,
      bridge: Object.keys(window.horae),
    }));
    expect(boundary.require).toBe('undefined');
    expect(boundary.process).toBe('undefined');
    expect(boundary.bridge).not.toContain('invoke');
    expect(boundary.bridge).not.toContain('exec');
    await capture(application, page, 'home');
    await page.keyboard.press('Control+,');
    await page
      .getByRole('navigation', { name: '设置分类' })
      .getByRole('button', { name: '模型角色池', exact: true })
      .click();
    await page.locator('[data-resource-role="LARGE_EXECUTOR"]').click();
    await page.getByRole('button', { name: '添加 API', exact: true }).click();
    const api = page.getByRole('form', { name: 'API 连接配置' });
    await api.getByRole('button', { name: 'OpenAI', exact: true }).click();
    await api.getByLabel('名称', { exact: true }).fill('本地界面测试');
    await api.getByLabel('API 地址', { exact: true }).fill('https://desktop-ui.invalid/v1');
    const secret = 'fake-e2e-secret-do-not-send-to-internet';
    await api.getByLabel('API Key', { exact: true }).fill(secret);
    await api.getByRole('button', { name: '保存连接', exact: true }).click();
    const model = page.getByRole('form', { name: '模型配置' });
    await expect(model.getByLabel('API Key', { exact: true })).toHaveCount(0);
    await model.getByLabel('模型 ID', { exact: true }).fill('offline-composer-model');
    await model.getByLabel('显示名称', { exact: true }).fill('本地界面模型');
    await model.getByRole('button', { name: '保存模型', exact: true }).click();
    await expect
      .poll(
        async () =>
          (await page.evaluate(() => window.horae.listModelResources())).pools.find(
            (p) => p.role === 'LARGE_EXECUTOR',
          )!.members.length,
      )
      .toBe(2);
    const resources = await page.evaluate(() => window.horae.listModelResources());
    expect(resources.pools.find((p) => p.role === 'LARGE_EXECUTOR')!.members).toHaveLength(2);
    expect(JSON.stringify(resources)).not.toContain(secret);
    expect(readFileSync(join(dataDir, 'horae.db')).includes(Buffer.from(secret))).toBe(false);
    await page
      .getByRole('navigation', { name: '主要导航' })
      .getByRole('button', { name: '新任务首页', exact: true })
      .click();
    await page
      .locator('.conversation-name')
      .filter({ hasText: '为一个长期科研项目梳理假设、证据和验证步骤。' })
      .click();
    const taskId = (await page.evaluate(() => window.horae.readDesktop({}))).navigation
      .conversations[0]!.taskId;
    const getTask = () => page.evaluate((id) => window.horae.getUserTask({ taskId: id }), taskId);
    const first = (await getTask())!;
    expect(first.runtime!.binding.architecture).toBe('SINGLE');
    expect(first.root.hardConstraints).toHaveLength(2);
    expect(first.view.budget).toMatchObject({ spent: 0, reserved: 0, unknown: 0 });
    expect(first.projectGrant?.state).toBe('ACTIVE');
    expect((await getTask())!.view.operations).toHaveLength(0);
    const firstEndpoint = JSON.parse(readFileSync(join(dataDir, 'control-endpoint.json'), 'utf8'));
    await page
      .getByLabel('后续补充消息', { exact: true })
      .fill('尚未保存的研究补充，导航后继续编辑。');
    await verifyComposerSettings(page);
    await page.getByRole('button', { name: '打开资料空间', exact: true }).click();
    await page.getByRole('button', { name: '新任务首页', exact: true }).click();
    await page.locator('.conversation-name').filter({ hasText: first.view.task.title }).click();
    await expect(page.getByLabel('后续补充消息', { exact: true })).toHaveValue(
      '尚未保存的研究补充，导航后继续编辑。',
    );
    await closeWindow(application);
    application = await launch();
    page = await application.firstWindow();
    await expect(page.getByLabel('后续补充消息', { exact: true })).toHaveValue(
      '尚未保存的研究补充，导航后继续编辑。',
    );
    expect(
      JSON.parse(readFileSync(join(dataDir, 'control-endpoint.json'), 'utf8')).instanceId,
    ).toBe(firstEndpoint.instanceId);
    expect((await getTask())!.view.budget).toEqual(first.view.budget);
    expect((await getTask())!.view.operations).toHaveLength(0);
    await page.getByLabel('后续补充消息', { exact: true }).fill('');
    await page.getByRole('menuitem', { name: '视图菜单', exact: true }).click();
    await page.getByRole('menuitem', { name: '运行记录', exact: true }).click();
    await page.getByLabel('消息投递方式', { exact: true }).selectOption('save');
    await page.getByRole('button', { name: '关闭工作面板', exact: true }).click();
    await page.getByLabel('后续补充消息', { exact: true }).fill('先列出可以在一周内验证的假设。');
    await page.getByRole('button', { name: '保存为任务消息', exact: true }).click();
    await expect(page.getByLabel('后续补充消息', { exact: true })).toHaveValue('');
    await expect(
      page
        .getByRole('region', { name: '工作对话', exact: true })
        .getByRole('article')
        .filter({ hasText: '先列出可以在一周内验证的假设。' }),
    ).toBeVisible();
    const saved = (await getTask())!;
    expect(saved.view.operations).toHaveLength(0);
    expect(saved.root.goal).toBe(first.root.goal);
    await page.getByRole('menuitem', { name: '视图菜单', exact: true }).click();
    await page.getByRole('menuitem', { name: '文件与修改', exact: true }).click();
    await expect(page.getByRole('button', { name: '撤销项目访问', exact: true })).toBeVisible();
    await page.getByRole('button', { name: '撤销项目访问', exact: true }).click();
    await expect.poll(async () => (await getTask())!.projectGrant?.state).toBe('REVOKED');
    await page.getByRole('button', { name: '重新绑定此快照', exact: true }).click();
    await expect.poll(async () => (await getTask())!.projectGrant?.state).toBe('ACTIVE');
    await page.getByRole('button', { name: '启用项目编辑', exact: true }).click();
    const enabled = (await getTask())!;
    expect(enabled.workspace?.state).toBe('ACTIVE');
    expect(enabled.workspace?.sequence).toBe(0);
    await page.getByRole('button', { name: '撤销工作副本权限', exact: true }).click();
    await expect.poll(async () => (await getTask())!.workspace?.state).toBe('REVOKED');
    await page.getByRole('button', { name: '重新启用工作副本', exact: true }).click();
    expect((await getTask())!.workspace?.revisionHash).toBe(enabled.workspace?.revisionHash);
    expect(readFileSync(join(projectDirectory, 'README.md'), 'utf8')).toBe(
      'Initial captured project text.',
    );
    expect((await getTask())!.view.operations).toHaveLength(0);
    await capture(application, page, 'project-task');
    await application.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]!.setSize(760, 840),
    );
    await page.keyboard.press('Control+b');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
    await capture(application, page, 'user-narrow');
    const closed = application.waitForEvent('close');
    try {
      await page.evaluate(() => window.horae.shutdownAndExit());
    } catch (error) {
      if (
        !(error instanceof Error) ||
        !error.message.includes('Target page, context or browser has been closed')
      )
        throw error;
    }
    await closed;
    application = undefined;
    await expect.poll(() => existsSync(join(dataDir, 'control-endpoint.json'))).toBe(false);
  } finally {
    if (application) await closeWindow(application);
    if (existsSync(join(dataDir, 'control-endpoint.json'))) {
      const controller = await createDesktopController({
        dataDir,
        nodePath: process.execPath,
        daemonPath: resolve('dist/apps/daemon/src/main.js'),
        backend: 'native',
      });
      await controller.shutdown();
      await new Promise((resolveDone) => setTimeout(resolveDone, 500));
    }
    if (
      dirname(resolve(directory)) !== resolve(tmpdir()) ||
      !basename(directory).startsWith('horae-desktop-e2e-')
    )
      throw new Error('UNSAFE_CLEANUP');
    rmSync(directory, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  }
});
