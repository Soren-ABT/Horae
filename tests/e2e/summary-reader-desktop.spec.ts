import { expect, test, type ElectronApplication } from '@playwright/test';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { writeFileSync } from 'node:fs';
import { captureDesktopPage } from './helpers/capture-desktop-page.js';
import { electronProcessExit } from './helpers/electron-process.js';
import {
  configureLocalModelProject,
  launchProjectDesktop,
  temporaryProjectSource,
} from './helpers/local-model-project.js';

const title = '整理海边书店的春季阅读记录，给出一份下周的选书建议。';
const paragraphs = [
  '## 先看读者是怎么选书的\n\n这份记录覆盖三月到五月。按**读者编号**去重后，重复到访的人只计一次。借阅次数另列，以免几位常客改变整体趋势。',
  '## 比较两个书架\n\n自然写作与城市漫步都靠近入口。把两个书架放在一起比较时，还需要分开工作日与周末。\n\n| 书架 | 工作日 | 周末 |\n| --- | ---: | ---: |\n| 自然写作 | 18 | 32 |\n| 城市漫步 | 21 | 26 |',
  '## 留意样本差异\n\n周六举行过一场海鸟观察分享会。为了看看这一天的影响，可以先保留全部记录，再单独检查活动日以外的借阅。\n\n- 核对店内活动的日期。\n- 只使用已登记的借阅记录。\n- 归还时间不能当作借阅时间。',
  '## 逐周核对\n\n' +
    Array.from(
      { length: 85 },
      (_, i) =>
        '样本 ' +
        (i + 1) +
        ' · 保留原始登记编号，核对登记日期、书架与读者人数。遇到同一个人在同一天重复登记同一本书的情况，统计时合并为一次。',
    ).join('\n\n'),
  '## 给下周留一点空间\n\n把一个书架留给关于潮汐、候鸟与海岸植物的书，另一个书架保留城市路线。下周末再对照读者反馈。🌊',
];
const answer = '下周可以把自然写作放在入口，保留城市漫步书架作为对照。';
test('complete published summary survives streaming, search, completion and transcript reload', async () => {
  test.setTimeout(180000);
  const project = temporaryProjectSource();
  writeFileSync(join(project.path, '书架.md'), '自然写作与城市漫步。');
  const model = 'local-summary';
  const gates = Array.from({ length: 3 }, () => Promise.withResolvers<void>());
  const requests: unknown[] = [];
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
      res.writeHead(404).end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push(JSON.parse(Buffer.concat(chunks).toString()));
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const send = (event: object) => res.write('data: ' + JSON.stringify(event) + '\n\n');
    const chunk = (fields: object, finish_reason: string | null = null) =>
      send({
        id: 'local-1',
        object: 'chat.completion.chunk',
        created: 1,
        model,
        choices: [{ index: 0, delta: fields, finish_reason }],
      });
    chunk({ reasoning_content: 'HIDDEN_EXAMPLE' });
    const part = (index: number) =>
      chunk({ reasoning_summary: (index ? '\n\n' : '') + paragraphs[index] });
    part(0);
    part(1);
    part(2);
    await gates[0]!.promise;
    part(3);
    part(4);
    await gates[1]!.promise;
    chunk({ content: answer });
    await gates[2]!.promise;
    chunk({ reasoning_summary: '（已复核）' });
    chunk({}, 'stop');
    send({
      id: 'local-1',
      object: 'chat.completion.chunk',
      created: 1,
      model,
      choices: [],
      usage: { prompt_tokens: 12, completion_tokens: 24, total_tokens: 36 },
    });
    res.end('data: [DONE]\n\n');
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('Missing fixture port');
  let instance: ElectronApplication | undefined;
  try {
    const app = (instance = await launchProjectDesktop(
      test.info().outputPath('runtime'),
      test.info().outputPath('profile'),
    ));
    const page = await app.firstWindow();
    const issues: string[] = [];
    page.on('pageerror', (error) => issues.push(error.message));
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    const capture = (name: string) => captureDesktopPage(app, page, 'reader', name);
    const width = (x: number) =>
      app.evaluate(
        ({ BrowserWindow }, value) => BrowserWindow.getAllWindows()[0]!.setContentSize(value, 980),
        x,
      );
    await app.evaluate(({ BrowserWindow, clipboard }) => {
      BrowserWindow.getAllWindows()[0]!.webContents.setBackgroundThrottling(false);
      clipboard.writeText = (text: string) => {
        (globalThis as any).copiedSummary = text;
      };
    });
    await width(1472);
    await configureLocalModelProject(
      app,
      page,
      'http://127.0.0.1:' + address.port,
      model,
      project.path,
      '海边书店',
      'openai',
      5,
    );
    await page.locator('#root-goal').fill(title);
    await button('发送并开始').click();
    const inline = page.locator('.chat-scroll .summary-disclosure');
    await expect(inline).toContainText('留意样本差异', { timeout: 25000 });
    expect(requests).toMatchObject([{ model }]);
    await expect(inline).not.toContainText('HIDDEN_EXAMPLE');
    await capture('inline');
    await button('打开摘要阅读器').click();
    const reader = page.getByRole('dialog', { name: '摘要阅读器' });
    const view = reader.locator('.summary-reader-view');
    const nav = reader.getByRole('navigation');
    await expect(nav.getByRole('button')).toHaveCount(3);
    await expect(nav.getByRole('button').first()).toHaveAttribute('aria-current', 'location');
    await capture('reading');
    await nav.getByRole('button').nth(1).click();
    await expect(nav.getByRole('button').nth(1)).toHaveAttribute('aria-current', 'location');
    gates[0]!.resolve();
    await expect(view).toContainText('海岸植物');
    await expect(nav.getByRole('button')).toHaveCount(5);
    await expect(reader).not.toContainText('HIDDEN_EXAMPLE');
    await nav.getByRole('button').last().click();
    await expect(view.getByText(/把一个书架留给/)).toBeInViewport();
    await page.keyboard.press('Control+f');
    const find = reader.getByRole('searchbox');
    await expect(find).toBeFocused();
    await find.fill('按读者编号去重');
    await expect(reader.locator('.summary-find')).toContainText('1 / 1');
    await find.fill('原始登记编号');
    await expect(reader.locator('.summary-find')).toContainText('1 / 85');
    await find.press('Shift+Enter');
    await expect(reader.locator('.summary-find')).toContainText('85 / 85');
    await expect.poll(() => view.evaluate((node) => node.scrollTop)).toBeGreaterThan(2000);
    await expect
      .poll(() =>
        reader
          .locator('.summary-reader-progress')
          .evaluate((el) => el.getBoundingClientRect().width / el.parentElement!.clientWidth),
      )
      .toBeGreaterThan(0.9);
    await capture('search');
    await find.evaluate((field) => {
      for (const extra of [{ isComposing: true }, { keyCode: 229 }]) {
        field.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'Escape',
            bubbles: true,
            cancelable: true,
            ...extra,
          }),
        );
      }
    });
    await expect(find).toBeFocused();
    await page.keyboard.down('Escape');
    await expect(find).toBeHidden();
    await page.keyboard.down('Escape');
    await page.keyboard.up('Escape');
    await expect(reader).toBeVisible();
    const offset = await view.evaluate((node) => node.scrollTop);
    await button('切换到原文').click();
    const raw = reader.locator('.summary-source');
    await expect.poll(() => raw.textContent()).toBe(paragraphs.join('\n\n'));
    await button('显示排版').click();
    await expect.poll(() => view.evaluate((node) => node.scrollTop)).toBeCloseTo(offset, 0);
    await page.keyboard.press('Escape');
    await expect(reader).toBeHidden();
    await button('打开摘要阅读器').click();
    await expect.poll(() => view.evaluate((node) => node.scrollTop)).toBeCloseTo(offset, 0);
    gates[1]!.resolve();
    await expect(page.locator('.chat-message[data-streaming] > .chat-content')).toContainText(
      answer,
    );
    await expect(reader).toBeVisible();
    gates[2]!.resolve();
    await expect(view).toContainText('（已复核）', { timeout: 20000 });
    await expect(page.locator('.chat-message[data-streaming]')).toHaveCount(0);
    const final = paragraphs.join('\n\n') + '（已复核）';
    await reader.getByRole('button', { name: '复制思考摘要' }).click();
    await expect.poll(() => app.evaluate(() => (globalThis as any).copiedSummary)).toBe(final);
    await nav.getByRole('button').first().click();
    await width(760);
    await expect(reader.getByRole('combobox')).toBeVisible();
    await page.evaluate(() => {
      document.documentElement.dataset.colorScheme = 'dark';
      document.documentElement.style.setProperty('--app-ui-scale', '1.25');
    });
    await expect(reader).toBeInViewport({ ratio: 0.99 });
    expect((await reader.boundingBox())!.y).toBeGreaterThanOrEqual(42);
    await capture('narrow-dark');
    // Locate the actual text in both presentations. The source pre element
    // spans the entire document even when the selected occurrence is offscreen.
    const lastMatchVisible = async () => {
      await expect(reader.locator('.summary-find')).toContainText('85 / 85');
      await expect
        .poll(() =>
          view.evaluate((viewport) => {
            const nodes = document.createTreeWalker(viewport, NodeFilter.SHOW_TEXT);
            const label = '样本 85 · 保留原始登记编号';
            for (let node = nodes.nextNode(); node; node = nodes.nextNode()) {
              const at = node.textContent?.indexOf(label) ?? -1;
              if (at < 0) continue;
              const match = document.createRange();
              match.setStart(node, at + '样本 85 · 保留'.length);
              match.setEnd(node, at + label.length);
              const rect = match.getBoundingClientRect();
              const bounds = viewport.getBoundingClientRect();
              return rect.top >= bounds.top - 1 && rect.bottom <= bounds.bottom + 1;
            }
            return false;
          }),
        )
        .toBe(true);
    };
    await page.keyboard.press('Control+f');
    await find.fill('原始登记编号');
    await expect(reader.locator('.summary-find')).toContainText('1 / 85');
    await find.press('Shift+Enter');
    await lastMatchVisible();
    await button('切换到原文').click();
    await lastMatchVisible();
    await button('显示排版').click();
    await lastMatchVisible();
    await page.keyboard.press('Escape');
    await expect(find).toBeHidden();
    await reader.getByRole('combobox').selectOption('0');
    const box = (await view.boundingBox())!;
    await page.mouse.move(box.x + 10, box.y + 10);
    await page.mouse.down();
    await page.mouse.move(3, 140);
    await page.mouse.up();
    await expect(reader).toBeVisible();
    await page.mouse.down();
    await expect(reader).toBeVisible();
    await page.mouse.up();
    await expect(reader).toBeHidden();
    await expect(button('打开摘要阅读器')).toBeFocused();
    await width(1472);
    await page.evaluate(() => {
      document.documentElement.dataset.colorScheme = 'light';
      document.documentElement.style.setProperty('--app-ui-scale', '1');
    });
    const chatMenu = page.getByLabel('当前聊天菜单', { exact: true });
    await chatMenu.click();
    await page.getByRole('menuitem', { name: '摘要显示方式' }).press('ArrowRight');
    const expanded = page.getByRole('menuitemradio', { name: /始终展开/ });
    await expect(expanded).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('menuitem', { name: '摘要显示方式' })).toBeFocused();
    await page.keyboard.press('ArrowRight');
    await expect(expanded).toBeVisible();
    await capture('mode');
    await expanded.click();
    await expect(inline.locator('.summary-prose')).toHaveAttribute('data-bounded', 'false');
    await page.reload();
    await expect(inline).toContainText('（已复核）', { timeout: 18000 });
    await expect(inline.locator('.summary-prose')).toHaveAttribute('data-bounded', 'false');
    await button('打开摘要阅读器').click();
    await button('切换到原文').click();
    await expect.poll(() => raw.textContent()).toBe(final);
    await expect(reader).not.toContainText('HIDDEN_EXAMPLE');
    await page.keyboard.press('Escape');
    await chatMenu.click();
    await page.getByRole('menuitem', { name: '摘要显示方式' }).click();
    await page.getByRole('menuitemradio', { name: /按需展开/ }).click();
    await expect(inline.locator('.summary-toggle')).toHaveAttribute('aria-expanded', 'false');
    await inline.locator('.summary-toggle').click();
    await expect(inline.locator('.summary-prose')).toHaveAttribute('data-bounded', 'true');
    await expect(inline).toContainText('（已复核）');
    await button('打开设置').click();
    await button('常规').click();
    await page.locator('#interface-language').selectOption('en-US');
    await button('Exit settings').click();
    await expect(page.getByRole('button', { name: 'Chat menu ' + title, exact: true })).toHaveCount(
      1,
    );
    await inline.locator('.summary-toggle').click();
    await button('Open summary reader').click();
    const english = page.getByRole('dialog', { name: 'Summary reader' });
    await expect(english.getByRole('region', { name: 'Summary source' })).toBeVisible();
    await expect.poll(() => english.locator('.summary-source').textContent()).toBe(final);
    await button('Show formatted text').click();
    await expect(english.getByRole('navigation', { name: 'Summary outline' })).toBeVisible();
    await expect(english).toContainText('（已复核）');
    await expect(button('Find in summary')).toBeVisible();
    await capture('english');
    expect(requests).toHaveLength(1);
    expect(issues).toEqual([]);
  } finally {
    gates.forEach((gate) => gate.resolve());
    if (instance) {
      const exited = electronProcessExit(instance);
      await (await instance.firstWindow()).evaluate(() => window.horae.shutdownAndExit());
      await exited;
    }
    server.closeAllConnections();
    server.close();
    project.close();
  }
});
