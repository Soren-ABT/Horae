import { listenHttpFixture } from '../helpers/loopback-http.js';
import {
  _electron as electron,
  expect,
  test,
  type ElectronApplication,
  type Page,
} from '@playwright/test';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { makePdf } from '../helpers/pdf-fixtures.js';
import { temporaryProjectSource } from './helpers/local-model-project.js';
import { captureDesktopPage } from './helpers/capture-desktop-page.js';
import { shutdownProjectDesktop } from './helpers/electron-process.js';

// Use a fresh profile and daemon directory for each test. Never launch an installed user app.
async function launchLibrary() {
  return electron.launch({
    executablePath: createRequire(import.meta.url)('electron'),
    args: [resolve(process.env.HORAE_E2E_KNOWLEDGE_APP_DIR ?? 'apps/desktop')],
    env: {
      ...Object.fromEntries(
        Object.entries(process.env).filter(([key]) => !key.startsWith('HORAE_')),
      ),
      HORAE_E2E: '1',
      HORAE_E2E_OFFSCREEN: '1',
      HORAE_NODE_PATH: process.execPath,
      HORAE_DATA_DIR: test.info().outputPath('runtime'),
      HORAE_ELECTRON_USER_DATA: test.info().outputPath('profile'),
    },
  });
}

async function verifyApiHints(app: ElectronApplication, page: Page) {
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  await button('打开设置').click();
  await page.locator('[data-resource-role="EMBEDDING"]').click();
  await expect(page.getByText(/只配聊天 API 即可在本机做全文检索/)).toContainText(
    '发送到所选向量服务',
  );
  await page
    .getByRole('navigation', { name: '设置分类' })
    .getByRole('button', { name: 'API 与模型' })
    .click();
  await expect(page.getByText(/只配聊天 API 即可在本机做知识库全文检索/)).toBeVisible();
  await captureDesktopPage(app, page, 'library', 'api-only');
  await button('OpenAI').click();
  const editor = page.getByRole('form', { name: 'API 连接配置' });
  const key = editor.locator('input[type=password]');
  await key.fill('draft-discard-only');
  await editor.getByRole('button', { name: '本机服务' }).click();
  await expect(key).toHaveValue('');
  await expect(editor.getByLabel('API 地址')).toHaveValue('http://127.0.0.1:8791/v1');
  await expect(editor.getByLabel('协议')).toHaveValue('openai-chat');
  await expect(editor.getByText(/请勿使用云端密钥/)).toBeVisible();
  await captureDesktopPage(app, page, 'library', 'loopback');
  await editor.getByRole('button', { name: '取消', exact: true }).click();
  await button('退出设置').click();
  expect(
    await page.evaluate(async () => (await window.horae.listModelResources()).connections.length),
  ).toBe(0);
}

async function importSources(app: ElectronApplication, page: Page, source: string) {
  const folder = join(source, '样例资料');
  const pdf = join(source, 'manual.pdf');
  mkdirSync(folder);
  writeFileSync(join(folder, 'notes.md'), '# 读书笔记\n\n📄 记录北岸观测站的风向和湿度。\n');
  writeFileSync(
    join(folder, 'appendix.txt'),
    '日常记录，天气晴朗。\n'.repeat(11000) + '终点编号 GlacierTerminal\n',
  );
  writeFileSync(
    pdf,
    makePdf([
      { text: 'One introductory line.' },
      { text: 'Two interim details.' },
      { text: 'Three PlatinumAnchor.' },
    ]),
  );
  await app.evaluate(({ dialog }, path) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
  }, folder);
  await page.getByRole('button', { name: '打开资料空间', exact: true }).click();
  const library = page.getByRole('region', { name: '知识库资料空间' });
  const create = library.getByRole('button', { name: '创建资料', exact: true });
  await create.click();
  await library.getByRole('button', { name: '导入资料文件夹', exact: true }).first().click();
  await expect(library.locator('.library-document')).toHaveCount(2, { timeout: 30_000 });
  await app.evaluate(({ dialog }, path) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
  }, pdf);
  await create.click();
  await library.getByRole('button', { name: '导入 PDF', exact: true }).click();
  const latestPdf = () =>
    page.evaluate(async () => {
      const current = (await window.horae.listKnowledgePdfImports({ offset: 0, limit: 1 }))
        .items[0];
      return (
        current && {
          state: current.state,
          diagnostics: current.sources.map((source) => source.diagnostics),
        }
      );
    });
  await expect
    .poll(async () => (await latestPdf())?.state, { timeout: 45_000 })
    .toMatch(/^(READY|FAILED|CANCELLED|RECOVERY_REQUIRED)$/);
  expect(await latestPdf()).toMatchObject({ state: 'READY' });
  await expect(library.locator('.library-document')).toHaveCount(3);
  return library;
}

async function verifyPagination(app: ElectronApplication, page: Page, source: string) {
  const folder = join(source, '分页资料');
  mkdirSync(folder);
  for (let i = 0; i < 51; i++) {
    const suffix = String(i).padStart(2, '0');
    writeFileSync(join(folder, 'note-' + suffix + '.txt'), 'ReferenceBatch record ' + suffix);
  }
  await app.evaluate(({ dialog }, path) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
  }, folder);
  const library = page.getByRole('region', { name: '知识库资料空间' });
  const results = library.locator('.library-document');
  await library.getByRole('button', { name: '创建资料', exact: true }).click();
  await library.getByRole('button', { name: '导入资料文件夹', exact: true }).first().click();
  await expect(results).toHaveCount(50, { timeout: 30_000 });
  await library.getByRole('button', { name: '列表视图' }).click();
  await library.getByLabel('搜索资料正文', { exact: true }).fill('ReferenceBatch');
  const next = library.getByRole('button', { name: /载入更多资料/ });
  await expect(next).toContainText('50 / 51');
  await next.click();
  await expect(results).toHaveCount(51);
  await expect(next).toHaveCount(0);
  expect(new Set(await results.locator('.library-document-name').allTextContents()).size).toBe(51);
  await library.getByRole('button', { name: '筛选资料' }).click();
  const filters = library.getByRole('dialog', { name: '筛选与排序资料' });
  await expect(filters).toContainText('相关度相同时排序');
  await filters.getByLabel('资料类型').selectOption('pdf');
  await page.keyboard.press('Escape');
  await expect(library.getByText('没有找到匹配资料')).toBeVisible();
  await library.getByRole('button', { name: '清除类型筛选' }).click();
  await expect(next).toContainText('50 / 51');
}

test('local full-text search opens matching Markdown, large UTF-8 text and physical PDF pages without a model', async () => {
  test.setTimeout(140_000);
  const files = temporaryProjectSource();
  let desktop: ElectronApplication | undefined;
  try {
    desktop = await launchLibrary();
    const page = await desktop.firstWindow();
    page.setDefaultTimeout(12_000);
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.locator('#root-goal').waitFor();
    await verifyApiHints(desktop, page);
    const library = await importSources(desktop, page, files.path);
    await library.getByLabel('搜索资料名称', { exact: true }).fill('北岸观测站');
    await expect(library.getByText('没有找到匹配资料')).toBeVisible();
    await library.getByLabel('搜索范围', { exact: true }).selectOption('content');
    const query = library.getByLabel('搜索资料正文', { exact: true });
    const results = library.locator('.library-document');
    const close = page.getByRole('button', { name: '关闭资料预览', exact: true });
    await expect(results).toHaveCount(1);
    await expect(results.locator('.library-hit-excerpt')).toContainText('北岸观测站');
    await expect(results.locator('.library-hit-location')).toHaveText('第 3 行');
    await results.click();
    await expect(page.locator('.library-preview mark')).toHaveText('北岸观测站');
    await expect(page.locator('.library-preview mark')).toBeInViewport();
    await captureDesktopPage(desktop, page, 'library', 'text-hit');
    await close.click();
    await query.fill('GlacierTerminal');
    await expect(results).toContainText('appendix.txt');
    await results.click();
    await expect(results.locator('.library-hit-location')).toHaveText('第 11001 行');
    await expect(results.locator('.library-hit-excerpt')).toHaveText('终点编号 GlacierTerminal');
    await expect(page.locator('.library-preview mark')).toHaveText('GlacierTerminal');
    await expect(page.locator('.library-preview pre')).toContainText('终点编号 GlacierTerminal');
    await expect(page.locator('.library-preview mark')).toBeInViewport();
    await captureDesktopPage(desktop, page, 'library', 'large-text');
    await page.getByRole('button', { name: '从头阅读' }).click();
    await expect(page.locator('.library-preview pre')).toContainText('日常记录');
    await close.click();
    await query.fill('字'.repeat(86));
    await expect(library.getByRole('alert')).toContainText('256');
    await expect(results).toHaveCount(0);
    await query.fill('PlatinumAnchor');
    await library.getByRole('button', { name: '网格视图' }).click();
    await expect(library.locator('.library-results-grid .library-hit-location')).toHaveText(
      '物理第 3 页',
    );
    await results.click();
    const reader = page.getByRole('region', { name: 'PDF 资料阅读器' });
    await expect(reader.locator('.pdf-reader-caption')).toContainText('物理第 3 页');
    await expect(reader.locator('img')).toBeVisible();
    await captureDesktopPage(desktop, page, 'library', 'pdf-page');
    await close.click();
    await library.getByRole('button', { name: '清空搜索' }).click();
    await expect(results).toHaveCount(3);
    await expect(library.locator('.library-hit')).toHaveCount(0);
    await verifyPagination(desktop, page, files.path);
    expect(errors).toEqual([]);
  } finally {
    try {
      if (desktop) await shutdownProjectDesktop(desktop);
    } finally {
      files.close();
    }
  }
});

test('a local embedding-only model sends only the explicitly requested probe through its own connection', async () => {
  const token = 'test-' + randomUUID();
  const requests: unknown[] = [];
  const model = 'fixture-local-embedding';
  let width = 2;
  const server = createServer(async (req, res) => {
    if (
      req.headers.authorization !== 'Bearer ' + token ||
      req.url !== '/v1/embeddings' ||
      req.method !== 'POST'
    ) {
      requests.push('unexpected route or credential');
      res.writeHead(400).end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        object: 'list',
        model,
        data: [{ object: 'embedding', index: 0, embedding: [0.6, 0.8].slice(0, width) }],
        usage: { prompt_tokens: 2, total_tokens: 2 },
      }),
    );
  });
  let desktop: ElectronApplication | undefined;
  try {
    await listenHttpFixture(server);
    const endpoint = server.address();
    if (!endpoint || typeof endpoint === 'string') throw Error('Loopback fixture did not start');
    desktop = await launchLibrary();
    const page = await desktop.firstWindow();
    page.setDefaultTimeout(12_000);
    await page.locator('#root-goal').waitFor();
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    await button('打开设置').click();
    await page.locator('[data-resource-role="EMBEDDING"]').click();
    await button('添加 API').click();
    const api = page.getByRole('form', { name: 'API 连接配置' });
    await api.getByRole('button', { name: '本机服务' }).click();
    await api.getByLabel('API 地址').fill('http://127.0.0.1:' + endpoint.port + '/v1');
    await api.getByLabel('API Key', { exact: true }).fill(token);
    await api.getByRole('button', { name: '保存连接' }).click();
    const editor = page.getByRole('form', { name: '模型配置' });
    await editor.getByLabel('模型 ID', { exact: true }).fill(model);
    await editor.getByLabel('向量维度', { exact: true }).fill('2');
    await editor.getByLabel('向量模型版本').fill('fixture-1');
    const extension = editor.getByRole('checkbox', { name: /区分文档和查询/ });
    await expect(extension).not.toBeChecked();
    await expect(editor.getByLabel('输出 token 上限')).toHaveCount(0);
    await captureDesktopPage(desktop, page, 'library', 'local-model');
    await button('保存模型').click();
    const probe = button('测试向量接口 ' + model);
    await expect(probe).toBeEnabled();
    const saved = await page.evaluate(() => window.horae.listModelResources());
    expect(saved.models).toHaveLength(1);
    expect(saved.models[0]!.capabilities.structuredText).toBe(false);
    expect(saved.models[0]!.capabilities.embedding).toEqual({
      dimensions: 2,
      version: 'fixture-1',
      normalization: 'L2',
    });
    expect(saved.pools.find((p) => p.role === 'EMBEDDING')?.defaultModelEntryId).toBe(
      saved.models[0]!.id,
    );
    expect(requests).toEqual([]);
    await probe.click();
    const success = page.getByText('向量接口测试通过', { exact: true });
    await expect(success).toBeVisible({ timeout: 12_000 });
    const base = { model, input: ['Embedding check'], encoding_format: 'float' };
    expect(requests).toEqual([base]);
    await page
      .locator('.resource-member')
      .getByRole('button', { name: /编辑模型/ })
      .click();
    await extension.check();
    await button('保存模型').click();
    await expect(editor).toHaveCount(0);
    await expect(success).toHaveCount(0);
    await probe.click();
    await expect(success).toBeVisible({ timeout: 12_000 });
    const typed = { ...base, input_type: 'document' };
    expect(requests).toEqual([base, typed]);
    await captureDesktopPage(desktop, page, 'library', 'probe-success');
    width = 1;
    await probe.click();
    await expect(page.getByText('向量响应无效，请核对模型 ID 和维度')).toBeVisible({
      timeout: 12_000,
    });
    expect(requests).toEqual([base, typed, typed]);
  } finally {
    try {
      if (desktop) await shutdownProjectDesktop(desktop);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  }
});
