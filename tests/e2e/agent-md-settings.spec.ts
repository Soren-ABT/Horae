import { test, expect, _electron as electron, type ElectronApplication } from '@playwright/test';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { mkdir } from 'node:fs/promises';
import { once } from 'node:events';
import { electronProcessExit } from './helpers/electron-process.js';

test('edits both AgentMD layers in settings and sends only applicable bodies to the model', async () => {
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
      message: '两层指令已到达测试接口。',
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
    await page.keyboard.press('Control+,');
    await page
      .getByRole('navigation', { name: '设置分类' })
      .getByRole('button', { name: 'Agent 指令', exact: true })
      .click();
    await page.getByRole('textbox', { name: '回复风格', exact: true }).fill('REPLY_MARKER_77');
    await page.getByRole('button', { name: '科研', exact: true }).click();
    await page.getByRole('textbox', { name: '科研', exact: true }).fill('METIS_MARKER_88');
    await page.getByRole('button', { name: '保存偏好' }).click();
    await page.getByText('按章节调整', { exact: false }).first().click();
    await page.getByRole('button', { name: /共同约定/ }).click();
    await page.getByRole('textbox', { name: '章节正文' }).fill('CUSTOM_CORE_11');
    await page.getByRole('button', { name: '应用本节' }).click();
    await page.getByText('模拟当前设置下的模型请求').click();
    await page.getByRole('combobox', { name: '工作模式' }).selectOption('research');
    await page.getByRole('button', { name: '查看生效指令' }).click();
    const simulation = page.getByRole('region', { name: '模拟结果' });
    await expect(simulation).toContainText('REPLY_MARKER_77');
    await expect(simulation).toContainText('CUSTOM_CORE_11');
    await expect(simulation).toContainText('METIS_MARKER_88');
    await page.getByRole('combobox', { name: '执行角色' }).selectOption('context');
    await page.getByRole('button', { name: '查看生效指令' }).click();
    await expect(simulation).toContainText('CUSTOM_CORE_11');
    await expect(simulation).not.toContainText('REPLY_MARKER_77');
    await expect(simulation).not.toContainText('METIS_MARKER_88');
    await page.getByRole('button', { name: '编辑默认指令', exact: true }).click();
    await expect(page.getByLabel('指令正文')).toHaveCount(0);
    await page.getByRole('button', { name: '继续编辑默认指令' }).click();
    await expect
      .poll(async () =>
        (await page.getByLabel('指令正文').inputValue()).includes('horae-agentmd:1'),
      )
      .toBe(true);
    const content = [
      '<!-- horae-agentmd:1 -->',
      '# 我的默认指令',
      '## 通用规则',
      '<!-- horae {"id":"base","load":"always"} -->',
      'BASE_MARKER_38',
      ...Array.from({ length: 450 }, (_, i) =>
        [
          '## ' + 'EXPENSIVE_TITLE_'.repeat(14) + i,
          '<!-- horae ' + JSON.stringify({ id: 'small-' + i, load: 'always' }) + ' -->',
          'step',
        ].join('\n'),
      ),
      '## 按需材料',
      '<!-- horae {"id":"manual","load":"reference"} -->',
      'OMITTED_BODY_19'.repeat(31000),
    ].join('\n');
    await page.getByLabel('导入 Markdown 文件').setInputFiles({
      name: 'default.md',
      mimeType: 'text/markdown',
      buffer: Buffer.from(content),
    });
    await page.getByRole('button', { name: '保存指令' }).click();
    await page.getByRole('button', { name: '添加个人指令' }).click();
    await page.getByLabel('指令正文').fill('PERSONAL_MARKER_72');
    await page.getByRole('button', { name: '保存指令' }).click();
    await page.getByRole('button', { name: '停用个人指令' }).click();
    await page.getByRole('button', { name: '启用个人指令' }).click();
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: '接入模型 API' }).click();
    await page.getByRole('button', { name: '添加 API', exact: true }).click();
    const form = page.getByRole('form', { name: 'API 连接配置' });
    await form.getByLabel('名称', { exact: true }).fill('AgentMD fixture');
    await form
      .getByLabel('API 地址', { exact: true })
      .fill('http://127.0.0.1:' + address.port + '/v1/chat/completions');
    await form.getByLabel('API Key', { exact: true }).fill('local-fixture-only');
    await form.getByRole('button', { name: '保存连接', exact: true }).click();
    const model = page.getByRole('form', { name: '模型配置' });
    await model.getByLabel('API 返回的模型').selectOption('offline-chat');
    await model.getByRole('button', { name: '保存模型', exact: true }).click();
    await page.getByRole('button', { name: '完成设置', exact: true }).click();
    await page.locator('#root-goal').fill('请确认当前任务。');
    await page.getByRole('button', { name: '发送并开始', exact: true }).click();
    await expect(page.locator('.chat-main')).toContainText('两层指令已到达测试接口。', {
      timeout: 40000,
    });
    const actual = calls.find((x) => x.includes('BASE_MARKER_38'));
    expect(actual).toBeDefined();
    expect(actual).toContain('PERSONAL_MARKER_72');
    expect(actual).toContain('REPLY_MARKER_77');
    expect(actual).not.toContain('METIS_MARKER_88');
    expect(actual).not.toContain('CUSTOM_CORE_11');
    expect(actual!.indexOf('BASE_MARKER_38')).toBeLessThan(actual!.indexOf('PERSONAL_MARKER_72'));
    expect(actual).not.toContain('OMITTED_BODY_19');
    expect(actual).toContain('small-449');
    expect(actual).not.toContain('EXPENSIVE_TITLE_');
    await page.keyboard.press('Control+,');
    await page
      .getByRole('navigation', { name: '设置分类' })
      .getByRole('button', { name: 'Agent 指令', exact: true })
      .click();
    await page.getByRole('button', { name: '编辑默认指令', exact: true }).click();
    await page.getByRole('button', { name: '继续编辑默认指令' }).click();
    await page.getByRole('button', { name: '恢复出厂默认指令' }).click();
    await expect(page.getByRole('button', { name: '恢复出厂默认指令' })).toHaveCount(0);
    const restored = await page.evaluate(() => window.horae.agentMd({ action: 'get' }));
    expect(restored.builtinModified).toBe(false);
    expect(restored.personal?.sections).toHaveLength(1);
    await page.keyboard.press('Escape');
    await page.keyboard.press('Control+n');
    const mode = page.locator('.sidebar').getByRole('button', { name: '工作模式', exact: true });
    await mode.click();
    await page.getByRole('menuitemradio', { name: /Metis/ }).click();
    await expect(mode).toContainText('Metis');
    await page.locator('#root-goal').fill('请确认新版默认规则。');
    await page.getByRole('button', { name: '发送并开始', exact: true }).click();
    await expect
      .poll(() => calls.some((body) => body.includes("Deliver the user's current objective")), {
        timeout: 40000,
      })
      .toBe(true);
    const factory = calls.find((body) => body.includes("Deliver the user's current objective"))!;
    expect(factory).toContain('Preserve claim strength when editing prose');
    expect(factory).not.toContain('For a diagnosis, trace the relevant implementation');
    expect(factory).toContain('PERSONAL_MARKER_72');
    expect(factory).toContain('REPLY_MARKER_77');
    expect(factory).not.toContain('BASE_MARKER_38');
    expect(factory).toContain('METIS_MARKER_88');
    await expect(page.locator('.chat-main')).toContainText('两层指令已到达测试接口。');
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
