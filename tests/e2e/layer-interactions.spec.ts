import { expect, test, type ElectronApplication, type Locator, type Page } from '@playwright/test';
import { launchProjectDesktop } from './helpers/local-model-project.js';
import { shutdownProjectDesktop } from './helpers/electron-process.js';
import { captureDesktopPage } from './helpers/capture-desktop-page.js';
import { expectReadableHeading, expectReadableLayerText } from './helpers/layer-contrast.js';

async function settleFrame(page: Page) {
  await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
    );
  });
}

async function expectInsideWindow(layer: Locator) {
  await expect
    .poll(() =>
      layer.evaluate((element) => {
        const rect = element.getBoundingClientRect();
        return (
          rect.width > 0 &&
          rect.height > 0 &&
          rect.left >= -1 &&
          rect.top >= -1 &&
          rect.right <= innerWidth + 1 &&
          rect.bottom <= innerHeight + 1 &&
          element.scrollWidth <= element.clientWidth + 2
        );
      }),
    )
    .toBe(true);
}

async function checkCommands(page: Page, draft: Locator) {
  const palette = page.getByRole('dialog', { name: '搜索与命令' });
  await draft.press('Control+Shift+P');
  await expect(palette.getByRole('button', { name: '操作', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await page.keyboard.press('Control+/');
  await expect(palette.getByRole('searchbox')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(draft).toBeFocused();
  await draft.press('Control+k');
  await expect(palette.getByRole('button', { name: '全部', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await page.keyboard.press('Escape');
  await expect(draft).toBeFocused();

  await draft.press('Control+/');
  const heading = page.getByRole('heading', { name: '键盘快捷键', exact: true });
  await expect(heading).toBeVisible();
  const profile = page.getByRole('button', { name: '个人与设置', exact: true });
  await profile.press('ArrowUp');
  const menu = page.getByRole('menu', { name: '个人菜单' });
  await expect(menu.locator('button:enabled').last()).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(menu.locator('button:enabled').first()).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(profile).toBeFocused();
  await expect(heading).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(draft).toBeVisible();
  await expect(draft).toBeFocused();

  // A new focus target acquired between the route commit and the restoration
  // frame must win, even when the account button survived the transition.
  await draft.press('Control+/');
  await expect(heading).toBeVisible();
  await profile.focus();
  await page.locator('.app-shell').evaluate((shell) => {
    const observer = new MutationObserver(() => {
      if (shell.classList.contains('is-settings')) return;
      observer.disconnect();
      shell.querySelector<HTMLElement>('[aria-controls="task-sidebar"]')!.focus();
    });
    observer.observe(shell, { attributes: true, attributeFilter: ['class'] });
  });
  await page.keyboard.press('Escape');
  await expect(draft).toBeVisible();
  await settleFrame(page);
  await expect(page.locator('[aria-controls="task-sidebar"]')).toBeFocused();
}

async function checkSettingsTrail(page: Page, draft: Locator) {
  const content = page.locator('.settings-content');
  const viewport = page.locator('.settings-page');
  const search = page.getByRole('searchbox', { name: '搜索设置分类' });
  const categories = page.getByRole('navigation', { name: '设置分类' });
  const shortcuts = categories.getByRole('button', { name: '键盘快捷键' });
  const keys = page.getByRole('searchbox', { name: '查找快捷键' });
  await draft.press('Control+/');
  await expect(keys).toBeFocused();
  await keys.fill('Ctrl');
  await page.getByRole('button', { name: '清除快捷键筛选' }).press('Escape');
  await expect(keys).toHaveValue('');
  await expect(keys).toBeFocused();

  await search.fill('免打扰');
  await search.press('ArrowDown');
  const notification = categories.getByRole('button', { name: '通知', exact: true });
  await expect(notification).toBeFocused();
  await expect(notification.locator('small')).toHaveText('免打扰');
  await expect(notification).toHaveAccessibleDescription(/免打扰/);
  await page.keyboard.press('ArrowUp');
  await expect(search).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await notification.evaluate((element) => {
    for (const options of [{ isComposing: true }, { keyCode: 229 }, { repeat: true }]) {
      element.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, ...options }),
      );
    }
  });
  await expect(search).toHaveValue('免打扰');
  await page.keyboard.press('Escape');
  await expect(search).toHaveValue('');
  await expect(search).toBeFocused();
  await expect(shortcuts).toHaveAttribute('aria-current', 'page');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('End');
  await expect(categories.getByRole('button').last()).toBeFocused();
  await page.keyboard.press('Home');
  await expect(categories.getByRole('button').first()).toBeFocused();
  await expect(shortcuts).toHaveAttribute('aria-current', 'page');

  const x = (await content.boundingBox())!.x;
  const saved = await viewport.evaluate((element) => {
    element.scrollTop = 285;
    return element.scrollTop;
  });
  expect(saved).toBeGreaterThan(100);
  const position = () => viewport.evaluate((element) => element.scrollTop);
  const about = categories.getByRole('button', { name: '关于', exact: true });
  await about.click();
  await expect(about).toHaveAttribute('aria-current', 'page');
  await expect.poll(position).toBe(0);
  expect((await content.boundingBox())!.x).toBeCloseTo(x, 0);
  await page.keyboard.press('Alt+ArrowLeft');
  await expect(shortcuts).toBeFocused();
  await expect.poll(position).toBe(saved);
  await search.fill('免打扰');
  await search.press('Enter');
  await expect(notification).toBeFocused();
  await page.keyboard.press('Control+/');
  await expect(search).toHaveValue('');
  await expect(shortcuts).toBeFocused();
  await expect.poll(position).toBe(saved);
  await page.keyboard.press('Escape');
  await expect(draft).toBeFocused();

  await draft.press('Control+/');
  await expect(keys).toBeFocused();
  await expect.poll(position).toBe(0);
  await categories.getByRole('button', { name: '常规', exact: true }).click();
  const permission = page.locator('#default-permission-preset');
  const original = await permission.inputValue();
  await permission.click();
  await expect.poll(() => permission.evaluate((element) => element.matches(':open'))).toBe(true);
  await page.keyboard.press('Escape');
  await expect(permission).toBeFocused();
  await expect(permission).toHaveValue(original);
  await page.keyboard.press('Escape');
  await expect(draft).toBeFocused();
}

async function checkEditorEscape(page: Page, desktop: ElectronApplication) {
  await page.keyboard.press('Control+,');
  await page
    .getByRole('navigation', { name: '设置分类' })
    .getByRole('button', { name: 'API 与模型' })
    .click();
  const add = page.getByRole('button', { name: '添加 API', exact: true });
  await add.click();
  const form = page.getByRole('form', { name: 'API 连接配置' });
  const name = form.getByLabel('名称', { exact: true });
  const confirm = page.getByRole('dialog', { name: '放弃未保存的更改？' });
  await name.fill('尚未保存');
  await name.evaluate((element) => {
    for (const options of [{ isComposing: true }, { keyCode: 229 }, { repeat: true }]) {
      element.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, ...options }),
      );
    }
  });
  await expect(confirm).toHaveCount(0);
  const protocol = form.getByLabel('协议', { exact: true });
  await protocol.click();
  await expect.poll(() => protocol.evaluate((element) => element.matches(':open'))).toBe(true);
  await page.keyboard.press('Escape');
  await expect(protocol).toBeFocused();
  await expect(confirm).toHaveCount(0);
  await name.press('Escape');
  const keep = confirm.getByRole('button', { name: '继续编辑' });
  await expect(keep).toBeFocused();
  await keep.dispatchEvent('keydown', { key: 'Escape', repeat: true });
  await expect(keep).toBeFocused();
  await expectInsideWindow(confirm);
  await settleFrame(page);
  await captureDesktopPage(desktop, page, 'layers', 'discard-confirm');
  await page.keyboard.press('Escape');
  await expect(name).toBeFocused();
  await expect(name).toHaveValue('尚未保存');
  await name.press('Escape');
  await confirm.getByRole('button', { name: '放弃编辑' }).click();
  await expect(add).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.locator('#root-goal')).toBeFocused();
}

async function checkNarrowSettings(page: Page, desktop: ElectronApplication) {
  await page.keyboard.press('Control+/');
  const categories = page.getByRole('navigation', { name: '设置分类' });
  const active = categories.locator('[aria-current="page"]');
  await expect(active).toHaveText('键盘快捷键');
  await expect(active).toBeInViewport({ ratio: 0.95 });
  await expectInsideWindow(categories);
  await expectInsideWindow(page.locator('.settings-page'));
  await active.press('End');
  const last = categories.getByRole('button').last();
  await expect(last).toBeFocused();
  await expect(last).toBeInViewport({ ratio: 0.95 });
  await settleFrame(page);
  await captureDesktopPage(desktop, page, 'layers', 'settings-trail-dark');
  await page.emulateMedia({ forcedColors: 'active' });
  try {
    await settleFrame(page);
    await expectReadableLayerText(last);
    await captureDesktopPage(desktop, page, 'layers', 'settings-trail-contrast');
  } finally {
    await page.emulateMedia({ forcedColors: null });
  }
  await page.keyboard.press('Escape');
  await expect(categories).toHaveCount(0);
}

async function checkLargeSettings(page: Page, desktop: ElectronApplication) {
  await page.keyboard.press('Control+/');
  const categories = page.locator('.settings-category-list');
  const category = (name: string) => categories.getByRole('button', { name, exact: true });
  await category('常规').click();
  await page.locator('#interface-language').selectOption('en-US');
  await expect(page.locator('html')).toHaveAttribute('lang', 'en-US');
  await category('Appearance').click();
  await page.locator('.st-appearance-advanced summary').click();
  const size = page.locator('#interface-font-size');
  await size.fill('18');
  await size.press('Enter');
  await page
    .getByRole('radiogroup', { name: 'Zoom', exact: true })
    .getByRole('radio', { name: '125%' })
    .click();
  await expect(page.locator('html')).toHaveCSS('--app-interface-size', '18px');
  await expect(page.locator('html')).toHaveCSS('--app-ui-scale', '1.25');
  await desktop.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0]!;
    win.setContentSize(800, 720);
    win.webContents.setZoomFactor(1.5);
  });
  const verify = async (name: string) => {
    await settleFrame(page);
    await captureDesktopPage(desktop, page, 'layers', 'settings-en-' + name);
    const problems = await page.evaluate(() => {
      const issues: string[] = [];
      for (const selector of ['.settings-page', '.settings-category-list', '.app-rail']) {
        const el = document.querySelector<HTMLElement>(selector)!;
        if (el.closest('[inert]') || getComputedStyle(el).visibility === 'hidden') continue;
        if (el.scrollWidth > el.clientWidth + 2)
          issues.push(selector + ' overflow ' + (el.scrollWidth - el.clientWidth));
      }
      for (const button of document.querySelectorAll<HTMLElement>(
        '.app-rail > button, .app-rail .profile-trigger, [aria-controls="task-sidebar"]',
      )) {
        const rect = button.getBoundingClientRect();
        if (!rect.width || getComputedStyle(button).visibility === 'hidden') continue;
        const rail = button.closest('.app-rail')?.getBoundingClientRect();
        if (rail && (rect.left < rail.left - 1 || rect.right > rail.right + 1)) {
          issues.push(button.getAttribute('aria-label') + ' outside rail');
        }
        if (
          !button.contains(
            document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2),
          )
        )
          issues.push(button.getAttribute('aria-label') + ' not reachable');
      }
      return issues;
    });
    expect.soft(problems, name).toEqual([]);
  };
  for (const [title, name] of [
    ['Keyboard shortcuts', 'keys'],
    ['API & models', 'models'],
    ['Model roles', 'pools'],
    ['General', 'general'],
  ] as const) {
    await category(title).click();
    await expect(category(title)).toHaveAttribute('aria-current', 'page');
    await expect(category(title)).toBeInViewport({ ratio: 0.95 });
    await verify(name);
  }
  const search = page.getByRole('searchbox', { name: 'Search settings categories' });
  await search.fill('model');
  await search.press('ArrowDown');
  const matches = categories.getByRole('button');
  await expect(matches.first()).toBeFocused();
  await expect(matches.first()).toBeInViewport({ ratio: 0.95 });
  await page.keyboard.press('End');
  await expect(matches.last()).toBeFocused();
  await expect(matches.last()).toBeInViewport({ ratio: 0.95 });
  await verify('filtered');
  await page.keyboard.press('Escape');
  await expect(search).toBeFocused();
  await search.fill('a');
  await expect(matches.first()).toBeInViewport({ ratio: 0.95 });
  await search.press('ArrowDown');
  await page.keyboard.press('End');
  await expect(matches.last()).toBeFocused();
  await expect(matches.last()).toBeInViewport({ ratio: 0.95 });
  await search.fill('quiet hours');
  await expect(matches).toHaveCount(1);
  await expect(matches.first()).toHaveAccessibleDescription(/quiet hours/i);
  await expect(matches.first().locator('small')).toHaveText('Quiet hours');
  await verify('keyword');
  await search.fill('unmatched xyz');
  await expect(categories.getByRole('status')).toContainText('No matching settings');
  await page.keyboard.press('Escape');
  await expect(search).toHaveValue('');
  await page.keyboard.press('Control+b');
  await expect(categories).toBeHidden();
  await expect(page.locator('[aria-controls="task-sidebar"]')).toBeFocused();
  await verify('folded');
  await page.keyboard.press('Control+b');
  await expect(category('General')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(categories).toHaveCount(0);
}

async function checkAccountNavigation(page: Page) {
  const profile = page.getByRole('button', { name: '个人与设置', exact: true });
  const rail = page.locator('.app-rail');
  const toggle = page.locator('[aria-controls="task-sidebar"]');
  await profile.press('ArrowDown');
  await expect(page.getByRole('menu', { name: '个人菜单' })).toBeVisible();
  await page.keyboard.press('Control+b');
  await expect(toggle).toBeFocused();
  await expect(rail).toHaveJSProperty('inert', true);
  await expect(rail).toBeHidden();

  // Reverse twice before the transition settles. A slow or reduced-motion frame
  // may already be at the destination, but the two rows must always line up.
  const samples = await toggle.evaluate(async (button) => {
    const sidebar = document.getElementById('task-sidebar')!;
    const footer = document.querySelector<HTMLElement>('.app-rail')!;
    const frames = [];
    for (let turn = 0; turn < 3; turn++) {
      (button as HTMLElement).click();
      for (let tick = 0; tick < 2; tick++) {
        await new Promise(requestAnimationFrame);
        const a = sidebar.getBoundingClientRect();
        const b = footer.getBoundingClientRect();
        frames.push({ gap: Math.abs(a.left - b.left), width: Math.abs(a.width - b.width) });
      }
    }
    return frames;
  });
  for (const { gap, width } of samples) {
    expect(gap).toBeLessThan(1);
    expect(width).toBeLessThan(1);
  }
  await expectInsideWindow(rail);
  await expect(profile).toHaveAttribute('aria-expanded', 'false');
}

async function checkTitlebar(page: Page, desktop: ElectronApplication) {
  const verifyTargets = () =>
    page.evaluate(() => {
      const buttons = document.querySelectorAll<HTMLButtonElement>(
        '.window-navigation > button, .desktop-menubar .desktop-menu-trigger, .app-rail[data-in-titlebar] > button',
      );
      let right = 0;
      return Array.from(buttons).every((button) => {
        const rect = button.getBoundingClientRect();
        const previous = right;
        right = rect.right;
        const hit = document.elementFromPoint(
          rect.left + rect.width / 2,
          rect.top + rect.height / 2,
        );
        return (
          rect.width >= 24 &&
          rect.left >= previous - 0.5 &&
          right <= innerWidth &&
          (button.disabled || button.contains(hit))
        );
      });
    });
  const zoom = (factor: number) =>
    desktop.evaluate(({ BrowserWindow }, value) => {
      BrowserWindow.getAllWindows()[0]!.webContents.setZoomFactor(value);
    }, factor);
  const app = page.getByRole('menuitem', { name: '应用菜单', exact: true });
  const menu = page.getByRole('menu', { name: '应用菜单', exact: true });
  const help = page.getByRole('menuitem', { name: '帮助菜单', exact: true });
  await expect(help).toBeVisible();
  await expect.poll(verifyTargets).toBe(true);
  await zoom(1.5);
  await expect(help).toBeHidden();
  await expect.poll(verifyTargets).toBe(true);
  await app.press('ArrowUp');
  await expectInsideWindow(menu);
  await expect(menu.getByRole('group')).toHaveCount(4);
  const last = menu.getByRole('menuitem').last();
  await expect(last).toBeFocused();
  await expect(last).toBeInViewport();
  await page.keyboard.press('Home');
  await expect(menu.getByRole('menuitem').first()).toBeFocused();
  await captureDesktopPage(desktop, page, 'layers', 'titlebar-folded-dark');
  await page.keyboard.press('Escape');
  await expect(app).toBeFocused();
  await app.press('ArrowDown');
  await zoom(1);
  await expect(help).toBeVisible();
  await expect(menu).toHaveCount(0);
  await expect(app).toBeFocused();
}

async function checkPicker(page: Page, draft: Locator) {
  const trigger = page.getByRole('button', { name: '添加上下文', exact: true });
  await trigger.click();
  await page.getByRole('menuitem', { name: /从资料空间选择/ }).click();
  const picker = page.getByRole('dialog', { name: '从资料空间选择附件' });
  const search = picker.getByRole('searchbox');
  await expect(search).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(picker.getByRole('button', { name: '关闭资料选择' })).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(search).toBeFocused();
  await draft.evaluate((element) => (element as HTMLElement).focus());
  await expect(search).toBeFocused();
  await search.evaluate((element) => {
    for (const options of [{ isComposing: true }, { keyCode: 229 }, { repeat: true }]) {
      element.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
          ...options,
        }),
      );
    }
  });
  await page.keyboard.press('Control+Shift+P');
  await expect(page.getByRole('dialog')).toHaveCount(1);
  await expect(search).toBeFocused();
  const box = (await search.boundingBox())!;
  await page.mouse.move(box.x + 6, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(8, 120);
  await page.mouse.up();
  await expect(picker).toBeVisible();
  await page.mouse.down();
  await expect(picker).toBeVisible();
  await page.mouse.up();
  await expect(picker).toHaveCount(0);
  await expect(trigger).toBeFocused();
}

async function checkSidebarAndProjects(page: Page) {
  const more = page.locator('.rail-more > summary');
  await more.press('ArrowUp');
  const menu = page.getByRole('menu', { name: '更多导航' });
  await expect(menu.getByRole('menuitem').last()).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(menu.getByRole('menuitem').first()).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(more).toBeFocused();

  const trigger = page.getByRole('button', { name: '选择项目', exact: true });
  await trigger.press('ArrowDown');
  const search = page.getByRole('searchbox', { name: '搜索项目' });
  await expect(search).toBeFocused();
  await search.fill('单独修改');
  await page.keyboard.press('Control+Home');
  await expect(search).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(trigger).toBeFocused();
}

async function checkScheduleNavigation(page: Page) {
  await page.getByRole('button', { name: '定时任务', exact: true }).click();
  const sidebar = page.getByRole('complementary', { name: '定时任务导航' });
  const filter = sidebar.getByRole('button', { name: '筛选定时任务' });
  await filter.press('ArrowUp');
  await expect(sidebar.getByRole('menuitemcheckbox').last()).toBeFocused();
  await page.keyboard.press('Tab');
  const trigger = sidebar.getByRole('button', { name: '搜索定时任务' });
  await expect(trigger).toBeFocused();
  await expect(filter).toHaveAttribute('aria-expanded', 'false');
  await page.keyboard.press('Enter');
  const search = sidebar.getByRole('searchbox', { name: '搜索定时任务' });
  await expect(search).toBeFocused();
  await search.fill('会议日程');
  await page.keyboard.press('Escape');
  await expect(search).toHaveValue('');
  await expect(search).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(trigger).toBeFocused();

  const create = sidebar.getByRole('button', { name: '新建任务', exact: true });
  await create.click();
  const dialog = page.getByRole('dialog', { name: '设置定时任务' });
  const frequency = dialog.getByRole('combobox', { name: '重复', exact: true });
  await frequency.click();
  await expect(frequency.getByRole('option').first()).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeVisible();
  await expect(frequency).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(create).toBeFocused();
}

test('foreground menus, modal focus, keyboard commands and pointer dismissal stay scoped', async () => {
  test.setTimeout(120_000);
  const desktop = await launchProjectDesktop(
    test.info().outputPath('runtime'),
    test.info().outputPath('profile'),
  );
  try {
    const page = await desktop.firstWindow();
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await desktop.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows()[0]!;
      win.webContents.setBackgroundThrottling(false);
      win.setContentSize(1200, 860);
    });
    const draft = page.locator('#root-goal');
    await draft.fill('保留输入法里的草稿。');
    await test.step('interruptible sidebar and account focus', () => checkAccountNavigation(page));
    await test.step('command palette and shortcut reference', () => checkCommands(page, draft));
    await test.step('settings history, filters and native select escape', () =>
      checkSettingsTrail(page, draft));
    await test.step('nested editor escape preserves an unsaved form', () =>
      checkEditorEscape(page, desktop));
    await test.step('selection drag, focus return and IME escape', () => checkPicker(page, draft));
    await test.step('local keyboard navigation in search controls', () =>
      checkSidebarAndProjects(page));
    await expect(draft).toHaveValue('保留输入法里的草稿。');

    const application = page.getByRole('menuitem', { name: '应用菜单', exact: true });
    await application.press('ArrowUp');
    const file = page.getByRole('menu', { name: '文件', exact: true });
    await expect(file.locator('button:enabled').last()).toBeFocused();
    await page.keyboard.press('Home');
    await page.keyboard.press('ArrowDown');
    await expect(file.getByRole('menuitem', { name: '新建项目…' })).toBeFocused();
    await page.keyboard.press('Enter');
    const project = page.getByRole('dialog', { name: '创建项目' });
    const name = project.getByRole('textbox', { name: '名称', exact: true });
    await expect(name).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await expect(project.getByRole('button', { name: '关闭项目编辑' })).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await expect(project.getByRole('button', { name: '取消', exact: true })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(application).toBeFocused();
    await application.press('ArrowDown');
    await file.getByRole('menuitem', { name: '新建项目…' }).click();
    await name.fill('声场标注');
    await project.getByRole('button', { name: '保存', exact: true }).click();
    await expect(project).toHaveCount(0);

    const options = page.getByRole('button', { name: '选项', exact: true });
    await options.press('ArrowDown');
    const branch = page.getByRole('menuitem', { name: '整理侧边栏', exact: true });
    await expect(branch).toBeFocused();
    await page.keyboard.press('ArrowRight');
    const submenu = page.getByRole('menu', { name: '整理侧边栏', exact: true });
    await expect(submenu.getByRole('menuitem').first()).toBeFocused();
    await expectInsideWindow(submenu);
    await settleFrame(page);
    await captureDesktopPage(desktop, page, 'layers', 'project-submenu');
    await page.keyboard.press('Escape');
    await expect(submenu).toBeHidden();
    await expect(branch).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(options).toBeFocused();

    const projectMenu = page.getByRole('button', { name: '项目菜单 声场标注', exact: true });
    await projectMenu.press('ArrowUp');
    const actions = page.getByRole('menu', { name: '项目操作', exact: true });
    await expect(actions.getByRole('menuitem').last()).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await expect(actions.getByRole('menuitem', { name: '编辑项目' })).toBeFocused();
    await page.keyboard.press('Enter');
    const editor = page.getByRole('dialog', { name: '编辑项目' });
    await expect(editor.getByRole('textbox')).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(projectMenu).toBeFocused();
    await test.step('filter, search and native schedule options', () =>
      checkScheduleNavigation(page));
    await page.keyboard.press('Control+b');
    await expect(page.locator('[aria-controls="task-sidebar"]')).toBeFocused();
    await expect(page.locator('.app-rail[data-in-titlebar] .rail-settings')).toBeVisible();

    await desktop.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]!.setContentSize(760, 720),
    );
    await page.evaluate(() => {
      const root = document.documentElement;
      root.dataset.colorScheme = 'dark';
      root.dataset.motion = 'reduced';
      root.style.setProperty('--app-ui-scale', '1.25');
    });
    await test.step('titlebar at 125% interface and 150% browser zoom', () =>
      checkTitlebar(page, desktop));
    const help = page.getByRole('menuitem', { name: '帮助菜单', exact: true });
    await help.press('ArrowDown');
    const helpMenu = page.getByRole('menu', { name: '帮助', exact: true });
    await expectInsideWindow(helpMenu);
    await page.keyboard.press('ArrowRight');
    await expectInsideWindow(file);
    await file.getByRole('menuitem', { name: '新建项目…' }).click();
    await expectInsideWindow(project);
    await expect(project).toHaveCSS('animation-name', 'none');
    await settleFrame(page);
    await expectReadableHeading(project);
    await captureDesktopPage(desktop, page, 'layers', 'project-narrow-dark');
    await page.keyboard.press('Escape');
    await expect(project).toHaveCount(0);

    const create = page.getByRole('button', { name: '新建定时任务', exact: true });
    await create.click();
    const schedule = page.getByRole('dialog', { name: '设置定时任务' });
    const instruction = schedule.getByRole('textbox', { name: '任务说明' });
    await expect(instruction).toBeFocused();
    await schedule.getByRole('button', { name: /^高级/ }).click();
    await expectInsideWindow(schedule);
    await expect(schedule.getByRole('combobox', { name: '时区', exact: true })).toBeInViewport({
      ratio: 0.95,
    });
    await expect(schedule.getByRole('button', { name: '取消', exact: true })).toBeInViewport();
    await settleFrame(page);
    await expectReadableHeading(schedule);
    await captureDesktopPage(desktop, page, 'layers', 'schedule-narrow-dark');
    await page.keyboard.press('Escape');
    await expect(create).toBeFocused();
    await page.keyboard.press('Control+b');
    await expect(page.locator('.app-shell')).toHaveCSS('transition-duration', '0s');
    await expect(page.getByRole('button', { name: '个人与设置', exact: true })).toBeVisible();
    await test.step('settings categories remain reachable at 125% in high contrast', () =>
      checkNarrowSettings(page, desktop));
    await test.step('English settings at 18px, 125% UI and 150% browser zoom', () =>
      checkLargeSettings(page, desktop));
    expect(errors).toEqual([]);
  } finally {
    await shutdownProjectDesktop(desktop);
  }
});
