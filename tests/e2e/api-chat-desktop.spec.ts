import { test, expect, _electron as electron, type ElectronApplication } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { electronProcessExit } from './helpers/electron-process.js';
import { evidenceDirectory } from './helpers/evidence.js';

test('saved API models can send, switch within a chat, and survive reopening without role setup', async () => {
  test.setTimeout(200000);
  const directory = test.info().outputPath('runtime');
  mkdirSync(directory, { recursive: true });
  const shared = 'shared-chat',
    keys = { a: randomUUID(), b: randomUUID() };
  const calls: { site: string; model: string; receivedOwnKey: boolean }[] = [];
  let refuseChat = true;
  let releaseFirst!: () => void;
  const firstChunkSeen = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  let splitNext = true;
  const service = createServer(async (req, res) => {
    const [, site, version, ...tail] = (req.url ?? '').split('/');
    const route = tail.join('/');
    if (
      (site !== 'a' && site !== 'b') ||
      version !== 'v1' ||
      req.headers.authorization !== 'Bearer ' + keys[site]
    ) {
      res.writeHead(401).end();
      return;
    }
    if (route === 'models' && req.method === 'GET') {
      if (site === 'b') {
        res.writeHead(404).end();
        return;
      }
      res
        .writeHead(200, { 'Content-Type': 'application/json' })
        .end(JSON.stringify({ data: [{ id: shared }, { id: 'another-chat' }] }));
      return;
    }
    if (route !== 'chat/completions' || req.method !== 'POST') {
      res.writeHead(404).end();
      return;
    }
    const buffers: Buffer[] = [];
    for await (const chunk of req) buffers.push(chunk);
    const body = JSON.parse(Buffer.concat(buffers).toString('utf8'));
    if (site === 'a' && body.model === 'another-chat') {
      res
        .writeHead(429, { 'Content-Type': 'application/json' })
        .end(JSON.stringify({ error: { message: 'Fixture limit', code: 'rate_limit_exceeded' } }));
      return;
    }
    if (!body.stream || !Array.isArray(body.messages)) {
      res.writeHead(400).end();
      return;
    }
    calls.push({
      site,
      model: body.model,
      receivedOwnKey: req.headers.authorization === 'Bearer ' + keys[site],
    });
    if (refuseChat) {
      res
        .writeHead(401, { 'Content-Type': 'application/json' })
        .end(JSON.stringify({ error: { message: 'private-fixture-diagnostic' } }));
      return;
    }
    const msg = site === 'a' ? '第一条连接已收到消息。' : '第二条连接已收到消息。';
    const reply = JSON.stringify({
      version: 1,
      kind: 'candidate',
      message: msg,
      frontier: { summary: msg, nextSteps: [], unresolved: [] },
    });
    const common = {
      id: randomUUID(),
      object: 'chat.completion.chunk',
      created: 1,
      model: body.model + '-2026-12-01',
    };
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    let rest = reply;
    if (splitNext) {
      splitNext = false;
      const firstLength = reply.indexOf('第一条连接已') + '第一条连接已'.length;
      const first = {
        ...common,
        choices: [
          {
            index: 0,
            delta: { role: 'assistant', content: reply.slice(0, firstLength) },
            finish_reason: null,
          },
        ],
      };
      res.write('data: ' + JSON.stringify(first) + '\n\n');
      rest = reply.slice(firstLength);
      await firstChunkSeen;
    }
    const chunks = [
      {
        ...common,
        choices: [{ index: 0, delta: { role: 'assistant', content: rest }, finish_reason: null }],
      },
      { ...common, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
      {
        ...common,
        choices: [],
        usage: { prompt_tokens: 12, completion_tokens: 18, total_tokens: 30 },
      },
    ];
    res.end(chunks.map((c) => 'data: ' + JSON.stringify(c) + '\n\n').join('') + 'data: [DONE]\n\n');
  });
  await new Promise<void>((done) => service.listen(0, '127.0.0.1', done));
  const port = (service.address() as AddressInfo).port;
  const packed = process.env.HORAE_E2E_WORKBENCH_APP;
  const launch = () =>
    electron.launch({
      executablePath: packed ?? createRequire(import.meta.url)('electron'),
      args: packed ? [] : [resolve('apps/desktop')],
      env: {
        ...Object.fromEntries(
          Object.entries(process.env).filter(
            (entry): entry is [string, string] => entry[1] !== undefined,
          ),
        ),
        HORAE_E2E: '1',
        HORAE_DATA_DIR: join(directory, 'data'),
        HORAE_ELECTRON_USER_DATA: join(directory, 'profile'),
        ...(!packed && { HORAE_NODE_PATH: process.execPath }),
      },
    });
  let app: ElectronApplication | undefined;
  const close = async () => {
    if (!app) return;
    const exited = electronProcessExit(app),
      page = await app.firstWindow();
    const closed = app.waitForEvent('close');
    await page.evaluate(() => window.horae.shutdownAndExit());
    await closed;
    await exited;
    app = undefined;
    await expect
      .poll(() => existsSync(join(directory, 'data', 'control-endpoint.json')), { timeout: 20000 })
      .toBe(false);
  };
  try {
    app = await launch();
    const page = await app.firstWindow();
    const capture = async (file: string) => {
      const bytes = await app!.evaluate(async ({ BrowserWindow }) => {
        const w = BrowserWindow.getAllWindows()[0]!;
        w.webContents.invalidate();
        await w.capturePage(undefined, { stayHidden: true });
        return (await w.capturePage(undefined, { stayHidden: true })).toPNG().toString('base64');
      });
      writeFileSync(
        join(evidenceDirectory('api-chat'), file + '.png'),
        Buffer.from(bytes, 'base64'),
      );
    };
    const configure = async (site: 'a' | 'b') => {
      await page.getByRole('button', { name: '添加 API', exact: true }).click();
      const form = page.getByRole('form', { name: 'API 连接配置' });
      await form.getByLabel('名称', { exact: true }).fill('连接 ' + site.toUpperCase());
      await form
        .getByLabel('API 地址', { exact: true })
        .fill('http://127.0.0.1:' + port + '/' + site + '/v1/chat/completions');
      await form.getByLabel('API Key', { exact: true }).fill(keys[site]);
      await form.getByRole('button', { name: '保存连接', exact: true }).click();
      const editor = page.getByRole('form', { name: '模型配置' });
      if (site === 'a') {
        await editor.getByLabel('API 返回的模型').selectOption(shared);
        await capture('choose-from-api');
      } else {
        await expect(editor.getByRole('status')).toContainText('手动填写模型 ID');
        await editor.getByLabel('模型 ID', { exact: true }).fill(shared);
      }
      await editor.getByRole('button', { name: '保存模型', exact: true }).click();
      await page.getByRole('button', { name: '完成设置', exact: true }).click();
    };
    await page.getByRole('button', { name: '接入模型 API' }).click();
    await configure('a');
    await expect(page.getByRole('button', { name: '模型与协作模式', exact: true })).toContainText(
      shared,
    );
    await page.locator('#root-goal').fill('请确认第一条连接。');
    await page.getByRole('button', { name: '发送并开始', exact: true }).click();
    const transcript = page.getByRole('region', { name: '主对话消息' });
    const status = transcript.getByRole('status');
    await expect(status.filter({ hasText: 'HTTP 401' })).toHaveCount(1, { timeout: 30000 });
    await expect(status).toHaveCount(1);
    await expect(status).toContainText('HTTP 401');
    await expect(transcript.getByText('正在等待首段回复', { exact: true })).toHaveCount(0);
    await expect(transcript.locator('.live-activity')).toHaveCount(0);
    await expect(transcript).not.toContainText('private-fixture-diagnostic');
    expect(calls).toHaveLength(1);
    const rejected = await page.evaluate(async () => {
      const taskId = (await window.horae.getSnapshot()).tasks[0]!.task.id;
      return window.horae.getUserTask({ taskId });
    });
    expect(rejected?.view.task.status).toBe('READY');
    expect(rejected?.view.budget.unknown).toBe(0);
    expect(rejected?.run?.reason).toBe('MODEL_REQUEST_REJECTED');
    refuseChat = false;
    await page.locator('#followup-message').fill('请在同一对话重试。');
    await page.locator('#followup-message').press('Enter');
    try {
      await expect(transcript).toContainText('第一条连接已', { timeout: 20000 });
      await expect(transcript).not.toContainText('已收到消息。');
      await expect(transcript).not.toContainText('frontier');
      expect(calls).toHaveLength(2);
      await transcript.getByText('第一条连接已', { exact: true }).evaluate((element) => {
        const node = element.firstChild!;
        const selection = document.getSelection()!;
        selection.setBaseAndExtent(node, 1, node, 4);
      });
    } finally {
      releaseFirst();
    }
    await expect(page.locator('.chat-main')).toContainText('第一条连接已收到消息。', {
      timeout: 40000,
    });
    await expect
      .poll(() => page.evaluate(() => document.getSelection()?.toString()))
      .toBe('一条连');
    expect(calls.some((c) => c.site === 'a' && c.model === shared && c.receivedOwnKey)).toBe(true);
    const getTaskId = () =>
      page.evaluate(async () => (await window.horae.getSnapshot()).tasks[0]!.task.id);
    const first = await getTaskId();
    const menu = page.getByRole('button', { name: '模型与协作模式', exact: true });
    await test.step('bind a different model on the same API during a rate limit', async () => {
      await expect(
        page.locator('.chat-message.from-assistant[data-message-id]').filter({
          hasText: '第一条连接已收到消息。',
        }),
      ).toHaveCount(1);
      await menu.click();
      await page.getByRole('menuitem', { name: 'API 与模型', exact: true }).click();
      await page.getByRole('button', { name: '添加模型', exact: true }).click();
      const editor = page.getByRole('form', { name: '模型配置' });
      await editor.getByLabel('API 返回的模型').selectOption('another-chat');
      await editor.getByRole('button', { name: '保存模型', exact: true }).click();
      await page.getByRole('button', { name: '测试 another-chat', exact: true }).click();
      await expect(page.getByText('服务限流，请稍后再试', { exact: true })).toBeVisible();
      await page.getByRole('button', { name: '完成设置', exact: true }).click();
      const requestCount = calls.length;
      await menu.click();
      await page
        .getByRole('group', { name: '连接 A', exact: true })
        .getByRole('menuitemradio', { name: 'another-chat', exact: true })
        .click();
      await expect(menu).toContainText('another-chat');
      expect(
        await page.evaluate(
          async (taskId) => (await window.horae.getUserTask({ taskId }))?.root.modelBinding.model,
          first,
        ),
      ).toBe('another-chat');
      expect(calls).toHaveLength(requestCount);
    });
    await menu.click();
    await page.getByRole('menuitem', { name: 'API 与模型', exact: true }).click();
    await configure('b');
    await expect(menu).toContainText('another-chat');
    await menu.click();
    await capture('chat-switch');
    await page
      .getByRole('group', { name: '连接 B', exact: true })
      .getByRole('menuitemradio', { name: shared, exact: true })
      .click();
    const target = (await page.evaluate(() => window.horae.listModelResources())).connections.find(
      (c) => c.label === '连接 B',
    )!;
    await expect
      .poll(async () =>
        page.evaluate(
          async ({ first, id }) => {
            const task = await window.horae.getUserTask({ taskId: first });
            const snapshot = await window.horae.getTaskModelResources({ taskId: first });
            return snapshot?.pools
              .flatMap((p) => p.members)
              .some(
                (m) =>
                  m.apiConnectionId === id &&
                  m.slot.modelBinding.connectionId === task?.root.modelBinding.connectionId,
              );
          },
          { first, id: target.id },
        ),
      )
      .toBe(true);
    await expect(menu).toContainText('连接 B');
    await page.locator('#followup-message').fill('请使用刚选择的模型继续。');
    await page.locator('#followup-message').press('Enter');
    await expect(page.locator('.chat-main')).toContainText('第二条连接已收到消息。', {
      timeout: 40000,
    });
    expect(calls.some((c) => c.site === 'b' && c.model === shared && c.receivedOwnKey)).toBe(true);
    await test.step('continue a fork with its inherited API model', async () => {
      const answer = page
        .locator('.chat-message.from-assistant[data-message-id]')
        .filter({ hasText: '第二条连接已收到消息。' })
        .last();
      await answer.getByRole('button', { name: '更多消息操作' }).click();
      await answer.getByRole('menuitem', { name: '从此消息分叉' }).click();
      await page
        .getByRole('dialog', { name: '从此消息分叉' })
        .getByRole('button', { name: '创建分支' })
        .click();
      await expect(page.locator('.topbar .breadcrumb')).toContainText('分叉');
      const count = calls.filter((c) => c.site === 'b').length;
      await expect(page.locator('.composer-feedback').filter({ hasText: '已移除' })).toHaveCount(0);
      const input = page.locator('#followup-message');
      await input.fill('请在分支里继续。');
      await input.press('Enter');
      await expect.poll(() => calls.filter((c) => c.site === 'b').length).toBeGreaterThan(count);
      await expect(
        page
          .locator('.chat-message.from-assistant[data-message-id]')
          .filter({ hasText: '第二条连接已收到消息。' }),
      ).toHaveCount(2);
      await menu.click();
      await page
        .getByRole('group', { name: '连接 A', exact: true })
        .getByRole('menuitemradio', { name: shared, exact: true })
        .click();
      await expect(menu).toContainText('连接 A');
      expect(
        await page.evaluate(
          async (id) =>
            (await window.horae.getUserTask({ taskId: id }))?.root.modelBinding.endpoint,
          first,
        ),
      ).toContain('/b/v1');
      await page.evaluate(async () => {
        const catalog = await window.horae.listModelResources();
        const api = catalog.connections.find((item) => item.label === '连接 A')!;
        const model = catalog.models.find(
          (item) => item.apiConnectionId === api.id && item.model === 'shared-chat',
        )!;
        await window.horae.deleteModelEntry({ id: model.id, expectedRevision: model.revision });
      });
      const notice = page.locator('.composer-feedback').filter({ hasText: '已移除' });
      await expect(notice).toHaveCSS('font-size', '15px');
      await capture('recover-fork-model');
      await notice.getByRole('button', { name: '选择模型', exact: true }).click();
      await page
        .getByRole('group', { name: '连接 B', exact: true })
        .getByRole('menuitemradio', { name: shared, exact: true })
        .click();
      await expect(notice).toHaveCount(0);
      await input.fill('恢复后继续。');
      await input.press('Enter');
      await expect
        .poll(() => calls.filter((c) => c.site === 'b').length)
        .toBeGreaterThan(count + 1);
      await expect(
        page
          .locator('.chat-message.from-assistant[data-message-id]')
          .filter({ hasText: '第二条连接已收到消息。' }),
      ).toHaveCount(3);
    });
    await page.keyboard.press('Control+n');
    await expect(page.locator('#root-goal')).toBeVisible();
    await menu.click();
    await page
      .getByRole('group', { name: '连接 B', exact: true })
      .getByRole('menuitemradio', { name: shared, exact: true })
      .click();
    await expect
      .poll(() =>
        page.evaluate(
          async () => (await window.horae.listModelResources()).preferences.pinnedModelEntryId,
        ),
      )
      .not.toBeNull();
    await close();
    app = await launch();
    const reopened = await app.firstWindow();
    await reopened.keyboard.press('Control+n');
    await reopened.locator('#root-goal').fill('重新打开后的测试消息。');
    const before = calls.filter((c) => c.site === 'b').length;
    await reopened.getByRole('button', { name: '发送并开始', exact: true }).click();
    await expect(reopened.locator('.chat-main')).toContainText('第二条连接已收到消息。', {
      timeout: 40000,
    });
    expect(calls.filter((c) => c.site === 'b').length).toBeGreaterThan(before);
    expect(
      (await reopened.evaluate(() => window.horae.listModelResources())).pools.every(
        (p) => p.members.length === 0,
      ),
    ).toBe(true);
  } finally {
    releaseFirst();
    await close();
    service.closeAllConnections();
    await new Promise<void>((done) => service.close(() => done()));
    if (
      dirname(resolve(directory)) !== resolve(test.info().outputDir) ||
      basename(directory) !== 'runtime'
    ) {
      throw new Error('UNSAFE_TEST_CLEANUP');
    }
    await rm(directory, { recursive: true, force: true, maxRetries: 12, retryDelay: 150 });
  }
});
