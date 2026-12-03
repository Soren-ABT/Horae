import { evidenceDirectory } from './helpers/evidence.js';
import { seedHistoricalTask } from '../helpers/desktop-resources.js';
import { test, expect, _electron as electron, type ElectronApplication } from '@playwright/test';
import { createRequire } from 'node:module';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, unlinkSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { KernelClient } from '../../dist/packages/kernel/src/index.js';
import { DesktopService } from '../../dist/packages/control/src/service.js';
import { PipeAuthenticator } from '../../dist/packages/control/src/pipe-auth.js';
import { dataDirectoryHash, endpointPath } from '../../dist/packages/control/src/pipe-server.js';
import { NativePipeServer, protectSecret } from '../../dist/packages/host/src/index.js';
import type { TaskView } from '../../packages/kernel/src/index.js';
import type { UserTaskView } from '../../packages/contracts/src/user-task.js';
import type { NavigationProject, NavigationRoot } from '../../packages/contracts/src/navigation.js';
import type { ProjectSnapshotSummary } from '../../packages/contracts/src/project.js';
import type { ProjectFileQueryScope } from '../../packages/contracts/src/project-file-query.js';

const require = createRequire(import.meta.url);
test('native global search pages registered metadata and opens commands without advancing tasks or replacing their snapshot', async () => {
  test.setTimeout(240000);
  const directory = mkdtempSync(join(tmpdir(), 'horae-search-command-'));
  const dataDir = join(directory, 'runtime'),
    key = randomBytes(32);
  let application: ElectronApplication | undefined, kernel: KernelClient | undefined;
  let service: DesktopService | undefined, server: NativePipeServer | undefined;
  let calls = 0,
    shutdownRequested = false;
  const readCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const evidence = evidenceDirectory('search-command');
  const bodyA = (index: number) =>
    `# Captured A ${String(index).padStart(3, '0')}\nA-only immutable note.\nNEEDLE_ONLY_BODY\n`;
  const knowledgeBody = (index: number) =>
    `# Registered Knowledge ${String(index).padStart(3, '0')}\nFrozen source note ${index}.\nNEEDLE_ONLY_BODY\n`;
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
    const screenshot = await application!.evaluate(async ({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0]!;
      window.webContents.invalidate();
      await window.capturePage(undefined, { stayHidden: true });
      return {
        png: (await window.capturePage(undefined, { stayHidden: true })).toPNG().toString('base64'),
        visible: window.isVisible(),
      };
    });
    expect(screenshot.visible).toBe(false);
    writeFileSync(join(evidence, name + '.png'), Buffer.from(screenshot.png, 'base64'));
  };
  try {
    kernel = await KernelClient.open(dataDir);
    service = new DesktopService(kernel, dataDir, () => {}, undefined, true, {
      modelFetch: async () => {
        calls++;
        const proposal = JSON.stringify({
          version: 1,
          kind: 'candidate',
          message: 'One offline delivered result. Search must not start another turn.',
          frontier: { summary: 'Do not advance from search.', nextSteps: [], unresolved: [] },
        });
        return new Response(
          [
            { type: 'response.output_text.delta', delta: proposal },
            {
              type: 'response.completed',
              response: {
                status: 'completed',
                model: 'offline-search',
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
            .map((value) => `data: ${JSON.stringify(value)}\n\n`)
            .join(''),
          { headers: { 'content-type': 'text/event-stream' } },
        );
      },
    });
    const sourceA = join(directory, 'project-a'),
      sourceB = join(directory, 'project-b'),
      knowledgeSource = join(directory, 'knowledge');
    for (const path of [sourceA, sourceB, knowledgeSource]) mkdirSync(path);
    for (let index = 0; index < 64; index++) {
      writeFileSync(
        join(sourceA, `project-file-${String(index).padStart(3, '0')}.md`),
        bodyA(index),
      );
      writeFileSync(
        join(knowledgeSource, `search-note-${String(index).padStart(3, '0')}.md`),
        knowledgeBody(index),
      );
    }
    writeFileSync(
      join(sourceB, 'replacement-only.md'),
      '# Source B\nA later navigation primary; never the existing task snapshot.\n',
    );
    const snapshotA = (await service.handle('desktop.importProjectSnapshot', {
      rootPath: sourceA,
    })) as ProjectSnapshotSummary;
    const snapshotB = (await service.handle('desktop.importProjectSnapshot', {
      rootPath: sourceB,
    })) as ProjectSnapshotSummary;
    await service.handle('desktop.importKnowledgeCollection', {
      rootPath: knowledgeSource,
      label: 'Search registered knowledge',
    });
    const roots: NavigationRoot[] = [
      { id: 'primary-a', path: sourceA, label: 'Original A', snapshotId: snapshotA.id },
      { id: 'secondary-b', path: sourceB, label: 'Later B', snapshotId: snapshotB.id },
    ];
    const projects: NavigationProject[] = [];
    for (let index = 0; index < 64; index++)
      projects.push(
        (await service.handle('desktop.createNavigationProject', {
          id: `search-project-${String(index).padStart(3, '0')}`,
          name: `Search project ${String(index).padStart(3, '0')}`,
          roots,
          primaryRootId: 'primary-a',
        })) as NavigationProject,
      );
    await service.handle('desktop.saveConnection', {
      id: 'search-model',
      provider: 'openai',
      model: 'offline-search',
      label: 'Offline search fixture',
      apiKey: 'OFFLINE-FAKE-SEARCH',
    });
    const zero = { numerator: 0, denominator: 1 };
    const priceProfile = {
      id: 'search-price',
      revision: 1,
      provider: 'openai' as const,
      model: 'offline-search',
      usageProfile: 'openai-responses-text-v1' as const,
      currency: 'USD' as const,
      unit: 'microUSD' as const,
      requestShape: 'text-single-standard-no-tools-v1' as const,
      rates: {
        input: zero,
        cachedInput: zero,
        output: zero,
        cacheWriteShort: zero,
        cacheWriteLong: zero,
      },
      fixedRequestMicroUsd: 10,
      inputTokenCeiling: 100000,
      outputTokenCeiling: 1000,
      provenance: {
        kind: 'user-configured' as const,
        reference: 'Offline protocol fixture, no paid API or provider tariff claim.',
      },
    };
    const tasks: TaskView[] = [];
    for (let index = 0; index < 64; index++)
      tasks.push(
        (await seedHistoricalTask(kernel!, {
          title: `Search conversation ${String(index).padStart(3, '0')}`,
          mode: 'general',
          goal: `Preserve immutable source A for conversation ${index}.`,
          connectionId: 'search-model',
          connectionRevision: 1,
          budgetMicroUsd: 1000,
          maxOutputTokens: 1000,
          priceProfile,
          projectSnapshotId: snapshotA.id,
        })) as TaskView,
      );
    const taskId = tasks[63]!.task.id,
      project = projects[63]!;
    await service.handle('desktop.updateConversation', {
      taskId,
      expectedRevision: 1,
      projectId: project.id,
    });
    await service.handle('desktop.startUserTask', {
      taskId,
      expectedRevision: tasks[63]!.task.revision,
      maxSteps: 1,
    });
    await service.drain();
    expect(calls).toBe(1);
    const baseline = (await service.handle('desktop.userTask', { taskId })) as UserTaskView;
    // Current SINGLE delivery ends its run without parking a chat in human review.
    expect(baseline.run).toMatchObject({
      state: 'STOPPED',
      reason: 'DELIVERED',
      stepsAllocated: 1,
    });
    expect(baseline.state.candidate).toBeNull();
    expect(baseline.messages).toContainEqual(
      expect.objectContaining({
        role: 'assistant',
        kind: 'answer',
        excerpt: 'One offline delivered result. Search must not start another turn.',
      }),
    );
    expect(baseline.view.budget).toMatchObject({ spent: 10, reserved: 0, unknown: 0 });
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
      if (
        [
          'desktop.queryNavigationIndex',
          'desktop.queryKnowledgeLibrary',
          'desktop.queryProjectFileNames',
          'desktop.read',
          'desktop.snapshot',
        ].includes(method)
      )
        readCalls.push({ method, params: structuredClone(params) as Record<string, unknown> });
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
    // Complete the one-time compatibility migration before the UI read-only baseline.
    await service!.handle('desktop.initializeModelResources');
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
    const initialPage = await page.evaluate(() => window.horae.readDesktop({}));
    expect(initialPage.total).toBe(64);
    expect(initialPage.navigation.conversations).toHaveLength(20);
    expect(initialPage.nextCursor).toMatchObject({ offset: 20 });
    expect(initialPage.bootstrap).not.toHaveProperty('tasks');
    const eventsBefore = await kernel.events();
    const frameGeometry = await page.evaluate(() => {
      const bounds = (selector: string) => {
        const rect = document.querySelector(selector)?.getBoundingClientRect();
        return rect ? { top: rect.top, bottom: rect.bottom, height: rect.height } : null;
      };
      return {
        viewport: innerHeight,
        scrollY,
        documentHeight: document.scrollingElement!.scrollHeight,
        shell: bounds('.app-shell'),
        sidebar: bounds('.sidebar'),
        workspace: bounds('.workspace'),
        composer: bounds('.chat-composer-dock'),
        profile: bounds('.profile-trigger'),
      };
    });
    writeFileSync(join(evidence, 'frame-geometry.json'), JSON.stringify(frameGeometry, null, 2));
    await capture('many-projects-frame');
    expect(frameGeometry.sidebar!.bottom).toBeLessThanOrEqual(frameGeometry.viewport + 1);
    expect(frameGeometry.sidebar!.top).toBeGreaterThanOrEqual(0);
    expect(frameGeometry.workspace!.top).toBeGreaterThanOrEqual(0);
    expect(frameGeometry.workspace!.bottom).toBeLessThanOrEqual(frameGeometry.viewport + 1);
    expect(frameGeometry.composer!.bottom).toBeLessThanOrEqual(frameGeometry.viewport + 1);
    expect(frameGeometry.profile!.bottom).toBeLessThanOrEqual(frameGeometry.viewport + 1);
    const welcomeDraft = page.getByLabel('任务目标', { exact: true });
    await welcomeDraft.fill('欢迎页未发送草稿，应在搜索项目后保留。');
    const palette = page.getByRole('dialog', { name: '搜索与命令', exact: true });
    const search = palette.getByRole('searchbox', {
      name: '搜索 Horae：聊天、项目、资料与命令',
      exact: true,
    });
    const openSearch = async (category: string, query: string) => {
      await page.keyboard.press('Control+k');
      await expect(palette).toBeVisible();
      await palette
        .getByRole('group', { name: '搜索分类', exact: true })
        .getByRole('button', { name: category, exact: true })
        .click();
      await search.fill(query);
    };
    const loadAll = async (category: string, count = 64) => {
      const group = palette.getByRole('region', { name: `${category}搜索结果`, exact: true });
      await expect(group.locator('[data-search-result]')).toHaveCount(20);
      for (let expected = 40; expected < count + 20; expected += 20) {
        await group.getByRole('button', { name: `载入更多${category}`, exact: true }).click();
        await expect(group.locator('[data-search-result]')).toHaveCount(Math.min(expected, count));
      }
      await expect(palette.getByLabel(`${count} 个结果`, { exact: true })).toHaveText(
        String(count),
      );
      await expect(
        group.getByRole('button', { name: `载入更多${category}`, exact: true }),
      ).toHaveCount(0);
      return group;
    };
    await openSearch('全部', '');
    await expect(palette.locator('[data-search-result^="conversation:"]').first()).toBeVisible();
    const visibleOrder = palette.locator('[data-search-result]:enabled');
    await search.focus();
    await search.press('ArrowDown');
    await expect(visibleOrder.nth(0)).toBeFocused();
    await expect(visibleOrder.nth(0)).toHaveCSS('outline-style', 'none');
    await page.keyboard.press('ArrowDown');
    await expect(visibleOrder.nth(1)).toBeFocused();
    await page.keyboard.press('Escape');
    await openSearch('聊天', 'Search conversation');
    const conversations = await loadAll('聊天');
    await capture('conversation-pages');
    await conversations.getByRole('button', { name: /^Search conversation 063/ }).click();
    await expect(palette).toHaveCount(0);
    const draft = page.getByLabel('后续补充消息', { exact: true });
    await draft.fill('现有任务草稿：搜索和命令不能提交这句话。');
    const taskFrameGeometry = await page.evaluate(() => {
      const bounds = (selector: string) => {
        const rect = document.querySelector(selector)?.getBoundingClientRect();
        return rect ? { top: rect.top, bottom: rect.bottom, height: rect.height } : null;
      };
      return {
        viewport: innerHeight,
        scrollY,
        documentHeight: document.scrollingElement!.scrollHeight,
        sidebar: bounds('.sidebar'),
        workspace: bounds('.workspace'),
        composer: bounds('.chat-composer-dock'),
        profile: bounds('.profile-trigger'),
      };
    });
    writeFileSync(
      join(evidence, 'task-frame-geometry.json'),
      JSON.stringify(taskFrameGeometry, null, 2),
    );
    expect(taskFrameGeometry.sidebar!.bottom).toBeLessThanOrEqual(taskFrameGeometry.viewport + 1);
    expect(taskFrameGeometry.sidebar!.top).toBeGreaterThanOrEqual(0);
    expect(taskFrameGeometry.workspace!.top).toBeGreaterThanOrEqual(0);
    expect(taskFrameGeometry.sidebar!.height).toBeLessThanOrEqual(taskFrameGeometry.viewport);
    expect(taskFrameGeometry.scrollY).toBe(0);
    expect(taskFrameGeometry.documentHeight).toBeLessThanOrEqual(taskFrameGeometry.viewport + 2);
    expect(taskFrameGeometry.workspace!.bottom).toBeLessThanOrEqual(taskFrameGeometry.viewport + 1);
    expect(taskFrameGeometry.composer!.top).toBeGreaterThanOrEqual(0);
    expect(taskFrameGeometry.composer!.bottom).toBeLessThanOrEqual(taskFrameGeometry.viewport + 1);
    expect(taskFrameGeometry.profile!.bottom).toBeLessThanOrEqual(taskFrameGeometry.viewport + 1);
    await openSearch('操作', '运行记录');
    await expect(
      palette
        .getByRole('region', { name: '快捷操作', exact: true })
        .getByRole('button', { name: /^运行记录/ }),
    ).toBeEnabled();
    await search.press('Control+Enter');
    await expect(palette).toBeVisible();
    await expect(page.getByRole('complementary', { name: '运行记录', exact: true })).toHaveCount(0);
    const compositionEnterPrevented = await search.evaluate((input) => {
      const event = new KeyboardEvent('keydown', {
        key: 'Enter',
        code: 'Enter',
        keyCode: 229,
        isComposing: true,
        bubbles: true,
        cancelable: true,
      });
      input.dispatchEvent(event);
      return event.defaultPrevented;
    });
    expect(compositionEnterPrevented).toBe(true);
    await expect(palette).toBeVisible();
    await expect(page.getByRole('complementary', { name: '运行记录', exact: true })).toHaveCount(0);
    await search.press('ArrowDown');
    await page.keyboard.press('Enter');
    const runDock = page.getByRole('complementary', { name: '运行记录', exact: true });
    await expect(runDock).toBeVisible();
    await expect(draft).toHaveValue('现有任务草稿：搜索和命令不能提交这句话。');
    await draft.focus();
    await openSearch('全部', '无匹配 xyz');
    await expect(palette.getByText('没有匹配的结果', { exact: true })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(palette).toHaveCount(0);
    await expect(runDock).toBeVisible();
    await expect(draft).toBeFocused();
    expect(calls).toBe(1);
    expect(((await service.handle('desktop.userTask', { taskId })) as UserTaskView).view).toEqual(
      baseline.view,
    );
    expect(await kernel.events()).toEqual(eventsBefore);
    await capture('command-preserves-task');
    await page.keyboard.press('Control+,');
    const settingsSearch = page.getByRole('searchbox', { name: '搜索设置分类', exact: true });
    await expect(settingsSearch).toBeVisible();
    await openSearch('项目', 'Search project 063');
    await expect(palette.getByRole('region', { name: '项目搜索结果', exact: true })).toContainText(
      'Search project 063',
    );
    await capture('settings-global-search');
    await page.keyboard.press('Escape');
    await expect(settingsSearch).toBeVisible();
    await expect(settingsSearch).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(runDock).toBeVisible();
    await expect(draft).toHaveValue('现有任务草稿：搜索和命令不能提交这句话。');
    await page.getByRole('button', { name: '关闭工作面板', exact: true }).click();
    await openSearch('资料空间', 'search-note-');
    const knowledge = await loadAll('资料空间');
    await knowledge.getByRole('button', { name: /^search-note-063\.md/ }).click();
    const knowledgeReader = page.getByRole('complementary', {
      name: 'search-note-063.md',
      exact: true,
    });
    await expect(knowledgeReader).toBeVisible();
    await knowledgeReader.getByRole('button', { name: '切换文档源码', exact: true }).click();
    expect(await knowledgeReader.locator('.document-reader-source').textContent()).toBe(
      knowledgeBody(63),
    );
    await page.keyboard.press('Escape');
    await openSearch('资料空间', 'NEEDLE_ONLY_BODY');
    await expect(
      palette.getByRole('region', { name: '资料空间搜索结果', exact: true }),
    ).toContainText('没有匹配的资料空间');
    await page.keyboard.press('Escape');
    await openSearch('项目', 'Search project');
    const projectResults = await loadAll('项目');
    await projectResults.getByRole('button', { name: /^Search project 063/ }).click();
    await expect(page.getByLabel('任务目标', { exact: true })).toHaveValue(
      '欢迎页未发送草稿，应在搜索项目后保留。',
    );
    await welcomeDraft.focus();
    await openSearch('文件', 'project-file-');
    const files = await loadAll('文件');
    await capture('project-file-pages');
    await files.getByRole('button', { name: /^project-file-063\.md/ }).click();
    const fileReader = page.getByRole('complementary', {
      name: 'project-file-063.md',
      exact: true,
    });
    await expect(fileReader).toBeVisible();
    await fileReader.getByRole('button', { name: '切换文档源码', exact: true }).click();
    expect(await fileReader.locator('.document-reader-source').textContent()).toBe(bodyA(63));
    await fileReader.getByText('文件信息与保存版本', { exact: true }).click();
    await expect(fileReader).toContainText('项目主来源快照');
    await expect(fileReader).toContainText(snapshotA.id);
    await openSearch('资料空间', 'search-note-061');
    await palette
      .getByRole('region', { name: '资料空间搜索结果', exact: true })
      .getByRole('button', { name: /^search-note-061\.md/ })
      .click();
    const replacementReader = page.getByRole('complementary', {
      name: 'search-note-061.md',
      exact: true,
    });
    await expect(replacementReader).toBeVisible();
    await expect(fileReader).toHaveCount(0);
    await expect(
      replacementReader.getByRole('button', { name: '关闭资料预览', exact: true }),
    ).toBeFocused();
    await replacementReader.getByRole('button', { name: '切换文档源码', exact: true }).click();
    expect(await replacementReader.locator('.document-reader-source').textContent()).toBe(
      knowledgeBody(61),
    );
    await page.keyboard.press('Escape');
    await expect(replacementReader).toHaveCount(0);
    await expect(welcomeDraft).toBeFocused();
    const updated = (await service.handle('desktop.updateNavigationProject', {
      projectId: project.id,
      expectedRevision: project.revision,
      primaryRootId: 'secondary-b',
    })) as NavigationProject;
    await page.getByLabel('应用菜单', { exact: true }).click();
    await page.getByRole('menuitem', { name: '刷新状态', exact: true }).click();
    await page.keyboard.press('Escape');
    await openSearch('聊天', 'Search conversation 063');
    await palette
      .getByRole('region', { name: '聊天搜索结果', exact: true })
      .getByRole('button', { name: /^Search conversation 063/ })
      .click();
    await expect(draft).toHaveValue('现有任务草稿：搜索和命令不能提交这句话。');
    await openSearch('文件', 'project-file-063');
    await palette
      .getByRole('region', { name: '文件搜索结果', exact: true })
      .getByRole('button', { name: /^project-file-063\.md/ })
      .click();
    await expect(fileReader).toBeVisible();
    await fileReader.getByRole('button', { name: '切换文档源码', exact: true }).click();
    expect(await fileReader.locator('.document-reader-source').textContent()).toBe(bodyA(63));
    await fileReader.getByText('文件信息与保存版本', { exact: true }).click();
    await expect(fileReader).toContainText('任务绑定快照');
    await expect(fileReader).toContainText(snapshotA.id);
    await expect(fileReader).toContainText(createHash('sha256').update(bodyA(63)).digest('hex'));
    await capture('task-keeps-original-snapshot');
    await openSearch('操作', '运行记录');
    await palette
      .getByRole('region', { name: '快捷操作', exact: true })
      .getByRole('button', { name: /^运行记录/ })
      .click();
    await expect(palette).toHaveCount(0);
    await expect(fileReader).toHaveCount(0);
    await expect(runDock).toBeVisible();
    await expect(draft).toHaveValue('现有任务草稿：搜索和命令不能提交这句话。');
    await capture('reader-command-opens-real-panel');
    const taskScope: ProjectFileQueryScope = {
      kind: 'task',
      taskId,
      snapshotId: snapshotA.id,
      manifestHash: snapshotA.manifestHash,
    };
    const taskFiles = await page.evaluate(
      (scope) => window.horae.queryProjectFileNames({ scope, query: 'replacement-only' }),
      taskScope,
    );
    expect(taskFiles.total).toBe(0);
    const navScope: ProjectFileQueryScope = {
      kind: 'navigation',
      projectId: updated.id,
      projectRevision: updated.revision,
      rootId: 'secondary-b',
      snapshotId: snapshotB.id,
      manifestHash: snapshotB.manifestHash,
    };
    expect(
      (
        await page.evaluate(
          (scope) => window.horae.queryProjectFileNames({ scope, query: 'replacement-only' }),
          navScope,
        )
      ).items[0]!.path,
    ).toBe('replacement-only.md');
    for (const [method, query] of [
      ['desktop.queryNavigationIndex', 'Search conversation'],
      ['desktop.queryNavigationIndex', 'Search project'],
      ['desktop.queryKnowledgeLibrary', 'search-note-'],
      ['desktop.queryProjectFileNames', 'project-file-'],
    ] as const) {
      expect(
        readCalls.some(
          (call) =>
            call.method === method &&
            call.params.query === query &&
            (call.params.cursor as { offset: number } | undefined)?.offset === 60,
        ),
      ).toBe(true);
    }
    expect(
      readCalls.some(
        (call) =>
          call.method === 'desktop.queryProjectFileNames' &&
          (call.params.scope as ProjectFileQueryScope | undefined)?.kind === 'task',
      ),
    ).toBe(true);
    expect(calls).toBe(1);
    expect(readCalls.some((call) => call.method === 'desktop.read')).toBe(true);
    expect(readCalls.some((call) => call.method === 'desktop.snapshot')).toBe(false);
    const final = await page.evaluate((id) => window.horae.getUserTask({ taskId: id }), taskId);
    expect(final!.view).toEqual(baseline.view);
    expect(final!.projectSnapshot!.id).toBe(snapshotA.id);
    expect(final!.totalMessages).toBe(baseline.totalMessages);
    expect(final!.totalReviews).toBe(0);
    expect(final!.view.evidence).toHaveLength(0);
    expect((await page.evaluate(() => window.horae.readDesktop({}))).total).toBe(64);
    await test.step('read and distinguish long conversation titles without entering rename', async () => {
      const prefix =
        '社区口述史小组十二月志愿者访谈，讨论访谈对象招募、场地准备、同意书和现场记录后的第二轮校对，分别核对';
      const titles = [prefix + '周末设备清单', prefix + '工作日值班表'];
      const peers = [tasks[0]!.task.id, tasks[1]!.task.id];
      for (const [index, id] of peers.entries())
        await page.evaluate((input) => window.horae.updateConversation(input), {
          taskId: id,
          expectedRevision: 1,
          pinned: true,
          title: titles[index]!,
        });
      await page.reload();
      const sidebar = page.getByRole('complementary', { name: '任务导航', exact: true });
      const rows = titles.map((name) => sidebar.getByRole('button', { name, exact: true }));
      await rows[0]!.click();
      await launched.evaluate(({ BrowserWindow }) => {
        BrowserWindow.getAllWindows()[0]!.setSize(1140, 850);
      });
      await expect(page.locator('.breadcrumb')).toHaveText(titles[0]!);
      await capture('long-titles-sidebar');
      const secondChat = sidebar
        .locator('.conversation-row')
        .filter({ has: page.getByRole('button', { name: titles[1]!, exact: true }) });
      await rows[1]!.hover({ position: { x: 24, y: 14 } });
      const preview = secondChat.getByRole('tooltip').filter({ hasText: titles[1]! });
      await expect(preview).toBeVisible();
      await secondChat.getByRole('button', { name: '归档聊天', exact: true }).hover();
      await expect(preview).toBeHidden();
      await expect(
        secondChat.getByRole('tooltip', { name: '归档聊天', exact: true }),
      ).toBeVisible();
      await page.locator('.breadcrumb').hover();
      for (const [index, row] of rows.entries()) {
        const tail = row.locator('.conversation-label-tail');
        await expect(tail).toHaveText(titles[index]!.slice(-6));
        expect(await tail.evaluate((el) => el.clientWidth >= el.scrollWidth)).toBe(true);
      }
      await expect(rows[0]!).toHaveAttribute('aria-current', 'page');
      // Change input modality and tab back onto the next title, without selecting it yet.
      await rows[1]!.focus();
      await page.keyboard.press('Tab');
      await page.keyboard.press('Shift+Tab');
      await expect(rows[1]!).toBeFocused();
      await expect(rows[0]!).toHaveAttribute('aria-current', 'page');
      expect(
        await rows[1]!.evaluate((el) => {
          const text = document.createRange();
          text.selectNodeContents(el);
          const rect = el.getBoundingClientRect();
          return Array.from(text.getClientRects()).every(
            (line) =>
              line.left >= rect.left - 1 &&
              line.right <= rect.right + 1 &&
              line.top >= rect.top - 1 &&
              line.bottom <= rect.bottom + 1,
          );
        }),
      ).toBe(true);
      await capture('long-titles-keyboard');
      // Remain on the same focused title beyond the pointer hover delay, then change modality.
      await page.waitForTimeout(550);
      await expect(preview).toBeHidden();
      await rows[1]!.hover({ position: { x: 24, y: 14 } });
      await expect(preview).toBeVisible();
      await page.locator('.breadcrumb').hover();
      await expect(preview).toBeHidden();
      await rows[1]!.press('Enter');
      await expect(page.locator('.breadcrumb')).toHaveText(titles[1]!);
      await expect(rows[1]!).toHaveAttribute('aria-current', 'page');
      await expect(rows[0]!).not.toHaveAttribute('aria-current', 'page');
      const titleMenu = page.getByLabel('当前聊天菜单', { exact: true });
      await titleMenu.press('Enter');
      await expect(
        page.getByRole('menu', { name: '当前聊天操作' }).getByText(titles[1]!, { exact: true }),
      ).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(titleMenu).toBeFocused();
      expect(calls).toBe(1);
    });
    const closed = application.waitForEvent('close');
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
      !basename(directory).startsWith('horae-search-command-')
    )
      throw new Error('UNSAFE_TEST_CLEANUP');
    rmSync(directory, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  }
});
