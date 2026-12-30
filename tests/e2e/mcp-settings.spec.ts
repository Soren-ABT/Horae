import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { launchProjectDesktop } from './helpers/local-model-project.js';
import { electronProcessExit } from './helpers/electron-process.js';
import { captureDesktopPage } from './helpers/capture-desktop-page.js';
import { integrationLanguage, largeEnglishIntegration } from './helpers/integration-appearance.js';

async function openSettings(page: Page) {
  await page.keyboard.press('Control+,');
  await page
    .getByRole('navigation', { name: '设置分类' })
    .getByRole('button', { name: 'MCP 服务', exact: true })
    .click();
  await expect(page.getByText('内置论文检索与收录', { exact: true })).toBeVisible();
}

async function firstUseMenu(page: Page) {
  const input = page.locator('#root-goal');
  const draft = '先查看连接方式\n';
  await input.fill(draft);
  await input.pressSequentially('/mcp ');
  const menu = page.getByRole('listbox', { name: '本对话已授权工具' });
  await expect(menu).toContainText('对话开始后可查看专属授权');
  await expect(menu.getByRole('option', { disabled: false })).toHaveCount(1);
  await input.press('ArrowDown');
  await expect(menu.getByRole('option', { selected: true })).toContainText('查看全部服务');
  await input.press('Enter');
  await expect(page.getByRole('radio', { name: '服务连接' })).toBeChecked();
  await expect(page.locator('.mcp-grant-target')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(input).toHaveValue(draft);
}

async function inspectGrantFromMenu(app: ElectronApplication, page: Page, current: string) {
  await page.keyboard.press('Escape');
  const input = page.locator('#followup-message');
  const draft = '请先保留当前问题\n  暂不向模型发送。  \n';
  await input.fill(draft);
  await input.pressSequentially('/mcp read_skill');
  const menu = page.getByRole('listbox', { name: '本对话已授权工具' });
  const selected = menu.getByRole('option', { selected: true });
  await expect(selected).toContainText('arxiv');
  await expect(selected).toContainText('read_skill');
  await expect(selected).toContainText('search_papers');
  await expect(selected).toContainText('已授权 2 个工具');
  await expect(menu).not.toContainText('manual-notes');
  await captureDesktopPage(app, page, 'mcp-settings', 'composer-scope');
  await input.press('Enter');
  await expect(page.getByRole('radio', { name: '对话授权' })).toBeChecked();
  await expect(page.locator('.mcp-grant-target select')).toHaveValue(current);
  const row = page.locator('.mcp-entry').filter({ hasText: 'arXiv' });
  await expect(row.locator('.mcp-summary')).toBeFocused();
  await expect(row.locator('.mcp-summary')).toHaveAttribute('aria-expanded', 'true');
  await expect(row.locator('.mcp-tool-scope').filter({ hasText: '已授权' })).toHaveCount(2);
  const firstTools = row.locator('.mcp-tool-list > li:nth-child(-n+2)');
  await expect(firstTools.locator('code')).toHaveText(['read_skill', 'search_papers']);
  await expect(firstTools.locator('[data-granted="true"]')).toHaveCount(2);
  await expect(firstTools.first()).toBeInViewport({ ratio: 0.95 });
  await expect(firstTools.last()).toBeInViewport({ ratio: 0.95 });
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await checkLayout(page);
  await captureDesktopPage(app, page, 'mcp-settings', 'scope-arrival');
  await page.keyboard.press('Escape');
  await expect(input).toBeFocused();
  await expect(input).toHaveValue(draft);
  await input.press('Control+End');
  await input.pressSequentially('/mcp');
  await input.press('Enter');
  const servers = page.getByRole('radio', { name: '服务连接' });
  await expect(servers).toBeChecked();
  await servers.press('ArrowRight');
  await expect(row.locator('.mcp-summary')).toHaveAttribute('aria-expanded', 'false');
}

async function rejectOutdatedScope(app: ElectronApplication, page: Page, taskId: string) {
  await page.keyboard.press('Escape');
  const input = page.locator('#followup-message');
  await input.fill('再核对一次\n');
  await input.pressSequentially('/mcp search_papers');
  const menu = page.getByRole('listbox', { name: '本对话已授权工具' });
  const selected = menu.getByRole('option', { selected: true });
  await expect(selected).toContainText('已授权 1 个工具');
  await expect(selected).toContainText('search_papers');
  await expect(selected).not.toContainText('read_skill');
  const changed = await page.evaluate(async (id) => {
    const grant = (await window.horae.mcpTaskGrants(id)).find((g) => g.serverId === 'arxiv')!;
    return window.horae.changeMcpGrant({
      action: 'grant',
      taskId: id,
      serverId: grant.serverId,
      serverRevision: grant.serverRevision,
      catalogHash: grant.catalogHash,
      expectedGrantRevision: grant.grantRevision,
      allowedTools: ['read_skill'],
    });
  }, taskId);
  await input.press('Enter');
  await expect(page.locator('.st-mcp').getByRole('alert')).toContainText('请核对当前列表');
  await expect(page.locator('.mcp-grant-target select')).toHaveValue(taskId);
  await expect(page.locator('.mcp-summary[aria-expanded="true"]')).toHaveCount(0);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await checkLayout(page);
  await captureDesktopPage(app, page, 'mcp-settings', 'stale-scope-dark');
  return changed;
}

async function narrow(app: ElectronApplication, page: Page) {
  await app.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows()[0]!;
    window.webContents.setBackgroundThrottling(false);
    window.setContentSize(800, 730);
  });
  await expect.poll(() => page.evaluate(() => innerWidth)).toBe(800);
  await page.evaluate(() => {
    document.documentElement.dataset.colorScheme = 'dark';
  });
}

async function checkLayout(page: Page) {
  const overflow = await page.evaluate(() =>
    Array.from(
      document.querySelectorAll<HTMLElement>(
        '.settings-page, .mcp-content, .mcp-chat-select, .mcp-filter, .mcp-entry, .mcp-layer, .mcp-grant-names, .mcp-tool-list, .hp-dialog-body',
      ),
    )
      .filter((node) => node.clientWidth && node.scrollWidth > node.clientWidth + 2)
      .map((node) => node.className),
  );
  expect(overflow).toEqual([]);
}

async function connectWithoutAccess(page: Page) {
  const status = await page.evaluate(
    async ({ command, args }) => {
      const stored = await window.horae.saveMcpServer({
        expectedRevision: null,
        config: {
          version: 1,
          id: 'manual-notes',
          transport: 'stdio',
          // This local fixture explicitly rejects legacy negotiation.
          protocolVersion: '2026-07-28',
          command,
          args,
          timeoutMs: 15000,
          permittedTools: ['echo'],
        },
      });
      return (
        await window.horae.refreshMcpServer({
          serverId: stored.config.id,
          expectedRevision: stored.revision,
        })
      ).status;
    },
    {
      command: process.execPath,
      args: [
        resolve('tests/helpers/external-mcp-server.mjs'),
        test.info().outputPath('manual.pid'),
        '1.0.0',
        'app',
      ],
    },
  );
  expect(status).toBe('READY');
}

test('searches MCP tools and explicitly enables tools from a local stdio server', async () => {
  test.setTimeout(120_000);
  const app = await launchProjectDesktop(
    test.info().outputPath('runtime'),
    test.info().outputPath('profile'),
  );
  const page = await app.firstWindow();
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  try {
    await firstUseMenu(page);
    await page.locator('#root-goal').fill('保留输入中的草稿');
    await openSettings(page);
    const query = page.getByRole('searchbox', { name: '搜索服务、工具或说明' });
    await query.fill('IEEE 技能');
    await expect(page.locator('.mcp-entry')).toHaveCount(1);
    await expect(page.getByText('read_skill', { exact: true })).toBeVisible();
    await expect(page.locator('.mcp-tool-scope')).toContainText('Metis 默认');
    await query.dispatchEvent('keydown', { key: 'ArrowDown', keyCode: 229 });
    await expect(query).toBeFocused();
    await query.press('ArrowDown');
    await expect(page.locator('.mcp-summary')).toBeFocused();
    await page.keyboard.press('ArrowUp');
    await expect(query).toBeFocused();
    await expect(page.getByText('search_papers', { exact: true })).toHaveCount(0);
    await expect(page.locator('.mcp-entry .mcp-detail')).toHaveCSS('opacity', '1');
    await captureDesktopPage(app, page, 'mcp-settings', 'find-skill');
    await button('为对话选择工具').click();
    await expect(page.getByText('先发送一条消息，再为对话选择工具。')).toBeVisible();
    await expect(button('添加自定义 MCP')).toHaveCount(0);
    await page.getByRole('radio', { name: '服务连接' }).click();
    await expect(query).toHaveValue('IEEE 技能');
    await query.press('Escape');
    await expect(query).toHaveValue('');
    await query.fill('nothing-matches-this');
    await expect(page.getByText('没有匹配的服务或工具。')).toBeVisible();
    await page.locator('.st-mcp').getByRole('button', { name: '清除筛选' }).click();
    await expect(page.locator('.mcp-entry')).toHaveCount(3);
    await button('添加自定义 MCP').click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByLabel('服务 ID')).toBeFocused();
    await dialog.getByLabel('服务 ID').fill('local-notes');
    await dialog.getByLabel('服务地址').fill('http://invalid.example/mcp');
    await expect(dialog.getByRole('alert')).toContainText('HTTPS');
    await expect(button('保存并连接')).toBeDisabled();
    await dialog.getByLabel('传输方式').selectOption('stdio');
    await dialog.getByLabel('可执行程序的绝对路径').fill(process.execPath);
    await dialog.getByLabel('传输方式').selectOption('streamable-http');
    await expect(dialog.getByLabel('服务地址')).toHaveValue('http://invalid.example/mcp');
    await dialog.getByLabel('传输方式').selectOption('stdio');
    await expect(dialog.getByLabel('可执行程序的绝对路径')).toHaveValue(process.execPath);
    await dialog
      .getByLabel('启动参数，每行一项')
      .fill(
        [
          resolve('tests/helpers/external-mcp-server.mjs'),
          test.info().outputPath('marker.pid'),
          '1.0.0',
          'app',
        ].join('\n'),
      );
    await button('高级连接配置').click();
    const json = dialog.getByLabel('服务配置 JSON');
    const original = JSON.parse(await json.inputValue());
    expect(original.permittedTools).toEqual([]);
    await json.fill('{');
    await expect(button('保存并连接')).toBeDisabled();
    await button('放弃 JSON 修改并返回').click();
    await expect(dialog.getByLabel('可执行程序的绝对路径')).toHaveValue(process.execPath);
    await button('高级连接配置').click();
    await json.fill(JSON.stringify({ ...original, protocolVersion: '2026-07-28' }));
    await button('返回表单').click();
    await button('保存并连接').click();
    const local = page.locator('.mcp-entry').filter({ hasText: 'local-notes' });
    await expect(local).toContainText('0 个工具可授权', { timeout: 25_000 });
    await local.getByRole('button', { name: '开放工具' }).click();
    await expect(dialog).toContainText('保存后仍需为每个对话单独授权');
    await expect(dialog.getByRole('checkbox', { checked: true })).toHaveCount(0);
    await dialog.getByRole('searchbox').fill('echo');
    await dialog.getByRole('searchbox').press('ArrowDown');
    await expect(dialog.getByRole('checkbox').first()).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await expect(dialog.getByRole('checkbox').nth(1)).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole('checkbox', { checked: true })).toHaveCount(0);
    await page.keyboard.press('ArrowUp');
    await page.keyboard.press('ArrowUp');
    await expect(dialog.getByRole('searchbox')).toBeFocused();
    await dialog.getByRole('button', { name: '选中当前结果' }).click();
    await expect(dialog.getByRole('checkbox', { checked: true })).toHaveCount(2);
    await expect(dialog.getByText('仅限应用')).toBeVisible();
    await dialog.getByRole('searchbox').press('Escape');
    await expect(dialog.getByRole('searchbox')).toHaveValue('');
    await button('保存并连接').click();
    await expect(local).toContainText('2 个工具可授权', { timeout: 25_000 });
    const read = () =>
      page.evaluate(async () =>
        (await window.horae.mcpServers()).find((row) => row.config.id === 'local-notes'),
      );
    expect((await read())?.config.permittedTools.sort()).toEqual(['echo', 'echo-action']);
    await narrow(app, page);
    await local.locator('.mcp-summary').click();
    await expect(local.getByText('仅限应用')).toBeVisible();
    await local.getByText('仅限应用').scrollIntoViewIfNeeded();
    await checkLayout(page);
    await captureDesktopPage(app, page, 'mcp-settings', 'local-tools-dark');
    const disable = local.getByRole('button', { name: '停用', exact: true });
    await disable.click();
    await expect(dialog).toContainText('本地进程 · stdio');
    await expect(dialog).toContainText('重新连接后需再次授权');
    await page.keyboard.press('Escape');
    await expect(disable).toBeFocused();
    expect((await read())?.status).toBe('READY');
    await disable.click();
    await button('确认停用').click();
    await expect(local).toContainText('已停用');
    expect((await read())?.status).toBe('DISABLED');
    // Save only metadata in this test profile. Never refresh an external plugin,
    // install a package, or invoke a tool.
    const plugin = await page.evaluate(() =>
      window.horae.saveMcpServer({
        expectedRevision: null,
        config: {
          version: 1,
          id: 'review-server',
          transport: 'plugin',
          pluginId: 'proof-tools',
          projectId: 'private-project-id',
          permittedTools: [],
        },
      }),
    );
    expect(plugin.status).toBe('UNVERIFIED');
    await button('重新加载服务列表').click();
    await query.fill('proof-tools');
    const projectSource = page.locator('.mcp-entry').filter({ hasText: 'review-server' });
    await expect(projectSource).toContainText('项目插件 · proof-tools');
    await expect(projectSource).not.toContainText('private-project-id');
    await projectSource.getByRole('button', { name: '配置', exact: true }).click();
    await expect(dialog).toContainText('项目插件 · proof-tools');
    await expect(dialog).not.toContainText('private-project-id');
    await button('取消').click();
    const stored = await page.evaluate(async () =>
      (await window.horae.mcpServers()).find((row) => row.config.id === 'review-server'),
    );
    expect(stored).toEqual(plugin);
    await query.press('Escape');
    await page.keyboard.press('Escape');
    await expect(page.locator('#root-goal')).toHaveValue('保留输入中的草稿');
    expect(errors).toEqual([]);
  } finally {
    const closed = electronProcessExit(app);
    await page.evaluate(() => window.horae.shutdownAndExit());
    await closed;
  }
});

test('edits an optional MCP protocol pin and recovers a rejected stdio handshake without granting tools', async () => {
  test.setTimeout(120_000);
  const app = await launchProjectDesktop(
    test.info().outputPath('runtime'),
    test.info().outputPath('profile'),
  );
  const page = await app.firstWindow();
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const dialog = page.getByRole('dialog');
  const protocol = dialog.getByRole('combobox', { name: 'MCP 协议版本', exact: true });
  const summary = dialog.locator('.mcp-protocol > summary');
  const server = page.locator('.mcp-entry').filter({ hasText: 'protocol-demo' });
  const read = () =>
    page.evaluate(async () => {
      const item = (await window.horae.mcpServers()).find(
        (row) => row.config.id === 'protocol-demo',
      );
      return item
        ? {
            status: item.status,
            revision: item.revision,
            version: item.config.protocolVersion,
            tools: item.config.permittedTools,
          }
        : null;
    });
  try {
    await page.locator('#root-goal').fill('保留协议设置前的草稿');
    await openSettings(page);
    await button('添加自定义 MCP').click();
    await dialog.getByLabel('服务 ID').fill('protocol-demo');
    await expect(summary).toContainText('自动协商');
    await summary.press('Enter');
    await expect(protocol).toHaveValue('');
    await protocol.selectOption('2025-06-18');
    await checkLayout(page);
    // Capture the version control before providing any machine-specific paths.
    await captureDesktopPage(app, page, 'mcp-settings', 'protocol-version');
    await dialog.getByLabel('传输方式').selectOption('stdio');
    await expect(protocol).toHaveValue('');
    await dialog.getByLabel('可执行程序的绝对路径').fill(process.execPath);
    await dialog
      .getByLabel('启动参数，每行一项')
      .fill(
        [
          resolve('tests/helpers/external-mcp-server.mjs'),
          test.info().outputPath('protocol.pid'),
          '1.0.0',
        ].join('\n'),
      );
    // This local stdio fixture explicitly rejects the legacy handshake.
    await protocol.selectOption('2025-11-25');
    await dialog.getByLabel('传输方式').selectOption('streamable-http');
    await expect(protocol).toHaveValue('2025-06-18');
    await dialog.getByLabel('传输方式').selectOption('stdio');
    await expect(protocol).toHaveValue('2025-11-25');
    expect(await read()).toBeNull();
    await button('保存并连接').click();
    await expect(server).toContainText('连接失败', { timeout: 25000 });
    expect(await read()).toMatchObject({ status: 'UNREACHABLE', version: '2025-11-25', tools: [] });
    await server.locator('.mcp-summary').click();
    await expect(server).toContainText('若服务要求指定协议版本');
    await expect(server.getByRole('button', { name: '为对话选择工具' })).toHaveCount(0);
    await checkLayout(page);
    await captureDesktopPage(app, page, 'mcp-settings', 'protocol-failed');
    await server.getByRole('button', { name: '配置', exact: true }).click();
    await expect(summary).toContainText('2025-11-25');
    await summary.click();
    await protocol.selectOption('2026-07-28');
    await checkLayout(page);
    await button('保存并连接').click();
    await expect(server).toContainText('0 个工具可授权', { timeout: 25000 });
    const ready = await read();
    expect(ready).toMatchObject({ status: 'READY', version: '2026-07-28', tools: [] });
    await server.getByRole('button', { name: '开放工具' }).click();
    await summary.click();
    await protocol.selectOption('');
    await button('高级连接配置').click();
    const config = JSON.parse(await dialog.getByLabel('服务配置 JSON').inputValue());
    expect(config).not.toHaveProperty('protocolVersion');
    expect(config.permittedTools).toEqual([]);
    await button('取消').click();
    expect(await read()).toEqual(ready);
    await page.keyboard.press('Escape');
    await expect(page.locator('#root-goal')).toHaveValue('保留协议设置前的草稿');
    await expect(page.locator('.error-banner')).toHaveCount(0);
  } finally {
    const closed = electronProcessExit(app);
    await page.evaluate(() => window.horae.shutdownAndExit());
    await closed;
  }
});

test('uses the current conversation and grants, narrows and revokes only its chosen tools', async () => {
  test.setTimeout(150_000);
  const model = 'mcp-offline-model';
  let calls = 0;
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions')
      return void res.writeHead(404).end();
    for await (const _part of req) {
      /* drain the loopback fixture */
    }
    const content = JSON.stringify({
      version: 1,
      kind: 'candidate',
      message: '资料已整理。' + ++calls,
      frontier: { summary: '完成', nextSteps: [], unresolved: [] },
    });
    const head = { id: randomUUID(), model, object: 'chat.completion.chunk', created: 1 };
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    for (const data of [
      { choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
      { choices: [], usage: { prompt_tokens: 20, completion_tokens: 20, total_tokens: 40 } },
    ])
      res.write('data: ' + JSON.stringify({ ...head, ...data }) + '\n\n');
    res.end('data: [DONE]\n\n');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  let app: ElectronApplication | undefined;
  try {
    app = await launchProjectDesktop(
      test.info().outputPath('runtime'),
      test.info().outputPath('profile'),
    );
    const page = await app.firstWindow();
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.locator('#root-goal').waitFor();
    const endpoint = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/v1';
    await page.evaluate(
      async ({ model, endpoint }) => {
        await window.horae.saveApiConnection({
          id: 'fixture',
          label: '离线测试',
          provider: 'openai',
          openaiProtocol: 'chat-completions',
          endpoint,
          apiKey: 'local-test-only',
        });
        const catalog = await window.horae.saveModelEntry({
          id: 'fixture-model',
          label: model,
          model,
          apiConnectionId: 'fixture',
          capabilities: { nativeTools: false },
        });
        const { revision, ...preferences } = catalog.preferences;
        await window.horae.saveResourcePreferences({
          ...preferences,
          expectedRevision: revision,
          pinnedModelEntryId: 'fixture-model',
          strategy: 'SINGLE',
          autoReasoning: false,
          limits: { ...preferences.limits, maxSteps: 3 },
        });
      },
      { model, endpoint },
    );
    await page.reload();
    for (const [index, text] of ['整理公开资料。', '整理阅读笔记。'].entries()) {
      if (index) await page.keyboard.press('Control+n');
      await page.locator('#root-goal').fill(text);
      await page.getByRole('button', { name: '发送并开始', exact: true }).click();
      await expect(page.locator('.chat-main')).toContainText('资料已整理。' + (index + 1), {
        timeout: 40_000,
      });
    }
    const ids = await page.evaluate(async () =>
      (await window.horae.listNavigation({})).conversations.map((chat) => chat.taskId),
    );
    expect(ids).toHaveLength(2);
    await connectWithoutAccess(page);
    const localGrants = () =>
      page.evaluate(
        async (taskIds) =>
          (await Promise.all(taskIds.map((id) => window.horae.mcpTaskGrants(id))))
            .flat()
            .filter((grant) => grant.serverId === 'manual-notes').length,
        ids,
      );
    expect(await localGrants()).toBe(0);
    const access = (id: string) =>
      page.evaluate(
        async (taskId) =>
          (await window.horae.mcpTaskGrants(taskId)).find((entry) => entry.serverId === 'arxiv'),
        id,
      );
    await openSettings(page);
    await page.getByRole('radio', { name: '服务连接' }).press('ArrowRight');
    await expect(page.getByRole('radio', { name: '对话授权' })).toBeChecked();
    const select = page.locator('.mcp-grant-target select');
    await expect(select.locator('option')).toHaveCount(3);
    const current = await select.inputValue();
    expect(ids).toContain(current);
    await expect(select.locator('option:checked')).toContainText('当前对话');
    const other = ids.find((id) => id !== current)!;
    const otherAccess = await access(other);
    const custom = page.locator('.mcp-entry').filter({ hasText: 'manual-notes' });
    await expect(custom).toContainText('未授权');
    await custom.getByRole('button', { name: '选择工具', exact: true }).click();
    const manual = page.getByRole('dialog');
    await expect(manual.getByRole('checkbox', { name: 'echo', exact: true })).not.toBeChecked();
    await manual.getByRole('checkbox', { name: 'echo', exact: true }).check();
    await expect(manual.getByRole('button', { name: '授权 1 个工具' })).toBeEnabled();
    await page.keyboard.press('Escape');
    await expect(manual).toBeHidden();
    await expect(custom.getByRole('button', { name: '选择工具', exact: true })).toBeFocused();
    expect(await localGrants()).toBe(0);
    const arxiv = page.locator('.mcp-entry').filter({ hasText: 'arXiv' });
    const open = () => arxiv.getByRole('button', { name: /选择工具|管理授权/ }).click();
    const github = page.locator('.mcp-entry').filter({ hasText: 'GitHub' });
    await expect(github.getByRole('button', { name: '连接 GitHub' })).toHaveCount(0);
    await github.getByRole('button', { name: '前往连接设置' }).click();
    await expect(page.getByRole('radio', { name: '服务连接' })).toBeChecked();
    await expect(github.locator('.mcp-summary')).toBeFocused();
    const query = page.getByRole('searchbox', { name: '搜索服务、工具或说明' });
    await query.fill('IEEE 技能');
    await arxiv.getByRole('button', { name: '为对话选择工具' }).click();
    await expect(select).toHaveValue(current);
    await open();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByRole('searchbox')).toBeFocused();
    await expect(dialog.getByRole('checkbox')).toHaveCount(1);
    await expect(dialog.getByRole('checkbox', { name: 'read_skill' })).toBeVisible();
    await dialog.getByRole('searchbox').press('Escape');
    const checked = dialog.getByRole('checkbox', { checked: true });
    if ((await checked.count()) > 0) await dialog.getByRole('button', { name: '取消全选' }).click();
    await expect(checked).toHaveCount(0);
    await dialog.getByRole('checkbox', { name: 'read_skill', exact: true }).check();
    await dialog.getByRole('searchbox').fill('search_papers');
    await dialog.getByRole('button', { name: '选中当前结果' }).click();
    await expect(checked).toHaveCount(1);
    await dialog.getByRole('button', { name: '只看已选（2）' }).click();
    await expect(dialog.getByRole('checkbox')).toHaveCount(2);
    await expect(checked).toHaveCount(2);
    await checkLayout(page);
    await captureDesktopPage(app, page, 'mcp-settings', 'grant-subset');
    await dialog.getByRole('button', { name: '授权 2 个工具' }).click();
    await expect(arxiv).toContainText('已授权 2 个工具');
    expect((await access(current))?.allowedTools).toEqual(['read_skill', 'search_papers']);
    await query.press('Escape');
    await select.selectOption(other);
    await expect(page.getByText('已为此对话授权 2 个工具。')).toHaveCount(0);
    await select.selectOption(current);
    await select.selectOption(other);
    await expect(arxiv).toContainText(
      otherAccess?.status === 'ACTIVE'
        ? '已授权 ' + otherAccess.allowedTools.length + ' 个工具'
        : '未授权',
    );
    await page.getByRole('button', { name: '回到当前对话' }).click();
    await expect(select).toBeFocused();
    await expect(select).toHaveValue(current);
    await expect(arxiv).toContainText('已授权 2 个工具');
    const beforeMenu = await access(current);
    await inspectGrantFromMenu(app, page, current);
    expect(await access(current)).toEqual(beforeMenu);
    expect(await access(other)).toEqual(otherAccess);
    expect(await localGrants()).toBe(0);
    expect(calls).toBe(2);
    const filter = page.getByLabel('筛选服务状态');
    await filter.selectOption('granted');
    await expect(github).toHaveCount(0);
    await expect(arxiv).toBeVisible();
    await narrow(app, page);
    await open();
    await expect(checked).toHaveCount(2);
    await dialog.getByRole('checkbox', { name: 'search_papers' }).uncheck();
    await expect(dialog.getByText('将移除 1 个工具')).toBeVisible();
    await dialog.locator('.mcp-grant-changes summary').click();
    await expect(dialog.locator('.mcp-grant-names code')).toHaveText('search_papers');
    const body = dialog.locator('.hp-dialog-body');
    expect(
      await body.evaluate((node) => node.scrollHeight - node.clientHeight),
    ).toBeLessThanOrEqual(2);
    await checkLayout(page);
    await captureDesktopPage(app, page, 'mcp-settings', 'change-tools-dark');
    await dialog.getByRole('button', { name: '授权 1 个工具' }).click();
    await expect(arxiv).toContainText('已授权 1 个工具');
    expect((await access(current))?.allowedTools).toEqual(['read_skill']);

    // A separate client changes the grant while this picker is open. A stale
    // attempt must lead to review, never a second write with a fresh revision.
    await open();
    await dialog.getByRole('checkbox', { name: 'search_papers' }).check();
    const elsewhere = await page.evaluate(async (taskId) => {
      const grant = (await window.horae.mcpTaskGrants(taskId)).find((g) => g.serverId === 'arxiv')!;
      return window.horae.changeMcpGrant({
        action: 'grant',
        taskId,
        serverId: grant.serverId,
        serverRevision: grant.serverRevision,
        catalogHash: grant.catalogHash,
        expectedGrantRevision: grant.grantRevision,
        allowedTools: ['search_papers'],
      });
    }, current);
    await dialog.getByRole('button', { name: '授权 2 个工具' }).click();
    await expect(dialog.getByRole('alert')).toContainText('授权已变化');
    const review = dialog.getByRole('button', { name: '重新核对授权' });
    await expect(review).toBeFocused();
    await review.click();
    await expect(select).toBeFocused();
    await expect(arxiv).toContainText('已授权 1 个工具');
    expect(await access(current)).toEqual(elsewhere);
    await open();
    await expect(dialog.getByRole('checkbox', { name: 'search_papers' })).toBeChecked();
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    const updated = await rejectOutdatedScope(app, page, current);
    expect(await access(current)).toEqual(updated);
    await filter.selectOption('granted');
    await open();
    await expect(dialog.getByRole('checkbox', { name: 'read_skill' })).toBeChecked();
    await dialog.getByRole('searchbox').fill('read_skill');
    const revoke = dialog.getByRole('button', { name: '撤回授权' });
    await revoke.click();
    await expect(dialog.getByRole('button', { name: '取消' })).toBeFocused();
    await expect(dialog.locator('.mcp-grant-names code')).toHaveText('read_skill');
    await page.keyboard.press('Escape');
    await expect(revoke).toBeFocused();
    await expect(dialog.getByRole('searchbox')).toHaveValue('read_skill');
    expect(await access(current)).toEqual(updated);
    await revoke.click();
    await checkLayout(page);
    await captureDesktopPage(app, page, 'mcp-settings', 'revoke-dark');
    await dialog.getByRole('button', { name: '确认撤回' }).click();
    await expect(select).toBeFocused();
    await expect(arxiv).toHaveCount(0);
    await filter.selectOption('all');
    await expect(arxiv).toContainText('未授权');
    expect((await access(current))?.status).toBe('REVOKED');
    await largeEnglishIntegration(page);
    await expect(select.locator('option:checked')).toContainText('Current chat');
    await expect(page.locator('.st-mcp')).toContainText('Access revoked for this chat.');
    await page
      .getByRole('searchbox', { name: 'Search servers, tools, or descriptions' })
      .fill('bundled IEEE');
    await expect(arxiv).toContainText('read_skill');
    await checkLayout(page);
    await arxiv.getByRole('button', { name: 'Choose tools' }).click();
    await expect(dialog.getByRole('checkbox', { name: 'read_skill' })).not.toBeChecked();
    await dialog.getByRole('checkbox', { name: 'read_skill' }).check();
    await expect(dialog.getByRole('button', { name: 'Grant access (1)' })).toBeEnabled();
    await checkLayout(page);
    await captureDesktopPage(app, page, 'mcp-settings', 'english-large-dark');
    await integrationLanguage(page, 'zh-CN');
    await expect(dialog.locator('.mcp-chat-name')).toContainText('当前对话');
    await expect(dialog.getByRole('button', { name: '授权 1 个工具' })).toBeEnabled();
    const selectedTool = dialog.getByRole('checkbox', { name: 'read_skill' });
    const toolSearch = dialog.getByRole('searchbox');
    await expect(selectedTool).toBeChecked();
    await expect(toolSearch).toHaveValue('bundled ieee');
    await toolSearch.press('ArrowDown');
    await expect(selectedTool).toBeFocused();
    await selectedTool.press('Enter');
    await expect(selectedTool).toBeChecked();
    await selectedTool.press('Space');
    await expect(selectedTool).not.toBeChecked();
    await selectedTool.press('Space');
    await selectedTool.press('ArrowUp');
    await expect(toolSearch).toBeFocused();
    await checkLayout(page);
    await captureDesktopPage(app, page, 'mcp-settings', 'chinese-large-dark');
    await integrationLanguage(page, 'en-US');
    await expect(dialog.locator('.mcp-chat-name')).toContainText('Current chat');
    await expect(selectedTool).toBeChecked();
    await expect(toolSearch).toBeFocused();
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    expect((await access(current))?.status).toBe('REVOKED');
    expect(await access(other)).toEqual(otherAccess);
    expect(await localGrants()).toBe(0);
    expect(calls).toBe(2);
    expect(errors).toEqual([]);
  } finally {
    if (app) {
      const closed = electronProcessExit(app);
      await (await app.firstWindow()).evaluate(() => window.horae.shutdownAndExit());
      await closed;
    }
    server.closeAllConnections();
    server.close();
  }
});
