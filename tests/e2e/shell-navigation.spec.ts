import { evidenceDirectory } from './helpers/evidence.js';
import { verifyComposerSettings } from './helpers/composer-settings.js';
import {
  test,
  expect,
  _electron as electron,
  type ElectronApplication,
  type Page,
} from '@playwright/test';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { createDesktopController } from '../../dist/packages/control/src/index.js';
import type { DesktopApi } from '../../apps/desktop/src/shared/types.js';

const require = createRequire(import.meta.url);
test('desktop shell persists Codex navigation, project roots, resource roles and complete knowledge catalog search', async () => {
  test.setTimeout(180000);
  const directory = mkdtempSync(join(tmpdir(), 'horae-shell-navigation-'));
  const dataDir = join(directory, 'runtime'),
    source = join(directory, '研究资料');
  mkdirSync(source);
  const markdownSource =
    '# Constraint stability\nA source note for a long-running research task.\n<script>window.__libraryInjected=true</script>\n' +
    Array.from(
      { length: 60 },
      (_, index) =>
        `Evidence note ${index + 1}: retain the original source and distinguish observations from independent verification.\n\n`,
    ).join('');
  writeFileSync(join(source, 'constraint-study.md'), markdownSource);
  writeFileSync(
    join(source, 'experiment-plan.md'),
    '# Experiment plan\nCompare explicit constraints across thirty turns.\n',
  );
  writeFileSync(
    join(source, 'reading-notes.txt'),
    'Reading notes: check original evidence before accepting a conclusion.\n',
  );
  writeFileSync(join(source, 'private.env'), 'OFFLINE_FAKE_SECRET=excluded\n');
  writeFileSync(join(source, 'unparsed.pdf'), '%PDF-1.4\nThis file must remain excluded.\n');
  let application: ElectronApplication | undefined;
  const capture = async (page: Page, name: string, archive = false) => {
    await application!.evaluate(async ({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0]!;
      window.webContents.invalidate();
      await window.capturePage(undefined, { stayHidden: true });
    });
    await page.evaluate(async () => {
      for (const animation of document.getAnimations()) {
        if (Number.isFinite(animation.effect?.getComputedTiming().endTime)) animation.finish();
        else animation.pause();
      }
      await new Promise<void>((done) =>
        requestAnimationFrame(() => requestAnimationFrame(() => done())),
      );
    });
    const result = await application!.evaluate(async ({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0]!;
      const image = await window.capturePage(undefined, { stayHidden: true });
      return {
        png: image.toPNG().toString('base64'),
        visible: window.isVisible(),
        width: image.getSize().width,
      };
    });
    expect(result.visible).toBe(false);
    expect(result.width).toBeGreaterThan(700);
    const evidence = evidenceDirectory('shell-navigation');
    writeFileSync(
      join(evidence, `${name}${archive ? '-library' : ''}.png`),
      Buffer.from(result.png, 'base64'),
    );
  };
  try {
    application = await electron.launch({
      executablePath: require('electron') as string,
      args: [resolve('apps/desktop')],
      cwd: resolve('.'),
      env: {
        ...process.env,
        HORAE_E2E: '1',
        HORAE_DATA_DIR: dataDir,
        HORAE_ELECTRON_USER_DATA: join(directory, 'chromium'),
        HORAE_NODE_PATH: process.execPath,
      },
    });
    const running = application;
    running.process().once('exit', () => {
      for (const stream of running.process().stdio) stream?.destroy();
    });
    const page = await running.firstWindow();
    await running.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]!.webContents.setBackgroundThrottling(false),
    );
    await expect
      .poll(() =>
        page.evaluate(() => window.horae.readDesktop({}).then((value) => value.bootstrap.backend)),
      )
      .toBe('native-pipe');
    // The mounted welcome is `features/chat`'s ChatWelcome; `renderer/user-task.tsx`
    // holds an older copy of this screen whose heading nothing renders any more.
    await expect(
      page.getByRole('heading', { name: '我们要构建什么？', exact: true }),
    ).toBeVisible();
    await expect(page.getByRole('button', { name: '发送并开始', exact: true })).toBeDisabled();
    const geometry = await page.evaluate(() => {
      const greeting = document.querySelector('.welcome-center h1')!.getBoundingClientRect();
      const composer = document.querySelector('.chat-composer')!.getBoundingClientRect();
      const input = document.querySelector('textarea')!.getBoundingClientRect();
      return {
        greetingBottom: greeting.bottom,
        composerTop: composer.top,
        composerBottom: composer.bottom,
        height: innerHeight,
        inputHeight: input.height,
        overflow: document.documentElement.scrollWidth > innerWidth,
      };
    });
    expect(geometry.composerTop).toBeGreaterThan(geometry.greetingBottom + 40);
    expect(geometry.composerBottom).toBeGreaterThan(geometry.height - 140);
    expect(geometry.composerBottom).toBeLessThan(geometry.height);
    // The current task-input.css gives the empty composer an explicit 54px height.
    expect(geometry.inputHeight).toBeCloseTo(54, 0);
    expect(geometry.overflow).toBe(false);
    await capture(page, 'welcome-m10');
    const addContext = page.getByRole('button', { name: '添加上下文', exact: true }),
      approval = page.getByRole('button', { name: '请求批准', exact: true }),
      modelPicker = page.getByRole('button', { name: '模型与协作模式', exact: true });
    await expect(addContext.locator('svg')).toBeVisible();
    await expect(
      page.getByRole('button', { name: '新任务首页', exact: true }).locator('svg'),
    ).toBeVisible();
    await expect(
      page.getByRole('button', { name: '搜索', exact: true }).locator('svg'),
    ).toBeVisible();
    await addContext.focus();
    await page.keyboard.press('ArrowDown');
    const addMenu = page.getByRole('menu', { name: '添加', exact: true });
    await expect(addMenu).toBeVisible();
    const addFile = addMenu.getByRole('menuitem', { name: '添加文件', exact: true });
    await expect(addFile).toBeFocused();
    await expect(addFile).toHaveAccessibleDescription('PDF、UTF-8 文本、代码和数据');
    await page.keyboard.press('Escape');
    await expect(addContext).toBeFocused();
    await approval.click();
    await expect(page.getByRole('menuitemradio', { name: /^请求批准/ })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    await test.step('verify the permission help button animation and keyboard action', async () => {
      const permissionMenu = page.getByRole('menu', { name: '权限与审批', exact: true });
      const learnMore = permissionMenu.getByRole('menuitem', { name: '了解更多', exact: true });
      const circle = learnMore.locator('.hp-learn-more__circle');
      const arrow = learnMore.locator('.hp-learn-more__arrow');
      const label = learnMore.locator('.hp-learn-more__label');
      const rem = await page.evaluate(() =>
        parseFloat(getComputedStyle(document.documentElement).fontSize),
      );
      await page.emulateMedia({ reducedMotion: 'no-preference' });
      await expect(learnMore).toBeFocused();
      await expect(learnMore).toHaveCSS('width', `${12 * rem}px`);
      await expect(circle).toHaveCSS('width', `${3 * rem}px`);
      await expect(circle).toHaveCSS('transition-duration', '0.45s');
      await capture(page, 'permission-learn-more-rest');
      await learnMore.hover();
      await expect(circle).toHaveCSS('width', `${12 * rem}px`);
      await expect(arrow).toHaveCSS('transform', `matrix(1, 0, 0, 1, ${rem}, 0)`);
      await expect(label).toHaveCSS('color', 'rgb(255, 255, 255)');
      await capture(page, 'permission-learn-more-hover');
      await learnMore.press('Enter');
      await expect(permissionMenu).toBeHidden();
      await expect(page.getByRole('navigation', { name: '设置分类' })).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(approval).toBeVisible();
      await page.emulateMedia({ reducedMotion: null });
    });
    const goal = page.getByLabel('任务目标', { exact: true });
    const newChat = page
      .locator('#task-sidebar')
      .getByRole('button', { name: '新聊天', exact: true });
    await newChat.click();
    await expect(goal).toBeFocused();
    await page.keyboard.insertText('桥');
    await expect(goal).toHaveValue('桥');
    await newChat.focus();
    await page.keyboard.press('Control+n');
    await expect(goal).toBeFocused();
    await page.keyboard.press('a');
    await expect(goal).toHaveValue('桥a');
    await goal.fill('研究长任务的约束保持，同时保留这份草稿。');
    await addContext.click();
    await page.getByRole('menuitem', { name: /目标与硬约束/ }).click();
    const constraint = page.getByLabel('硬约束（每行一条）', { exact: true });
    await constraint.fill('将观察和结论分开记录。');
    await page.getByRole('button', { name: '展开工作面板', exact: true }).click();
    await expect(page.getByRole('button', { name: '还原工作面板', exact: true })).toBeVisible();
    await expect(goal).toBeVisible();
    await expect(goal).toHaveValue('研究长任务的约束保持，同时保留这份草稿。');
    await page.keyboard.press('Escape');
    await expect(page.getByRole('button', { name: '展开工作面板', exact: true })).toBeVisible();
    await expect(constraint).toHaveValue('将观察和结论分开记录。');
    await page.keyboard.press('Escape');
    await expect(constraint).toHaveCount(0);
    await expect(addContext).toBeFocused();
    const sidebarMode = page
      .locator('.sidebar')
      .getByRole('button', { name: '工作模式', exact: true });
    const expectModeTitle = async (name: string) => {
      await expect(sidebarMode).toHaveText(name);
      await expect
        .poll(() =>
          sidebarMode.locator('span').evaluate((label) => label.scrollWidth - label.clientWidth),
        )
        .toBeLessThanOrEqual(1);
    };
    await expectModeTitle('Hephaestus');
    await sidebarMode.click();
    const modeMenu = page.getByRole('menu', { name: '工作模式', exact: true });
    await expect(modeMenu.getByRole('menuitemradio')).toHaveCount(3);
    await expect(modeMenu.locator('svg, [aria-hidden="true"]')).toHaveCount(0);
    for (const name of ['Hephaestus', 'Metis', 'Horae'])
      await expect(modeMenu.getByRole('menuitemradio', { name: new RegExp(name) })).toBeVisible();
    await expect(modeMenu).not.toContainText('深层推理');
    expect(
      await modeMenu.evaluate((menu) => {
        const rect = menu.getBoundingClientRect();
        return menu.contains(document.elementFromPoint(rect.right - 4, rect.top + 24));
      }),
    ).toBe(true);
    await capture(page, 'three-mode-r0');
    await modeMenu.getByRole('menuitemradio', { name: /Metis/ }).click();
    await expectModeTitle('Metis');
    await expect(sidebarMode.locator('svg, [aria-hidden="true"]')).toHaveCount(0);
    await capture(page, 'active-metis-mode');
    await expect(goal).toHaveValue('研究长任务的约束保持，同时保留这份草稿。');
    await expect(
      page.getByRole('heading', { name: '今天，想探索什么问题？', exact: true }),
    ).toBeVisible();
    await sidebarMode.click();
    await expect(modeMenu.getByRole('menuitemradio', { name: /Metis/ })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    await capture(page, 'text-mode-menu');
    await page.keyboard.press('ArrowDown');
    await expect(page.getByRole('menuitemradio', { name: /Horae/ })).toBeFocused();
    await page.keyboard.press('Enter');
    await expectModeTitle('Horae');
    await sidebarMode.click();
    await modeMenu.getByRole('menuitemradio', { name: /Metis/ }).click();
    await page.reload();
    await expect(sidebarMode).toContainText('Metis');
    await expect(goal).toHaveValue('研究长任务的约束保持，同时保留这份草稿。');
    await addContext.click();
    await page.getByRole('menuitem', { name: /目标与硬约束/ }).click();
    await expect(constraint).toHaveValue('将观察和结论分开记录。');
    await page.getByRole('button', { name: '关闭工作面板', exact: true }).click();
    expect((await page.evaluate(() => window.horae.readDesktop({}))).total).toBe(0);
    await page.evaluate(() => {
      const stored = JSON.parse(localStorage.getItem('horae.goal-draft.v1')!);
      stored.value.mode = 'reasoning';
      localStorage.setItem('horae.goal-draft.v1', JSON.stringify(stored));
    });
    await page.reload();
    await expectModeTitle('Horae');
    await expect(sidebarMode).not.toContainText('历史推理任务');
    await expect(goal).toHaveValue('研究长任务的约束保持，同时保留这份草稿。');
    await expect(
      page.getByText('这份旧草稿将作为 Horae 新任务发送，原文和硬约束保留。', { exact: true }),
    ).toBeVisible();
    await capture(page, 'legacy-draft-r0');
    await addContext.click();
    // A legacy mode does not opt the user into an independent solve. It remains
    // a deliberate per-message choice, just as for any other new chat.
    await expect(page.locator('.reasoning-draft-chip')).toHaveCount(0);
    const solve = page.getByRole('menuitem', { name: '深入推理', exact: true });
    await expect(solve).toBeEnabled();
    await solve.click();
    await expect(page.locator('.reasoning-draft-chip')).toBeVisible();
    await page.getByRole('button', { name: '改为普通消息', exact: true }).click();
    await expect(page.locator('.reasoning-draft-chip')).toHaveCount(0);
    await expect(goal).toHaveValue('研究长任务的约束保持，同时保留这份草稿。');
    await sidebarMode.click();
    await expect(modeMenu.getByRole('menuitemradio')).toHaveCount(3);
    await modeMenu.getByRole('menuitemradio', { name: /Metis/ }).click();
    const profile = page
      .locator('.app-rail')
      .getByRole('button', { name: '个人与设置', exact: true });
    await profile.click();
    await page.getByRole('menuitem', { name: '个人资料', exact: true }).click();
    await page.getByLabel('显示名称', { exact: true }).fill('研究工作台');
    await page.getByRole('button', { name: '保存个人资料', exact: true }).click();
    await expect(page.getByText('个人资料已保存。', { exact: true })).toBeVisible();
    await page.reload();
    await profile.click();
    await expect(page.getByRole('menu', { name: '个人菜单', exact: true })).toContainText(
      '研究工作台',
    );
    await page.keyboard.press('Escape');
    await profile.click();
    await page.getByRole('menuitem', { name: /^设置/ }).click();
    await expect(page.getByRole('complementary', { name: '设置导航' })).toBeVisible();
    await expect(page.getByRole('complementary', { name: '任务导航' })).toHaveCount(0);
    const settingsSearch = page.getByRole('searchbox', { name: '搜索设置分类' });
    const notificationResult = page
      .getByRole('navigation', { name: '设置分类' })
      .getByRole('button', { name: '通知', exact: true });
    await settingsSearch.fill('通知');
    await settingsSearch.press('ArrowDown');
    await expect(notificationResult).toBeFocused();
    await settingsSearch.focus();
    await settingsSearch.press('Enter');
    await expect(page.getByRole('heading', { name: '通知', exact: true })).toBeVisible();
    await expect(notificationResult).toBeFocused();
    await settingsSearch.fill('模型');
    await expect(
      page
        .getByRole('navigation', { name: '设置分类' })
        .getByRole('button', { name: 'API 与模型', exact: true }),
    ).toBeVisible();
    await settingsSearch.fill('没有这种设置 xyz');
    await expect(
      page
        .getByRole('navigation', { name: '设置分类' })
        .getByRole('button', { name: 'API 与模型', exact: true }),
    ).toHaveCount(0);
    await settingsSearch.press('Escape');
    await expect(settingsSearch).toHaveValue('');
    await capture(page, 'settings-video2');
    await settingsSearch.press('Escape');
    await expect(goal).toBeVisible();
    await expect(goal).toHaveValue('研究长任务的约束保持，同时保留这份草稿。');
    await page.keyboard.press('Control+,');
    await expect(page.getByRole('navigation', { name: '设置分类' })).toBeVisible();
    await page
      .getByRole('navigation', { name: '设置分类' })
      .getByRole('button', { name: 'API 与模型', exact: true })
      .click();
    await page
      .getByRole('navigation', { name: '设置分类' })
      .getByRole('button', { name: '模型角色池', exact: true })
      .click();
    await expect(page.locator('[data-resource-role]')).toHaveCount(7);
    await page.locator('[data-resource-role="LARGE_EXECUTOR"]').click();
    await page.getByRole('button', { name: '添加 API', exact: true }).click();
    const apiForm = page.getByRole('form', { name: 'API 连接配置' });
    await apiForm.getByRole('button', { name: 'OpenAI', exact: true }).click();
    await apiForm.getByLabel('名称', { exact: true }).fill('菜单验证连接');
    await apiForm
      .getByLabel('API Key', { exact: true })
      .fill('offline-shell-credential-never-send');
    await apiForm.getByRole('button', { name: '保存连接', exact: true }).click();
    const modelForm = page.getByRole('form', { name: '模型配置' });
    await modelForm.getByLabel('模型 ID', { exact: true }).fill('offline-composer-model');
    await modelForm.getByLabel('显示名称', { exact: true }).fill('离线元数据模型');
    await modelForm.locator('summary').click();
    await modelForm.getByLabel('输出 token 上限', { exact: true }).fill('100');
    await modelForm.getByRole('button', { name: '保存模型', exact: true }).click();
    await expect(page.locator('.resource-member')).toContainText('离线元数据模型');
    const resources = await page.evaluate(() => window.horae.listModelResources());
    expect(resources.models).toHaveLength(1);
    expect(resources.models[0]!.maxOutputTokens).toBe(100);
    expect(resources.pools.find((p) => p.role === 'LARGE_EXECUTOR')!.members).toHaveLength(1);
    expect(JSON.stringify(resources)).not.toContain('offline-shell-credential-never-send');
    expect(
      (await page.evaluate(() => window.horae.listNavigation({ includeArchived: true }))).presets,
    ).toHaveLength(0);
    await expect(page.locator('.settings-page')).not.toContainText(/费率|计价|USD|预算/);
    await page.getByRole('button', { name: '新任务首页', exact: true }).click();
    await approval.click();
    /*
     * The menu offers three explicit presets instead of the old ASK/AUTO pair. On
     * the new-task screen it edits the device default that seeds the next task,
     * so exactly one option is checked and every option is selectable.
     */
    await expect(page.getByRole('menuitemradio', { name: /^请求批准/ })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    await expect(page.getByRole('menuitemradio', { name: /^帮我批准/ })).toHaveAttribute(
      'aria-checked',
      'false',
    );
    await expect(page.getByRole('menuitemradio', { name: /^完全访问权限/ })).toBeEnabled();
    await expect(
      page.getByRole('menu', { name: '权限与审批' }).getByRole('menuitemradio'),
    ).toHaveCount(3);
    await expect(page.getByRole('menu', { name: '权限与审批' })).toContainText(
      '编辑外部文件和使用互联网时始终询问',
    );
    await page.keyboard.press('Escape');
    expect((await page.evaluate(() => window.horae.readDesktop({}))).total).toBe(0);
    const composing = await goal.evaluate((element) => {
      const event = new KeyboardEvent('keydown', {
        key: 'Enter',
        code: 'Enter',
        isComposing: true,
        bubbles: true,
        cancelable: true,
      });
      element.dispatchEvent(event);
      return event.defaultPrevented;
    });
    expect(composing).toBe(false);
    expect(
      await page.evaluate(() => localStorage.getItem('horae.pending-first-send.v1')),
    ).toBeNull();
    await modelPicker.click();
    await expect(page.getByRole('menuitemradio', { name: /按池配置分配/ })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    await capture(page, 'model-menu-m10');
    await page.keyboard.press('Escape');
    await verifyComposerSettings(page);
    await expect(
      page.locator('#task-sidebar').getByRole('button', { name: '新聊天', exact: true }),
    ).toBeVisible();
    await expect(
      page.locator('#task-sidebar').getByRole('button', { name: '新建项目', exact: true }),
    ).toHaveCount(0);
    await page.getByRole('menuitem', { name: '应用菜单', exact: true }).click();
    await page.getByRole('menuitem', { name: '新建项目…', exact: true }).click();
    const projectDialog = page.getByRole('dialog', { name: '创建项目', exact: true });
    await projectDialog.getByLabel('名称', { exact: true }).fill('长科研项目');
    await running.evaluate(({ dialog }, rootPath) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [rootPath] });
    }, source);
    await projectDialog.getByRole('button', { name: '添加源文件夹', exact: true }).click();
    await expect(projectDialog.locator('.project-root-row')).toHaveCount(1);
    await projectDialog.getByRole('button', { name: '保存', exact: true }).click();
    await expect(
      page.getByRole('heading', { name: '想在长科研项目中探索什么问题？', exact: true }),
    ).toBeVisible();
    await page.getByRole('button', { name: '编辑当前项目', exact: true }).click();
    const editProject = page.getByRole('dialog', { name: '编辑项目', exact: true });
    await editProject.getByLabel('名称', { exact: true }).fill('长科研项目 · 已整理');
    await capture(page, 'project-m10');
    await editProject.getByRole('button', { name: '保存', exact: true }).click();
    const projectNav = await page.evaluate(() => window.horae.listNavigation({}));
    await expect(
      page.locator('#task-sidebar').getByRole('button', { name: '新建项目', exact: true }),
    ).toHaveCount(1);
    expect(projectNav.projects[0]?.roots[0]?.snapshotId).toBeTruthy();
    expect(projectNav.projects[0]?.primaryRootId).toBe(projectNav.projects[0]?.roots[0]?.id);
    expect((await page.evaluate(() => window.horae.readDesktop({}))).total).toBe(0);
    await page.reload();
    await expect(
      page.getByRole('heading', { name: '想在长科研项目 · 已整理中探索什么问题？', exact: true }),
    ).toBeVisible();
    await expect(goal).toHaveValue('研究长任务的约束保持，同时保留这份草稿。');
    await page.getByRole('button', { name: '打开资料空间', exact: true }).click();
    const library = page.getByRole('region', { name: '知识库资料空间', exact: true });
    await expect(page.locator('.workspace > .topbar')).toBeHidden();
    await expect(library.getByText('第一份资料，从这里开始', { exact: true })).toBeVisible();
    await library.getByRole('button', { name: '创建资料', exact: true }).click();
    await library.getByRole('button', { name: '导入资料文件夹', exact: true }).first().click();
    await expect(library.locator('.library-document')).toHaveCount(3);
    await expect(library).not.toContainText('private.env');
    await expect(library).not.toContainText('unparsed.pdf');
    await expect(library).toContainText('缺少文本层的 PDF 页会尝试使用 Windows OCR。');
    await capture(page, 'library-list-m10');
    await library.getByRole('button', { name: '网格视图', exact: true }).click();
    await expect(library.locator('.library-results-grid .library-document')).toHaveCount(3);
    await capture(page, 'library-grid-m10');
    await library.getByRole('button', { name: '筛选资料', exact: true }).click();
    await library.getByRole('combobox', { name: '资料类型', exact: true }).selectOption('markdown');
    await expect(library.locator('.library-document')).toHaveCount(2);
    await library.getByRole('combobox', { name: '资料类型', exact: true }).selectOption('all');
    await library.getByLabel('搜索资料名称', { exact: true }).fill('constraint');
    await expect(library.locator('.library-document')).toHaveCount(1);
    await page.keyboard.press('Control+,');
    await expect(page.getByRole('complementary', { name: '设置导航' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(library.getByLabel('搜索资料名称', { exact: true })).toBeFocused();
    await expect(library.getByLabel('搜索资料名称', { exact: true })).toHaveValue('constraint');
    await expect(library.locator('.library-results-grid .library-document')).toHaveCount(1);
    await expect(
      library.getByRole('button', { name: '列表视图', exact: true }).locator('svg'),
    ).toBeVisible();
    await library
      .getByRole('button', { name: '查看资料 constraint-study.md', exact: true })
      .click();
    const preview = page.getByRole('complementary', { name: 'constraint-study.md', exact: true });
    const sourceToggle = preview.getByRole('button', { name: '切换文档源码', exact: true });
    await expect(sourceToggle).toHaveAttribute('aria-pressed', 'false');
    await expect(sourceToggle).toHaveText('查看源代码');
    await expect(preview.getByRole('tablist', { name: '文档视图', exact: true })).toHaveCount(0);
    await expect(preview.getByRole('button', { name: '显示更改', exact: true })).toHaveCount(0);
    await expect(
      preview
        .getByRole('region', { name: '文档预览内容', exact: true })
        .getByRole('heading', { name: 'Constraint stability', exact: true }),
    ).toBeVisible();
    await expect(preview.locator('script')).toHaveCount(0);
    expect(
      await page.evaluate(
        () => (window as unknown as { __libraryInjected?: boolean }).__libraryInjected,
      ),
    ).toBeUndefined();
    await capture(page, 'library-markdown-preview', true);
    const readerScroll = preview.locator(':scope > .document-reader');
    await expect
      .poll(() =>
        readerScroll.evaluate((element) => element.scrollHeight > element.clientHeight + 100),
      )
      .toBe(true);
    const savedPreviewScroll = await readerScroll.evaluate((element) => {
      element.scrollTop = 220;
      return element.scrollTop;
    });
    expect(savedPreviewScroll).toBeGreaterThan(100);
    await sourceToggle.click();
    await expect(sourceToggle).toHaveText('查看预览');
    await expect(
      preview.getByRole('region', { name: '文档原文内容', exact: true }).locator('pre'),
    ).toHaveText(markdownSource);
    await readerScroll.evaluate((element) => {
      element.scrollTop = 380;
    });
    await sourceToggle.press('Enter');
    await expect(sourceToggle).toBeFocused();
    await expect(sourceToggle).toHaveAttribute('aria-pressed', 'false');
    await expect
      .poll(() => readerScroll.evaluate((element) => element.scrollTop))
      .toBe(savedPreviewScroll);
    await capture(page, 'library-markdown-restored-preview-scroll', true);
    // Independent buttons use native Enter/Space activation, not a fabricated tablist.
    await sourceToggle.press('Space');
    await expect(sourceToggle).toBeFocused();
    await expect(sourceToggle).toHaveAttribute('aria-pressed', 'true');
    await sourceToggle.press('Enter');
    await expect(sourceToggle).toBeFocused();
    await expect(sourceToggle).toHaveAttribute('aria-pressed', 'false');
    await sourceToggle.press('Space');
    await expect(sourceToggle).toBeFocused();
    await expect(sourceToggle).toHaveAttribute('aria-pressed', 'true');
    await sourceToggle.press('Enter');
    await expect(sourceToggle).toBeFocused();
    await expect(sourceToggle).toHaveAttribute('aria-pressed', 'false');
    await sourceToggle.press('Space');
    await expect(sourceToggle).toBeFocused();
    await expect(sourceToggle).toHaveAttribute('aria-pressed', 'true');
    await expect(
      preview.getByRole('region', { name: '文档原文内容', exact: true }).locator('pre'),
    ).toHaveText(markdownSource);
    await preview.getByText('文件信息与保存版本', { exact: true }).click();
    const expectedHash = createHash('sha256').update(markdownSource).digest('hex');
    await expect(
      preview.locator('dl > div').filter({ hasText: '原件 SHA-256' }).locator('dd'),
    ).toHaveText(expectedHash);
    const catalog = await page.evaluate(() =>
      window.horae.queryKnowledgeLibrary({ query: 'constraint', limit: 50 }),
    );
    expect(catalog.items).toHaveLength(1);
    expect(catalog.items[0]!.artifactHash).toBe(expectedHash);
    await expect(
      preview.locator('dl > div').filter({ hasText: '资料版本' }).locator('dd'),
    ).toHaveText(catalog.items[0]!.generationHash);
    await capture(page, 'library-markdown-source-and-identity', true);
    await page.keyboard.press('Escape');
    await expect(preview).toHaveCount(0);
    await expect(
      library.getByRole('button', { name: '查看资料 constraint-study.md', exact: true }),
    ).toBeFocused();
    await page.reload();
    await page.getByRole('button', { name: '打开资料空间', exact: true }).click();
    await expect(library.locator('.library-document')).toHaveCount(3);
    await test.step('return to a library list already scrolled into its second page', async () => {
      const extra = join(directory, 'catalog-pages');
      mkdirSync(extra);
      for (let i = 1; i <= 52; i++) {
        const name = `note-${String(i).padStart(2, '0')}`;
        writeFileSync(join(extra, `${name}.md`), `# ${name}\n`);
      }
      await running.evaluate(({ dialog }, folder) => {
        dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
      }, extra);
      await library.getByRole('button', { name: '创建资料', exact: true }).click();
      await library.getByRole('button', { name: '导入资料文件夹', exact: true }).first().click();
      await expect(library.locator('.library-document')).toHaveCount(50);
      await library.getByRole('button', { name: /载入更多资料/ }).click();
      const entries = library.getByRole('button', { name: /^查看资料/ });
      await expect(entries).toHaveCount(55);
      await entries.last().scrollIntoViewIfNeeded();
      const listScroll = () => library.evaluate((element) => element.scrollTop);
      const offset = await listScroll();
      expect(offset).toBeGreaterThan(100);
      await page.getByRole('button', { name: '新任务首页', exact: true }).click();
      await expect(goal).toBeVisible();
      await page.keyboard.press('Alt+ArrowLeft');
      await expect(entries.last()).toBeInViewport();
      await expect.poll(listScroll).toBe(offset);
      await entries.last().click();
      await expect(page.locator('.document-reader')).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(entries).toHaveCount(55);
      await expect(entries.last()).toBeFocused();
    });
    expect((await page.evaluate(() => window.horae.readDesktop({}))).total).toBe(0);
    await running.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]!.setSize(760, 840),
    );
    await page.keyboard.press('Control+b');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
    await page.getByRole('button', { name: '新任务首页', exact: true }).click();
    await goal.fill('窄窗口中继续保留这份草稿。');
    await expect(page.locator('.workspace > .topbar')).toBeVisible();
    await addContext.click();
    await page.getByRole('menuitem', { name: /目标与硬约束/ }).click();
    await page.getByRole('button', { name: '展开工作面板', exact: true }).click();
    await expect(goal).toBeVisible();
    const narrowPanel = await page.locator('.dock-panel-expanded').boundingBox();
    const narrowWorkspace = await page.locator('.chat-workspace').boundingBox();
    expect(Math.abs(narrowPanel!.width - narrowWorkspace!.width)).toBeLessThan(2);
    await capture(page, 'expanded-narrow-video2');
    await page.keyboard.press('Escape');
    await expect(page.getByRole('button', { name: '展开工作面板', exact: true })).toBeVisible();
    await page.keyboard.press('Escape');
    await page.keyboard.press('Control+,');
    await expect(page.getByRole('searchbox', { name: '搜索设置分类' })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
    await page
      .getByRole('navigation', { name: '设置分类' })
      .getByRole('button', { name: /^外观/ })
      .click();
    const options = page.getByRole('radiogroup', { name: '颜色模式' });
    const light = options.getByRole('radio', { name: '浅色', exact: true });
    await expect(light).toBeChecked();
    const styleChoices = page.getByRole('radiogroup', { name: '界面风格' });
    const daylight = styleChoices.getByRole('radio', { name: '清透' });
    await daylight.focus();
    await page.keyboard.press('ArrowLeft');
    await expect(styleChoices.getByRole('radio', { name: '棱镜 Prism' })).toBeChecked();
    await expect
      .poll(() => page.evaluate(() => window.horae.getSettings().then((s) => s.values.appearance)))
      .toMatchObject({ style: 'prism' });
    const palettes = page.getByRole('radiogroup', { name: '棱镜配色' });
    await expect(palettes.getByRole('radio')).toHaveCount(4);
    await expect(palettes.getByRole('radio', { name: '白昼冷晶' })).toBeChecked();
    await palettes.getByText('暖白画册', { exact: true }).click();
    await expect(page.locator('#task-sidebar')).toHaveCSS('background-color', 'rgb(235, 230, 220)');
    await expect(page.locator('.app-rail')).toHaveCSS('background-color', 'rgb(235, 230, 220)');
    await palettes.getByText('暖炭玄岩', { exact: true }).click();
    await expect(page.locator('html')).toHaveAttribute('data-prism-tone', 'warm');
    await expect(options.getByRole('radio', { name: '深色', exact: true })).toBeChecked();
    await expect
      .poll(() => page.evaluate(async () => (await window.horae.getSettings()).values.appearance))
      .toMatchObject({ prismLight: 'alabaster', prismDark: 'charcoal' });
    await options.getByText('跟随系统', { exact: true }).click();
    await page.emulateMedia({ colorScheme: 'dark' });
    await expect(palettes.getByRole('radio', { name: '暖炭玄岩' })).toBeChecked();
    await page.emulateMedia({ colorScheme: 'light' });
    await expect(palettes.getByRole('radio', { name: '暖白画册' })).toBeChecked();
    await options.getByText('浅色', { exact: true }).click();
    await styleChoices.getByRole('radio', { name: '棱镜 Prism' }).focus();
    await page.keyboard.press('ArrowRight');
    await expect(daylight).toBeChecked();
    await light.focus();
    await page.keyboard.press('ArrowRight');
    await expect(options.getByRole('radio', { name: '深色', exact: true })).toBeChecked();
    await page.keyboard.press('ArrowLeft');
    await expect(light).toBeChecked();
    await test.step('keep the settings footer icon fixed when changing the interface font', async () => {
      const font = page.getByRole('combobox', { name: '界面字体', exact: true });
      const gear = page.getByRole('button', { name: '退出设置', exact: true });
      const icon = gear.locator('svg');
      await expect(icon).toBeVisible();
      const bounds = await icon.boundingBox();
      for (const family of ['source-han', 'claude', 'theme']) {
        await font.selectOption(family);
        await expect(page.locator('html')).toHaveAttribute('data-interface-font', family);
        await expect(gear).toHaveText('');
        expect(await icon.boundingBox()).toEqual(bounds);
        expect(await gear.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
      }
    });
    const interfaceSize = page.getByRole('spinbutton', { name: '界面字号' });
    await expect(interfaceSize).toBeHidden();
    await page.locator('.st-appearance-advanced summary').click();
    const contentFont = page.getByRole('combobox', { name: '内容字体' });
    await expect(contentFont).toHaveValue('interface');
    await contentFont.selectOption('source-han');
    await expect(page.locator('html')).toHaveAttribute('data-content-font', 'source-han');
    await contentFont.selectOption('interface');
    await interfaceSize.fill('17');
    await interfaceSize.press('Enter');
    await running.evaluate(async ({ BrowserWindow }) => {
      await BrowserWindow.getAllWindows()[0]!.capturePage(undefined, { stayHidden: true });
    });
    await expect(page.getByRole('radiogroup', { name: '界面风格' }).getByRole('heading')).toHaveCSS(
      'font-size',
      '17px',
    );
    await interfaceSize.fill('14');
    await interfaceSize.press('Enter');
    await page
      .getByRole('radiogroup', { name: '界面缩放' })
      .getByRole('radio', { name: '125%', exact: true })
      .click();
    await page.keyboard.press('Escape');
    await expect(goal).toHaveValue('窄窗口中继续保留这份草稿。');
    await test.step('keep composer menus reachable at maximum scale and minimum window size', async () => {
      await running.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows()[0]!.setSize(760, 720),
      );
      const sidebarToggle = page.getByRole('button', { name: /^(展开|收起)任务侧栏$/ });
      for (const expanded of [false, true]) {
        const label = expanded ? '收起任务侧栏' : '展开任务侧栏';
        if ((await sidebarToggle.getAttribute('aria-label')) !== label) await sidebarToggle.click();
        await expect(sidebarToggle).toHaveAttribute('aria-label', label);
        for (const trigger of [addContext, approval, modelPicker]) {
          await trigger.focus();
          await page.keyboard.press('ArrowDown');
          const menu = page.getByRole('menu');
          await expect(menu).toBeVisible();
          for (const key of ['Home', 'End']) {
            await page.keyboard.press(key);
            await expect
              .poll(() =>
                menu.evaluate((node) => {
                  const active = document.activeElement;
                  if (!active || !node.contains(active)) return false;
                  const box = active.getBoundingClientRect();
                  const popup = node.getBoundingClientRect();
                  return (
                    popup.left >= 0 &&
                    popup.top >= 0 &&
                    popup.right <= innerWidth &&
                    popup.bottom <= innerHeight &&
                    active.contains(
                      document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2),
                    )
                  );
                }),
              )
              .toBe(true);
          }
          await page.keyboard.press('Escape');
          await expect(trigger).toBeFocused();
        }
      }
    });
    expect((await page.evaluate(() => window.horae.readDesktop({}))).total).toBe(0);
    const closed = running.waitForEvent('close');
    try {
      await page.evaluate(() =>
        (window as unknown as { horae: DesktopApi }).horae.shutdownAndExit(),
      );
    } catch (error) {
      // A successful native shutdown may close Chromium before evaluate receives
      // its IPC result. The close event and endpoint removal below remain required.
      if (
        !(error instanceof Error) ||
        !error.message.startsWith('page.evaluate: Target page, context or browser has been closed')
      )
        throw error;
    }
    await closed;
    application = undefined;
    await expect.poll(() => existsSync(join(dataDir, 'control-endpoint.json'))).toBe(false);
  } finally {
    if (application) {
      const closed = application.waitForEvent('close');
      await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.close());
      await closed;
    }
    if (existsSync(join(dataDir, 'control-endpoint.json'))) {
      const controller = await createDesktopController({
        dataDir,
        nodePath: process.execPath,
        daemonPath: resolve('dist/apps/daemon/src/main.js'),
        backend: 'native',
      });
      await controller.shutdown();
    }
    if (
      dirname(resolve(directory)) !== resolve(tmpdir()) ||
      !basename(directory).startsWith('horae-shell-navigation-')
    )
      throw new Error('UNSAFE_TEST_CLEANUP');
    // A lingering daemon handle on Windows must not replace the real failure.
    try {
      rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch (cleanupFailure) {
      process.stderr.write(`shell-navigation left ${directory}: ${String(cleanupFailure)}\n`);
    }
  }
});
