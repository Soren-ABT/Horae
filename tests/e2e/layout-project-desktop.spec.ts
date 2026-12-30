import { evidenceDirectory } from './helpers/evidence.js';
import { seedResourcePool } from '../helpers/desktop-resources.js';
import {
  test,
  expect,
  _electron as electron,
  type ElectronApplication,
  type Locator,
} from '@playwright/test';
import { createRequire } from 'node:module';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, unlinkSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { KernelClient } from '../../dist/packages/kernel/src/index.js';
import { DesktopService } from '../../dist/packages/control/src/service.js';
import { PipeAuthenticator } from '../../dist/packages/control/src/pipe-auth.js';
import { dataDirectoryHash, endpointPath } from '../../dist/packages/control/src/pipe-server.js';
import { NativePipeServer, protectSecret } from '../../dist/packages/host/src/index.js';
import type { NavigationProject } from '../../packages/contracts/src/navigation.js';
import type { TaskView } from '../../packages/kernel/src/index.js';
import type { CreateAndStartResourceTaskInputSchema } from '../../packages/contracts/src/user-open.js';
import type { z } from 'zod';

const require = createRequire(import.meta.url);
test('native layout preserves drafts while project CAS rejects stale sources and lost ACK replays the frozen task', async () => {
  test.setTimeout(240000);
  const directory = mkdtempSync(join(tmpdir(), 'horae-layout-project-'));
  const dataDir = join(directory, 'runtime'),
    key = randomBytes(32);
  let application: ElectronApplication | undefined,
    kernel: KernelClient | undefined,
    service: DesktopService | undefined,
    server: NativePipeServer | undefined;
  let calls = 0,
    droppedAck = false,
    shutdownRequested = false,
    rejectPermissionSeed = false;
  const permissionRequests: Array<{ taskId: string; expectedRevision: number; mode: string }> = [];
  const submissions: z.infer<typeof CreateAndStartResourceTaskInputSchema>[] = [];
  const evidence = evidenceDirectory('layout-project');
  const capture = async (name: string) => {
    const page = await application!.firstWindow();
    await page.evaluate(async () => {
      for (const animation of document.getAnimations()) {
        if (Number.isFinite(animation.effect?.getComputedTiming().endTime)) animation.finish();
        else animation.pause();
      }
      await new Promise<void>((done) =>
        requestAnimationFrame(() => requestAnimationFrame(() => done())),
      );
    });
    const shot = await application!.evaluate(async ({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0]!;
      window.webContents.invalidate();
      await window.capturePage(undefined, { stayHidden: true });
      return {
        png: (await window.capturePage(undefined, { stayHidden: true })).toPNG().toString('base64'),
        visible: window.isVisible(),
      };
    });
    expect(shot.visible).toBe(false);
    writeFileSync(join(evidence, name + '.png'), Buffer.from(shot.png, 'base64'));
  };
  try {
    kernel = await KernelClient.open(dataDir);
    service = new DesktopService(kernel, dataDir, () => {}, undefined, true, {
      modelFetch: async () => {
        calls++;
        const text = JSON.stringify({
          version: 1,
          kind: 'candidate',
          message: '已使用明确选择的 B 快照。',
          frontier: { summary: '等待独立审阅。', nextSteps: [], unresolved: [] },
        });
        return new Response(
          [
            { type: 'response.output_text.delta', delta: text },
            {
              type: 'response.completed',
              response: {
                status: 'completed',
                model: 'offline-layout',
                service_tier: 'default',
                output: [],
                usage: {
                  input_tokens: 4,
                  output_tokens: 2,
                  total_tokens: 6,
                  input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
                },
              },
            },
          ]
            .map((frame) => `data: ${JSON.stringify(frame)}\n\n`)
            .join(''),
          { headers: { 'content-type': 'text/event-stream' } },
        );
      },
    });
    const roots = [];
    for (const name of ['A', 'B']) {
      const path = join(directory, 'source-' + name);
      mkdirSync(path);
      writeFileSync(join(path, 'README.md'), `# Source ${name}\nImmutable ${name} snapshot.\n`);
      const snapshot = (await service.handle('desktop.importProjectSnapshot', {
        rootPath: path,
      })) as { id: string };
      roots.push({ id: 'root-' + name, label: '源码 ' + name, path, snapshotId: snapshot.id });
    }
    const projectA = (await service.handle('desktop.createNavigationProject', {
      id: 'project-a',
      name: '项目 A',
      roots,
      primaryRootId: roots[0]!.id,
    })) as NavigationProject;
    const projectB = (await service.handle('desktop.createNavigationProject', {
      id: 'project-b',
      name: '项目 B',
      roots,
      primaryRootId: roots[1]!.id,
    })) as NavigationProject;
    await seedResourcePool(service, { id: 'layout', model: 'offline-layout', maxSteps: 1 });
    const identity = {
      protocolVersion: 1,
      instanceId: randomUUID(),
      dataDirHash: dataDirectoryHash(dataDir),
      ownerEpoch: (await kernel.info()).ownerEpoch,
    };
    const auth = new PipeAuthenticator(key, identity, async (method, params, mutationId) => {
      if (method === 'ping')
        return { ...identity, eventCursor: await kernel!.request('event.cursor') };
      if (method === 'shutdown') {
        await service!.stopActive();
        shutdownRequested = true;
        return true;
      }
      if (!method.startsWith('desktop.')) throw new Error('UNKNOWN_DESKTOP_METHOD');
      if (method === 'desktop.setPermission') {
        permissionRequests.push(structuredClone(params) as (typeof permissionRequests)[number]);
        if (rejectPermissionSeed) {
          rejectPermissionSeed = false;
          throw new Error('OFFLINE_PERMISSION_SEED_REJECTED');
        }
      }
      if (method === 'desktop.attemptCreateAndStartResourceTask') {
        const input = params as z.infer<typeof CreateAndStartResourceTaskInputSchema>;
        submissions.push(structuredClone(input));
        if (submissions.length === 1) {
          // A genuine concurrent project edit reaches the actor before the stale create.
          await service!.handle('desktop.updateNavigationProject', {
            projectId: projectA.id,
            expectedRevision: projectA.revision,
            name: projectA.name,
            roots,
            primaryRootId: roots[1]!.id,
          });
        }
        const opened = (await service!.handle(
          method,
          params,
          mutationId,
        )) as import('../../apps/desktop/src/shared/types.js').FirstSendAttemptResult;
        if (opened.outcome === 'OPENED' && !droppedAck) {
          droppedAck = true;
          await service!.drain();
          await service!.handle('desktop.updateNavigationProject', {
            projectId: projectB.id,
            expectedRevision: projectB.revision,
            name: projectB.name,
            roots,
            primaryRootId: roots[0]!.id,
          });
          // The task and receipt exist; transport failure must not create a new identity.
          throw new Error('OFFLINE_ACK_LOST_AFTER_COMMIT');
        }
        return opened;
      }
      return service!.handle(method, params, mutationId);
    });
    const pipeName = `horae-${identity.dataDirHash.slice(0, 24)}-${identity.instanceId}`;
    server = await NativePipeServer.open({
      name: pipeName,
      onRequest: (bytes) => auth.handle(bytes),
    });
    writeFileSync(
      endpointPath(dataDir),
      JSON.stringify({
        ...identity,
        pipeName,
        encryptedToken: Buffer.from(await protectSecret(key)).toString('base64'),
      }),
    );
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
    const launched = application;
    launched.process().once('exit', () => {
      for (const stream of launched.process().stdio) stream?.destroy();
    });
    const page = await launched.firstWindow();
    await launched.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]!.webContents.setBackgroundThrottling(false),
    );
    await expect
      .poll(() =>
        page.evaluate(() => window.horae.readDesktop({}).then((value) => value.bootstrap.backend)),
      )
      .toBe('native-pipe');
    await page.evaluate(() => {
      localStorage.setItem('horae.sidebar-width.v4', '{"version":1,"width":999999}');
      localStorage.setItem('horae.dock-width.v5', 'invalid');
    });
    await page.reload();
    const draft = page.getByLabel('任务目标', { exact: true });
    const goal = '保持这份长任务草稿，并明确使用所选项目快照。';
    await draft.fill(goal);
    const originalSize = await launched.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0]!;
      const size = window.getContentSize();
      window.setContentSize(760, size[1]);
      return size;
    });
    const taskNavigation = page.getByRole('complementary', { name: '任务导航', exact: true });
    await expect(taskNavigation).not.toBeVisible();
    await page.keyboard.press('Control+,');
    await expect(page.getByRole('complementary', { name: '设置导航', exact: true })).toBeVisible();
    await page.keyboard.press('Alt+ArrowLeft');
    await expect(draft).toHaveValue(goal);
    await expect(taskNavigation).not.toBeVisible();
    await launched.evaluate(({ BrowserWindow }, [width, height]) => {
      BrowserWindow.getAllWindows()[0]!.setContentSize(width, height);
    }, originalSize);
    await expect(taskNavigation).toBeVisible();
    // Video 2: one window-level left-sidebar control; file/edit/view/help are real menus.
    const chrome = page.getByRole('banner', { name: '窗口工具栏', exact: true });
    await expect(chrome).toBeVisible();
    expect((await chrome.boundingBox())!.y).toBe(0);
    await page.getByRole('button', { name: '收起任务侧栏', exact: true }).click();
    await expect(
      page.getByRole('complementary', { name: '任务导航', exact: true }),
    ).not.toBeVisible();
    await page.keyboard.press('Control+Shift+S');
    await expect(page.getByRole('complementary', { name: '任务导航', exact: true })).toBeVisible();
    await draft.focus();
    await page.getByRole('menuitem', { name: '编辑菜单', exact: true }).click();
    await page.getByRole('menuitem', { name: '全部 Ctrl+A', exact: true }).click();
    await expect(draft).toBeFocused();
    // The menu restores focus locally, then Electron applies selectAll over IPC.
    await expect
      .poll(() =>
        draft.evaluate((element: HTMLTextAreaElement) => [
          element.selectionStart,
          element.selectionEnd,
        ]),
      )
      .toEqual([0, goal.length]);
    await expect(draft).toHaveValue(goal);
    await page.getByRole('menuitem', { name: '应用菜单', exact: true }).click();
    await page.getByRole('menuitem', { name: '设置… Ctrl+,', exact: true }).click();
    await expect(page.getByRole('complementary', { name: '设置导航', exact: true })).toBeVisible();
    await page.getByRole('button', { name: '后退', exact: true }).click();
    await expect(draft).toHaveValue(goal);
    await page.getByRole('button', { name: '前进', exact: true }).click();
    await expect(page.getByRole('complementary', { name: '设置导航', exact: true })).toBeVisible();
    await page.keyboard.press('Alt+ArrowLeft');
    await expect(draft).toHaveValue(goal);
    await page.getByRole('menuitem', { name: '视图菜单', exact: true }).click();
    await page.getByRole('menuitem', { name: '放大', exact: true }).click();
    await expect
      .poll(() =>
        launched.evaluate(({ BrowserWindow }) =>
          BrowserWindow.getAllWindows()[0]!.webContents.getZoomFactor(),
        ),
      )
      .toBeCloseTo(1.1, 2);
    await page.getByRole('menuitem', { name: '视图菜单', exact: true }).click();
    await page.getByRole('menuitem', { name: '实际大小', exact: true }).click();
    await expect
      .poll(() =>
        launched.evaluate(({ BrowserWindow }) =>
          BrowserWindow.getAllWindows()[0]!.webContents.getZoomFactor(),
        ),
      )
      .toBe(1);
    await page.getByRole('menuitem', { name: '帮助菜单', exact: true }).click();
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Escape');
    await expect(page.getByRole('menuitem', { name: '帮助菜单', exact: true })).toBeFocused();
    expect(calls).toBe(0);
    await capture('window-menus-navigation');
    const sidebar = page.getByRole('complementary', { name: '任务导航', exact: true });
    const sidebarHandle = page.getByRole('separator', { name: '调整会话侧栏宽度', exact: true });
    const width = async (element: Locator) => (await element.boundingBox())!.width;
    const scale = (value: number) =>
      page.evaluate(
        (zoom) => document.documentElement.style.setProperty('--app-ui-scale', String(zoom)),
        value,
      );
    const drag = async (handle: Locator, dx: number) => {
      const box = (await handle.boundingBox())!;
      const x = box.x + box.width / 2;
      const y = box.y + 100;
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x + dx, y, { steps: 5 });
    };
    // Source of truth: the usePanelResize options in app.tsx
    // (min 240 / max 560 / default 312, shift step 40 in panel-resize.tsx).
    await expect.poll(() => width(sidebar)).toBeCloseTo(312, 0);
    await sidebarHandle.focus();
    await page.keyboard.press('Home');
    await expect.poll(() => width(sidebar)).toBeCloseTo(240, 0);
    await page.keyboard.press('End');
    await expect.poll(() => width(sidebar)).toBeCloseTo(560, 0);
    await page.keyboard.press('Shift+ArrowLeft');
    await expect.poll(() => width(sidebar)).toBeCloseTo(520, 0);
    let handleBox = (await sidebarHandle.boundingBox())!;
    await page.mouse.move(handleBox.x + handleBox.width / 2, handleBox.y + 100);
    await page.mouse.down();
    await page.mouse.move(handleBox.x - 39, handleBox.y + 100, { steps: 5 });
    await page.keyboard.press('Escape');
    await page.mouse.up();
    await expect.poll(() => width(sidebar)).toBeCloseTo(520, 0);
    expect(
      await page.evaluate(() => JSON.parse(localStorage.getItem('horae.sidebar-width.v4')!).width),
    ).toBe(520);
    handleBox = (await sidebarHandle.boundingBox())!;
    await page.mouse.move(handleBox.x + handleBox.width / 2, handleBox.y + 100);
    await page.mouse.down();
    await page.mouse.move(handleBox.x + handleBox.width / 2 - 200, handleBox.y + 100, { steps: 5 });
    await page.mouse.up();
    await expect.poll(() => width(sidebar)).toBeCloseTo(320, 0);
    await test.step('125% sidebar drag tracks pointer and preserves the collapse threshold', async () => {
      await scale(1.25);
      await expect.poll(() => width(sidebar)).toBeCloseTo(400, 0);
      await drag(sidebarHandle, 80);
      await expect.poll(() => width(sidebar)).toBeCloseTo(480, 0);
      await expect(sidebarHandle).toHaveAttribute('aria-valuenow', '384');
      await page.keyboard.press('Escape');
      await page.mouse.up();
      await expect.poll(() => width(sidebar)).toBeCloseTo(400, 0);
      // 320 - 140/1.25 = 208 layout pixels. Stay above the 204 collapse point.
      await drag(sidebarHandle, -140);
      await expect(sidebarHandle).toHaveAttribute('aria-valuenow', '240');
      await page.keyboard.press('Escape');
      await page.mouse.up();
      await scale(1);
      await expect.poll(() => width(sidebar)).toBeCloseTo(320, 0);
      expect(
        await page.evaluate(
          () => JSON.parse(localStorage.getItem('horae.sidebar-width.v4')!).width,
        ),
      ).toBe(320);
    });
    await expect(draft).toHaveValue(goal);
    await page.getByRole('button', { name: '添加上下文', exact: true }).click();
    await page.getByRole('menuitem', { name: /目标与硬约束/ }).click();
    const dock = page.getByRole('complementary', { name: '目标与硬约束', exact: true });
    expect(
      await page.evaluate(() =>
        Math.abs(
          document.querySelector('.dock-panel-header')!.getBoundingClientRect().top -
            document.querySelector('.topbar')!.getBoundingClientRect().top,
        ),
      ),
    ).toBeLessThan(1);
    const constraint = page.getByLabel('硬约束（每行一条）', { exact: true });
    await constraint.fill('保留原目录；候选需要独立审阅。');
    const dockHandle = page.getByRole('separator', { name: '调整工作面板宽度', exact: true });
    const available = await dock.evaluate((panel) => panel.parentElement!.clientWidth);
    expect(await width(dock)).toBeCloseTo(
      Math.max(520, Math.min(720, Math.round(available * 0.45))),
      0,
    );
    expect(available - (await width(dock))).toBeGreaterThanOrEqual(400);
    await dockHandle.focus();
    await page.keyboard.press('Home');
    await expect.poll(() => width(dock)).toBeCloseTo(520, 0);
    await page.keyboard.press('ArrowLeft');
    await expect.poll(() => width(dock)).toBeCloseTo(530, 0);
    await test.step('90% right dock reserves its layout width and moves in the opposite direction', async () => {
      await scale(0.9);
      await expect.poll(() => width(dock)).toBeCloseTo(477, 0);
      await drag(dockHandle, -72);
      await expect.poll(() => width(dock)).toBeCloseTo(549, 0);
      await expect(dockHandle).toHaveAttribute('aria-valuenow', '610');
      await expect
        .poll(() =>
          dock.evaluate((panel) =>
            getComputedStyle(panel.closest('.workspace')!)
              .getPropertyValue('--workbench-width')
              .trim(),
          ),
        )
        .toBe('610px');
      await page.keyboard.press('Escape');
      await page.mouse.up();
      await scale(1);
      await expect.poll(() => width(dock)).toBeCloseTo(530, 0);
    });
    handleBox = (await dockHandle.boundingBox())!;
    await page.mouse.move(handleBox.x + 3, handleBox.y + 100);
    await page.mouse.down();
    await page.mouse.move(handleBox.x - 80, handleBox.y + 100, { steps: 5 });
    await page.keyboard.press('Escape');
    await page.mouse.up();
    await expect(dock).toBeVisible();
    await expect.poll(() => width(dock)).toBeCloseTo(530, 0);
    await page.getByRole('button', { name: '展开工作面板', exact: true }).click();
    await expect(dockHandle).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect.poll(() => width(dock)).toBeCloseTo(530, 0);
    await page.keyboard.press('Control+,');
    await expect(sidebarHandle).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(dock).toBeVisible();
    await expect(constraint).toHaveValue('保留原目录；候选需要独立审阅。');
    await expect.poll(() => width(sidebar)).toBeCloseTo(320, 0);
    await expect.poll(() => width(dock)).toBeCloseTo(530, 0);
    await capture('resized-workspace');
    await page.keyboard.press('Escape');
    await page.reload();
    await expect(draft).toHaveValue(goal);
    await expect.poll(() => width(sidebar)).toBeCloseTo(320, 0);
    const picker = page.getByRole('button', { name: '选择项目', exact: true });
    await picker.click();
    const projectDialog = page.getByRole('dialog', { name: '选择项目', exact: true });
    await page.getByRole('searchbox', { name: '搜索项目', exact: true }).fill('无匹配 xyz');
    await expect(projectDialog).toContainText('没有匹配的项目');
    await page.keyboard.press('Escape');
    await expect(picker).toBeFocused();
    await picker.click();
    await projectDialog.getByRole('option', { name: /项目 A/ }).click();
    await expect(draft).toHaveValue(goal);
    await picker.click();
    await projectDialog.getByRole('button', { name: '管理当前项目', exact: true }).click();
    await page.getByRole('button', { name: '取消', exact: true }).click();
    await expect(draft).toHaveValue(goal);
    await capture('project-picker-selected');
    expect((await page.evaluate(() => window.horae.readDesktop({}))).total).toBe(0);
    await page.getByRole('button', { name: '发送并开始', exact: true }).click();
    await expect(
      page.getByRole('button', { name: '返回草稿重新选择项目', exact: true }),
    ).toBeVisible();
    expect(calls).toBe(0);
    expect((await page.evaluate(() => window.horae.readDesktop({}))).total).toBe(0);
    expect(submissions[0]!.projectRevision).toBe(projectA.revision);
    await expect(draft).toHaveValue(goal);
    await expect(draft).toHaveJSProperty('readOnly', true);
    await capture('project-version-rejected');
    const refusedPayload = await page.evaluate(() =>
      localStorage.getItem('horae.pending-first-send.v1'),
    );
    await page.evaluate(() => {
      const original = Storage.prototype.setItem;
      Object.defineProperty(window, '__restoreFirstSendStorage', {
        configurable: true,
        value: () => {
          Storage.prototype.setItem = original;
        },
      });
      Storage.prototype.setItem = function (key, value) {
        if (key === 'horae.goal-draft.v1')
          throw new DOMException('Offline goal draft storage fixture', 'QuotaExceededError');
        original.call(this, key, value);
      };
    });
    await page.getByRole('button', { name: '返回草稿重新选择项目', exact: true }).click();
    await expect(draft).toHaveJSProperty('readOnly', true);
    expect(await page.evaluate(() => localStorage.getItem('horae.pending-first-send.v1'))).toBe(
      refusedPayload,
    );
    expect(calls).toBe(0);
    await page.evaluate(() => {
      const fixture = window as Window & { __restoreFirstSendStorage?: () => void };
      fixture.__restoreFirstSendStorage?.();
      delete fixture.__restoreFirstSendStorage;
    });
    await page.getByRole('button', { name: '返回草稿重新选择项目', exact: true }).click();
    await expect(draft).toHaveJSProperty('readOnly', false);
    await expect(draft).toHaveValue(goal);
    await expect(picker).toBeEnabled();
    expect(
      await page.evaluate(() => localStorage.getItem('horae.pending-first-send.v1')),
    ).toBeNull();
    expect(
      await page.evaluate(
        () => JSON.parse(localStorage.getItem('horae.goal-draft.v1')!).value.rootGoal,
      ),
    ).toBe(goal);
    await picker.click();
    await projectDialog.getByRole('option', { name: /项目 B/ }).click();
    await page.getByRole('button', { name: '发送并开始', exact: true }).click();
    await expect(
      page.getByRole('button', { name: '核对并重试首次发送', exact: true }),
    ).toBeEnabled();
    expect(calls).toBe(1);
    await expect(
      page.getByRole('button', { name: '返回草稿重新选择项目', exact: true }),
    ).toHaveCount(0);
    const frozen = await page.evaluate(
      () => JSON.parse(localStorage.getItem('horae.pending-first-send.v1')!).value,
    );
    expect(frozen).toEqual(submissions[1]);
    expect(frozen.projectId).toBe(projectB.id);
    expect(frozen.projectRevision).toBe(projectB.revision);
    await page
      .locator('.project-row')
      .filter({ hasText: projectA.name })
      .getByRole('button')
      .first()
      .click();
    await expect(draft).toHaveValue(goal);
    const pendingProject = page.locator('.project-picker-trigger');
    await expect(pendingProject).toBeDisabled();
    await expect(pendingProject).toContainText('原提交项目待核对');
    await expect(pendingProject).toContainText('原提交 v1');
    await page.keyboard.press('Control+k');
    const searchPalette = page.getByRole('dialog', { name: '搜索与命令', exact: true });
    await expect(searchPalette).toBeVisible();
    await searchPalette
      .getByRole('group', { name: '搜索分类', exact: true })
      .getByRole('button', { name: '操作', exact: true })
      .click();
    await searchPalette
      .getByRole('searchbox', { name: '搜索 Horae：聊天、项目、资料与命令', exact: true })
      .fill('创建项目');
    await expect(searchPalette.getByRole('button', { name: /^创建项目/ })).toBeDisabled();
    await page.keyboard.press('Escape');
    await expect(searchPalette).toHaveCount(0);
    expect(
      await page.evaluate(
        () => JSON.parse(localStorage.getItem('horae.pending-first-send.v1')!).value,
      ),
    ).toEqual(frozen);
    await expect(draft).toHaveValue(goal);
    await expect(pendingProject).toBeDisabled();
    expect(calls).toBe(1);
    await capture('lost-ack-frozen-project');
    await page.getByRole('button', { name: '核对并重试首次发送', exact: true }).click();
    await expect.poll(() => submissions.length).toBe(3);
    expect(submissions[2]).toEqual(submissions[1]);
    const taskId = submissions[1]!.taskId;
    await expect
      .poll(() =>
        page.evaluate(
          (id) =>
            window.horae
              .getUserTask({ taskId: id })
              .then((value) => value?.run?.reason === 'DELIVERED'),
          taskId,
        ),
      )
      .toBe(true);
    const opened = await page.evaluate((id) => window.horae.getUserTask({ taskId: id }), taskId);
    expect(opened!.run).toMatchObject({ state: 'STOPPED', reason: 'DELIVERED', stepsAllocated: 1 });
    expect(opened!.state.candidate).toBeNull();
    expect(opened!.messages).toContainEqual(
      expect.objectContaining({
        role: 'assistant',
        kind: 'answer',
        excerpt: '已使用明确选择的 B 快照。',
      }),
    );
    expect(opened!.projectSnapshot!.id).toBe(roots[1]!.snapshotId);
    expect(opened!.root.hardConstraints[0]!.text).toBe('保留原目录；候选需要独立审阅。');
    expect(opened!.view.budget).toMatchObject({ limit: 100, spent: 1, reserved: 0, unknown: 0 });
    expect((await page.evaluate(() => window.horae.readDesktop({}))).total).toBe(1);
    expect(calls).toBe(1);
    expect(
      await page.evaluate(() => localStorage.getItem('horae.pending-first-send.v1')),
    ).toBeNull();
    await expect(page.locator('.breadcrumb')).toContainText(goal);
    expect(
      (await page.evaluate((id) => window.horae.readDesktop({ taskId: id }), taskId))
        .selectedConversation?.projectId,
    ).toBe(projectB.id);
    await capture('same-task-after-replay');
    const followup = page.getByLabel('后续补充消息', { exact: true });
    await followup.fill('保留当前会话草稿，不派发新请求。');
    const titleMenu = page.getByLabel('当前聊天菜单', { exact: true });
    await titleMenu.click();
    await page.getByRole('menuitem', { name: '重命名', exact: true }).click();
    const rename = page.getByRole('dialog', { name: '重命名聊天', exact: true });
    const renamedTitle = '视频'.repeat(256);
    const titleInput = rename.getByLabel('聊天名称', { exact: true });
    await expect(titleInput).toHaveAttribute('maxlength', '512');
    await titleInput.fill(renamedTitle);
    await page.keyboard.press('Alt+ArrowLeft');
    await expect(rename).toBeVisible();
    await page.keyboard.press('Control+n');
    await expect(rename).toBeVisible();
    await rename.getByRole('button', { name: '保存', exact: true }).click();
    await expect(rename).toHaveCount(0);
    await expect(page.locator('.breadcrumb')).toContainText(renamedTitle);
    await expect(titleMenu).toBeFocused();
    await titleMenu.click();
    await page.keyboard.press('End');
    await expect(page.getByRole('menuitem', { name: '归档', exact: true })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(titleMenu).toBeFocused();
    await expect(followup).toHaveValue('保留当前会话草稿，不派发新请求。');
    const afterRename = await page.evaluate(
      (id) => window.horae.getUserTask({ taskId: id }),
      taskId,
    );
    expect(afterRename!.root).toEqual(opened!.root);
    expect(afterRename!.view.budget).toEqual(opened!.view.budget);
    expect(calls).toBe(1);
    await page.getByRole('menuitem', { name: '视图菜单', exact: true }).click();
    await page.getByRole('menuitem', { name: '文件与修改', exact: true }).click();
    await page.getByText('查看已导入文件与排除范围', { exact: true }).click();
    await page.getByRole('button', { name: '查看快照文件 README.md', exact: true }).click();
    const originalReader = page.getByRole('complementary', {
      name: '快照文件 · README.md',
      exact: true,
    });
    await expect(
      originalReader.getByRole('heading', { name: 'Source B', exact: true }),
    ).toBeVisible();
    const originalResize = page.getByRole('separator', { name: '调整原件阅读器宽度', exact: true });
    await page.keyboard.press('Control+k');
    await expect(searchPalette).toBeVisible();
    await searchPalette
      .getByRole('group', { name: '搜索分类', exact: true })
      .getByRole('button', { name: '文件', exact: true })
      .click();
    await searchPalette
      .getByRole('searchbox', { name: '搜索 Horae：聊天、项目、资料与命令', exact: true })
      .fill('README.md');
    await searchPalette
      .getByRole('region', { name: '文件搜索结果', exact: true })
      .getByRole('button', { name: /^README\.md/ })
      .click();
    const searchReader = page.getByRole('complementary', { name: 'README.md', exact: true });
    await expect(searchReader).toBeVisible();
    await expect(originalReader).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(searchReader).toHaveCount(0);
    await expect(originalReader).toBeVisible();
    await originalResize.focus();
    await page.keyboard.press('Home');
    await expect.poll(() => width(originalReader)).toBeCloseTo(300, 0);
    await page.keyboard.press('ArrowLeft');
    await expect.poll(() => width(originalReader)).toBeCloseTo(310, 0);
    await page.keyboard.press('End');
    const mainBounds = (await page.locator('.main-pane').boundingBox())!;
    await expect
      .poll(async () => (await originalReader.boundingBox())!.x - mainBounds.x)
      .toBeGreaterThanOrEqual(359);
    await originalReader.getByRole('button', { name: '切换文档源码', exact: true }).click();
    expect(await originalReader.locator('.document-reader-source').textContent()).toBe(
      '# Source B\nImmutable B snapshot.\n',
    );
    await capture('resized-original-reader');
    await page.keyboard.press('Escape');
    await expect(originalReader).toHaveCount(0);
    await expect(
      page.getByRole('button', { name: '查看快照文件 README.md', exact: true }),
    ).toBeFocused();
    expect(calls).toBe(1);
    await page.getByRole('button', { name: '关闭工作面板', exact: true }).click();
    await launched.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]!.setSize(760, 840),
    );
    await page.getByRole('menuitem', { name: '视图菜单', exact: true }).click();
    await page.getByRole('menuitem', { name: '文件与修改', exact: true }).click();
    await expect(
      page.getByRole('separator', { name: '调整工作面板宽度', exact: true }),
    ).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
    await capture('narrow-overlay');
    await test.step('keeps OPENED authoritative when its device permission seed fails', async () => {
      await page.getByRole('button', { name: '新任务首页', exact: true }).click();
      await page.getByRole('button', { name: '请求批准', exact: true }).click();
      await page.getByRole('menuitemradio', { name: /^帮我批准/ }).click();
      await expect(page.getByRole('button', { name: '帮我批准', exact: true })).toBeVisible();
      expect(permissionRequests).toHaveLength(0);
      rejectPermissionSeed = true;
      const permissionGoal = '默认权限写入失败时仍打开唯一的已创建任务。';
      await draft.fill(permissionGoal);
      await page.getByRole('button', { name: '发送并开始', exact: true }).click();
      await expect.poll(() => permissionRequests.length).toBe(1);
      expect(submissions).toHaveLength(4);
      const input = submissions[3]!;
      expect(permissionRequests[0]).toMatchObject({
        taskId: input.taskId,
        expectedRevision: 0,
        mode: 'auto',
      });
      expect(submissions.filter((item) => item.requestId === input.requestId)).toHaveLength(1);
      await expect(followup).toBeVisible();
      await expect(page.locator('.breadcrumb')).toContainText(permissionGoal);
      await expect(page.getByText(/任务已创建。默认权限未应用/)).toBeVisible();
      await expect(page.getByText(/未收到首次发送回执/)).toHaveCount(0);
      expect(
        await page.evaluate(() => localStorage.getItem('horae.pending-first-send.v1')),
      ).toBeNull();
      expect((await page.evaluate(() => window.horae.readDesktop({}))).total).toBe(2);
      await service!.drain();
      const created = await page.evaluate(
        (id) => window.horae.getUserTask({ taskId: id }),
        input.taskId,
      );
      expect(created!.root.goal).toBe(permissionGoal);
      expect(created!.run).toMatchObject({ state: 'STOPPED', reason: 'DELIVERED' });
      expect(created!.view.budget).toMatchObject({ limit: 100, spent: 1, reserved: 0, unknown: 0 });
      expect(calls).toBe(2);
      await capture('opened-permission-seed-rejected');

      await page.getByRole('button', { name: '新任务首页', exact: true }).click();
      await page.getByRole('button', { name: '帮我批准', exact: true }).click();
      await page.getByRole('menuitemradio', { name: /^请求批准/ }).click();
      const nextGoal = '上一份任务已确认后，新的首发使用新的身份。';
      await draft.fill(nextGoal);
      await page.getByRole('button', { name: '发送并开始', exact: true }).click();
      await expect.poll(() => submissions.length).toBe(5);
      const nextInput = submissions[4]!;
      expect(nextInput.requestId).not.toBe(input.requestId);
      expect(nextInput.taskId).not.toBe(input.taskId);
      expect(submissions.filter((item) => item.requestId === input.requestId)).toHaveLength(1);
      await expect(page.locator('.breadcrumb')).toContainText(nextGoal);
      expect(
        await page.evaluate(() => localStorage.getItem('horae.pending-first-send.v1')),
      ).toBeNull();
      expect((await page.evaluate(() => window.horae.readDesktop({}))).total).toBe(3);
      await service!.drain();
      expect(calls).toBe(3);
      expect(permissionRequests).toHaveLength(1);
      expect(
        (await page.evaluate((id) => window.horae.getUserTask({ taskId: id }), taskId))!.view
          .budget,
      ).toEqual(opened!.view.budget);
    });
    const closed = launched.waitForEvent('close');
    try {
      await page.evaluate(() => window.horae.shutdownAndExit());
    } catch (error) {
      if (
        !(error instanceof Error) ||
        !error.message.startsWith('page.evaluate: Target page, context or browser has been closed')
      )
        throw error;
    }
    await closed;
    application = undefined;
    expect(shutdownRequested).toBe(true);
  } catch (error) {
    if (application) await capture('failure').catch(() => {});
    throw error;
  } finally {
    if (application) {
      const closed = application.waitForEvent('close');
      await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.close());
      await closed;
    }
    await service?.stopActive().catch(() => {});
    await service?.drain();
    await server?.close();
    await kernel?.close();
    if (existsSync(endpointPath(dataDir))) unlinkSync(endpointPath(dataDir));
    key.fill(0);
    if (
      dirname(resolve(directory)) !== resolve(tmpdir()) ||
      !basename(directory).startsWith('horae-layout-project-')
    )
      throw new Error('UNSAFE_TEST_CLEANUP');
    rmSync(directory, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  }
});
