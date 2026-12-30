import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { captureDesktopPage } from './helpers/capture-desktop-page.js';
import { expectReadableHeading, expectReadableLayerText } from './helpers/layer-contrast.js';
import { electronProcessExit } from './helpers/electron-process.js';
import {
  configureLocalModelProject,
  launchProjectDesktop,
  temporaryProjectSource,
} from './helpers/local-model-project.js';

async function checkWorkspaceTabs(
  page: Page,
  desktop: ElectronApplication,
  capture: (name: string) => Promise<void>,
) {
  const strip = page.getByRole('tablist', { name: '工作区标签' });
  const tabs = strip.getByRole('tab', { name: '新标签页', exact: true });
  const closes = strip.getByRole('button', { name: '关闭标签 新标签页' });
  const add = page.getByRole('button', { name: '新建工作区标签' });
  await expect(tabs.first()).toBeFocused();
  await expect(tabs.first()).toHaveAccessibleDescription('第 1 个标签，共 3 个');
  await expect(strip.locator('.dock-tab-number')).toHaveText(['1', '2', '3']);
  await expect(strip.locator('.dock-tab-close[tabindex="0"]')).toHaveCount(1);
  await page.keyboard.press('Tab');
  await expect(closes.first()).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(add).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(closes.first()).toBeFocused();
  await page.keyboard.press('ArrowLeft');
  await expect(tabs.last()).toBeFocused();
  await tabs.last().evaluate((target) => {
    for (const init of [{ isComposing: true }, { keyCode: 229 }, { shiftKey: true }])
      target.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, ...init }),
      );
  });
  await expect(tabs.last()).toBeFocused();
  await expect(tabs.last()).toHaveAttribute('aria-selected', 'true');
  for (let index = 0; index < 6; index++) await add.click();
  await expect(tabs).toHaveCount(9);
  const original = await page.evaluate(() =>
    document.documentElement.style.getPropertyValue('--app-ui-scale'),
  );
  const scale = (value: string) =>
    page.evaluate(
      (zoom) => document.documentElement.style.setProperty('--app-ui-scale', zoom),
      value,
    );
  const aligned = () =>
    strip.evaluate((element) => {
      const viewport = element.getBoundingClientRect();
      const active = element.querySelector('.dock-tab.is-active')!.getBoundingClientRect();
      return active.left >= viewport.left - 1 && active.right <= viewport.right + 1;
    });
  try {
    for (const zoom of [0.9, 1.25]) {
      await scale(String(zoom));
      await expect.poll(() => strip.evaluate((node) => node.currentCSSZoom)).toBeCloseTo(zoom, 2);
      expect(await strip.evaluate((node) => node.scrollWidth > node.clientWidth)).toBe(true);
      await tabs.last().focus();
      await page.keyboard.press('Home');
      await expect(tabs.first()).toBeFocused();
      await expect.poll(aligned).toBe(true);
      await page.keyboard.press('End');
      await expect(tabs.last()).toBeFocused();
      await expect.poll(aligned).toBe(true);
      if (zoom > 1) await capture('tabs-zoomed');
    }
    await page.keyboard.press('Tab');
    await expect(closes.last()).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(tabs).toHaveCount(8);
    await expect(tabs.last()).toBeFocused();
    await checkZoomedTabPicker(page, desktop, capture);
  } finally {
    await scale(original);
  }
}

async function checkZoomedTabPicker(
  page: Page,
  desktop: ElectronApplication,
  capture: (name: string) => Promise<void>,
) {
  const initial = await desktop.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows()[0]!;
    const [width, height] = window.getContentSize();
    const zoom = window.webContents.getZoomFactor();
    window.setContentSize(800, 720);
    window.webContents.setZoomFactor(1.5);
    return { width, height, zoom };
  });
  try {
    await expect.poll(() => page.evaluate(() => innerHeight)).toBeLessThanOrEqual(500);
    const trigger = page.getByRole('button', { name: '切换工作区标签', exact: true });
    await trigger.press('ArrowUp');
    const picker = page.getByRole('menu', { name: '已打开的标签页' });
    const last = picker.getByRole('menuitemradio').last();
    await expect(last).toBeFocused();
    await expect
      .poll(() =>
        picker.evaluate((node) => {
          const rect = node.getBoundingClientRect();
          const list = node.querySelector('.workspace-tab-list')!;
          return (
            list.scrollHeight > list.clientHeight &&
            list.scrollTop > 0 &&
            rect.left >= 0 &&
            rect.right <= innerWidth &&
            rect.bottom <= innerHeight
          );
        }),
      )
      .toBe(true);
    await expect(last).toBeInViewport({ ratio: 0.95 });
    const heading = picker.getByRole('heading', { name: '已打开的标签页' });
    await expect(heading).toBeInViewport({ ratio: 0.99 });
    await expectReadableHeading(picker);
    await expect
      .poll(() =>
        last.evaluate((button) => {
          const bounds = button.getBoundingClientRect();
          return button.contains(
            document.elementFromPoint(
              bounds.left + bounds.width / 2,
              bounds.top + bounds.height / 2,
            ),
          );
        }),
      )
      .toBe(true);
    await picker.evaluate(async (node) => {
      await Promise.allSettled(node.getAnimations().map((animation) => animation.finished));
    });
    await capture('tabs-narrow');
    const headingY = (await heading.boundingBox())!.y;
    await page.keyboard.press('Home');
    const first = picker.getByRole('menuitemradio').first();
    await expect(first).toBeFocused();
    await expect(first).toBeInViewport({ ratio: 0.95 });
    expect((await heading.boundingBox())!.y).toBeCloseTo(headingY, 0);
    await page.emulateMedia({ forcedColors: 'active' });
    await expect
      .poll(() => page.evaluate(() => matchMedia('(forced-colors: active)').matches))
      .toBe(true);
    await expectReadableHeading(picker);
    await expectReadableLayerText(first, 'span');
    await expectReadableLayerText(first, 'small');
    await capture('tabs-contrast');
    await page.keyboard.press('Escape');
    await expect(trigger).toBeFocused();
  } finally {
    await page.emulateMedia({ forcedColors: null });
    await desktop.evaluate(({ BrowserWindow }, { width, height, zoom }) => {
      const window = BrowserWindow.getAllWindows()[0]!;
      window.webContents.setZoomFactor(zoom);
      window.setContentSize(width!, height!);
    }, initial);
  }
}

const start = [
  '## 每周活跃用户',
  '',
  '按用户去重后，周一到周三共有 **128 位**活跃用户。每天的活跃人数可以单独比较，但不能直接相加。',
  '',
  '| 日期 | 活跃用户 | 新增用户 |',
  '| --- | ---: | ---: |',
  '| 周一 | 72 | 18 |',
  '| 周二 | 86 | 23 |',
  '| 周三 | 91 | 16 |',
  '',
  '下面的查询按 `user_id` 去重，每个用户只计一次。',
  '',
  '```sql',
  'SELECT COUNT(DISTINCT user_id) AS weekly_users',
  'FROM events',
  "WHERE event_date BETWEEN '2026-12-07' AND '2026-12-09';",
  '```',
  '',
  '### 口径说明',
  '',
  '同一个人在多天访问时，**周活跃人数',
].join('\n');

test('live answer keeps its reading position, code controls and draft across workspace layouts', async () => {
  test.setTimeout(180000);
  const source = temporaryProjectSource();
  const project = join(source.path, '用户增长分析');
  mkdirSync(project);
  writeFileSync(join(project, 'metrics.md'), '按 user_id 去重。');
  writeFileSync(join(project, 'events.md'), '有效记录覆盖周一至周三。');
  const plan = '我先看看项目里的统计说明，确认同一位用户多次访问时怎么算。';
  const progress = '项目按用户编号去重，所以每天的人数不能直接相加。我再核对日志覆盖了哪几天。';
  const queries = ['user_id', '去重', '周三'];
  const model = 'local-analytics';
  const gates = Array.from({ length: 6 }, () => Promise.withResolvers<void>());
  let calls = 0;
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
      res.writeHead(404).end();
      return;
    }
    req.resume();
    const call = calls++;
    const common = { id: randomUUID(), model, object: 'chat.completion.chunk', created: 1 };
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const write = (fields: object) =>
      res.write('data: ' + JSON.stringify({ ...common, ...fields }) + '\n\n');
    const delta = (content: string) =>
      write({ choices: [{ index: 0, delta: { content }, finish_reason: null }] });
    if (call < 6) {
      const message = call < 5 ? plan : progress;
      if (call) await gates[0]!.promise;
      delta(
        JSON.stringify({
          version: 1,
          kind: 'tool',
          message,
          frontier: { summary: message, nextSteps: [], unresolved: [] },
          toolCall:
            call >= 2 && call <= 4
              ? { name: 'workspace.search', arguments: { query: queries[call - 2] } }
              : call
                ? {
                    name: 'workspace.read',
                    arguments: { path: call === 1 ? 'metrics.md' : 'events.md' },
                  }
                : { name: 'workspace.list', arguments: { cursor: 0, limit: 100 } },
        }),
      );
    } else {
      const summary = (text: string) =>
        write({
          choices: [{ index: 0, delta: { reasoning_summary: text }, finish_reason: null }],
        });
      write({
        choices: [
          {
            index: 0,
            delta: { reasoning_content: 'PRIVATE_CONTINUATION_ONLY' },
            finish_reason: null,
          },
        ],
      });
      summary(
        '**先核对统计口径**\n\n项目按用户编号去重。同一位用户可能在不同日期访问，直接把每日人数相加会重复计数。',
      );
      await gates[4]!.promise;
      summary(
        '\n\n**再核对时间范围**\n\n取周一到周三的访问记录，按用户合并。每日新增人数单独计算，方便对照后续的回访情况。\n\n**检查结果**\n\n周活跃人数应当不少于任意一天的活跃人数，也不应超过三天人数之和。',
      );
      await gates[5]!.promise;
      delta(start);
      await gates[1]!.promise;
      delta(
        '**只统计一次。\n\n' +
          Array.from(
            { length: 30 },
            (_, i) => i + 1 + '. 核对样本编号、所属日期与去重后的用户集合。',
          ).join('\n'),
      );
      await gates[2]!.promise;
      delta('\n\n最后核对每天的新增用户和回访用户。');
      await gates[3]!.promise;
    }
    write({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
    write({ choices: [], usage: { prompt_tokens: 40, completion_tokens: 36, total_tokens: 76 } });
    res.end('data: [DONE]\n\n');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing fixture port');
  let app: ElectronApplication | undefined;
  try {
    const desktop = (app = await launchProjectDesktop(
      test.info().outputPath('runtime'),
      test.info().outputPath('profile'),
    ));
    const page = await desktop.firstWindow();
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    const width = (value: number) =>
      desktop.evaluate(({ BrowserWindow }, w) => {
        const win = BrowserWindow.getAllWindows()[0]!;
        win.webContents.setBackgroundThrottling(false);
        win.setContentSize(w, 986);
      }, value);
    const capture = async (name: string) => {
      await captureDesktopPage(desktop, page, 'workspace', name);
    };
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    await width(1512);
    await configureLocalModelProject(
      desktop,
      page,
      'http://127.0.0.1:' + address.port,
      model,
      project,
      '用户增长分析',
      'openai',
      8,
    );
    await page.locator('#root-goal').waitFor();
    await capture('welcome');
    await page.locator('#root-goal').fill('按项目中的统计口径计算本周活跃用户，并给出查询语句。');
    await button('发送并开始').click();
    const transcript = page.getByRole('region', { name: '主对话消息' });
    const groups = transcript.locator('.flow-burst');
    const tools = groups.first();
    const updates = transcript.locator('.flow-narration');
    await expect(tools).toBeVisible({ timeout: 25000 });
    await expect(updates).toHaveText([plan]);
    await capture('first-update');
    await tools.locator('summary').first().click();
    const firstGroup = await tools.elementHandle();
    await expect(tools).toHaveAttribute('open', '');
    gates[0]!.resolve();
    const thinking = transcript.getByRole('button', { name: '思考摘要', exact: true });
    await expect(thinking).toHaveText('正在思考', { timeout: 40000 });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await expect(thinking.locator('span').first()).toHaveCSS('animation-name', 'none');
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await expect(thinking.locator('span').first()).toHaveCSS('animation-name', 'progress-light');
    await expect(groups).toHaveCount(2);
    await expect(updates).toHaveText([plan, progress]);
    await expect(tools).not.toContainText(plan);
    await expect(tools).toHaveAttribute('open', '');
    expect(await firstGroup!.evaluate((node) => node.isConnected)).toBe(true);
    await expect(groups.last()).toContainText('events.md');
    await expect(groups.last()).not.toHaveAttribute('open', '');
    await capture('progress');
    const series = tools.locator('.activity-series details');
    const seriesHead = series.locator('summary');
    await expect(seriesHead).toContainText('3 次调用');
    await seriesHead.press('Enter');
    await expect(series.locator('.series-target')).toHaveText(queries);
    await capture('repeated-search');
    const readTrigger = tools.locator('.activity-read-trigger');
    await readTrigger.click();
    await expect(tools.locator('.activity-read-content pre')).toHaveText('按 user_id 去重。');
    await readTrigger.press('Escape');
    await expect(readTrigger).toBeFocused();
    await expect(tools.locator('.activity-read-content')).toHaveCount(0);
    await expect(series).toHaveAttribute('open', '');
    await seriesHead.press('Escape');
    await expect(seriesHead).toBeFocused();
    await expect(series).not.toHaveAttribute('open', '');
    await expect(tools).toHaveAttribute('open', '');
    const file = groups.last();
    await file.locator(':scope > summary').click();
    await expect(file.locator('.activity-read-content pre')).toHaveText('有效记录覆盖周一至周三。');
    await expect(file.locator('.activity-read-trigger')).toBeHidden();
    await capture('recorded-read');
    await page.keyboard.press('Escape');
    await expect(file.locator(':scope > summary')).toBeFocused();
    await expect(file.locator('.activity-read-content')).toHaveCount(0);
    await expect(tools).toHaveAttribute('open', '');
    await expect(thinking).toHaveAttribute('aria-expanded', 'true');
    await expect(transcript).toContainText('先核对统计口径');
    await thinking.click();
    await expect(thinking).toHaveAttribute('aria-expanded', 'false');
    await expect(transcript).not.toContainText('PRIVATE_CONTINUATION_ONLY');
    await expect(transcript).not.toContainText('先核对统计口径');
    await thinking.click();
    await expect(transcript).toContainText('先核对统计口径');
    await capture('thinking');
    gates[4]!.resolve();
    await expect(transcript).toContainText('任意一天');
    await expect(button('显示完整摘要')).toBeVisible();
    const excerpt = transcript.locator('.summary-prose');
    await expect
      .poll(() =>
        excerpt.evaluate((node) => node.scrollHeight - node.clientHeight - node.scrollTop),
      )
      .toBeLessThanOrEqual(2);
    await excerpt.evaluate((node) => {
      node.scrollTop = 0;
    });
    await expect.poll(() => excerpt.evaluate((node) => node.hasAttribute('data-below'))).toBe(true);
    await button('显示完整摘要').click();
    await expect(button('收起长摘要')).toBeVisible();
    await expect(transcript.locator('.summary-prose .chat-content')).toHaveCSS('font-size', '14px');
    if (await page.evaluate(() => CSS.supports('corner-shape: superellipse(1.65)'))) {
      await expect(page.locator('.chat-composer:visible')).toHaveCSS(
        'corner-top-left-shape',
        /superellipse/,
      );
    }
    await capture('thinking-full');
    await page.keyboard.press('Escape');
    await expect(thinking).toBeFocused();
    await expect(thinking).toHaveAttribute('aria-expanded', 'false');
    gates[5]!.resolve();
    const preview = transcript.getByLabel('回复预览', { exact: true });
    await expect(preview.locator('strong').last()).toHaveText('周活跃人数', { timeout: 25000 });
    await expect(tools).toHaveAttribute('open', '');
    await expect(tools).toContainText('5 项');
    await expect(thinking).toHaveText('思考摘要');
    await expect(transcript).not.toContainText('PRIVATE_CONTINUATION_ONLY');
    await expect(preview.locator('tbody tr')).toHaveCount(3);
    await capture('tools');
    await tools.locator('summary').first().click();
    await thinking.click();
    await capture('summary-inline');
    await thinking.click();
    await button('代码自动换行').click();
    await expect(preview.locator('pre > code')).toHaveCSS('white-space', 'pre-wrap');
    const draft = page.locator('#followup-message');
    await draft.fill('再按来源渠道分组。');
    await capture('stream');
    const chatMenu = page.getByLabel('当前聊天菜单', { exact: true });
    const compact = page.getByRole('menuitemcheckbox', { name: '精简过程' });
    await chatMenu.press('End');
    await expect(page.getByRole('menuitem', { name: '归档', exact: true })).toBeFocused();
    await page.keyboard.press('ArrowUp');
    await expect(compact).toBeFocused();
    await compact.press('Enter');
    await expect(chatMenu).toBeFocused();
    await expect(tools).toBeHidden();
    await expect(updates.first()).toBeHidden();
    await expect(thinking).toBeHidden();
    await expect(button('查看活动')).toBeVisible();
    await capture('reading-mode');
    await chatMenu.click();
    await expect(compact).toBeChecked();
    await capture('conversation-menu');
    await compact.click();
    await expect(tools).toBeVisible();
    await expect(thinking).toBeVisible();
    await button('查看活动').click();
    await expect(transcript.locator('.live-activity-body')).toContainText('最近一轮工具调用');
    await expect(transcript.locator('.live-activity-body')).toBeInViewport({ ratio: 0.95 });
    await capture('live-detail');
    await button('查看活动').press('Escape');
    await expect(button('查看活动')).toHaveAttribute('aria-expanded', 'false');
    const overview = button('工作信息');
    const originalBounds = (await preview.boundingBox())!;
    const originalViewport = (await transcript.boundingBox())!;
    const composer = page.locator('.chat-main .chat-composer-width');
    const originalComposer = (await composer.boundingBox())!;
    await overview.click();
    const panel = page.getByRole('menu', { name: '工作信息', exact: true });
    await expect(panel.getByRole('group', { name: '运行进度' })).toBeVisible();
    const besidePanel = (await preview.boundingBox())!;
    expect(besidePanel.x + besidePanel.width).toBeLessThan((await panel.boundingBox())!.x);
    expect(besidePanel.width).toBeCloseTo(originalBounds.width, 0);
    expect(besidePanel.y).toBeCloseTo(originalBounds.y, 0);
    expect((await transcript.boundingBox())!.width).toBe(originalViewport.width);
    expect((await composer.boundingBox())!.x - originalComposer.x).toBeCloseTo(
      besidePanel.x - originalBounds.x,
      0,
    );
    await capture('overview');
    await panel.getByRole('menuitem', { name: '常用工具' }).press('ArrowRight');
    const quick = page.getByRole('menu', { name: '常用工具', exact: true });
    await expect(quick.getByRole('menuitem', { name: /终端/ })).toBeVisible();
    await capture('quick-tools');
    await page.keyboard.press('Escape');
    await expect(panel.getByRole('menuitem', { name: '常用工具' })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(overview).toBeFocused();
    expect((await preview.boundingBox())!.x).toBeCloseTo(originalBounds.x, 0);
    await button('切换摘要面板').click();
    const summary = page.getByRole('complementary', { name: '侧栏摘要' });
    await expect(summary).toBeVisible();
    const main = (await transcript.boundingBox())!;
    expect((await summary.boundingBox())!.x).toBeGreaterThanOrEqual(main.x + main.width);
    await capture('summary');
    await button('打开工作面板').click();
    await expect(page.getByRole('region', { name: '新标签页工具' })).toBeVisible();
    await capture('split');
    const more = button('更多工具...');
    await more.click();
    const toolSearch = page.getByRole('searchbox', { name: '查找工作区工具' });
    await expect(toolSearch).toBeFocused();
    await expect(button('返回工作区')).toBeVisible();
    const searchIcon = page.locator('.side-tool-search svg');
    expect((await searchIcon.boundingBox())!.x).toBeLessThan((await toolSearch.boundingBox())!.x);
    await capture('directory');
    await toolSearch.fill('不匹配的名称');
    await expect(page.getByText('没有匹配的工具，试试“文件”或“权限”。')).toBeVisible();
    await toolSearch.press('Enter');
    await expect(toolSearch).toBeFocused();
    await toolSearch.fill('文件');
    await expect(toolSearch).toHaveAccessibleDescription('按 Enter 打开“文件”，按 ↑↓ 选择');
    await expect(page.locator('.side-tool[data-suggested]')).toContainText('文件');
    await toolSearch.evaluate((field) => {
      for (const init of [{ isComposing: true }, { keyCode: 229 }, { repeat: true }])
        field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, ...init }));
    });
    await expect(toolSearch).toBeFocused();
    await capture('tool-search');
    await toolSearch.press('Escape');
    await expect(toolSearch).toBeFocused();
    await expect(toolSearch).toHaveValue('');
    await toolSearch.fill('权限');
    await expect(button('上下文与权限')).toBeVisible();
    await toolSearch.press('ArrowDown');
    await expect(button('上下文与权限')).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(more).toBeFocused();
    await expect(toolSearch).toHaveCount(0);
    await expect(draft).toHaveValue('再按来源渠道分组。');
    await page.evaluate(() => {
      document.documentElement.dataset.colorScheme = 'dark';
    });
    await capture('dark');
    await page.evaluate(() => {
      document.documentElement.dataset.colorScheme = 'light';
    });
    await button('新建工作区标签').click();
    await button('新建工作区标签').click();
    await button('切换工作区标签').click();
    const picker = page.getByRole('menu', { name: '已打开的标签页' });
    await expect(picker.getByRole('menuitemradio')).toHaveCount(3);
    await capture('tabs');
    await page.keyboard.press('Home');
    await page.keyboard.press('Enter');
    await expect(page.getByRole('tab').first()).toHaveAttribute('aria-selected', 'true');
    await expect(picker).toBeHidden();
    await checkWorkspaceTabs(page, desktop, capture);
    await button('关闭工作面板').click();
    await width(800);
    await expect(summary).toBeVisible();
    await button('收起任务摘要').click();
    await expect(summary).toBeHidden();
    await expect(button('切换摘要面板')).toBeFocused();
    await expect(draft).toHaveValue('再按来源渠道分组。');
    await capture('narrow');
    const distance = () =>
      transcript.evaluate((node) => node.scrollHeight - node.scrollTop - node.clientHeight);
    await expect.poll(distance).toBeLessThanOrEqual(2);
    const selected = await preview
      .locator(':scope > .chat-content strong')
      .first()
      .evaluate((node) => {
        const selection = document.getSelection()!;
        selection.selectAllChildren(node);
        return selection.toString();
      });
    expect(selected).toContain('128');
    const selectionTop = () =>
      page.evaluate(() => document.getSelection()!.getRangeAt(0).getBoundingClientRect().top);
    const selectedLine = await selectionTop();
    const selectedTop = await transcript.evaluate((node) => node.scrollTop);
    gates[1]!.resolve();
    await expect(preview.locator('li')).toHaveCount(30);
    await expect(button('回到最新')).toBeVisible();
    expect(await page.evaluate(() => document.getSelection()?.toString())).toEqual(selected);
    expect(await selectionTop()).toBeCloseTo(selectedLine, 0);
    expect(await transcript.evaluate((node) => node.scrollTop)).toBeCloseTo(selectedTop, 0);
    await page.evaluate(() => document.getSelection()?.removeAllRanges());
    await button('回到最新').click();
    await expect.poll(distance).toBeLessThanOrEqual(2);
    const outline = page.getByRole('navigation', { name: '本页目录' });
    const handle = outline.getByRole('button', { name: '本页目录' });
    await handle.press('Enter');
    await expect(outline.locator('button[aria-current]')).toBeFocused();
    await expect(outline.locator('[data-kind="table"]:is(button)')).toContainText('活跃用户');
    await expect(outline.locator('[data-kind="code"]:is(button)')).toContainText(/sql/i);
    await expect(outline).not.toContainText('PRIVATE_CONTINUATION_ONLY');
    await expect(outline).not.toContainText('先核对统计口径');
    await page.keyboard.press('Home');
    await expect(outline.locator('button[data-kind="question"]')).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(handle).toBeFocused();
    await handle.hover();
    await capture('outline-rail');
    await expect(outline.locator('.outline-items')).toBeVisible();
    await capture('outline');
    await outline.locator('button[data-kind="table"]').click();
    await expect(preview.locator('table')).toBeInViewport();
    await expect(transcript).toBeFocused();
    await expect(outline.locator('.outline-items')).toHaveCount(0);
    const offset = () =>
      transcript.evaluate(
        (view) =>
          view.querySelector('table')!.getBoundingClientRect().top -
          view.getBoundingClientRect().top,
      );
    await expect.poll(offset).toBeLessThan(60);
    const tableTop = await offset();
    // The sidebar animates between these widths. Finish the layout change
    // before taking the reference for a separate (content-only) scroll test.
    const settleSidebar = async () => {
      await page.evaluate(async () => {
        await new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        );
        await Promise.allSettled(
          document
            .getAnimations()
            .filter(
              (motion) =>
                motion instanceof CSSTransition &&
                ['--sidebar-open', 'grid-template-columns'].includes(motion.transitionProperty),
            )
            .map((motion) => motion.finished),
        );
      });
    };
    await width(1344);
    await expect.poll(() => transcript.evaluate((view) => view.clientWidth)).toBeGreaterThan(850);
    await settleSidebar();
    await expect.poll(async () => Math.abs((await offset()) - tableTop)).toBeLessThan(3);
    await width(800);
    await expect.poll(() => transcript.evaluate((view) => view.clientWidth)).toBeLessThan(805);
    await settleSidebar();
    await expect.poll(async () => Math.abs((await offset()) - tableTop)).toBeLessThan(3);
    await transcript.evaluate((node) => {
      node.scrollTop = 100;
    });
    const latest = button('回到最新');
    await expect(latest).toBeVisible();
    await expect.poll(() => transcript.evaluate((node) => node.scrollTop)).toBe(100);
    const freshText = await preview.evaluateHandle((article) => {
      const samples: string[] = [];
      const observer = new MutationObserver(() => {
        for (const range of CSS.highlights.get('horae-stream-fresh') ?? []) {
          if (article.contains(range.startContainer))
            samples.push(
              (range.startContainer as Text).data.slice(range.startOffset, range.endOffset),
            );
        }
      });
      observer.observe(article, { childList: true, subtree: true, characterData: true });
      return { samples, stop: () => observer.disconnect() };
    });
    gates[2]!.resolve();
    await expect(preview).toContainText('回访用户');
    expect(
      await freshText.evaluate(({ samples, stop }) => {
        stop();
        return samples;
      }),
    ).toContain('访用户。');
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            CSS.highlights.has('horae-stream-settling') || CSS.highlights.has('horae-stream-fresh'),
        ),
      )
      .toBe(false);
    expect(await transcript.evaluate((node) => node.scrollTop)).toBeCloseTo(100, 0);
    await latest.click();
    await expect.poll(distance).toBeLessThanOrEqual(2);
    const body = await preview.locator('.chat-content').elementHandle();
    gates[3]!.resolve();
    await expect(preview).toHaveCount(0);
    await expect(transcript.locator('.chat-message.from-assistant[data-message-id]')).toContainText(
      '回访用户',
    );
    expect(await body!.evaluate((node) => node.isConnected)).toBe(true);
    await expect(button('代码自动换行')).toHaveAttribute('aria-pressed', 'true');
    await expect(draft).toHaveValue('再按来源渠道分组。');
    await expect.poll(distance).toBeLessThanOrEqual(2);
    await expect(page.locator('.workspace-run-indicator')).toContainText('已回复');
    await capture('complete');
    const sequence = transcript.locator('.read-sequence-toggle');
    await expect(sequence).toContainText('6 项操作');
    await expect(sequence).toHaveAttribute('aria-expanded', 'true');
    await sequence.click();
    await expect(sequence).toContainText('已读取 2 个文件，搜索了 3 次');
    await expect(tools).toBeHidden();
    await expect(thinking).toBeVisible();
    await capture('settled');
    await sequence.click();
    await expect(tools).toBeVisible();
    await latest.click();
    const answer = transcript.locator('.chat-message.from-assistant[data-message-id]');
    await answer.getByRole('button', { name: '更多消息操作' }).click();
    await expect(answer.getByRole('menuitem', { name: '复制思考摘要' })).toBeVisible();
    await capture('message-menu');
    await page.keyboard.press('Escape');
    await thinking.click();
    await expect(answer.locator('.summary-prose')).toContainText('任意一天');
    await expect(answer).not.toContainText('PRIVATE_CONTINUATION_ONLY');
    await expect(answer.locator(':scope > .chat-content')).not.toContainText('先核对统计口径');
    await page.evaluate(() => {
      document.documentElement.dataset.colorScheme = 'dark';
    });
    await capture('thinking-dark');
    await width(1512);
    await page.evaluate(() => {
      document.documentElement.dataset.colorScheme = 'light';
    });
    await page.keyboard.press('Control+,');
    await button('常规').click();
    await page.locator('#interface-language').selectOption('en-US');
    await button('Exit settings').click();
    await expect(button('Reasoning summary')).toBeVisible();
    await expect(button('Wrap code')).toHaveAttribute('aria-pressed', 'true');
    await expect(draft).toHaveValue('再按来源渠道分组。');
    const translated = page.getByRole('region', { name: 'Conversation messages' });
    await expect(translated.locator('.flow-narration')).toHaveText([plan, progress]);
    await expect(translated.locator('.flow-burst').last()).toContainText('Read events.md');
    await expect(translated.locator('.chat-message.from-assistant[data-message-id]')).toContainText(
      '回访用户',
    );
    await expect(translated).not.toContainText('PRIVATE_CONTINUATION_ONLY');
    await button('Work overview').click();
    await expect(page.getByRole('menu', { name: 'Work overview' })).toBeVisible();
    await capture('overview-en');
    await page.keyboard.press('Escape');
    await button('Collapse sidebar').click();
    await expect(page.locator('.app-rail')).toBeHidden();
    await expect
      .poll(async () => Math.abs((await page.locator('.workspace').boundingBox())!.x))
      .toBeLessThan(1);
    await capture('focus-en');
    expect(errors).toEqual([]);
    expect(calls).toBe(7);
  } finally {
    gates.forEach((gate) => gate.resolve());
    if (app) {
      const exited = electronProcessExit(app);
      const page = await app.firstWindow();
      await page.evaluate(() => window.horae.shutdownAndExit());
      await exited;
    }
    server.closeAllConnections();
    server.close();
    source.close();
  }
});
