import { expect, test } from '@playwright/test';
import { join } from 'node:path';
import { mkdirSync, writeFileSync } from 'node:fs';
import { electronProcessExit } from './helpers/electron-process.js';
import { captureDesktopPage } from './helpers/capture-desktop-page.js';
import { launchProjectDesktop, temporaryProjectSource } from './helpers/local-model-project.js';

test('settings, library and schedules keep a single reading surface and the existing draft', async () => {
  test.setTimeout(150_000);
  const root = temporaryProjectSource();
  const folder = join(root.path, '城市观察笔记');
  mkdirSync(folder);
  const note = '沿着河岸慢慢走.md';
  writeFileSync(
    join(folder, note),
    [
      '# 沿着河岸慢慢走',
      '下午四点，树荫刚好盖住临河的长椅。菜场散了，桥头还停着几辆送货的三轮车。',
      '## 在桥下停一会儿',
      '有人把一张折叠桌搬到桥底，摊开棋盘。经过的人站在旁边看了两步，又回到自己的路上。',
      '## 下次再去',
      '- 记下从菜场到河边要走多久。\n- 看看哪些地方能坐下来。\n- 在不同的时间走一次同样的路。',
    ].join('\n\n'),
  );
  for (const name of [
    '桥下的公共空间.md',
    '沿岸植物清单.txt',
    '步行路线与时间.txt',
    '冬日访谈提纲.md',
    '参考书目.md',
  ])
    writeFileSync(join(folder, name), '记录一次步行中的见闻。');
  const desktop = await launchProjectDesktop(
    test.info().outputPath('runtime'),
    test.info().outputPath('profile'),
  );
  try {
    const page = await desktop.firstWindow();
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    const size = async (w: number) => {
      await desktop.evaluate(({ BrowserWindow }, width) => {
        const win = BrowserWindow.getAllWindows()[0]!;
        win.webContents.setBackgroundThrottling(false);
        win.setContentSize(width, 940);
      }, w);
      await expect.poll(() => page.evaluate(() => innerWidth)).toBe(w);
    };
    const capture = async (name: string) => {
      await captureDesktopPage(desktop, page, 'pages', name);
      const overflow = await page.evaluate(() =>
        Array.from(
          document.querySelectorAll<HTMLElement>(
            '.settings-page,.library-view,.library-sidebar,.library-preview,.scheduled-view,.scheduled-dialog',
          ),
        )
          .filter((node) => node.clientWidth && node.scrollWidth > node.clientWidth + 2)
          .map((node) => node.className),
      );
      expect(overflow, name).toEqual([]);
    };
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    const setTheme = (value: string) =>
      page.evaluate((v) => {
        document.documentElement.dataset.colorScheme = v;
      }, value);
    const draft = page.locator('#root-goal');
    await size(1440);
    await draft.fill('下午去河边看看。');
    await page.keyboard.press('Control+k');
    const palette = page.getByRole('dialog', { name: '搜索与命令', exact: true });
    const search = palette.getByRole('searchbox', { name: '搜索 Horae：聊天、项目、资料与命令' });
    await expect(search).toBeFocused();
    await expect(palette.getByRole('region', { name: '快捷操作' })).toBeVisible();
    await expect(palette.getByRole('region', { name: '聊天搜索结果' })).toHaveCount(0);
    await search.press('ArrowDown');
    await expect(palette.locator('[data-search-result]:enabled').first()).toBeFocused();
    await capture('search');
    await page.keyboard.press('Escape');
    await expect(palette).toHaveCount(0);
    await expect(draft).toBeFocused();
    await expect(draft).toHaveValue('下午去河边看看。');
    await button('打开设置').click();
    const nav = page.getByRole('navigation', { name: '设置分类' });
    await expect(nav).toBeVisible();
    await expect(page.getByRole('heading', { name: '模型角色池', exact: true })).toBeVisible();
    await capture('roles');
    for (const [label, name, ready] of [
      ['常规', 'general'],
      ['通知', 'notifications'],
      ['外观', 'appearance'],
      ['API 与模型', 'models'],
      ['存储', 'storage', page.getByRole('img', { name: '记录占用分布' })],
      ['使用情况', 'usage', page.getByText('任务总数', { exact: true })],
      ['已归档的聊天', 'archive', page.getByText('还没有已归档的聊天', { exact: true })],
      ['MCP 服务', 'mcp', page.getByText('内置论文检索与收录', { exact: true })],
      ['浏览器', 'browser', page.getByLabel('网页链接打开位置', { exact: true })],
    ] as const) {
      const item = nav.getByRole('button', { name: label, exact: true });
      await item.click();
      await expect(item).toHaveAttribute('aria-current', 'page');
      if (ready) await expect(ready).toBeVisible();
      await capture(name);
    }
    await button('退出设置').click();
    await expect(draft).toHaveValue('下午去河边看看。');
    await button('定时任务').click();
    await expect(button('新建定时任务')).toBeVisible();
    await capture('scheduled');
    const sidebarTitle = page.locator('.sidebar h1:visible').first();
    const scheduledTitle = (await sidebarTitle.boundingBox())!;
    await page.getByRole('button', { name: /寻找周末读物/ }).click();
    const dialog = page.getByRole('dialog', { name: '设置定时任务', exact: true });
    await expect(dialog.getByRole('textbox', { name: '任务名称' })).toHaveValue('寻找周末读物');
    await capture('schedule-dialog');
    await dialog.getByRole('button', { name: '取消', exact: true }).click();
    await button('打开资料空间').click();
    const library = page.getByRole('region', { name: '知识库资料空间' });
    await expect(sidebarTitle).toHaveText('资料空间');
    const libraryTitle = (await sidebarTitle.boundingBox())!;
    expect(Math.abs(libraryTitle.y - scheduledTitle.y)).toBeLessThan(2);
    expect(Math.abs(libraryTitle.x - scheduledTitle.x)).toBeLessThan(2);
    await desktop.evaluate(({ dialog }, path) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
    }, folder);
    await library.getByRole('button', { name: '创建资料' }).click();
    await library.getByRole('button', { name: '导入资料文件夹', exact: true }).first().click();
    await expect(library.locator('.library-document')).toHaveCount(6);
    await capture('library');
    await button('网格视图').click();
    await capture('grid');
    await button('列表视图').click();
    const file = button('查看资料 ' + note);
    await file.click();
    await expect(page.getByRole('region', { name: '文档预览内容' })).toContainText('树荫');
    await capture('reading');
    await expect(library.locator('.document-reader-toolbar')).toHaveCount(0);
    const source = button('切换文档源码');
    await source.click();
    await expect(page.getByRole('region', { name: '文档原文内容' })).toContainText('## 下次再去');
    await source.click();
    await expect(page.getByRole('region', { name: '文档预览内容' })).toBeVisible();
    await setTheme('dark');
    await capture('reading-dark');
    await size(800);
    await capture('reading-narrow');
    await page.keyboard.press('Escape');
    await expect(file).toBeFocused();
    await capture('library-narrow');
    await button('定时任务').click();
    await capture('scheduled-narrow');
    await button('打开设置').click();
    await nav.getByRole('button', { name: '通知', exact: true }).click();
    await capture('settings-narrow');
    await page.keyboard.press('Escape');
    await expect(button('新建定时任务')).toBeVisible();
    expect(errors).toEqual([]);
  } finally {
    const closed = electronProcessExit(desktop);
    await (await desktop.firstWindow()).evaluate(() => window.horae.shutdownAndExit());
    await closed;
    root.close();
  }
});
