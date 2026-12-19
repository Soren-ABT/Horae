import { test, expect, _electron as electron, type ElectronApplication } from '@playwright/test';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { mkdir } from 'node:fs/promises';
import { once } from 'node:events';
import { electronProcessExit } from './helpers/electron-process.js';
import { captureDesktopPage } from './helpers/capture-desktop-page.js';

test('keeps only confirmed preferences across conversations and pauses native reuse', async () => {
  test.setTimeout(120000);
  const directory = test.info().outputPath('data');
  await mkdir(directory, { recursive: true });
  const calls: string[] = [];
  const server = createServer(async (req, res) => {
    if (req.url === '/v1/models') {
      res
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ data: [{ id: 'offline-chat' }] }));
      return;
    }
    if (req.url !== '/v1/chat/completions') {
      res.writeHead(404).end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const piece of req) chunks.push(piece);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    calls.push(JSON.stringify(body.messages));
    const msg = JSON.stringify({
      version: 1,
      kind: 'candidate',
      message: '测试回答已交付。',
      frontier: { summary: '完成', nextSteps: [], unresolved: [] },
    });
    const event = {
      id: 'chat-fixture',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'offline-chat',
    };
    res.writeHead(200, { 'content-type': 'text/event-stream' }).end(
      [
        {
          ...event,
          choices: [{ index: 0, delta: { role: 'assistant', content: msg }, finish_reason: null }],
        },
        { ...event, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
        {
          ...event,
          choices: [],
          usage: { prompt_tokens: 12, completion_tokens: 14, total_tokens: 26 },
        },
      ]
        .map((x) => 'data: ' + JSON.stringify(x) + '\n\n')
        .join('') + 'data: [DONE]\n\n',
    );
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('No fixture address');
  let app: ElectronApplication | undefined;
  try {
    app = await electron.launch({
      executablePath: createRequire(import.meta.url)('electron'),
      args: [resolve('apps/desktop')],
      env: {
        ...process.env,
        HORAE_E2E: '1',
        HORAE_DATA_DIR: join(directory, 'runtime'),
        HORAE_ELECTRON_USER_DATA: join(directory, 'profile'),
        HORAE_NODE_PATH: process.execPath,
      },
    });
    const page = await app.firstWindow();
    await expect(page.locator('.app-rail')).toBeVisible();
    await page.getByRole('button', { name: '接入模型 API' }).click();
    await page.getByRole('button', { name: '添加 API', exact: true }).click();
    const form = page.getByRole('form', { name: 'API 连接配置' });
    await form.getByLabel('名称', { exact: true }).fill('Memory fixture');
    await form
      .getByLabel('API 地址', { exact: true })
      .fill('http://127.0.0.1:' + address.port + '/v1/chat/completions');
    await form.getByLabel('API Key', { exact: true }).fill('local-fixture-only');
    await form.getByRole('button', { name: '保存连接', exact: true }).click();
    const model = page.getByRole('form', { name: '模型配置' });
    await model.getByLabel('API 返回的模型').selectOption('offline-chat');
    await model.getByRole('button', { name: '保存模型', exact: true }).click();
    await page.getByRole('button', { name: '完成设置', exact: true }).click();
    await page.locator('#root-goal').fill('我习惯先看结论，再看证据。');
    await page.getByRole('button', { name: '发送并开始', exact: true }).click();
    await expect(page.locator('.chat-main')).toContainText('测试回答已交付。', {
      timeout: 40000,
    });
    const settings = async () => {
      await page.keyboard.press('Control+,');
      await page
        .getByRole('navigation', { name: '设置分类' })
        .getByRole('button', { name: '全局记忆', exact: true })
        .click();
      await expect(page.getByRole('switch', { name: '启用全局记忆' })).toBeVisible();
    };
    await settings();
    const memorySwitch = page.getByRole('switch', { name: '启用全局记忆' });
    await expect(memorySwitch).not.toBeChecked();
    await page.getByRole('button', { name: '从当前对话识别偏好' }).click();
    await page.getByRole('button', { name: '确认前编辑' }).click();
    await expect(page.getByLabel('记忆内容')).toHaveValue('我习惯先看结论，再看证据');
    expect(
      (await page.evaluate(() => window.horae.globalMemory({ action: 'get' }))).profile.items,
    ).toHaveLength(0);
    await page.getByLabel('记忆内容').fill('先给出结论，再给证据 ALPHA_31415');
    await page.getByRole('button', { name: '确认保存' }).click();
    await expect(page.locator('.gm-item')).toContainText('ALPHA_31415');
    await memorySwitch.click();
    await expect(memorySwitch).toBeChecked();
    await page.mouse.move(0, 0);
    await captureDesktopPage(app, page, 'global-memory', 'memory');
    await page.keyboard.press('Escape');
    await page.keyboard.press('Control+n');
    await page.locator('#root-goal').fill('请分析增长趋势。');
    await page.getByRole('button', { name: '发送并开始', exact: true }).click();
    await expect
      .poll(() => calls.some((x) => x.includes('ALPHA_31415')), { timeout: 40000 })
      .toBe(true);
    await expect(page.locator('.chat-main')).toContainText('测试回答已交付。', { timeout: 40000 });
    await page.getByRole('button', { name: '添加上下文', exact: true }).click();
    await page.getByRole('menuitem', { name: /资料与上下文/ }).click();
    const panel = page.locator('.request-context');
    await expect(panel).toContainText('offline-chat');
    await expect(panel.locator('dt', { hasText: '全局记忆' }).locator('+ dd')).toHaveText('1 / 0');
    const toggle = panel.getByLabel('允许本会话使用全局记忆');
    await expect(toggle).toBeChecked();
    await toggle.click();
    await expect(toggle).not.toBeChecked();
    await captureDesktopPage(app, page, 'global-memory', 'context');
    const count = calls.length;
    await page.locator('#followup-message').fill('再举个例子。');
    await page.locator('#followup-message').press('Enter');
    await expect.poll(() => calls.length, { timeout: 40000 }).toBeGreaterThan(count);
    expect(calls.slice(count).join('')).not.toContain('ALPHA_31415');
    await expect(panel.locator('dt', { hasText: '全局记忆' }).locator('+ dd')).toHaveText('0 / 0', {
      timeout: 20000,
    });
    await settings();
    await expect(page.getByRole('switch', { name: '在当前会话中使用' })).not.toBeChecked();
    await expect(page.getByRole('button', { name: '从当前对话识别偏好' })).toBeDisabled();
    await page.keyboard.press('Escape');
    await page.keyboard.press('Control+n');
    await page.getByRole('button', { name: '添加上下文', exact: true }).click();
    await page.getByRole('menuitem', { name: /目标与硬约束/ }).click();
    await page.getByLabel('本次新对话不使用全局记忆').check();
    await page.getByRole('button', { name: '关闭工作面板', exact: true }).click();
    const previous = calls.length;
    await page.locator('#root-goal').fill('请记录这个临时问题。');
    await page.getByRole('button', { name: '发送并开始', exact: true }).click();
    await expect.poll(() => calls.length, { timeout: 40000 }).toBeGreaterThan(previous);
    expect(calls.slice(previous).join('')).not.toContain('ALPHA_31415');
    await expect(page.locator('.chat-main')).toContainText('测试回答已交付。', { timeout: 40000 });
    await settings();
    await expect(memorySwitch).toBeChecked();
    await expect(page.getByRole('switch', { name: '在当前会话中使用' })).not.toBeChecked();
    await page.getByRole('button', { name: '清空全局记忆', exact: true }).click();
    await page.getByRole('button', { name: '确认清空并停用' }).click();
    await expect(memorySwitch).not.toBeChecked();
    expect(
      (await page.evaluate(() => window.horae.globalMemory({ action: 'get' }))).profile.items,
    ).toHaveLength(0);
  } finally {
    server.closeAllConnections();
    server.close();
    if (app) {
      const exited = electronProcessExit(app),
        closed = app.waitForEvent('close');
      await (await app.firstWindow()).evaluate(() => window.horae.shutdownAndExit());
      await closed;
      await exited;
    }
  }
});
