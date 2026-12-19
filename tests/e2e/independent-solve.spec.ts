import { test, expect, type ElectronApplication, type Page } from '@playwright/test';
import { once } from 'node:events';
import { mkdir } from 'node:fs/promises';
import { createServer, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { launchProjectDesktop } from './helpers/local-model-project.js';
import { electronProcessExit } from './helpers/electron-process.js';
import { captureDesktopPage } from './helpers/capture-desktop-page.js';

const primary = 'offline-primary';
const solver = 'offline-solver';
const evidence = 'BOUNDARY_61803';
const question = '请独立求解，核对区间的右端点。';
const delivered = '原会话已收到独立报告，右端点还需要核实。';

function reply(res: ServerResponse, model: string, messages: string, ordinal: number) {
  const independent = model === solver;
  const message = independent
    ? '有一个尚未确定的边界条件。'
    : messages.includes(evidence)
      ? delivered
      : '已记录区间问题。';
  const content = JSON.stringify({
    version: 1,
    kind: 'candidate',
    message,
    frontier: { summary: message, nextSteps: [], unresolved: [] },
    ...(independent
      ? {
          reasoningReport: {
            result: 'PARTIAL',
            claims: [{ id: 'endpoint', text: '区间内部满足约束。' }],
            assumptions: [],
            unresolved: [evidence],
          },
        }
      : {}),
  });
  const event = {
    id: 'independent-' + ordinal,
    object: 'chat.completion.chunk',
    created: 1,
    model,
  };
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const chunk of [
    { choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }] },
    { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
    { choices: [], usage: { prompt_tokens: 12, completion_tokens: 14, total_tokens: 26 } },
  ])
    res.write('data: ' + JSON.stringify({ ...event, ...chunk }) + '\n\n');
  res.end('data: [DONE]\n\n');
}

async function configureModels(page: Page, endpoint: string) {
  await page.locator('#root-goal').waitFor();
  await page.evaluate(
    async ({ endpoint, primary, solver }) => {
      const apiConnectionId = 'local-independent';
      await window.horae.saveApiConnection({
        id: apiConnectionId,
        label: '本机离线推理',
        provider: 'openai',
        openaiProtocol: 'chat-completions',
        endpoint,
        apiKey: 'local-fixture-only',
      });
      for (const model of [primary, solver])
        await window.horae.saveModelEntry({
          id: model,
          model,
          label: model,
          apiConnectionId,
          capabilities: { nativeTools: false },
        });
      const catalog = await window.horae.listModelResources();
      const updated = await window.horae.saveRolePool({
        role: 'REASONING',
        expectedRevision: catalog.pools.find((pool) => pool.role === 'REASONING')!.revision,
        members: [{ modelEntryId: primary }, { modelEntryId: solver }],
        defaultModelEntryId: primary,
        strategy: 'FIXED',
      });
      const { revision, ...preferences } = updated.preferences;
      await window.horae.saveResourcePreferences({
        ...preferences,
        expectedRevision: revision,
        pinnedModelEntryId: primary,
        strategy: 'SINGLE',
        reasoning: { mode: 'MANUAL', maxDiscussionRounds: 2 },
        limits: { ...preferences.limits, maxSteps: 8 },
      });
    },
    { endpoint, primary, solver },
  );
  await page.reload();
}

test('one independent solver returns a partial report to the original desktop conversation', async () => {
  test.setTimeout(120000);
  const directory = test.info().outputPath('data');
  await mkdir(directory, { recursive: true });
  const requests: Array<{ model: string; messages: string }> = [];
  const server = createServer(async (req, res) => {
    if (req.url === '/v1/models') {
      res
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ data: [{ id: primary }, { id: solver }] }));
      return;
    }
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
      res.writeHead(404).end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const messages = JSON.stringify(body.messages);
    requests.push({ model: body.model, messages });
    reply(res, body.model, messages, requests.length);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  let app: ElectronApplication | undefined;
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing local provider address');
    app = await launchProjectDesktop(join(directory, 'runtime'), join(directory, 'profile'));
    const page = await app.firstWindow();
    await configureModels(page, 'http://127.0.0.1:' + address.port + '/v1');
    await page.locator('#root-goal').fill('请记下需要核实的区间条件。');
    await page.getByRole('button', { name: '发送并开始', exact: true }).click();
    await expect(page.locator('.chat-main')).toContainText('已记录区间问题。', { timeout: 40000 });
    const taskId = await page.evaluate(
      async () => (await window.horae.getSnapshot()).tasks[0]!.task.id,
    );
    const current = () => page.evaluate((taskId) => window.horae.getUserTask({ taskId }), taskId);
    await expect.poll(async () => (await current())?.run?.reason).toBe('DELIVERED');
    expect(requests.map((r) => r.model)).toEqual([primary]);

    await page.getByRole('button', { name: '添加上下文', exact: true }).click();
    await page.getByRole('menuitem', { name: /深入推理/ }).click();
    const controls = page.getByRole('group', { name: '推理池执行配置' });
    const level = controls.getByLabel('推理池执行方式', { exact: true });
    await expect(level).toHaveValue('BILATERAL_DIALOGUE');
    await expect(controls).toContainText('至少预留 6 次调用');
    await controls.getByLabel('助手 B 的模型', { exact: true }).selectOption(primary);
    await controls.getByLabel('助手 A 的模型', { exact: true }).selectOption(primary);
    await expect(controls.getByRole('status')).toContainText('使用同一模型');
    await level.selectOption('SINGLE');
    await controls.getByLabel('推理模型', { exact: true }).selectOption(solver);
    await expect(controls).toContainText('至少预留 2 次调用');
    await page.locator('#followup-message').fill(question);
    await captureDesktopPage(app, page, 'independent-solve', 'independent-choice');
    await page.getByRole('button', { name: '开始推理', exact: true }).click();
    await expect(page.locator('.chat-main')).toContainText(delivered, { timeout: 40000 });
    await expect
      .poll(async () => (await current())?.run)
      .toMatchObject({
        state: 'STOPPED',
        reason: 'DELIVERED',
        stepsAllocated: 2,
      });
    expect(requests.map((r) => r.model)).toEqual([primary, solver, primary]);
    expect(requests[1]!.messages).toContain(question);
    expect(requests[1]!.messages).not.toContain(evidence);
    expect(requests[2]!.messages).toContain(evidence);
    expect(requests[2]!.messages).toContain(question);
    const result = await page.evaluate(async (taskId) => {
      const { units, total } = await window.horae.listUserReasoning({ taskId });
      const workUnitId = units[0]!.workUnitId;
      const detail = await window.horae.getUserReasoning({ taskId, workUnitId });
      return { total, unit: detail.unit, handoffs: detail.handoffs };
    }, taskId);
    expect(result.total).toBe(1);
    expect(result.unit).toMatchObject({
      singlePass: true,
      origin: 'MANUAL',
      state: 'RETURNED',
      callsAllocated: 1,
      checks: [],
      slot: { modelBinding: { model: solver } },
    });
    expect(result.unit.dialogue).toBeUndefined();
    expect(result.handoffs).toMatchObject([{ consumerTaskId: taskId, consumerScopeId: 'root' }]);
    await captureDesktopPage(app, page, 'independent-solve', 'independent-return');
    await test.step('switch defaults without leaking a single-model pin into Ultra', async () => {
      await page.keyboard.press('Control+n');
      await expect(page.locator('#root-goal')).toBeVisible();
      await page.locator('#root-goal').fill('仅检查新会话配置，不发送。');
      const menu = page.getByRole('button', { name: '协作方式', exact: true });
      const defaults = () =>
        page.evaluate(async () => (await window.horae.listModelResources()).preferences);
      expect(await defaults()).toMatchObject({
        strategy: 'SINGLE',
        pinnedModelEntryId: primary,
        extraReview: false,
      });
      await menu.click();
      await expect(page.getByRole('menuitemcheckbox', { name: /额外审阅/ })).toHaveCount(0);
      await page.getByRole('menuitemradio', { name: 'Ultra', exact: true }).click();
      await expect
        .poll(defaults)
        .toMatchObject({ strategy: 'ULTRA', pinnedModelEntryId: null, extraReview: false });
      await expect(page.getByRole('button', { name: /配置 Ultra 协作模型/ })).toBeVisible();
      await expect(page.getByRole('button', { name: '发送并开始', exact: true })).toBeDisabled();
      await expect(menu).toHaveAttribute('aria-expanded', 'true');
      await page.getByRole('menuitemradio', { name: '单执行者', exact: true }).click();
      await expect
        .poll(defaults)
        .toMatchObject({ strategy: 'SINGLE', pinnedModelEntryId: null, extraReview: false });
      expect((await current())?.root.modelBinding.model).toBe(primary);
      expect(requests).toHaveLength(3);
    });
  } finally {
    server.closeAllConnections();
    server.close();
    if (app) {
      const exited = electronProcessExit(app);
      const closed = app.waitForEvent('close');
      await (await app.firstWindow()).evaluate(() => window.horae.shutdownAndExit());
      await closed;
      await exited;
    }
  }
});
