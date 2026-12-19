import { expect, test } from '@playwright/test';
import { captureDesktopPage } from './helpers/capture-desktop-page.js';
import { electronProcessExit } from './helpers/electron-process.js';
import { launchProjectDesktop } from './helpers/local-model-project.js';

test('changes interface language without losing the draft or changing document content', async () => {
  test.setTimeout(150_000);
  const desktop = await launchProjectDesktop(
    test.info().outputPath('runtime'),
    test.info().outputPath('profile'),
  );
  try {
    const page = await desktop.firstWindow();
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    const width = async (size: number) => {
      await desktop.evaluate(({ BrowserWindow }, w) => {
        const win = BrowserWindow.getAllWindows()[0]!;
        win.webContents.setBackgroundThrottling(false);
        win.setContentSize(w, 940);
      }, size);
      await expect.poll(() => page.evaluate(() => innerWidth)).toBe(size);
    };
    const capture = async (name: string) => {
      await captureDesktopPage(desktop, page, 'languages', name);
      const layout = await page.evaluate(() => {
        const oversized = Array.from(
          document.querySelectorAll<HTMLElement>(
            '.sidebar,.workspace,.settings-page,.library-view,.scheduled-view,.chat-composer',
          ),
        )
          .filter((el) => el.clientWidth > 0 && el.scrollWidth > el.clientWidth + 2)
          .map((el) => el.className);
        return oversized;
      });
      expect.soft(layout, name).toEqual([]);
    };
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    await width(1440);
    const input = page.locator('#root-goal');
    const source = '搜索设置 / README.md / {name}';
    await input.fill(source);
    const create = button('新聊天');
    const cross = create.locator('[data-icon="new-chat"] [data-part="cross"]');
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await create.hover();
    await expect(cross).toHaveCSS('animation-name', 'glyph-cross');
    const offset = await cross.evaluate((part) => {
      const animation = part.getAnimations()[0]!;
      animation.pause();
      animation.currentTime = 96;
      const center = (node: Element) => {
        const box = node.getBoundingClientRect();
        return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
      };
      const plus = center(part);
      const bubble = center(part.closest('svg')!);
      return Math.hypot(plus.x - bubble.x, plus.y - bubble.y);
    });
    expect(offset).toBeLessThan(1);
    await page.mouse.move(0, 0);
    await button('打开资料空间').focus();
    await page.keyboard.press('Shift+Tab');
    await expect(create).toBeFocused();
    await expect(cross).toHaveCSS('animation-name', 'glyph-cross');
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await expect(cross).toHaveCSS('animation-name', 'none');
    await page.emulateMedia({ reducedMotion: null });
    await button('打开设置').click();
    await button('常规').click();
    const picker = page.locator('#interface-language');
    await picker.selectOption('en-US');
    await expect(page.locator('html')).toHaveAttribute('lang', 'en-US');
    await expect(button('Exit settings')).toBeVisible();
    await expect(page.getByRole('combobox', { name: 'Interface language' })).toHaveValue('en-US');
    await capture('general');
    const search = page.getByRole('searchbox', { name: 'Search settings categories' });
    await search.fill('language');
    await expect(button('General')).toBeVisible();
    await search.press('Escape');
    const nav = page.getByRole('navigation', { name: 'Settings categories' });
    const options = nav.getByRole('button');
    const titles = await options.allTextContents();
    expect(titles.join(' ')).not.toMatch(/[\u3400-\u9fff]/);
    for (const [index, title] of titles.entries()) {
      await options.nth(index).click();
      await expect(options.nth(index)).toHaveAttribute('aria-current', 'page');
      await capture('settings-' + index);
      const han = await page.locator('.workspace').evaluate((el) =>
        (el as HTMLElement).innerText
          .split('\n')
          .filter((s) => /[\u3400-\u9fff]/.test(s))
          .slice(0, 6),
      );
      expect
        .soft(
          han.filter((line) => line.trim() !== '简体中文'),
          title,
        )
        .toEqual([]);
    }
    await button('Exit settings').click();
    await expect(input).toHaveValue(source);
    await expect(button('New chat')).toBeVisible();
    await capture('welcome');
    await page.keyboard.press('Control+k');
    await expect(page.getByRole('dialog', { name: 'Search & commands' })).toBeVisible();
    await capture('search');
    await page.keyboard.press('Escape');
    await button('Collapse sidebar').click();
    await expect(button('New task home')).toBeVisible();
    await expect(page.locator('.app-rail')).toBeHidden();
    await expect
      .poll(async () => Math.abs((await page.locator('.workspace').boundingBox())!.x))
      .toBeLessThan(1);
    await capture('focus');
    await button('Expand sidebar').click();
    await button('Open library').click();
    await capture('library');
    await button('Scheduled tasks').click();
    await capture('scheduled');
    await width(800);
    await button('Open settings').click();
    await nav.getByRole('button', { name: 'Notifications', exact: true }).click();
    await capture('notifications-narrow');
    await width(1440);
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('lang', 'en-US');
    await expect(button('New chat')).toBeVisible();
    await button('Open settings').click();
    await button('General').click();
    await picker.selectOption('zh-CN');
    await expect(button('退出设置')).toBeVisible();
    await expect(page.locator('html')).toHaveAttribute('lang', 'zh-CN');
    expect(errors).toEqual([]);
  } finally {
    const done = electronProcessExit(desktop);
    await (await desktop.firstWindow()).evaluate(() => window.horae.shutdownAndExit());
    await done;
  }
});
