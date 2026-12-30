import { expect, test, type ElectronApplication, type Locator, type Page } from '@playwright/test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { launchProjectDesktop, temporaryProjectSource } from './helpers/local-model-project.js';
import { shutdownProjectDesktop } from './helpers/electron-process.js';
import { captureDesktopPage } from './helpers/capture-desktop-page.js';

async function resize(desktop: ElectronApplication, page: Page, width: number, height: number) {
  await desktop.evaluate(
    ({ BrowserWindow }, size) => {
      const win = BrowserWindow.getAllWindows()[0]!;
      win.webContents.setBackgroundThrottling(false);
      win.setContentSize(size.width, size.height);
    },
    { width, height },
  );
  await page.waitForFunction((w) => innerWidth === w, width);
}

async function appearance(
  page: Page,
  motion: 'reduced' | 'system' | 'full',
  large = false,
  dark = false,
) {
  await page.evaluate(
    ({ motion, large, dark }) => {
      const appearance = JSON.stringify({
        style: 'daylight',
        colorMode: dark ? 'dark' : 'light',
        motion,
        uiScale: large ? 1.25 : 1,
        interfaceSize: large ? 18 : 14,
      });
      for (const [key, newValue] of [
        ['horae.appearance.v1', appearance],
        ['horae.interface-language.v1', large ? 'en-US' : 'zh-CN'],
      ] as const) {
        localStorage.setItem(key, newValue);
        window.dispatchEvent(
          new StorageEvent('storage', { key, newValue, storageArea: localStorage }),
        );
      }
    },
    { motion, large, dark },
  );
  await expect(page.locator('html')).toHaveAttribute('data-motion', motion);
}

async function settled(selector: Locator) {
  await expect
    .poll(() =>
      selector.evaluate((root) => {
        const front = root.querySelector('.segment-indicator')!.getBoundingClientRect();
        const active = root.querySelector('[aria-checked="true"]')!.getBoundingClientRect();
        return Math.max(
          Math.abs(front.x - active.x),
          Math.abs(front.right - active.right),
          Math.abs(front.y - active.y),
          Math.abs(front.bottom - active.bottom),
        );
      }),
    )
    .toBeLessThan(1);
}

async function desktopTest(
  run: (
    desktop: ElectronApplication,
    page: Page,
    shot: (name: string) => Promise<void>,
  ) => Promise<void>,
) {
  test.setTimeout(120000);
  const desktop = await launchProjectDesktop(
    test.info().outputPath('runtime'),
    test.info().outputPath('profile'),
  );
  try {
    const page = await desktop.firstWindow();
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('console', (entry) => {
      if (entry.text().includes('Blocked aria-hidden')) errors.push(entry.text());
    });
    await resize(desktop, page, 1280, 840);
    await page.locator('#root-goal').waitFor();
    await run(desktop, page, (name) => captureDesktopPage(desktop, page, 'interaction', name));
    await expect(page.locator('.workspace > .error-banner')).toHaveCount(0);
    expect(errors).toEqual([]);
  } finally {
    await shutdownProjectDesktop(desktop);
  }
}

test('switch modes in place, interrupt the slide, and respect keyboard and reduced motion', async () => {
  await desktopTest(async (app, page, shot) => {
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await appearance(page, 'system');
    const group = page.locator('.welcome-mode');
    const radio = group.getByRole('radio');
    const draft = page.locator('#root-goal');
    await draft.fill('改成三段。\n保留所有单位，行尾也保留。  ');
    await expect(radio).toHaveCount(3);
    await expect(group.locator('button[tabindex="0"]')).toHaveCount(1);
    await settled(group);
    const animation = await group.evaluate(async (root) => {
      const bar = root.querySelector<HTMLElement>('.segment-indicator')!;
      const buttons = root.querySelectorAll('button');
      const start = bar.getBoundingClientRect().x;
      const end = buttons[2]!.getBoundingClientRect().x;
      buttons[2]!.click();
      await Promise.resolve();
      getComputedStyle(bar).transform;
      const movement = bar
        .getAnimations()
        .find((a) => a instanceof CSSTransition && a.transitionProperty === 'transform');
      if (!movement) throw Error('No moving selection');
      const duration = movement.effect!.getComputedTiming().endTime;
      movement.pause();
      movement.currentTime = duration * 0.18;
      const middle = bar.getBoundingClientRect().x;
      buttons[0]!.click();
      await Promise.resolve();
      const resumed = bar.getBoundingClientRect().x;
      for (const i of [1, 0, 2, 1]) {
        buttons[i]!.click();
        await Promise.resolve();
      }
      return {
        start,
        end,
        middle,
        resumed,
        duration,
        sameNode: bar === root.querySelector('.segment-indicator'),
      };
    });
    expect(animation.sameNode).toBe(true);
    expect(animation.duration).toBeGreaterThan(0);
    expect(animation.duration).toBeLessThanOrEqual(320);
    expect(animation.middle).toBeGreaterThan(animation.start + 1);
    expect(animation.middle).toBeLessThan(animation.end - 1);
    expect(Math.abs(animation.resumed - animation.middle)).toBeLessThan(2);
    await settled(group);
    await expect(radio.nth(1)).toHaveAttribute('aria-checked', 'true');
    await expect(page.locator('.sidebar .mode-menu-trigger')).toHaveText('Metis');
    await shot('research');
    await radio.nth(1).press('ArrowRight');
    await expect(radio.nth(2)).toBeFocused();
    await radio.nth(2).press('ArrowRight');
    await expect(radio.first()).toBeFocused();
    await radio.first().press('End');
    await expect(radio.last()).toBeFocused();
    await expect(draft).toHaveValue('改成三段。\n保留所有单位，行尾也保留。  ');
    await page.reload();
    await expect(radio.last()).toHaveAttribute('aria-checked', 'true');
    await expect(draft).toHaveValue('改成三段。\n保留所有单位，行尾也保留。  ');
    await resize(app, page, 800, 720);
    await appearance(page, 'reduced', true);
    await expect(radio.nth(1)).toHaveText('Research');
    await radio.nth(1).click();
    await settled(group);
    expect(
      await group.evaluate((root) =>
        Array.from(root.querySelectorAll('button')).every((button) => {
          const line = Number.parseFloat(getComputedStyle(button).lineHeight);
          return button.scrollWidth <= button.clientWidth + 1 && button.clientHeight < 2 * line;
        }),
      ),
    ).toBe(true);
    const duration = () =>
      group
        .locator('.segment-indicator')
        .evaluate((bar) => parseFloat(getComputedStyle(bar).transitionDuration));
    expect(await duration()).toBeLessThanOrEqual(0.001);
    await shot('zoom-en');
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await appearance(page, 'system', true, true);
    await radio.last().click();
    await settled(group);
    expect(await duration()).toBeLessThanOrEqual(0.001);
    await shot('zoom-en-dark');
    await appearance(page, 'full', true, true);
    expect(await duration()).toBeGreaterThan(0.1);
    await appearance(page, 'reduced', true, true);
    expect(
      await group
        .locator('.segment-indicator')
        .evaluate((el) => getComputedStyle(el).transitionDelay),
    ).toEqual('0s');
  });
});

test('slash completion respects the caret, IME, paste and the existing draft without sending', async () => {
  await desktopTest(async (desktop, page, shot) => {
    const input = page.locator('#root-goal');
    const list = page.getByRole('listbox', { name: '输入框操作' });
    const draft = '优先保持 API 兼容。\n';
    const command = async (text: string) => {
      await input.fill(draft);
      await input.pressSequentially('/' + text);
      await expect(list).toBeVisible();
    };
    await command('');
    await expect(input).toBeFocused();
    await expect(list.getByRole('option', { selected: true })).toHaveCount(1);
    await shot('commands');
    await input.press('ArrowUp');
    await expect(list.getByRole('option', { selected: true })).toContainText('/keys');
    await input.press('ArrowDown');
    await expect(list.getByRole('option', { selected: true })).toContainText('/attach');
    await input.press('Escape');
    await expect(list).toHaveCount(0);
    await expect(input).toHaveValue(draft + '/');
    await input.pressSequentially('etc/config.yml');
    await expect(list).toHaveCount(0);
    await input.fill('~~~bash\n');
    await input.pressSequentially('/plan');
    await expect(list).toHaveCount(0);
    await input.fill(draft);
    await input.pressSequentially('／ＰＬＡＮ');
    await expect(list.getByRole('option', { selected: true })).toContainText('/plan');
    await input.press('Escape');
    await expect(input).toHaveValue(draft + '／ＰＬＡＮ');
    await command('missing');
    await expect(list.getByRole('option')).toBeDisabled();
    await input.press('Enter');
    await expect(input).toHaveValue(draft + '/missing');
    await input.press('Escape');
    await expect(list).toHaveCount(0);
    await input.fill('原文');
    await input.evaluate((el: HTMLTextAreaElement) => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(
        el,
        '/plan',
      );
      el.dispatchEvent(
        new InputEvent('input', { bubbles: true, inputType: 'insertFromPaste', data: '/plan' }),
      );
    });
    await expect(input).toHaveValue('/plan');
    await expect(list).toHaveCount(0);
    await command('pla');
    await input.press('ArrowLeft');
    await expect(list).toHaveCount(0);
    await command('plan');
    const ime = await input.evaluate((el) =>
      el.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          bubbles: true,
          cancelable: true,
          isComposing: true,
        }),
      ),
    );
    expect(ime).toBe(true);
    await expect(input).toHaveValue(draft + '/plan');
    await expect(list).toBeVisible();
    await input.press('Enter');
    await expect(list).toHaveCount(0);
    await expect(input).toHaveValue(draft + '请先制定分步计划，等我确认后再执行。');
    await input.press('Shift+Enter');
    await input.pressSequentially('/plan');
    await input.press('Enter');
    await expect(input).toHaveValue(draft + '请先制定分步计划，等我确认后再执行。\n');
    await command('constraints');
    await list.getByRole('option').first().click();
    const constraint = page.getByLabel('硬约束（每行一条）', { exact: true });
    await expect(constraint).toBeVisible();
    await constraint.fill('检查迁移路径。');
    await expect(input).toHaveValue(draft);
    await page.keyboard.press('Escape');
    await expect(constraint).toHaveCount(0);
    for (const [text, panel] of [
      ['team', 'model'],
      ['permissions', 'approval'],
      ['model', 'model'],
    ] as const) {
      await command(text);
      await input.press('Enter');
      const menu = page.locator('.composer-popover-' + panel);
      await expect(menu).toBeVisible();
      await expect(input).toHaveValue(draft);
      await expect(list).toHaveCount(0);
      await page.keyboard.press('Escape');
      await expect(menu).toHaveCount(0);
    }
    await command('reason');
    await input.press('Enter');
    await expect(page.locator('.reasoning-draft-chip')).toBeVisible();
    await expect(input).toHaveValue(draft);
    await page.getByRole('button', { name: '改为普通消息', exact: true }).click();
    for (const text of ['mcp', 'skills']) {
      await command(text);
      await input.press('Enter');
      await expect(page.getByRole('complementary', { name: '设置导航' })).toBeVisible();
      await expect(page.locator('.settings-nav-group [aria-current="page"]')).toHaveText(
        text === 'skills' ? /技能/ : /MCP/,
      );
      await page.keyboard.press('Escape');
      await expect(input).toHaveValue(draft);
    }
    await resize(desktop, page, 800, 720);
    await appearance(page, 'reduced', false, true);
    await command('');
    await shot('commands-dark');
    const inside = await list.evaluate((el) => {
      const r = el.getBoundingClientRect();
      return (
        r.left >= 0 &&
        r.top >= 0 &&
        r.right <= innerWidth &&
        r.bottom <= innerHeight &&
        el.scrollWidth <= el.clientWidth + 1
      );
    });
    expect(inside).toBe(true);
    await input.press('Escape');
    expect((await page.evaluate(() => window.horae.readDesktop({}))).total).toBe(0);
    expect(
      await page.evaluate(() => localStorage.getItem('horae.pending-first-send.v1')),
    ).toBeNull();
  });
});

test('mentions select a local registered document or an enabled on-demand section only on confirmation', async () => {
  const folder = temporaryProjectSource();
  try {
    writeFileSync(join(folder.path, 'audit-table.md'), '# Numbers\nKeep the units.');
    writeFileSync(join(folder.path, 'summary.md'), '# Summary\nOne line.');
    await desktopTest(async (desktop, page, shot) => {
      await desktop.evaluate(({ dialog }, path) => {
        dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
      }, folder.path);
      const count = await page.evaluate(async () => {
        await window.horae.importKnowledgeCollection();
        const current = await window.horae.agentMd({ action: 'get' });
        const next = await window.horae.agentMd({
          action: 'save',
          origin: 'personal',
          name: 'team-notes.md',
          expectedRevision: current.revision,
          content: [
            '<!-- horae-agentmd:1 -->',
            '# 协作手册',
            '## 核对数据和单位',
            '<!-- horae {"id":"audit","load":"reference"} -->',
            'REFERENCE_SECTION_TEST',
            '## 仅在研究模式可用',
            '<!-- horae {"id":"paper-only","load":"reference","modes":["research"]} -->',
            'RESEARCH_SECTION_TEST',
            '## 始终生效',
            '<!-- horae {"id":"required","load":"always"} -->',
            'REQUIRED_TEST',
          ].join('\n'),
        });
        if (!next.enabled)
          await window.horae.agentMd({
            action: 'enable',
            enabled: true,
            expectedRevision: next.revision,
          });
        return (await window.horae.queryKnowledgeLibrary({ query: '', limit: 5 })).total;
      });
      expect(count).toBe(2);
      const input = page.locator('#root-goal');
      const draft = '对照表中的数据需要检查。  \n';
      const menu = page.getByRole('listbox', { name: '引用资料' });
      const rules = page.getByRole('listbox', { name: '引用 Agent 指令' });
      await input.fill('contact');
      await input.pressSequentially('@example.net');
      await expect(menu).toHaveCount(0);
      await input.fill(draft);
      await input.pressSequentially('@audit');
      await expect(menu.getByRole('option', { selected: true })).toContainText('audit-table.md');
      const remove = page.getByRole('button', { name: '移除附件 audit-table.md' });
      await expect(remove).toHaveCount(0);
      await input.press('Escape');
      await expect(input).toHaveValue(draft + '@audit');
      await input.pressSequentially('-table');
      await expect(menu.getByRole('option', { selected: true })).toContainText('audit-table.md');
      await input.press('Enter');
      await expect(input).toHaveValue(draft);
      await expect(remove).toBeVisible();
      await input.pressSequentially('@');
      await expect(menu.getByRole('option', { name: /audit-table/ })).toBeDisabled();
      await shot('reference-library');
      await menu.getByRole('option', { name: /引用 Agent 指令/ }).click();
      await expect(input).toHaveValue(draft + '@#');
      await expect(input).toBeFocused();
      await expect(rules).toContainText('核对数据和单位');
      await expect(rules).not.toContainText('仅在研究模式可用');
      await expect(rules).not.toContainText('始终生效');
      await expect(rules).not.toContainText('REFERENCE_SECTION_TEST');
      await input.pressSequentially('audit');
      await expect(rules.getByRole('option', { selected: true })).toContainText('核对数据和单位');
      await shot('reference-rule');
      await input.press('Enter');
      const expected = draft + '@agentmd(personal#audit)';
      await expect(input).toHaveValue(expected);
      const simulated = await page.evaluate(
        async (question) =>
          (
            await window.horae.agentMd({
              action: 'simulate',
              mode: 'coding',
              role: 'main',
              question,
              tools: [],
              paths: [],
            })
          ).simulation?.loaded.map((item) => item.content),
        expected,
      );
      expect(simulated?.join('\n')).toContain('REFERENCE_SECTION_TEST');
      expect(simulated?.join('\n')).not.toContain('RESEARCH_SECTION_TEST');
      await input.pressSequentially(' @nothere');
      await expect(menu).toContainText('未找到匹配的资料');
      await input.press('Control+Enter');
      await expect(input).toHaveValue(expected + ' @nothere');
      await input.press('Escape');
      await remove.click();
      await expect(remove).toHaveCount(0);
      await input.fill(draft);
      await input.pressSequentially('@missing');
      await input.press('Escape');
      await expect(menu).toHaveCount(0);
      await input.pressSequentially('.md');
      await input.press('ArrowLeft');
      await expect(menu).toHaveCount(0);
      await expect(input).toHaveValue(draft + '@missing.md');
      expect((await page.evaluate(() => window.horae.readDesktop({}))).total).toBe(0);
    });
  } finally {
    folder.close();
  }
});

test('palette switches a new draft by mode alias and key search reflects the actual send preference', async () => {
  await desktopTest(async (desktop, page, shot) => {
    const draft = page.locator('#root-goal');
    const panel = page.getByRole('dialog', { name: '搜索与命令', exact: true });
    const text = '保留每一行，包括空格。  \n';
    await draft.fill(text);
    await draft.press('Control+Shift+P');
    const input = panel.getByRole('searchbox');
    await expect(panel.locator('button.is-selected[data-search-result]')).toHaveCount(1);
    await input.fill('Met');
    await input.press('ArrowDown');
    await expect(panel.locator('button.is-selected[data-search-result]')).toBeFocused();
    await page.keyboard.type('is');
    await expect(input).toBeFocused();
    await expect(input).toHaveValue('Metis');
    await input.press('ArrowDown');
    await page.keyboard.press('Backspace');
    await expect(input).toHaveValue('Meti');
    await input.fill('Ｍｅｔｉｓ');
    await expect(panel).toContainText('切换到研究模式');
    await expect(input).toHaveAttribute('aria-description', /切换到研究模式/);
    await expect(panel.locator('button.is-selected[data-search-result]')).toContainText('Metis');
    await expect(panel.locator('button.is-selected[data-search-result]')).toContainText('论文检索');
    await shot('palette-mode');
    await input.press('Enter');
    await expect(panel).toHaveCount(0);
    await expect(page.locator('.welcome-workspace')).toHaveAttribute('data-work-mode', 'research');
    await expect(draft).toHaveValue(text);
    await expect(draft).toBeFocused();
    await draft.press('Control+,');
    const nav = page.getByRole('navigation', { name: '设置分类' });
    await nav.getByRole('button', { name: '常规', exact: true }).click();
    const send = page.getByRole('radiogroup', { name: '发送快捷键' });
    await send.getByRole('radio', { name: 'Ctrl+Enter', exact: true }).click();
    await expect(send.getByRole('radio', { name: 'Ctrl+Enter', exact: true })).toBeChecked();
    await page.keyboard.press('Escape');
    await draft.press('Control+/');
    const keys = page.getByRole('searchbox', { name: '查找快捷键' });
    await expect(keys).toBeFocused();
    const rows = page.locator('.shortcut-settings .st-row');
    await keys.fill('ctrl + enter');
    await expect(rows).toHaveCount(1);
    await expect(rows).toContainText('发送消息');
    await keys.fill('ctrl + shift');
    await expect(rows.filter({ hasText: '查找操作' })).toBeVisible();
    await shot('shortcuts');
    await keys.press('Escape');
    await expect(keys).toHaveValue('');
    await expect(keys).toBeFocused();
    await keys.fill('@#');
    await expect(rows).toHaveCount(1);
    await expect(rows).toContainText('引用 Agent 指令');
    await keys.press('Escape');
    await resize(desktop, page, 800, 730);
    await appearance(page, 'reduced', true, true);
    await page.getByRole('searchbox', { name: 'Find a shortcut' }).focus();
    await shot('shortcuts-en-zoom');
    expect(
      await page.locator('.shortcut-settings').evaluate((el) => el.scrollWidth - el.clientWidth),
    ).toBeLessThan(2);
    await page.keyboard.press('Escape');
    await expect(draft).toBeFocused();
    await expect(draft).toHaveValue(text);
  });
});

test('uncommitted Chinese text stays in the IME and only the confirmed query opens a directory', async () => {
  await desktopTest(async (_desktop, page) => {
    const input = page.locator('#root-goal');
    const list = page.locator('.composer-command-list');
    const ime = await page.context().newCDPSession(page);
    const compose = async (text: string) =>
      ime.send('Input.imeSetComposition', {
        text,
        selectionStart: text.length,
        selectionEnd: text.length,
      });
    try {
      await input.fill('保留这一行。\n');
      await compose('／技能　');
      await expect(input).toHaveValue('保留这一行。\n／技能　');
      await expect.soft(list).toHaveCount(0, { timeout: 500 });
      await ime.send('Input.insertText', { text: '／技能　' });
      await expect(list).toBeVisible();
      await expect(list.locator('button').last()).toContainText('查看全部技能');
      await input.press('Escape');
      await input.fill('继续补充 @');
      await compose('shi');
      await expect.soft(list).toHaveCount(0, { timeout: 500 });
      await ime.send('Input.insertText', { text: '实验' });
      await expect(list).toHaveAttribute('aria-label', '引用资料');
      await expect(input).toHaveValue('继续补充 @实验');
      await input.press('Escape');
      await expect(input).toBeFocused();
      await expect(list).toHaveCount(0);
      await input.fill('');
      await compose('/plan');
      await compose('');
      await expect(input).toHaveValue('');
      await expect(list).toHaveCount(0);
      expect((await page.evaluate(() => window.horae.readDesktop({}))).total).toBe(0);
    } finally {
      await ime.detach();
    }
  });
});

test('the active command remains fully visible across narrow layouts, large text and zoom changes', async () => {
  await desktopTest(async (desktop, page, shot) => {
    await resize(desktop, page, 760, 720);
    await appearance(page, 'reduced', true, true);
    const input = page.locator('#root-goal');
    const list = page.locator('.composer-command-list');
    const menu = page.locator('.composer-command-menu');
    const active = list.locator('[aria-selected="true"]');
    const draft = '保留长文本，keep the full text.\n'.repeat(26);
    await input.fill(draft);
    await input.pressSequentially('/');
    await input.press('ArrowUp');
    await expect(active).toContainText('/keys');
    const geometry = async () =>
      list.evaluate((el) => {
        const item = el.querySelector<HTMLElement>('[aria-selected="true"]')!;
        const r = item.getBoundingClientRect();
        const bounds = el.getBoundingClientRect();
        const header = el.closest('.chat-main')!.getBoundingClientRect().top;
        const box = el.parentElement!.getBoundingClientRect();
        return {
          vertical: Math.round(
            Math.max(
              bounds.top - r.top,
              r.bottom - bounds.bottom,
              header - box.top,
              box.bottom - innerHeight,
              0,
            ),
          ),
          horizontal: Math.round(
            Math.max(
              el.scrollWidth - el.clientWidth,
              item.scrollWidth - item.clientWidth,
              bounds.right - innerWidth,
              -bounds.left,
              0,
            ),
          ),
          visible: item.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)),
        };
      });
    const inside = async (label: string) => {
      await expect(menu).toBeInViewport({ ratio: 0.99 });
      await expect(input).toHaveAttribute(
        'aria-activedescendant',
        (await active.getAttribute('id'))!,
      );
      await expect.soft
        .poll(geometry, { message: label, timeout: 800 })
        .toEqual({ vertical: 0, horizontal: 0, visible: true });
    };
    await shot('commands-zoom-125');
    await inside('last command');
    await desktop.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0]!.webContents.setZoomFactor(1.5);
    });
    await page.waitForFunction(() => innerWidth < 520);
    await shot('commands-zoom');
    await inside('last command after zoom');
    for (let i = 0; i < 16; i++) {
      await input.press('ArrowDown');
      await inside('step ' + i);
    }
    await page.emulateMedia({ forcedColors: 'active' });
    await input.press('ArrowUp');
    await inside('forced colors');
    await expect(active).toHaveCSS('outline-style', 'solid');
    await shot('commands-forced');
    await input.press('Escape');
    await expect(input).toHaveValue(draft + '/');
    await expect(input).toBeFocused();
    await expect(list).toHaveCount(0);
  });
});
