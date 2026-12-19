import { expect, test, type ElectronApplication } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { launchProjectDesktop } from './helpers/local-model-project.js';
import { captureDesktopPage } from './helpers/capture-desktop-page.js';
import { electronProcessExit } from './helpers/electron-process.js';

function gate() {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, wait };
}

test('edits queued input in place, enforces a goal budget, and pauses and cancels only the goal', async () => {
  test.setTimeout(100000);
  const first = gate();
  const continuation = gate();
  const model = 'offline-goal-test';
  const requests: string[] = [];
  const objective = '核对实验记录。确认两项检查都通过后再完成。';
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
      res.writeHead(404).end();
      return;
    }
    const parts: Buffer[] = [];
    for await (const part of req) parts.push(part);
    const raw = Buffer.concat(parts).toString('utf8');
    requests.push(raw);
    const attempt = requests.length;
    if (attempt === 1) await first.wait;
    if (attempt === 3) await continuation.wait;
    if (res.destroyed) return;
    const content = JSON.stringify({
      version: 1,
      kind: 'candidate',
      message:
        attempt === 1
          ? '已读取任务。'
          : attempt === 2
            ? '已核对修订后的要求。'
            : '已完成第一次检查。',
      frontier: { summary: '核对记录', nextSteps: [], unresolved: [] },
    });
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const header = { id: randomUUID(), model, object: 'chat.completion.chunk', created: 1 };
    for (const fields of [
      { choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
      { choices: [], usage: { prompt_tokens: 20, completion_tokens: 20, total_tokens: 40 } },
    ])
      res.write('data: ' + JSON.stringify({ ...header, ...fields }) + '\n\n');
    res.end('data: [DONE]\n\n');
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  let app: ElectronApplication | undefined;
  try {
    app = await launchProjectDesktop(
      test.info().outputPath('runtime'),
      test.info().outputPath('profile'),
    );
    const page = await app.firstWindow();
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    const root = page.locator('#root-goal');
    await expect(root).toBeVisible();
    const endpoint = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/v1';
    await page.evaluate(
      async ({ model, endpoint }) => {
        await window.horae.saveApiConnection({
          id: 'local-test',
          label: '离线测试',
          provider: 'openai',
          openaiProtocol: 'chat-completions',
          endpoint,
          apiKey: 'local-test-only',
        });
        const catalog = await window.horae.saveModelEntry({
          id: 'local-model',
          label: model,
          model,
          apiConnectionId: 'local-test',
          capabilities: { nativeTools: false },
        });
        const { revision, ...preferences } = catalog.preferences;
        await window.horae.saveResourcePreferences({
          ...preferences,
          expectedRevision: revision,
          pinnedModelEntryId: 'local-model',
          strategy: 'SINGLE',
          autoReasoning: false,
          limits: { ...preferences.limits, maxSteps: 5 },
        });
      },
      { model, endpoint },
    );
    await page.reload();
    await root.fill('确认实验材料。');
    await button('发送并开始').click();
    await expect.poll(() => requests.length, { timeout: 30000 }).toBe(1);
    const taskId = await page.evaluate(
      async () => (await window.horae.getSnapshot()).tasks[0]!.task.id,
    );
    const goal = () =>
      page.evaluate((id) => window.horae.sessionGoal({ taskId: id, action: 'get' }), taskId);
    const task = () =>
      page.evaluate((id) => window.horae.getUserTask({ taskId: id, latest: true }), taskId);
    const draft = page.locator('#followup-message');
    const queued = '初始要求'.repeat(150) + '最后一行';
    await draft.fill(queued);
    await button('下个边界应用并推进').click();
    await expect(draft).toHaveValue('');
    await draft.fill('输入框里的下一条草稿');
    await button('编辑第 1 条待发消息').click();
    const edit = page.getByRole('dialog', { name: '编辑待发消息' });
    await expect(edit.getByRole('textbox')).toHaveValue(queued);
    await edit.getByRole('textbox').fill('修订后的补充要求');
    await edit.getByRole('button', { name: '保存到原位置' }).click();
    await expect(edit).toHaveCount(0);
    await expect(page.locator('.queued-input-list')).toContainText('修订后的补充要求');
    await expect(draft).toHaveValue('输入框里的下一条草稿');
    await captureDesktopPage(app, page, 'session-goal', 'edited-queue');
    first.open();
    await expect.poll(() => requests.length, { timeout: 20000 }).toBe(2);
    await expect
      .poll(async () => (await task())?.run?.reason, { timeout: 20000 })
      .toBe('DELIVERED');
    expect(requests[1]).toContain('修订后的补充要求');
    expect(requests[1]).not.toContain('初始要求');
    await button('添加上下文').click();
    await page.getByRole('menuitem', { name: '持续目标', exact: true }).click();
    const panel = page.getByRole('dialog', { name: '持续目标' });
    await panel.getByLabel('目标与验收条件').fill(objective);
    await panel.getByLabel('接续次数上限').fill('4');
    await panel.getByLabel('每次最多步数').fill('2');
    await panel.getByLabel('目标总预算（token）').fill('1');
    await captureDesktopPage(app, page, 'session-goal', 'start-goal');
    await panel.getByRole('button', { name: '启动持续目标' }).click();
    await expect
      .poll(goal, { timeout: 15000 })
      .toMatchObject({ state: 'BUDGET_EXHAUSTED', objective, tokensUsed: 0, tokenBudget: 1 });
    expect(requests).toHaveLength(2);
    await button('查看目标').click();
    await expect(panel).toContainText('目标预算不足');
    await captureDesktopPage(app, page, 'session-goal', 'budget-reached');
    await panel.getByRole('button', { name: '编辑目标' }).click();
    await panel.getByLabel('目标总预算（token）').fill('262144');
    await panel.getByRole('button', { name: '保存目标' }).click();
    await panel.getByRole('button', { name: '恢复目标' }).click();
    await expect.poll(() => requests.length, { timeout: 20000 }).toBe(3);
    expect(requests[2]).toContain(objective);
    const dispatched = (await task())!.view.operations.find((op) => op.status === 'DISPATCHED');
    expect(dispatched).toBeDefined();
    await expect(draft).toHaveValue('输入框里的下一条草稿');
    await captureDesktopPage(app, page, 'session-goal', 'active');
    await button('暂停目标').click();
    await expect.poll(goal).toMatchObject({ state: 'PAUSED' });
    await button('查看目标').click();
    await panel.getByRole('button', { name: '取消目标' }).click();
    await panel.getByRole('button', { name: '确认取消目标' }).click();
    await expect.poll(goal).toMatchObject({ state: 'CANCELLED', finalMessageId: null });
    expect((await goal())!.tokensReserved).toBeGreaterThan(0);
    const operation = async () =>
      (await task())!.view.operations.find((op) => op.id === dispatched!.id);
    expect((await operation())?.status).toBe('DISPATCHED');
    continuation.open();
    await expect.poll(operation, { timeout: 15000 }).toMatchObject({ status: 'SUCCEEDED' });
    await expect.poll(goal).toMatchObject({
      state: 'CANCELLED',
      tokensReserved: 0,
      tokensUsed: 40,
      finalMessageId: null,
    });
    const settled = (await task())!;
    expect(settled.view.budget.unknown).toBe(0);
    expect(settled.run?.state).toBe('STOPPED');
    await expect(page.locator('.session-goal-strip')).toContainText('目标已取消');
    await expect(draft).toHaveValue('输入框里的下一条草稿');
    expect((await task())?.view.task.status).not.toBe('CANCELLED');
    expect(requests).toHaveLength(3);
    await captureDesktopPage(app, page, 'session-goal', 'cancelled');
  } finally {
    first.open();
    continuation.open();
    try {
      if (app) {
        const exit = electronProcessExit(app);
        await (await app.firstWindow()).evaluate(() => window.horae.shutdownAndExit());
        await exit;
      }
    } finally {
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    }
  }
});
