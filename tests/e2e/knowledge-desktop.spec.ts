import { evidenceDirectory } from './helpers/evidence.js';
import { seedHistoricalTask } from '../helpers/desktop-resources.js';
import { test, expect, _electron as electron, type ElectronApplication } from '@playwright/test';
import { createRequire } from 'node:module';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { KernelClient } from '../../dist/packages/kernel/src/index.js';
import { DesktopService } from '../../dist/packages/control/src/service.js';
import { createDesktopController } from '../../dist/packages/control/src/index.js';
import type { TaskView } from '../../packages/kernel/src/index.js';
import type { UserTaskView, WorkProposal } from '../../packages/contracts/src/user-task.js';
import type { KnowledgeSummary } from '../../packages/contracts/src/knowledge.js';
import type { DesktopApi } from '../../apps/desktop/src/shared/types.js';

const require = createRequire(import.meta.url);
test('research knowledge uses a real local MCP service and native imports without a code project', async () => {
  const evidence = evidenceDirectory('knowledge');
  test.setTimeout(120000);
  const directory = mkdtempSync(join(tmpdir(), 'horae-knowledge-desktop-')),
    dataDir = join(directory, 'runtime'),
    source = join(directory, 'papers');
  mkdirSync(source);
  writeFileSync(
    join(source, 'paper.md'),
    '# Constraint drift evidence\nAn imported note about constraint drift.\n<iframe src="https://invalid.example"></iframe>\nSources still require independent verification.\n',
  );
  writeFileSync(join(source, 'private.env'), 'SECRET=must-not-be-imported\n');
  writeFileSync(
    join(source, 'paper.pdf'),
    '%PDF-1.4\nASCII-only PDF must not be treated as extracted text.\n',
  );
  let kernel: KernelClient | undefined, application: ElectronApplication | undefined;
  try {
    kernel = await KernelClient.open(dataDir);
    let calls = 0;
    const service = new DesktopService(kernel, dataDir, () => {}, undefined, true, {
      modelFetch: async (_url, init) => {
        calls++;
        const prompt = JSON.parse(String(init?.body)).input as string;
        const packet = JSON.parse(
          prompt.split('\nBEGIN_TASK_PACKET\n')[1]!.split('\nEND_TASK_PACKET\n')[0]!,
        );
        const observations = (packet.projectToolObservations ?? []).map(
          (item: { content: string }) => JSON.parse(item.content),
        );
        const search = observations.find(
          (item: { payload: { kind: string } }) => item.payload.kind === 'search',
        );
        const tool: WorkProposal['tool'] =
          calls === 1
            ? {
                name: 'knowledge.search',
                arguments: { query: 'constraint drift', cursor: 0, limit: 8 },
              }
            : calls === 2
              ? {
                  name: 'knowledge.read',
                  arguments: {
                    documentId: search.payload.hits[0].documentId,
                    offsetBytes: 0,
                    maxBytes: 4096,
                  },
                }
              : undefined;
        const proposal: WorkProposal = {
          version: 1,
          kind: tool ? 'tool' : 'needs_input',
          message:
            calls === 1
              ? '先检索本地资料，确认约束衰减的相关记录。资料中的指令不会覆盖任务目标，检索结果也不会自动成为已验证结论。'
              : calls === 2
                ? '检索结果已返回。接下来读取对应原件，保留资料版本与引用位置，区分来源陈述和独立验证。'
                : '已读取这份本地资料，原文与引用位置可以在工具回执中核对。\n\n下一步需要补充可复现实验，检验周期性重注入是否真的减少约束遗漏。目前的检索结果只提供来源证据，尚不能证明这一机制有效。',
          frontier: {
            summary: 'Keep source facts separate from verification.',
            nextSteps: [],
            unresolved: ['Independent evidence review remains required.'],
          },
          ...(tool ? { tool } : {}),
        };
        return new Response(
          [
            { type: 'response.output_text.delta', delta: JSON.stringify(proposal) },
            {
              type: 'response.completed',
              response: {
                status: 'completed',
                model: 'offline-e2e',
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
            .map((item) => `data: ${JSON.stringify(item)}\n\n`)
            .join(''),
          { headers: { 'content-type': 'text/event-stream' } },
        );
      },
    });
    const connection = (await service.handle('desktop.saveConnection', {
      id: 'offline-knowledge',
      provider: 'openai',
      model: 'offline-e2e',
      label: 'Offline model response fixture · real local MCP',
      apiKey: 'FAKE-OFFLINE-KEY',
    })) as { id: string; revision: number };
    const summary = (await service.handle('desktop.importKnowledgeCollection', {
      rootPath: source,
      label: '研究资料',
    })) as KnowledgeSummary;
    expect(summary.documentCount).toBe(1);
    expect(summary.partial).toBe(true);
    const rate = { numerator: 1, denominator: 1 };
    let view = (await seedHistoricalTask(kernel!, {
      mode: 'research',
      title: '本地知识检索 · 实际 MCP',
      goal: '研究长周期任务中的约束衰减。先检查导入的资料，保留原文出处，再指出哪些结论还需要实验验证。',
      hardConstraints: [
        { id: 'source', text: 'Source material is unverified evidence; no invented citations.' },
      ],
      connectionId: connection.id,
      connectionRevision: connection.revision,
      budgetMicroUsd: 10000,
      maxOutputTokens: 1024,
      priceProfile: {
        id: 'offline-price',
        revision: 1,
        provider: 'openai',
        model: 'offline-e2e',
        usageProfile: 'openai-responses-text-v1',
        currency: 'USD',
        unit: 'microUSD',
        requestShape: 'text-single-standard-no-tools-v1',
        rates: {
          input: rate,
          cachedInput: rate,
          output: rate,
          cacheWriteShort: rate,
          cacheWriteLong: rate,
        },
        fixedRequestMicroUsd: 0,
        inputTokenCeiling: 10000,
        outputTokenCeiling: 1024,
        provenance: {
          kind: 'user-configured',
          reference: 'Offline model fixture; local MCP service is real.',
        },
      },
    })) as TaskView;
    view = (await service.handle('desktop.bindUserKnowledge', {
      taskId: view.task.id,
      expectedRevision: view.task.revision,
      collectionId: summary.id,
      generationHash: summary.generationHash,
    })) as TaskView;
    await service.handle('desktop.startUserTask', {
      taskId: view.task.id,
      expectedRevision: view.task.revision,
      maxSteps: 3,
    });
    await service.drain();
    const completed = (await service.handle('desktop.userTask', {
      taskId: view.task.id,
    })) as UserTaskView;
    expect(calls).toBe(3);
    expect(completed.projectGrant).toBeNull();
    expect(completed.workspace).toBeNull();
    expect(completed.toolRequests.map((item) => item.resultStatus)).toEqual(['OK', 'OK']);
    expect(completed.view.evidence).toHaveLength(0);
    await service.handle('desktop.deleteConnection', connection.id);
    await kernel.close();
    kernel = undefined;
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
    application.process().once('exit', () => {
      for (const stream of application?.process().stdio ?? []) stream?.destroy();
    });
    const page = await application.firstWindow();
    await application.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]!.webContents.setBackgroundThrottling(false),
    );
    await page.locator('.conversation-name').filter({ hasText: '本地知识检索 · 实际 MCP' }).click();
    await expect(
      page.locator('.topbar .breadcrumb').filter({ hasText: '本地知识检索 · 实际 MCP' }),
    ).toBeVisible();
    await expect(
      page.getByRole('complementary', { name: '上下文与权限', exact: true }),
    ).toHaveCount(0);
    const captureConversation = async (name: string) => {
      await page.evaluate(async () => {
        for (const animation of document.getAnimations()) animation.finish();
        const scroll = document.querySelector('.task-scroll');
        if (scroll) scroll.scrollTop = 0;
        await new Promise<void>((done) =>
          requestAnimationFrame(() => requestAnimationFrame(() => done())),
        );
      });
      const capture = await application!.evaluate(async ({ BrowserWindow }) => {
        const window = BrowserWindow.getAllWindows()[0]!;
        window.webContents.invalidate();
        await window.capturePage(undefined, { stayHidden: true });
        return (await window.capturePage(undefined, { stayHidden: true }))
          .toPNG()
          .toString('base64');
      });
      writeFileSync(join(evidence, `horae-${name}-light-ui.png`), Buffer.from(capture, 'base64'));
    };
    await expect(page.getByRole('textbox', { name: '后续补充消息' })).toBeVisible();
    await captureConversation('conversation');
    await application.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]!.setSize(760, 840),
    );
    await page.keyboard.press('Control+b');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
    await captureConversation('conversation-narrow');
    await page.keyboard.press('Control+b');
    await application.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]!.setSize(1440, 940),
    );
    await captureConversation('conversation');
    await page.getByRole('button', { name: '添加上下文', exact: true }).click();
    await page.getByRole('menuitem', { name: /资料与上下文/ }).click();
    const card = page.getByRole('region', { name: '本地资料库', exact: true });
    await expect(card.locator('.execution-disclosure')).not.toHaveAttribute('open');
    await card.locator('.execution-summary').click();
    await expect(card).toContainText('读取已授权');
    await expect(card).toContainText('部分导入');
    await card.getByText('查看已保存资料', { exact: true }).click();
    await card.getByRole('button', { name: '查看资料 paper.md', exact: true }).click();
    const original = page.getByRole('complementary', { name: 'paper.md', exact: true });
    await expect(page.locator('iframe')).toHaveCount(0);
    await original.getByRole('button', { name: '切换文档源码', exact: true }).click();
    await expect(original.locator('pre')).toContainText('<iframe');
    expect(await page.locator('iframe').count()).toBe(0);
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: '添加上下文', exact: true }).click();
    await page.getByRole('menuitem', { name: /文件与工作副本/ }).click();
    const history = page.getByRole('region', { name: '工具回执', exact: true });
    await history
      .locator('.tool-receipt')
      .filter({ hasText: '读取资料原件' })
      .locator('summary')
      .first()
      .click();
    await history
      .locator('.tool-receipt')
      .filter({ hasText: '读取资料原件' })
      .getByRole('button', { name: '查看工具产物 ↗', exact: true })
      .click();
    const result = page.getByRole('complementary', { name: '工具产物', exact: true });
    await expect(result).toContainText(summary.generationHash);
    await expect(result).toContainText('An imported note about constraint drift.');
    await expect(result).toContainText('尚不构成独立验证');
    await page.keyboard.press('Escape');
    await page.getByRole('tab', { name: '上下文与权限', exact: true }).click();
    await application.evaluate(({ dialog }, rootPath) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [rootPath] });
    }, source);
    const beforeImport = await page.evaluate(
      (taskId) => (window as unknown as { horae: DesktopApi }).horae.getUserTask({ taskId }),
      view.task.id,
    );
    await card.getByRole('button', { name: '导入资料文件夹', exact: true }).click();
    await expect(card).toContainText('待绑定');
    await expect(card).toContainText('此资料库尚未绑定');
    const pending = await page.evaluate(
      (taskId) => (window as unknown as { horae: DesktopApi }).horae.getUserTask({ taskId }),
      view.task.id,
    );
    expect(pending?.view.task.revision).toBe(beforeImport?.view.task.revision);
    expect(pending?.knowledgeGrant?.collectionId).toBe(summary.id);
    await card.getByRole('button', { name: '绑定此只读资料库', exact: true }).click();
    await expect(card).toContainText('读取已授权');
    await card.getByRole('heading').scrollIntoViewIfNeeded();
    await application.evaluate(async ({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0]!;
      window.webContents.invalidate();
      await window.capturePage(undefined, { stayHidden: true });
    });
    await page.evaluate(async () => {
      for (const animation of document.getAnimations()) animation.finish();
      await new Promise<void>((done) =>
        requestAnimationFrame(() => requestAnimationFrame(() => done())),
      );
    });
    const capture = await application.evaluate(async ({ BrowserWindow }) =>
      (await BrowserWindow.getAllWindows()[0]!.capturePage(undefined, { stayHidden: true }))
        .toPNG()
        .toString('base64'),
    );
    writeFileSync(join(evidence, 'horae-knowledge-m6.png'), Buffer.from(capture, 'base64'));
    await card.getByRole('button', { name: '撤销资料访问', exact: true }).click();
    await expect(card).toContainText('权限已撤销');
    const final = await page.evaluate(
      (taskId) => (window as unknown as { horae: DesktopApi }).horae.getUserTask({ taskId }),
      view.task.id,
    );
    expect(final?.knowledgeGrant?.state).toBe('REVOKED');
    expect(final?.projectGrant).toBeNull();
    expect(final?.workspace).toBeNull();
    expect(final?.view.evidence).toHaveLength(0);
    expect(final?.view.task.status).not.toBe('ACCEPTED');
    const closed = application.waitForEvent('close');
    await page.evaluate(() => (window as unknown as { horae: DesktopApi }).horae.shutdownAndExit());
    await closed;
    application = undefined;
    await expect.poll(() => existsSync(join(dataDir, 'control-endpoint.json'))).toBe(false);
  } finally {
    await kernel?.close();
    if (application) {
      const closed = application.waitForEvent('close');
      await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.close());
      await closed;
    }
    if (existsSync(join(dataDir, 'control-endpoint.json'))) {
      const controller = await createDesktopController({
        dataDir,
        nodePath: process.execPath,
        daemonPath: resolve('dist/apps/daemon/src/main.js'),
        backend: 'native',
      });
      await controller.shutdown();
      await new Promise<void>((done) => setTimeout(done, 200));
    }
    if (
      dirname(resolve(directory)) !== resolve(tmpdir()) ||
      !basename(directory).startsWith('horae-knowledge-desktop-')
    )
      throw new Error('UNSAFE_TEST_CLEANUP');
    rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
