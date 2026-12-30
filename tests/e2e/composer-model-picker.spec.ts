import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { launchProjectDesktop } from './helpers/local-model-project.js';
import { captureDesktopPage } from './helpers/capture-desktop-page.js';
import { electronProcessExit } from './helpers/electron-process.js';

async function seed(page: Page, endpoint: string) {
  await page.locator('#root-goal').waitFor();
  await page.evaluate(async (endpoint) => {
    for (const [id, label] of [
      ['local-a', '本地工作站'],
      ['local-b', '实验室'],
    ] as const) {
      await window.horae.saveApiConnection({
        id,
        label,
        provider: 'openai',
        openaiProtocol: 'chat-completions',
        apiKey: 'test-only',
        endpoint: endpoint + '/' + id + '/v1',
      });
    }
    for (const [id, label] of [
      ['atlas', 'Atlas Pro'],
      ['brook', 'Brook 2'],
      ['coral', 'Coral Mini'],
      ['dawn', 'Dawn'],
      ['eon', 'Eon 3.1'],
      ['flux', 'Flux'],
      ['iris', 'Iris Vision'],
      ['lake', 'Lake'],
      ['nova', 'Nova'],
      ['rhea', 'Rhea'],
      ['solve', 'Orion Reasoner'],
      ['tide', 'Tide Flash'],
      ['x-atlas', 'Atlas Pro'],
    ] as const) {
      await window.horae.saveModelEntry({
        id,
        model: id,
        label,
        apiConnectionId: id === 'x-atlas' ? 'local-b' : 'local-a',
        capabilities: { nativeTools: false },
      });
    }
    for (const [role, ids] of [
      ['LARGE_EXECUTOR', ['atlas', 'brook']],
      ['REASONING', ['solve', 'brook']],
    ] as const)
      await window.horae.saveRolePool({
        role,
        expectedRevision: 0,
        members: ids.map((modelEntryId) => ({ modelEntryId })),
        defaultModelEntryId: ids[0],
        strategy: role === 'REASONING' ? 'FIXED' : 'RANDOM',
      });
    const { revision, ...defaults } = (await window.horae.listModelResources()).preferences;
    await window.horae.saveResourcePreferences({
      ...defaults,
      expectedRevision: revision,
      strategy: 'SINGLE',
      pinnedModelEntryId: 'atlas',
      reasoning: { mode: 'MANUAL', maxDiscussionRounds: 1 },
    });
  }, endpoint);
  await page.reload();
}

test('pick an Ultra team in the composer and send the first question through its selected solver', async () => {
  test.setTimeout(90000);
  const directory = test.info().outputPath('data');
  await mkdir(directory, { recursive: true });
  const calls: string[] = [];
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || !req.url?.endsWith('/v1/chat/completions')) {
      res.writeHead(404).end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const { model } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    calls.push(model);
    const solver = model === 'solve';
    const message = solver ? '已核对取值区间。' : '已收到求解结果。';
    const content = JSON.stringify({
      version: 1,
      kind: 'candidate',
      message,
      frontier: { summary: message, nextSteps: [], unresolved: [] },
      ...(solver && {
        reasoningReport: {
          result: 'PARTIAL',
          claims: [{ id: 'bounds', text: '已检查区间' }],
          assumptions: [],
          unresolved: ['核实端点'],
        },
      }),
    });
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const event of [
      { choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
      { choices: [], usage: { prompt_tokens: 12, completion_tokens: 14, total_tokens: 26 } },
    ])
      res.write(
        'data: ' +
          JSON.stringify({
            id: 'picker-' + calls.length,
            object: 'chat.completion.chunk',
            model,
            created: 1,
            ...event,
          }) +
          '\n\n',
      );
    res.end('data: [DONE]\n\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  let app: ElectronApplication | undefined;
  try {
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw Error('No fixture endpoint');
    app = await launchProjectDesktop(join(directory, 'runtime'), join(directory, 'profile'));
    const page = await app.firstWindow();
    page.setDefaultTimeout(10000);
    page.on('pageerror', (error) => console.error(error.message));
    await seed(page, 'http://127.0.0.1:' + addr.port);
    const models = page.getByRole('button', { name: '模型与协作模式', exact: true });
    const mode = page.getByRole('button', { name: '协作方式', exact: true });
    const plus = page.getByRole('button', { name: '添加上下文', exact: true });
    const goal = page.locator('#root-goal');
    const search = page.getByRole('searchbox', { name: '搜索聊天模型' });
    const menu = page.getByRole('menu', { name: '模型与协作模式' });
    const catalog = () => page.evaluate(() => window.horae.listModelResources());
    await expect(models).toContainText('Atlas Pro');
    await goal.fill('核对区间的端点');
    await models.click();
    await expect(search).toBeFocused();
    await expect(menu).toContainText('新会话默认模型');
    await captureDesktopPage(app, page, 'model-picker', 'models');
    await search.fill('Atlas Pro');
    const sameName = menu.getByRole('menuitemradio', { name: 'Atlas Pro', exact: true });
    await expect(sameName).toHaveCount(2);
    await expect(sameName.first()).toContainText('atlas');
    await expect(sameName.last()).toContainText('x-atlas');
    await search.press('Enter');
    await expect(sameName.first()).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await expect(sameName.last()).toBeFocused();
    await captureDesktopPage(app, page, 'model-picker', 'duplicate-alias');
    await page.keyboard.press('Escape');
    await expect(search).toBeFocused();
    await expect(search).toHaveValue('');
    expect((await catalog()).preferences.pinnedModelEntryId).toBe('atlas');
    await search.fill('实验室 atlas');
    await expect(menu.getByRole('menuitemradio')).toHaveCount(1);
    await search.evaluate((field) => {
      for (const options of [{ isComposing: true }, { keyCode: 229 }, { repeat: true }])
        field.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, ...options }),
        );
    });
    await expect(search).toBeFocused();
    expect((await catalog()).preferences.pinnedModelEntryId).toBe('atlas');
    await search.press('Enter');
    await expect(menu).not.toBeVisible();
    await expect(models).toContainText('实验室');
    await expect(goal).toHaveValue('核对区间的端点');
    expect(calls).toEqual([]);
    await mode.click();
    await menu.getByRole('menuitemradio', { name: 'Ultra', exact: true }).click();
    await expect(menu).toContainText('Ultra 需要一名可用的指挥者');
    await menu.getByRole('menuitem', { name: /^指挥者 ·/ }).click();
    await menu.getByRole('menuitem', { name: '加入指挥者并使用 · Dawn' }).click();
    await expect(menu).toContainText('Dawn');
    await menu.getByRole('menuitem', { name: /^大模型执行者 ·/ }).click();
    await menu.getByRole('menuitemradio', { name: 'Brook 2', exact: true }).click();
    await menu.getByRole('menuitem', { name: /^小模型执行者 ·/ }).click();
    await menu.getByRole('menuitem', { name: '加入小模型执行者并使用 · Coral Mini' }).click();
    await expect(menu.getByRole('menuitem', { name: '小模型执行者 · Coral Mini' })).toBeVisible();
    await expect(mode).toHaveAttribute('aria-expanded', 'true');
    await captureDesktopPage(app, page, 'model-picker', 'team');
    await menu.getByRole('menuitem', { name: /^大模型执行者 ·/ }).click();
    await menu.getByRole('menuitemradio', { name: /按池配置分配/ }).click();
    await expect(menu).toContainText('随机分配');
    await menu.getByRole('menuitem', { name: /^大模型执行者 ·/ }).click();
    await menu.getByRole('menuitemradio', { name: 'Brook 2', exact: true }).click();
    await expect(menu.getByRole('menuitem', { name: '大模型执行者 · Brook 2' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(menu).not.toBeVisible();
    const saved = await catalog();
    expect(saved.preferences).toMatchObject({
      strategy: 'ULTRA',
      pinnedModelEntryId: 'dawn',
      ultraLargeModelEntryId: 'brook',
      ultraSmallModelEntryId: 'coral',
    });
    expect(saved.pools.find((pool) => pool.role === 'LARGE_EXECUTOR')).toMatchObject({
      strategy: 'RANDOM',
      defaultModelEntryId: 'atlas',
    });
    await plus.click();
    await captureDesktopPage(app, page, 'model-picker', 'add');
    await page.getByRole('menuitem', { name: '深入推理' }).click();
    const editor = page.getByRole('group', { name: '推理池执行配置' });
    await editor.getByLabel('推理池执行方式').selectOption('BILATERAL_DIALOGUE');
    await editor.getByLabel('助手 A 的模型').selectOption('solve');
    await editor.getByLabel('助手 B 的模型').selectOption('brook');
    await captureDesktopPage(app, page, 'model-picker', 'reasoning');
    await page.getByRole('button', { name: '改为普通消息' }).click();
    await expect(goal).toHaveValue('核对区间的端点');
    await expect(editor).not.toBeVisible();
    await plus.click();
    await page.getByRole('menuitem', { name: '深入推理' }).click();
    await editor.getByLabel('推理模型', { exact: true }).selectOption('solve');
    await page.reload();
    await expect(editor.getByLabel('推理模型', { exact: true })).toHaveValue('solve');
    await expect(goal).toHaveValue('核对区间的端点');
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setSize(840, 720));
    await mode.click();
    await expect(menu).toBeInViewport({ ratio: 0.99 });
    await expect(menu).toContainText('Brook 2');
    await captureDesktopPage(app, page, 'model-picker', 'team-narrow');
    await page.keyboard.press('Escape');
    expect(calls).toEqual([]);
    await page.getByRole('button', { name: '开始推理', exact: true }).click();
    await expect.poll(() => calls[0], { timeout: 18000 }).toBe('solve');
    await expect.poll(() => calls[1], { timeout: 18000 }).toBe('dawn');
    const snapshot = await page.evaluate(async () =>
      window.horae.getTaskModelResources({
        taskId: (await window.horae.getSnapshot()).tasks[0]!.task.id,
      }),
    );
    expect(
      snapshot?.pools
        .find((pool) => pool.role === 'LARGE_EXECUTOR')
        ?.members.map((m) => m.modelEntryId),
    ).toEqual(['brook']);
    expect(
      snapshot?.pools
        .find((pool) => pool.role === 'SMALL_EXECUTOR')
        ?.members.map((m) => m.modelEntryId),
    ).toEqual(['coral']);
    const taskId = snapshot!.taskId;
    const current = () => page.evaluate((taskId) => window.horae.getUserTask({ taskId }), taskId);
    await expect
      .poll(async () => (await current())?.run?.state, { timeout: 20000 })
      .toBe('STOPPED');
    const requestCount = calls.length;
    await mode.click();
    await expect(menu).toContainText('Coral Mini');
    const single = menu.getByRole('menuitemradio', { name: '单执行者', exact: true });
    const brook = menu.getByRole('menuitemradio', { name: 'Brook 2', exact: true });
    const commit = menu.getByRole('menuitem', { name: /切换为单执行者/ });
    await single.click();
    await brook.click();
    await page.keyboard.press('Tab');
    await expect(commit).toBeFocused();
    await expect(page.locator('.workspace > .error-banner')).toHaveCount(0);
    await captureDesktopPage(app, page, 'model-picker', 'pending-switch');
    await page.keyboard.press('Escape');
    await expect(commit).toHaveCount(0);
    await expect(brook).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(menu).toContainText('Coral Mini');
    await expect(menu.getByRole('menuitemradio', { name: 'Ultra', exact: true })).toBeFocused();
    expect((await current())?.runtime?.binding.architecture).toBe('ULTRA');
    await single.click();
    await brook.click();
    await expect(menu.getByRole('menuitemradio', { name: 'Atlas Pro' })).toHaveCount(0);
    expect((await current())?.runtime?.binding.architecture).toBe('ULTRA');
    await commit.click();
    await expect.poll(async () => (await current())?.runtime?.binding.architecture).toBe('SINGLE');
    await expect(mode).toContainText('单执行者');
    await expect(models).toContainText('Brook 2');
    expect((await catalog()).preferences.strategy).toBe('ULTRA');
    await mode.click();
    await menu.getByRole('menuitemradio', { name: 'Ultra', exact: true }).click();
    await menu.getByRole('menuitemradio', { name: 'Dawn', exact: true }).click();
    await menu.getByRole('menuitem', { name: /切换为 Ultra/ }).click();
    await expect.poll(async () => (await current())?.runtime?.binding.architecture).toBe('ULTRA');
    await expect(models).toContainText('Dawn');
    expect(calls).toHaveLength(requestCount);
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
