import {
  _electron as electron,
  expect,
  test,
  type ElectronApplication,
  type Page,
} from '@playwright/test';
import { createRequire } from 'node:module';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
const require = createRequire(import.meta.url);

async function savePreview(app: ElectronApplication, page: Page, path: string) {
  await page.mouse.move(680, 20);
  await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise<void>((resolve) => {
      const timeout = window.setTimeout(resolve, 200);
      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          window.clearTimeout(timeout);
          resolve();
        }),
      );
    });
  });
  const png = await app.evaluate(async ({ BrowserWindow }, url) => {
    const window = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL() === url);
    if (!window) throw Error('Missing settings window');
    window.webContents.invalidate();
    await window.capturePage(undefined, { stayHidden: true });
    await new Promise((resolve) => setTimeout(resolve, 150));
    return (await window.capturePage(undefined, { stayHidden: true })).toPNG().toString('base64');
  }, page.url());
  await writeFile(path, Buffer.from(png, 'base64'));
}

async function verifyNarrowPermissions(app: ElectronApplication, page: Page) {
  const original = await app.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows()[0]!;
    const size = window.getContentSize();
    window.setContentSize(860, 760);
    return size;
  });
  try {
    const grid = page.locator('.browser-default-permissions');
    await expect
      .poll(() => grid.evaluate((el) => getComputedStyle(el).gridTemplateColumns.split(' ').length))
      .toBe(2);
    await grid.evaluate((el) => el.scrollIntoView({ block: 'center' }));
    await expect
      .poll(() =>
        grid.evaluate((el) =>
          [...el.children].flatMap((item) => {
            const bounds = item.getBoundingClientRect();
            const hit = document.elementFromPoint(bounds.left + 4, bounds.top + bounds.height / 2);
            if (item.contains(hit) && item.scrollWidth <= item.clientWidth) return [];
            return [
              {
                label: item.textContent,
                hit: hit?.className,
                width: item.clientWidth,
                content: item.scrollWidth,
                x: bounds.x,
                y: bounds.y,
              },
            ];
          }),
        ),
      )
      .toEqual([]);
  } finally {
    await app.evaluate(({ BrowserWindow }, [width, height]) => {
      BrowserWindow.getAllWindows()[0]!.setContentSize(width!, height!);
    }, original);
  }
}

test('settings expose the two destinations, scoped rules, bookmark import and external connections', async () => {
  test.setTimeout(90000);
  const dir = await mkdtemp(join(tmpdir(), 'horae-browser-settings-'));
  const server = createServer((_request, response) =>
    response.end('<title>Local reference</title>'),
  );
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('Fixture server did not start');
  const reference = 'http://127.0.0.1:' + address.port + '/reference';
  let app: ElectronApplication | undefined;
  try {
    app = await electron.launch({
      executablePath: require('electron'),
      args: [resolve('apps/desktop')],
      cwd: resolve('.'),
      env: {
        ...process.env,
        HORAE_E2E: '1',
        HORAE_DATA_DIR: join(dir, 'runtime'),
        HORAE_ELECTRON_USER_DATA: join(dir, 'user'),
        HORAE_NODE_PATH: process.execPath,
      },
    });
    const running = app;
    running.process().once('exit', () => {
      for (const stream of running.process().stdio) stream?.destroy();
    });
    const page = await running.firstWindow();
    await expect(page.locator('.app-rail')).toBeVisible();
    await page.keyboard.press('Control+,');
    const nav = page.getByRole('navigation', { name: '设置分类' });
    await nav.getByRole('button', { name: '浏览器', exact: true }).click();
    await expect(page.getByLabel('网页链接打开位置', { exact: true })).toHaveValue('builtin');
    const local = page.getByLabel('本地开发地址打开位置', { exact: true });
    await expect(local).toHaveValue('builtin');
    await expect(page.getByText('登录与验证由你接管。', { exact: true })).toBeVisible();
    await expect(page.getByRole('textbox', { name: '新身份名称' })).toHaveCount(0);
    const previews = process.env.HORAE_BROWSER_PREVIEW;
    if (previews) {
      await mkdir(previews, { recursive: true });
      await savePreview(running, page, join(previews, 'settings.png'));
    }
    const identity = page.getByRole('button', { name: '新建工作身份' });
    await identity.click();
    const identityName = page.getByRole('textbox', { name: '新身份名称' });
    await expect(identityName).toBeFocused();
    await identityName.fill('项目资料');
    await page.getByRole('button', { name: '新建', exact: true }).click();
    await expect(identityName).toHaveCount(0);
    await expect(page.getByLabel('工作身份', { exact: true }).locator('option')).toContainText([
      '默认工作身份',
      '项目资料',
      '临时身份',
    ]);
    await local.selectOption('system');
    await expect
      .poll(() =>
        page.evaluate(() =>
          window.horae.browserWorkspace({ action: 'read' }).then((v) => v.preferences.localLinks),
        ),
      )
      .toBe('system');
    const permissions = page.locator('summary').filter({ hasText: /^网站权限$/ });
    const defaultDownload = page.getByLabel('默认下载权限', { exact: true });
    await expect(defaultDownload).toBeHidden();
    await permissions.focus();
    await permissions.press('Enter');
    await defaultDownload.selectOption('block');
    await expect
      .poll(() =>
        page.evaluate(() =>
          window.horae
            .browserWorkspace({ action: 'read' })
            .then((v) =>
              v.rules.some(
                (r) => r.pattern === '*' && r.permission === 'download' && r.decision === 'block',
              ),
            ),
        ),
      )
      .toBe(true);
    await page.getByRole('button', { name: '添加站点' }).click();
    const site = page.getByRole('textbox', { name: '网站或子域模式' });
    await expect(site).toBeFocused();
    await site.fill('https://docs.example.org');
    await page.getByLabel('权限项目', { exact: true }).selectOption('download');
    await page.getByRole('button', { name: '保存规则' }).click();
    await expect(page.getByText('https://docs.example.org', { exact: true })).toBeVisible();
    await expect(site).toHaveCount(0);
    if (previews) {
      await permissions.evaluate((el) => el.scrollIntoView({ block: 'start' }));
      await savePreview(running, page, join(previews, 'site-permissions.png'));
    }
    await verifyNarrowPermissions(running, page);
    await permissions.click();
    await expect(defaultDownload).toBeHidden();
    await page.getByText('书签', { exact: true }).click();
    await page.locator('input[type=file][accept=".html,.htm"]').setInputFiles({
      name: 'bookmarks.html',
      mimeType: 'text/html',
      buffer: Buffer.from(
        '<DL><DT><H3>Reference</H3><DL><DT><A HREF="' +
          reference +
          '">Fixture manual</A></DL></DL>',
      ),
    });
    await page.getByRole('button', { name: '导入书签' }).click();
    const bookmark = page.getByRole('button', { name: 'Reference / Fixture manual' });
    await expect(bookmark).toBeVisible();
    await running.evaluate(({ shell }) => {
      const opened: string[] = [];
      Object.assign(globalThis, { handedUrls: opened });
      shell.openExternal = async (url: string) => {
        opened.push(url);
      };
    });
    await bookmark.click();
    await expect
      .poll(() => running.evaluate(() => (globalThis as any).handedUrls))
      .toEqual([reference]);
    await local.selectOption('builtin');
    await expect
      .poll(() =>
        page.evaluate(() =>
          window.horae.browserWorkspace({ action: 'read' }).then((v) => v.preferences.localLinks),
        ),
      )
      .toBe('builtin');
    await bookmark.click();
    const humanPages = () =>
      page.evaluate(() => window.horae.browserWorkspace({ action: 'read' }).then((v) => v.pages));
    await expect
      .poll(humanPages)
      .toEqual([expect.objectContaining({ source: 'builtin', taskId: null, url: reference })]);
    expect(await running.evaluate(() => (globalThis as any).handedUrls)).toEqual([reference]);
    const [{ id }] = (await humanPages()) as [{ id: string }];
    await page.evaluate(
      (id) => window.horae.browserWorkspace({ action: 'page', id, operation: 'close' }),
      id,
    );
    await page.getByText('内置扩展', { exact: true }).click();
    await page.getByRole('button', { name: '安装', exact: true }).click();
    await expect(page.getByRole('button', { name: '配置', exact: true })).toBeVisible();
    await page.getByRole('button', { name: '停用', exact: true }).click();
    await expect(page.getByRole('button', { name: '启用', exact: true })).toBeVisible();
    await nav.getByRole('button', { name: '电脑操控', exact: true }).click();
    await expect(page.getByText('Google Chrome', { exact: true })).toBeVisible();
    await expect(page.getByText('Microsoft Edge', { exact: true })).toBeVisible();
    const chrome = page.getByRole('button', { name: '安装 Google Chrome 扩展' });
    const edge = page.getByRole('button', { name: '安装 Microsoft Edge 扩展' });
    if (process.platform === 'win32') {
      await expect(chrome).toBeEnabled();
      await expect(edge).toBeEnabled();
    } else {
      await expect(chrome).toBeDisabled();
      await expect(edge).toBeDisabled();
    }
    if (previews) await savePreview(running, page, join(previews, 'connections.png'));
  } finally {
    if (app) {
      const closed = app.waitForEvent('close');
      const page = app.windows()[0];
      if (page)
        await page
          .evaluate(() => window.horae.shutdownAndExit())
          .catch((e) => {
            if (!String(e).includes('closed')) throw e;
          });
      else await app.close();
      await closed;
    }
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
    await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
  }
});
