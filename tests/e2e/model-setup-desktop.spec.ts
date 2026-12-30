import { electronProcessExit } from './helpers/electron-process.js';
import { selectDeliveredCandidate, startFixtureReasoning } from './helpers/model-lifecycle.js';
import { replayRouting, replaySpeech, replayUse } from '../helpers/discussion-replay.js';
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

const require = createRequire(import.meta.url);
const forbidden = /费率|计价|计费|金额|microUSD|美元|USD/;
function response(model: string, value: unknown) {
  const content = typeof value === 'string' ? value : JSON.stringify(value);
  const events = [
    {
      type: 'message_start',
      message: {
        id: 'offline-' + randomUUID(),
        type: 'message',
        role: 'assistant',
        model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: {
          input_tokens: 12,
          output_tokens: 0,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
        },
      },
    },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: content } },
    { type: 'content_block_stop', index: 0 },
    // DeepSeek's Anthropic endpoint reports cumulative usage, without Anthropic's speed tier.
    {
      type: 'message_delta',
      delta: { stop_reason: 'end_turn', stop_sequence: null },
      usage: {
        input_tokens: 12,
        output_tokens: 8,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      },
    },
    { type: 'message_stop' },
  ];
  return new Response(
    events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''),
    { headers: { 'content-type': 'text/event-stream' } },
  );
}

test('resource roles save separate model parameters without prices and execute DeepSeek-compatible calls through the native bridge', async () => {
  test.setTimeout(180000);
  const directory = mkdtempSync(join(tmpdir(), 'horae-model-setup-'));
  const dataDir = join(directory, 'runtime');
  const key = randomBytes(32);
  let processExited: Promise<void> | undefined;
  let application: ElectronApplication | undefined;
  let kernel: KernelClient | undefined;
  let server: NativePipeServer | undefined;
  let service: DesktopService | undefined;
  const requests: Array<{ url: string; body: Record<string, any>; apiKey: string | null }> = [];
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
      test.info().outputPath(`horae-model-setup-${name}.png`),
      Buffer.from(shot.png, 'base64'),
    );
  };
  try {
    kernel = await KernelClient.open(dataDir);
    service = new DesktopService(kernel, dataDir, () => {}, undefined, true, {
      modelRequestTimeoutMs: 30000,
      modelFetch: async (url, init) => {
        const body = JSON.parse(String(init?.body));
        requests.push({
          url: String(url),
          body,
          apiKey: new Headers(init?.headers).get('authorization')?.replace(/^Bearer /, '') ?? null,
        });
        // Native requests send the current JSON packet as the final user
        // message. Legacy requests wrap it in the text prompt.
        const content = body.messages?.at(-1)?.content;
        const prompt = typeof content === 'string' ? content : JSON.stringify(content);
        const wrapped = prompt.split('\nBEGIN_TASK_PACKET\n')[1]?.split('\nEND_TASK_PACKET\n')[0];
        const user = prompt.startsWith('{') ? JSON.parse(prompt) : null;
        const value = user?.currentPacket ?? user;
        const native = typeof value === 'string' ? JSON.parse(value) : value;
        const packet = wrapped
          ? JSON.parse(wrapped)
          : native?.mode && native?.agentMd
            ? native
            : null;
        if (!packet) {
          const raw = prompt.startsWith('{')
            ? prompt
            : prompt.slice(prompt.lastIndexOf('\n\n') + 2);
          if (!raw.startsWith('{')) return response(body.model, 'OK');
          const dialogue = JSON.parse(raw);
          if ('userMessage' in dialogue) return response(body.model, replayRouting('DIAGNOSE'));
          if (dialogue.seat)
            return response(
              body.model,
              replaySpeech(
                dialogue,
                dialogue.seat === 'A' ? '独占设备的请求依次处理。' : '独立分区可以并行。',
              ),
            );
          return response(body.model, 'OK');
        }
        const handoff = packet.dialogueReports?.[0];
        const message = handoff
          ? '根据两席讨论，对独占设备串行调度。'
          : '主任务候选：先核对设备的共享约束。';
        return response(body.model, {
          version: 1,
          kind: 'candidate',
          message,
          frontier: { summary: message, nextSteps: [], unresolved: [] },
          ...(handoff ? { dialogueUse: replayUse(handoff) } : {}),
        });
      },
    });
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
    processExited = electronProcessExit(launched);
    const page = await launched.firstWindow();
    await launched.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]!.webContents.setBackgroundThrottling(false),
    );
    await expect
      .poll(() => page.evaluate(() => window.horae.getSnapshot().then((value) => value.backend)))
      .toBe('native-pipe');
    await page.keyboard.press('Control+,');
    await page
      .getByRole('navigation', { name: '设置分类' })
      .getByRole('button', { name: '模型角色池', exact: true })
      .click();
    await expect(page.locator('[data-resource-role]')).toHaveCount(7);
    await expect(page.locator('.settings-page')).not.toContainText(forbidden);
    const addModel = async (
      role: string,
      model: string,
      key: string,
      label: string,
      thinking: boolean,
    ) => {
      await page.locator(`[data-resource-role="${role}"]`).click();
      await page.getByRole('button', { name: '添加 API', exact: true }).click();
      const api = page.getByRole('form', { name: 'API 连接配置' });
      await api.getByRole('button', { name: 'DeepSeek', exact: true }).click();
      await api.getByLabel('名称', { exact: true }).fill(label + ' API');
      await api.getByLabel('API Key', { exact: true }).fill(key);
      await api.getByRole('button', { name: '保存连接', exact: true }).click();
      const form = page.getByRole('form', { name: '模型配置' });
      await form.getByLabel('模型 ID', { exact: true }).fill(model);
      await form.getByLabel('显示名称', { exact: true }).fill(label);
      await form.locator('summary').click();
      const output = form.getByLabel('输出 token 上限', { exact: true });
      await expect(output).toHaveValue('32768');
      if (thinking) await output.fill('8192');
      await form.getByLabel('Temperature', { exact: true }).fill(thinking ? '0.4' : '0.2');
      await form.getByLabel('Top-K', { exact: true }).fill('20');
      await form
        .getByLabel('思考模式', { exact: true })
        .selectOption(thinking ? 'enabled' : 'disabled');
      if (thinking) {
        await form.getByLabel('思考 token 上限', { exact: true }).fill('2048');
        await form.getByLabel('推理强度', { exact: true }).selectOption('high');
      }
      await expect(form.getByLabel('API Key', { exact: true })).toHaveCount(0);
      await form.getByRole('button', { name: '保存模型', exact: true }).click();
      await expect(page.locator('.resource-member')).toContainText(label);
      await page.getByRole('button', { name: '关闭角色配置', exact: true }).click();
    };
    await addModel('LARGE_EXECUTOR', 'deepseek-flash', 'OFFLINE-ROOT-KEY', '主执行', true);
    await addModel('REASONING', 'deepseek-v4-pro', 'OFFLINE-REASONING-KEY', '推理辅助', false);
    const catalog = await page.evaluate(() => window.horae.listModelResources());
    expect(catalog.connections).toHaveLength(2);
    expect(catalog.models).toHaveLength(2);
    const main = catalog.models.find((m) => m.model === 'deepseek-flash')!;
    const advisor = catalog.models.find((m) => m.model === 'deepseek-v4-pro')!;
    expect(main.apiConnectionId).not.toBe(advisor.apiConnectionId);
    expect(main.maxOutputTokens).toBe(8192);
    expect(advisor.maxOutputTokens).toBe(32768);
    expect(main.parameters).toMatchObject({
      temperature: 0.4,
      thinking: 'enabled',
      thinkingBudgetTokens: 2048,
      reasoningEffort: 'high',
    });
    expect(advisor.parameters).toMatchObject({ temperature: 0.2, thinking: 'disabled' });
    expect(JSON.stringify(catalog)).not.toContain('OFFLINE-ROOT-KEY');
    await page.locator('[data-resource-role="LARGE_EXECUTOR"]').click();
    await page.getByRole('button', { name: '测试 主执行', exact: true }).click();
    await expect(page.locator('.resource-member').getByRole('status')).toHaveText('已连通', {
      timeout: 30000,
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      apiKey: 'OFFLINE-ROOT-KEY',
      body: {
        model: 'deepseek-flash',
        max_tokens: 512,
        thinking: { type: 'disabled' },
        temperature: 0.4,
      },
    });
    expect(requests[0]!.body).not.toHaveProperty('output_config');
    await capture('parameters');
    await page
      .getByRole('navigation', { name: '主要导航' })
      .getByRole('button', { name: '新任务首页', exact: true })
      .click();
    await page.getByLabel('任务目标', { exact: true }).fill('核对共享设备的请求能否并行。');
    await page.getByRole('button', { name: '发送并开始', exact: true }).click();
    await expect.poll(() => requests.length).toBe(2);
    await service.drain();
    const snapshot = await page.evaluate(() => window.horae.getSnapshot());
    expect(snapshot.tasks).toHaveLength(1);
    const taskId = snapshot.tasks[0]!.task.id;
    await selectDeliveredCandidate(service, taskId);
    const before = (await page.evaluate((id) => window.horae.getUserTask({ taskId: id }), taskId))!;
    expect(before.runtime!.binding.architecture).toBe('SINGLE');
    expect(before.view.task.budgetUnit).toBe('modelCalls');
    expect(before.view.budget).toMatchObject({ spent: 1, reserved: 0, unknown: 0 });
    expect(before.state.candidate).not.toBeNull();
    expect(requests[1]).toMatchObject({
      apiKey: 'OFFLINE-ROOT-KEY',
      body: {
        model: 'deepseek-flash',
        max_tokens: 8192,
        temperature: 0.4,
        thinking: { type: 'enabled', budget_tokens: 2048 },
        output_config: { effort: 'high' },
      },
    });
    await page
      .getByLabel('后续补充消息', { exact: true })
      .fill('比较对独占设备串行调度与分区并行的适用条件。');
    await page.getByRole('button', { name: '添加上下文', exact: true }).click();
    await page.getByRole('menuitem', { name: /深入推理/ }).click();
    const dock = page.getByRole('complementary', { name: '深入推理', exact: true });
    await expect(dock.getByLabel('推理池模型', { exact: true })).toHaveCount(0);
    await startFixtureReasoning(page, {
      taskId,
      question: '比较对独占设备串行调度与分区并行的适用条件。',
      maxCalls: 5,
      execution: {
        kind: 'BILATERAL_DIALOGUE',
        maxDiscussionRounds: 1,
        a: { modelEntryId: advisor.id },
        b: { modelEntryId: advisor.id },
      },
      runPolicy: { maxSteps: 8 },
    });
    await service.drain();
    const units = await page.evaluate(
      (id) => window.horae.listUserReasoning({ taskId: id }),
      taskId,
    );
    expect(units.total).toBe(1);
    const reasoning = (await page.evaluate(
      ({ taskId, workUnitId }) => window.horae.getUserReasoning({ taskId, workUnitId }),
      { taskId, workUnitId: units.units[0]!.workUnitId },
    ))!;
    expect(reasoning.unit.state, reasoning.unit.reason ?? '').toBe('RETURNED');
    expect(reasoning.unit.dialogue?.outcome?.kind).toBe('CONVERGED');
    expect(reasoning.unit.dialogue?.deliveredTurnId).toBeTruthy();
    expect(reasoning.usage.spent).toBe(5);
    expect(reasoning.unit.rootModelBinding).toEqual(before.root.modelBinding);
    for (const seat of ['A', 'B'] as const)
      expect(reasoning.unit.dialogue?.slots[seat].modelBinding.model).toBe('deepseek-v4-pro');
    expect(requests).toHaveLength(8);
    for (const request of requests.slice(3, 7))
      expect(request).toMatchObject({
        apiKey: 'OFFLINE-REASONING-KEY',
        body: { model: 'deepseek-v4-pro', temperature: 0.2, thinking: { type: 'disabled' } },
      });
    for (const request of [requests[2], requests[7]])
      expect(request).toMatchObject({
        apiKey: 'OFFLINE-ROOT-KEY',
        body: { model: 'deepseek-flash', output_config: { effort: 'high' } },
      });
    const after = (await page.evaluate((id) => window.horae.getUserTask({ taskId: id }), taskId))!;
    expect(after.root).toEqual(before.root);
    expect(after.view.budget).toMatchObject({ spent: 7, reserved: 0, unknown: 0 });
    expect(after.view.task.status).not.toBe('ACCEPTED');
    await capture('reasoning-result');
  } catch (error) {
    if (application) {
      await capture('failure').catch(() => {});
      console.error(
        'Model setup alerts:',
        await (await application.firstWindow()).locator('[role="alert"]').allTextContents(),
      );
    }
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
      !basename(directory).startsWith('horae-model-setup-')
    )
      throw new Error('UNSAFE_TEST_CLEANUP');
    await processExited;
    rmSync(directory, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  }
});
