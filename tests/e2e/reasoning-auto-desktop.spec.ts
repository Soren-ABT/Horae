import { electronProcessExit } from './helpers/electron-process.js';
import { openTaskPanel, selectDeliveredCandidate } from './helpers/model-lifecycle.js';
import { seedHistoricalTask } from '../helpers/desktop-resources.js';
import { test, expect, _electron as electron, type ElectronApplication } from '@playwright/test';
import { createRequire } from 'node:module';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, writeFileSync, rmSync, unlinkSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { KernelClient } from '../../dist/packages/kernel/src/index.js';
import { DesktopService } from '../../dist/packages/control/src/service.js';
import { PipeAuthenticator } from '../../dist/packages/control/src/pipe-auth.js';
import { dataDirectoryHash, endpointPath } from '../../dist/packages/control/src/pipe-server.js';
import { NativePipeServer, protectSecret } from '../../dist/packages/host/src/index.js';
import type { TaskView } from '../../packages/kernel/src/engine.js';
import type { UserTaskView } from '../../packages/contracts/src/user-task.js';

const require = createRequire(import.meta.url);
const proposal = (kind: string, message: string, extra: Record<string, unknown> = {}) => ({
  version: 1,
  kind,
  message,
  frontier: { summary: message, nextSteps: [], unresolved: [] },
  ...extra,
});
function response(value: unknown) {
  return new Response(
    [
      { type: 'response.output_text.delta', delta: JSON.stringify(value) },
      {
        type: 'response.completed',
        response: {
          status: 'completed',
          model: 'offline-r2-model',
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
}

test('automatic reasoning policy persists without dispatch, returns unverified advice within the existing run, and refuses to extend an insufficient run', async () => {
  test.setTimeout(180000);
  const directory = mkdtempSync(join(tmpdir(), 'horae-reasoning-auto-desktop-')),
    dataDir = join(directory, 'runtime');
  const key = randomBytes(32);
  let processExited: Promise<void> | undefined;
  let application: ElectronApplication | undefined,
    kernel: KernelClient | undefined,
    service: DesktopService | undefined,
    server: NativePipeServer | undefined;
  let calls = 0,
    shutdownRequested = false;
  let releaseRoot!: () => void, releaseHelper!: () => void;
  const rootGate = new Promise<void>((resolve) => {
      releaseRoot = resolve;
    }),
    helperGate = new Promise<void>((resolve) => {
      releaseHelper = resolve;
    });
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
        visible: window.isVisible(),
        png: (await window.capturePage(undefined, { stayHidden: true })).toPNG().toString('base64'),
      };
    });
    expect(shot.visible).toBe(false);
    writeFileSync(
      test.info().outputPath(`horae-reasoning-auto-${name}-r2.png`),
      Buffer.from(shot.png, 'base64'),
    );
  };
  try {
    kernel = await KernelClient.open(dataDir);
    service = new DesktopService(kernel, dataDir, () => {}, undefined, true, {
      modelFetch: async (_url, init) => {
        const body = JSON.parse(String(init?.body)),
          packet = JSON.parse(
            body.input.split('\nBEGIN_TASK_PACKET\n')[1].split('\nEND_TASK_PACKET\n')[0],
          );
        calls++;
        if (calls === 1) {
          await rootGate;
          return response(proposal('progress', '当前研究进展未变化，仍需澄清条件 C。'));
        }
        if (calls === 2)
          return response(proposal('progress', '当前研究进展未变化，仍需澄清条件 C。'));
        if (calls === 3) {
          expect(packet.reasoning.origin).toBe('AUTO');
          expect(body.input).toContain('UNVERIFIED_ADVISORY');
          await helperGate;
          return response(
            proposal('candidate', '建议：条件 C 可能是关键前提；尚未取得独立证据。', {
              reasoningReport: {
                result: 'PARTIAL',
                claims: [
                  { id: 'possible-condition', text: '条件 C 可能解释当前停滞，需独立核查。' },
                ],
                assumptions: ['条件 C 尚未得到独立验证。'],
                unresolved: ['核对 C 的原始来源和反例。'],
              },
            }),
          );
        }
        if (calls === 4) {
          const state = (await service!.handle('desktop.userTask', {
            taskId: (await kernel!.list())[0]!.task.id,
          })) as UserTaskView;
          const advisory = state.reasoningAdvisories[0]!;
          expect(body.input).toContain(advisory.reportArtifactHash);
          return response(
            proposal(
              'candidate',
              '主线将条件 C 作为待验证假设使用，并保留其未验证来源；此候选仍待用户审阅。',
              {
                reasoningDisposition: {
                  workUnitId: advisory.workUnitId,
                  workUnitEpoch: advisory.workUnitEpoch,
                  reportArtifactHash: advisory.reportArtifactHash,
                  decision: 'USE_AS_HYPOTHESIS',
                  reason: '仅作为待验证假设，未把自动建议提升为事实或 PASS。',
                },
              },
            ),
          );
        }
        expect(calls).toBeLessThanOrEqual(7);
        expect(packet.reasoning).toBeUndefined();
        if (calls === 7)
          return response(
            proposal('needs_input', '请提供条件 D 的原始定义，再继续检查新问题。', {
              question: {
                prompt: '条件 D 的原始定义是什么？',
                options: [
                  { id: 'provided', label: '我会补充原始定义' },
                  { id: 'unknown', label: '暂时没有原始定义' },
                ],
                multiSelect: false,
                allowCustom: true,
              },
            }),
          );
        return response(proposal('progress', '第二个研究问题仍未推进，需要检查新的条件 D。'));
      },
      modelRequestTimeoutMs: 120000,
    });
    await service.handle('desktop.saveConnection', {
      id: 'r2-model',
      label: 'R2 离线模型',
      provider: 'openai',
      model: 'offline-r2-model',
      apiKey: 'OFFLINE-FAKE-KEY',
    });
    const rate = { numerator: 0, denominator: 1 };
    const created = (await seedHistoricalTask(kernel!, {
      title: 'R2 受控自动推理验收',
      mode: 'research',
      goal: '研究条件 C，重复进展时允许有界诊断，自动建议必须保留未验证标记。',
      connectionId: 'r2-model',
      connectionRevision: 1,
      budgetMicroUsd: 10000,
      maxOutputTokens: 100,
      priceProfile: {
        id: 'r2-offline',
        revision: 1,
        provider: 'openai',
        model: 'offline-r2-model',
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
        fixedRequestMicroUsd: 10,
        inputTokenCeiling: 100000,
        outputTokenCeiling: 100,
        provenance: {
          kind: 'user-configured',
          reference: 'Offline protocol fixture, not a live provider tariff or paid call.',
        },
      },
    })) as TaskView;
    await service.handle('desktop.startUserTask', {
      taskId: created.task.id,
      expectedRevision: created.task.revision,
      maxSteps: 6,
    });
    await expect.poll(() => calls).toBe(1);
    const initial = (await service.handle('desktop.userTask', {
      taskId: created.task.id,
    })) as UserTaskView;
    expect(initial.run?.maxSteps).toBe(6);
    const identity = {
      protocolVersion: 1 as const,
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
        ...Object.fromEntries(
          Object.entries(process.env).filter(
            (entry): entry is [string, string] => typeof entry[1] === 'string',
          ),
        ),
        HORAE_E2E: '1',
        HORAE_DATA_DIR: dataDir,
        HORAE_ELECTRON_USER_DATA: join(directory, 'chromium'),
        HORAE_NODE_PATH: process.execPath,
      },
    });
    const launched = application;
    processExited = electronProcessExit(launched);
    const page = await launched.firstWindow();
    await launched.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]!.webContents.setBackgroundThrottling(false),
    );
    await expect
      .poll(() => page.evaluate(() => window.horae.getSnapshot().then((value) => value.backend)))
      .toBe('native-pipe');
    await page.locator('.conversation-name').filter({ hasText: 'R2 受控自动推理验收' }).click();
    const input = page.getByLabel('后续补充消息', { exact: true });
    await expect(input).toBeVisible();
    await page.evaluate(async (taskId) => {
      const policy = await window.horae.getUserReasoningPolicy({ taskId });
      await window.horae.configureUserReasoningPolicy({
        taskId,
        expectedRevision: policy.view.task.revision,
        mode: 'AUTO',
        reason: 'Exercise the historical single-advisory protocol through its existing API',
      });
    }, created.task.id);
    expect(calls).toBe(1);
    expect(
      (await page.evaluate((taskId) => window.horae.getUserTask({ taskId }), created.task.id))!.run
        ?.id,
    ).toBe(initial.run!.id);
    await input.focus();
    releaseRoot();
    const waitForCalls = (expected: number) =>
      expect
        .poll(
          async () => {
            if (calls === expected) return { calls };
            const task = (await service!.handle('desktop.userTask', {
              taskId: created.task.id,
            })) as UserTaskView;
            return {
              calls,
              run: task.run?.state,
              reason: task.run?.reason,
              steps: task.run?.stepsAllocated,
            };
          },
          { timeout: 30000 },
        )
        .toMatchObject({ calls: expected });
    await waitForCalls(3);
    const reasoningRow = page.locator('.reasoning-status-line');
    await expect(reasoningRow).toContainText('自动推理');
    await expect(reasoningRow.locator('[data-icon="reasoning"][data-running]')).toBeVisible();
    await expect(input).toBeFocused();
    expect(await page.getByRole('complementary', { name: '深入推理', exact: true }).count()).toBe(
      0,
    );
    await capture('running');
    releaseHelper();
    await service.drain();
    await waitForCalls(4);
    await expect(reasoningRow.locator('[data-icon="reasoning"][data-running]')).toHaveCount(0);
    let state = await page.evaluate(
      (taskId) => window.horae.getUserTask({ taskId }),
      created.task.id,
    );
    expect(state!.run?.id).toBe(initial.run!.id);
    expect(state!.run?.maxSteps).toBe(6);
    expect(state!.run?.stepsAllocated).toBe(4);
    expect(state!.view.budget).toMatchObject({ spent: 40, reserved: 0, unknown: 0 });
    state = await selectDeliveredCandidate(service, created.task.id);
    expect(state!.view.task.status).toBe('READY');
    expect(state!.view.evidence).toHaveLength(0);
    const advisory = state!.reasoningAdvisories[0]!;
    expect(advisory).toMatchObject({
      assurance: 'UNVERIFIED_ADVISORY',
      checkCoverage: 'NONE',
      status: 'DISPOSITIONED',
    });
    const unit = await page.evaluate(
      ({ taskId, workUnitId }) => window.horae.getUserReasoning({ taskId, workUnitId }),
      { taskId: created.task.id, workUnitId: advisory.workUnitId },
    );
    expect(unit.unit.checks).toEqual([]);
    expect(unit.handoffs).toEqual([]);
    expect(unit.adoptions).toEqual([]);
    expect(unit.usage.spent).toBe(20);
    const disclosure = page.locator('.reasoning-advisory-disclosure');
    await expect(disclosure).toBeVisible();
    await disclosure.locator('summary').click();
    await expect(disclosure).toContainText('未验证建议');
    await expect(disclosure).toContainText('作为待验证假设使用');
    await disclosure.getByRole('button', { name: '查看自动建议与报告', exact: true }).click();
    const details = page.getByRole('region', { name: '推理子过程详情', exact: true });
    await expect(details).toContainText('未独立验证');
    await details.getByRole('button', { name: '查看完整推理候选与报告', exact: true }).click();
    for (const name of ['保存人工检查', '交回当前任务', '记录结论处置'])
      await expect(details.getByRole('button', { name, exact: true })).toHaveCount(0);
    await expect(details).toContainText('作为待验证假设使用');
    await capture('advisory');
    await page.getByRole('button', { name: '关闭工作面板', exact: true }).click();
    await openTaskPanel(page, '证据与验收');
    await page
      .getByRole('complementary', { name: '证据与验收', exact: true })
      .getByRole('button', { name: '查看当前答复 ↗', exact: true })
      .click();
    const rootReader = page.getByRole('complementary', { name: '保存的公开内容', exact: true });
    await rootReader.getByRole('button', { name: '切换文档源码', exact: true }).click();
    await expect(
      rootReader.getByRole('region', { name: '文档原文内容', exact: true }),
    ).toContainText('reasoningDisposition');
    await page.getByRole('button', { name: '关闭工作面板', exact: true }).click();
    await expect(page.getByRole('button', { name: '确认完成此版本', exact: true })).toHaveCount(0);
    state = await page.evaluate((taskId) => window.horae.getUserTask({ taskId }), created.task.id);
    expect(state!.run?.reason).toBe('DELIVERED');
    expect(state!.reviews).toHaveLength(0);
    expect(state!.reasoningAdvisories[0]).toMatchObject({
      reportArtifactHash: advisory.reportArtifactHash,
      assurance: 'UNVERIFIED_ADVISORY',
      checkCoverage: 'NONE',
    });
    expect(state!.view.evidence).toHaveLength(0);
    expect(calls).toBe(4);
    await capture('delivered');
    const remainingPanel = page.getByRole('button', { name: '关闭工作面板', exact: true });
    if (await remainingPanel.count()) await remainingPanel.click();
    await openTaskPanel(page, '运行记录');
    await page.getByLabel('自动推进步数', { exact: true }).fill('4');
    await page.getByRole('button', { name: '关闭工作面板', exact: true }).click();
    await input.fill('继续检查新的条件 D，明确这是对已交付版本之后的新输入。');
    await page.getByRole('button', { name: '提交并推进', exact: true }).click();
    await waitForCalls(7);
    await service.drain();
    state = await page.evaluate((taskId) => window.horae.getUserTask({ taskId }), created.task.id);
    expect(state!.run?.id).not.toBe(initial.run!.id);
    expect(state!.run?.maxSteps).toBe(4);
    expect(state!.run?.stepsAllocated).toBe(3);
    expect(state!.run?.reason).toBe('NEEDS_INPUT');
    expect(state!.view.task.stopReason).toBe('NEEDS_INPUT');
    expect(state!.messages.at(-1)?.excerpt).toContain('条件 D 的原始定义');
    expect(
      await page.evaluate((taskId) => window.horae.getUserQuestion({ taskId }), created.task.id),
    ).toMatchObject({
      taskId: created.task.id,
      questionId: state!.turns.at(-1)!.id,
      question: {
        prompt: '条件 D 的原始定义是什么？',
        options: [
          { id: 'provided', label: '我会补充原始定义' },
          { id: 'unknown', label: '暂时没有原始定义' },
        ],
        multiSelect: false,
        allowCustom: true,
      },
    });
    expect(state!.view.budget).toMatchObject({ spent: 70, reserved: 0, unknown: 0 });
    expect(state!.view.task.status).not.toBe('ACCEPTED');
    expect((await page.evaluate(() => window.horae.getSnapshot())).tasks).toHaveLength(1);
    const triggers = await page.evaluate(
      (taskId) => window.horae.getUserReasoningTriggers({ taskId }),
      created.task.id,
    );
    expect(triggers.total).toBe(2);
    expect(triggers.triggers.at(-1)).toMatchObject({
      status: 'SKIPPED',
      reason: 'EXISTING_RUN_ALLOWANCE_REQUIRED',
      workUnitId: null,
    });
    await openTaskPanel(page, '深入推理');
    const dock = page.getByRole('complementary', { name: '深入推理', exact: true });
    const history = dock.getByText('自动触发记录', { exact: true });
    await history.click();
    const skipped = dock.locator('[data-reason="EXISTING_RUN_ALLOWANCE_REQUIRED"]');
    await expect(skipped).toContainText('未触发');
    await expect(skipped).toContainText('已授权步数不足');
    await capture('skipped');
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
    if (application) {
      await capture('failure').catch(() => {});
      console.error(
        'Automatic reasoning UI alerts:',
        await (await application.firstWindow()).locator('[role="alert"]').allTextContents(),
      );
    }
    throw error;
  } finally {
    releaseRoot();
    releaseHelper();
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
      !basename(directory).startsWith('horae-reasoning-auto-desktop-')
    )
      throw new Error('UNSAFE_TEST_CLEANUP');
    await processExited;
    rmSync(directory, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  }
});
