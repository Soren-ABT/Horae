import { openTaskPanel } from './helpers/model-lifecycle.js';
import { seedHistoricalTask } from '../helpers/desktop-resources.js';
import { test, expect, _electron as electron, type ElectronApplication } from '@playwright/test';
import { createRequire } from 'node:module';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, writeFileSync, rmSync, unlinkSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { KernelClient } from '../../dist/packages/kernel/src/index.js';
import { createCallProfile } from '../../dist/packages/contracts/src/pricing.js';
import { DesktopService } from '../../dist/packages/control/src/service.js';
import { PipeAuthenticator } from '../../dist/packages/control/src/pipe-auth.js';
import { dataDirectoryHash, endpointPath } from '../../dist/packages/control/src/pipe-server.js';
import { NativePipeServer, protectSecret } from '../../dist/packages/host/src/index.js';
import type { TaskView } from '../../packages/kernel/src/index.js';
import type { UserTaskView, WorkProposal } from '../../packages/contracts/src/user-task.js';
import type { ConnectionSummary } from '../../packages/contracts/src/connections.js';
import type { DesktopApi } from '../../apps/desktop/src/shared/types.js';

const require = createRequire(import.meta.url);
test('desktop handoff keeps task authority and drafts, then explicitly advances the new model with offline HTTP', async () => {
  test.setTimeout(120000);
  const directory = mkdtempSync(join(tmpdir(), 'horae-handoff-desktop-'));
  const dataDir = join(directory, 'runtime');
  const goal = '保留同一研究目标，通过模型交接完成一次独立分析。';
  const constraint = '区分来源证据和推测；不能把模型自述视为独立验证。';
  let application: ElectronApplication | undefined, kernel: KernelClient | undefined;
  let server: NativePipeServer | undefined, service: DesktopService | undefined;
  const key = randomBytes(32);
  let modelCalls = 0,
    shutdownRequested = false;
  const packets: Array<Record<string, any>> = [];
  try {
    kernel = await KernelClient.open(dataDir);
    service = new DesktopService(kernel, dataDir, () => {}, undefined, true, {
      // Real SDK and accounting, with only the outbound HTTP transport replaced.
      modelFetch: async (_url, init) => {
        modelCalls++;
        const request = JSON.parse(String(init?.body));
        expect(request.model).toBe(modelCalls === 1 ? 'offline-handoff-a' : 'offline-handoff-b');
        const packet = JSON.parse(
          request.input.split('\nBEGIN_TASK_PACKET\n')[1].split('\nEND_TASK_PACKET\n')[0],
        );
        packets.push(packet);
        const proposal: WorkProposal = {
          version: 1,
          kind: 'needs_input',
          message:
            modelCalls === 1
              ? '旧模型留下的研究观察，交接后仍应标为旧模型产物。'
              : '已接续原目标与约束。这是离线 HTTP 夹具输出，仍需要独立证据审阅。',
          frontier: {
            summary: '交接保留原目标。',
            nextSteps: [],
            unresolved: ['补充独立实验数据。'],
          },
        };
        return new Response(
          [
            { type: 'response.output_text.delta', delta: JSON.stringify(proposal) },
            {
              type: 'response.completed',
              response: {
                status: 'completed',
                model: request.model,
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
            .map((event) => `data: ${JSON.stringify(event)}\n\n`)
            .join(''),
          { headers: { 'content-type': 'text/event-stream' } },
        );
      },
    });
    const a = (await service.handle('desktop.saveConnection', {
      id: 'handoff-a',
      provider: 'openai',
      model: 'offline-handoff-a',
      label: '离线模型 A',
      apiKey: 'OFFLINE-FAKE-A',
    })) as ConnectionSummary;
    const b = (await service.handle('desktop.saveConnection', {
      id: 'handoff-b',
      provider: 'openai',
      model: 'offline-handoff-b',
      label: '离线模型 B',
      apiKey: 'OFFLINE-FAKE-B',
    })) as ConnectionSummary;
    let initial = (await seedHistoricalTask(kernel!, {
      mode: 'research',
      title: '模型交接 · 离线协议验收',
      goal,
      hardConstraints: [{ id: 'evidence', text: constraint }],
      connectionId: a.id,
      connectionRevision: a.revision,
      budgetMicroUsd: 20,
      maxOutputTokens: 100,
      priceProfile: createCallProfile({
        id: 'offline-handoff-calls',
        provider: 'openai',
        model: a.model,
        inputTokenCeiling: 10000,
        maxOutputTokens: 100,
      }),
    })) as TaskView;
    await service.handle('desktop.startUserTask', {
      taskId: initial.task.id,
      expectedRevision: initial.task.revision,
      maxSteps: 1,
    });
    await service.drain();
    initial = (
      (await service.handle('desktop.userTask', { taskId: initial.task.id })) as UserTaskView
    ).view;
    expect(modelCalls).toBe(1);
    expect(initial.task.budgetUnit).toBe('modelCalls');
    expect(initial.budget).toMatchObject({ spent: 1, reserved: 0, unknown: 0 });
    // Test-hosted production service, with actual authenticated native transport.
    // This injects no test API or fixture option into Electron's renderer/preload.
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
    const page = await application.firstWindow();
    await application.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]!.webContents.setBackgroundThrottling(false),
    );
    await expect
      .poll(() => page.evaluate(() => window.horae.getSnapshot().then((value) => value.backend)))
      .toBe('native-pipe');
    await page.locator('.conversation-name').filter({ hasText: '模型交接 · 离线协议验收' }).click();
    const draft = page.getByLabel('后续补充消息', { exact: true });
    const oldMessage = page
      .locator('.chat-message')
      .filter({ hasText: '旧模型留下的研究观察，交接后仍应标为旧模型产物。' });
    const oldMessageSource = oldMessage.locator('.chat-message-source');
    await expect(oldMessageSource).toHaveText('offline-handoff-a');
    const oldMessageHash = await oldMessage.getAttribute('data-message-hash');
    await draft.fill('交接后保留的未保存补充。');
    await page.getByRole('button', { name: '模型与协作模式', exact: true }).click();
    await page.getByRole('menuitem', { name: /offline-handoff-a/ }).click();
    const handoff = page.getByRole('region', { name: '模型与模式交接', exact: true });
    await expect(handoff.getByRole('button', { name: '保存交接', exact: true })).toBeDisabled();
    const formAccessibility = await handoff.ariaSnapshot();
    writeFileSync(test.info().outputPath('handoff-form-accessibility-m7.txt'), formAccessibility);
    console.log(
      'Handoff select labels:',
      await handoff.locator('select').evaluateAll((selects) =>
        selects.map((select) => ({
          labels: Array.from((select as HTMLSelectElement).labels ?? []).map((label) =>
            label.textContent?.trim(),
          ),
          visible: select.getClientRects().length > 0,
          detailsOpen: select.closest('details')?.open,
        })),
      ),
    );
    // DOM label text includes options, while the accessible combobox name excludes them.
    await handoff
      .getByRole('combobox', { name: '接续工作模式', exact: true })
      .selectOption('general');
    await handoff
      .getByLabel('交接原因', { exact: true })
      .fill('使用第二个连接复核原问题，保持既有预算。');
    await handoff.getByRole('checkbox').check();
    await handoff
      .getByRole('combobox', { name: '模型连接', exact: true })
      .selectOption(JSON.stringify([b.id, b.revision]));
    await expect(handoff.getByRole('checkbox')).not.toBeChecked();
    for (const label of [
      '输入费率',
      '缓存读取费率',
      '输出费率',
      '每请求固定费用（USD）',
      '定价来源',
    ])
      await expect(handoff.getByLabel(label, { exact: true })).toHaveCount(0);
    await handoff.locator('.model-advanced summary').click();
    await handoff.getByLabel('输出上限（tokens）', { exact: true }).fill('100');
    await expect(handoff.getByLabel('内部任务预算（USD）', { exact: true })).toHaveCount(0);
    await expect(handoff.getByLabel('任务调用上限', { exact: true })).toHaveCount(0);
    await expect(handoff.getByRole('button', { name: '保存交接', exact: true })).toBeDisabled();
    await handoff.getByRole('checkbox').check();
    await handoff.getByRole('button', { name: '保存交接', exact: true }).click();
    await expect(handoff).toContainText('offline-handoff-a → offline-handoff-b');
    await expect(draft).toHaveValue('交接后保留的未保存补充。');
    await expect(oldMessageSource).toHaveText('offline-handoff-a · 历史版本');
    await expect(oldMessage).toHaveAttribute('data-message-hash', oldMessageHash!);
    const migrated = await page.evaluate(
      (taskId) => (window as unknown as { horae: DesktopApi }).horae.getUserTask({ taskId }),
      initial.task.id,
    );
    expect(migrated?.view.task.mode).toBe('general');
    expect(migrated?.view.task.budgetUnit).toBe('modelCalls');
    expect(migrated?.root).toMatchObject({
      modelBinding: {
        connectionId: b.id,
        connectionRevision: b.revision,
        model: b.model,
      },
      priceProfile: { unit: 'modelCalls' },
    });
    expect(migrated?.root.goal).toBe(goal);
    expect(migrated?.root.hardConstraints).toEqual([{ id: 'evidence', text: constraint }]);
    expect(migrated?.view.budget).toEqual(initial.budget);
    expect(migrated?.view.operations).toEqual(initial.operations);
    expect(modelCalls).toBe(1);
    await handoff.getByRole('button', { name: '预览交接原件 ↗', exact: true }).click();
    const original = page.getByRole('complementary', { name: '保存的公开内容', exact: true });
    const originalSource = original.getByRole('region', { name: '文档原文内容', exact: true });
    await expect(originalSource).toContainText('authority-snapshot-not-verification');
    await expect(originalSource).toContainText(goal);
    const handoffArtifact = await page.evaluate(
      (hash) => window.horae.getArtifact(hash),
      migrated!.handoff!.artifactHash,
    );
    expect(await originalSource.textContent()).toBe(handoffArtifact.content);
    await page.keyboard.press('Escape');
    await openTaskPanel(page, '运行记录');
    await page.getByLabel('消息投递方式', { exact: true }).selectOption('save');
    await page.getByRole('button', { name: '保存为任务消息', exact: true }).click();
    await expect(draft).toHaveValue('');
    await page.getByLabel('消息投递方式', { exact: true }).selectOption('advance');
    await page.getByRole('spinbutton', { name: '自动推进步数', exact: true }).fill('1');
    await page.getByRole('button', { name: '关闭工作面板', exact: true }).click();
    await page.getByRole('button', { name: '继续任务', exact: true }).click();
    await expect(
      page.getByText('已接续原目标与约束。这是离线 HTTP 夹具输出，仍需要独立证据审阅。', {
        exact: true,
      }),
    ).toBeVisible();
    const current = (await page.evaluate(
      (taskId) => (window as unknown as { horae: DesktopApi }).horae.getUserTask({ taskId }),
      initial.task.id,
    )) as UserTaskView;
    expect(modelCalls).toBe(2);
    await expect(oldMessageSource).toHaveText('offline-handoff-a · 历史版本');
    await expect(oldMessage).toHaveAttribute('data-message-hash', oldMessageHash!);
    await expect(
      page
        .locator('.chat-message')
        .filter({ hasText: '已接续原目标与约束。这是离线 HTTP 夹具输出，仍需要独立证据审阅。' })
        .locator('.chat-message-source'),
    ).toHaveText('offline-handoff-b');
    expect(current.view.task.id).toBe(initial.task.id);
    expect(current.view.budget.limit).toBe(initial.budget.limit);
    expect(current.view.task.budgetUnit).toBe('modelCalls');
    expect(current.view.budget).toMatchObject({ spent: 2, reserved: 0, unknown: 0 });
    expect(current.view.operations).toHaveLength(2);
    for (const operation of current.view.operations) expect(operation.actualCost).toBe(1);
    expect(current.view.evidence).toHaveLength(0);
    expect(JSON.stringify(packets[1])).toContain(goal);
    expect(JSON.stringify(packets[1])).toContain(constraint);
    expect(JSON.stringify(packets[1])).toContain(migrated!.handoff!.artifactHash);
    expect(JSON.stringify(packets[1])).toContain('交接后保留的未保存补充。');
    await openTaskPanel(page, '模型与协作');
    await expect(handoff).toContainText('offline-handoff-a → offline-handoff-b');
    await page.evaluate(async () => {
      for (const animation of document.getAnimations()) animation.finish();
      document.querySelector('.chat-scroll')!.scrollTop = 0;
      await new Promise<void>((done) =>
        requestAnimationFrame(() => requestAnimationFrame(() => done())),
      );
    });
    const screenshot = await application.evaluate(async ({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0]!;
      window.webContents.invalidate();
      await window.capturePage(undefined, { stayHidden: true });
      return (await window.capturePage(undefined, { stayHidden: true })).toPNG().toString('base64');
    });
    writeFileSync(
      test.info().outputPath('horae-handoff-m7.png'),
      Buffer.from(screenshot, 'base64'),
    );
    const closed = application.waitForEvent('close');
    try {
      await page.evaluate(() =>
        (window as unknown as { horae: DesktopApi }).horae.shutdownAndExit(),
      );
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
      !basename(directory).startsWith('horae-handoff-desktop-')
    )
      throw new Error('UNSAFE_TEST_CLEANUP');
    rmSync(directory, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  }
});
