import { expect, test, type ElectronApplication } from '@playwright/test';
import { writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { captureDesktopPage } from './helpers/capture-desktop-page.js';
import { shutdownProjectDesktop } from './helpers/electron-process.js';
import {
  configureLocalModelProject,
  launchProjectDesktop,
  temporaryProjectSource,
} from './helpers/local-model-project.js';

const model = 'local-layout';
const reply = '我会先核对入口，保留原始文件。';

function replyFixture() {
  let calls = 0;
  const server = createServer(async (request, response) => {
    if (request.method !== 'POST' || request.url !== '/v1/chat/completions') {
      response.writeHead(404).end();
      return;
    }
    for await (const _chunk of request) {
      /* drain the local request */
    }
    calls++;
    const content = JSON.stringify({
      version: 1,
      kind: 'candidate',
      message: reply,
      frontier: { summary: '已确认任务', nextSteps: [], unresolved: [] },
    });
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    for (const event of [
      { choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
      { choices: [], usage: { prompt_tokens: 20, completion_tokens: 20, total_tokens: 40 } },
    ])
      response.write(
        'data: ' +
          JSON.stringify({
            id: 'layout-' + calls,
            model,
            object: 'chat.completion.chunk',
            created: 1,
            ...event,
          }) +
          '\n\n',
      );
    response.end('data: [DONE]\n\n');
  });
  return { server, calls: () => calls };
}

test('centered drafts return to a docked task, and follow-up references stay private across modes', async () => {
  test.setTimeout(130000);
  const project = temporaryProjectSource(),
    library = temporaryProjectSource();
  const { server, calls } = replyFixture();
  let app: ElectronApplication | undefined;
  try {
    writeFileSync(join(project.path, 'main.ts'), 'export const version = 1;\n');
    writeFileSync(
      join(library.path, 'supporting-notes.md'),
      '# Supporting notes\nOne unsubmitted note.',
    );
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const endpoint = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
    const desktop = (app = await launchProjectDesktop(
      test.info().outputPath('runtime'),
      test.info().outputPath('profile'),
    ));
    const page = await desktop.firstWindow();
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (entry) => {
      if (entry.text().includes('Blocked aria-hidden')) errors.push(entry.text());
    });
    const shot = (name: string) => captureDesktopPage(desktop, page, 'layouts', name);
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    await desktop.evaluate(({ BrowserWindow }) => {
      const w = BrowserWindow.getAllWindows()[0]!;
      w.webContents.setBackgroundThrottling(false);
      w.setContentSize(1360, 940);
    });
    const root = page.locator('#root-goal');
    await root.waitFor();
    const bottomGap = () =>
      page
        .locator('.chat-composer:visible')
        .evaluate((el) => innerHeight - el.getBoundingClientRect().bottom);
    await expect.poll(bottomGap).toBeLessThan(75);
    const original = '先整理目录，保留缩进。  \n';
    await root.fill(original);
    await root.press('Control+,');
    await page
      .getByRole('navigation', { name: '设置分类' })
      .getByRole('button', { name: '外观', exact: true })
      .click();
    const location = page.getByRole('radiogroup', { name: '新聊天输入框', exact: true });
    await expect(location.getByRole('radio', { name: '底部', exact: true })).toBeChecked();
    await location.getByRole('radio', { name: '居中', exact: true }).click();
    await expect(page.locator('html')).toHaveAttribute('data-welcome-layout', 'centered');
    await page.keyboard.press('Escape');
    await expect(root).toBeFocused();
    await expect(root).toHaveValue(original);
    await expect.poll(bottomGap).toBeGreaterThan(125);
    await page.reload();
    await expect(root).toHaveValue(original);
    await expect.poll(bottomGap).toBeGreaterThan(125);
    await root.fill('');
    await expect(button('接入模型 API')).toHaveAccessibleDescription(/草稿/);
    await shot('start-center');
    await root.fill('每次只改一个变量。\n'.repeat(28));
    await expect.poll(() => root.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
    expect(await bottomGap()).toBeGreaterThanOrEqual(0);
    await expect(button('发送并开始')).toBeInViewport();
    await root.fill('');
    await configureLocalModelProject(desktop, page, endpoint, model, project.path, '纸鸢工作室');
    await desktop.evaluate(({ dialog }, path) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
    }, library.path);
    await page.evaluate(() => window.horae.importKnowledgeCollection());
    const mode = page.locator('.welcome-mode');
    for (const [label, action, name] of [
      ['研究', '论文工具', 'research'],
      ['通用', '引用资料', 'general'],
      ['编程', '先做计划', 'coding'],
    ] as const) {
      await mode.getByRole('radio', { name: label, exact: true }).click();
      await expect(button(action)).toBeInViewport();
      await expect(page.locator('.welcome-center h1')).toContainText('纸鸢工作室');
      await page.locator('.welcome-center').evaluate((el) =>
        Promise.allSettled(
          el
            .getAnimations({ subtree: true })
            .filter((a) => Number.isFinite(a.effect?.getComputedTiming().endTime))
            .map((a) => a.finished),
        ).then(() => {}),
      );
      await shot(name + '-project');
    }
    await root.fill('请先熟悉项目目录。');
    await button('发送并开始').click();
    const input = page.locator('#followup-message');
    await expect(page.locator('.chat-main')).toContainText(reply, { timeout: 30000 });
    await expect(input).toBeVisible();
    await expect.poll(bottomGap).toBeLessThan(100);
    const taskId = await page.evaluate(
      async () => (await window.horae.getSnapshot()).tasks[0]!.task.id,
    );
    const read = () =>
      page.evaluate(async (id) => {
        const task = await window.horae.getUserTask({ taskId: id });
        return {
          state: task?.run?.state,
          mode: task?.view.task.mode,
          revision: task?.view.task.revision,
          messages: task?.messages.map((message) => message.id),
          budget: task?.view.budget,
        };
      }, taskId);
    await expect.poll(async () => (await read()).state).toBe('STOPPED');
    const before = await read();
    expect(before.mode).toBe('coding');
    const draft = '尚未发送的改动\n  只保留在当前对话。  \n';
    await input.fill(draft);
    await input.pressSequentially('/files');
    const commands = page.getByRole('listbox', { name: '输入框操作' });
    await expect(commands.getByRole('option', { selected: true })).toContainText('文件与工作副本');
    await input.press('Enter');
    await expect(button('关闭工作面板')).toBeVisible();
    await expect(input).toHaveValue(draft);
    await button('关闭工作面板').click();
    await input.focus();
    await input.press('Control+End');
    await input.pressSequentially('@supporting');
    const options = page.getByRole('listbox', { name: '引用资料' });
    await expect(options.getByRole('option', { selected: true })).toContainText(
      'supporting-notes.md',
    );
    await input.press('Enter');
    const remove = button('移除附件 supporting-notes.md');
    await expect(remove).toBeVisible();
    await expect(input).toHaveValue(draft);
    await shot('follow-up');
    await input.pressSequentially('/skills');
    await input.press('Enter');
    await expect(page.locator('.skills-current')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(input).toBeFocused();
    await expect(input).toHaveValue(draft);
    await input.press('Control+Shift+P');
    const search = page.getByRole('dialog', { name: '搜索与命令' });
    const query = search.getByRole('searchbox');
    await query.fill('Metis');
    await expect(search.locator('.is-selected[data-search-result]')).toContainText(
      '用研究模式新建聊天',
    );
    await query.press('Enter');
    await expect(root).toBeFocused();
    await expect(root).toHaveValue('');
    await expect(remove).toHaveCount(0);
    await expect(mode.getByRole('radio', { name: '研究' })).toBeChecked();
    await expect.poll(bottomGap).toBeGreaterThan(125);
    await page.locator('.conversation-name').filter({ hasText: '熟悉项目目录' }).first().click();
    await expect(input).toHaveValue(draft);
    await expect(remove).toBeVisible();
    await expect(page.locator('.workspace > .error-banner')).toHaveCount(0);
    expect(await read()).toEqual(before);
    expect(calls()).toBe(1);
    await button('当前对话模式 · 编程').click();
    const sheet = page.getByRole('region', { name: '任务模型交接' });
    const choices = sheet.getByRole('radiogroup', { name: '接续工作领域' });
    const coding = choices.getByRole('radio', { name: '编程' });
    const research = choices.getByRole('radio', { name: '研究' });
    await expect(coding).toBeChecked();
    await expect(coding).toBeFocused();
    await expect
      .poll(() =>
        page.locator('.task-header-controls').evaluate((el) => {
          const edge = document
            .querySelector('.dock-panel:not([inert])')!
            .getBoundingClientRect().left;
          const control = el.querySelector('.task-mode-link')!;
          const r = control.getBoundingClientRect();
          return (
            el.getBoundingClientRect().right <= edge &&
            control.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2))
          );
        }),
      )
      .toBe(true);
    await coding.press('ArrowRight');
    await expect(research).toBeFocused();
    await expect(research).toBeChecked();
    await expect(sheet.locator('.handoff-preview')).toContainText('Hephaestus → Metis');
    const agree = sheet.getByRole('checkbox');
    const save = sheet.getByRole('button', { name: '保存交接' });
    await expect(agree).toBeDisabled();
    const destination = sheet.getByRole('combobox', { name: '接续模型' });
    await destination.selectOption('fixture-model');
    await sheet.getByLabel('交接原因', { exact: true }).fill('继续查阅已整理的项目材料。');
    await agree.check();
    await expect(save).toBeEnabled();
    await coding.click();
    await expect(agree).not.toBeChecked();
    await research.click();
    await agree.check();
    await destination.selectOption('');
    await expect(agree).not.toBeChecked();
    await expect(save).toBeDisabled();
    await destination.selectOption('fixture-model');
    await expect(page.locator('.chat-workspace')).toHaveAttribute('data-work-mode', 'coding');
    await expect(input).toHaveValue(draft);
    expect(await read()).toEqual(before);
    await shot('mode-handoff');
    await agree.check();
    await save.click();
    await expect(button('当前对话模式 · 研究')).toBeVisible();
    await expect(page.locator('.chat-workspace')).toHaveAttribute('data-work-mode', 'research');
    await expect(input).toHaveValue(draft);
    await expect(remove).toBeVisible();
    const after = await read();
    expect(after.mode).toBe('research');
    expect(after.messages).toEqual(before.messages);
    expect(after.budget).toEqual(before.budget);
    await button('关闭工作面板').click();
    await input.focus();
    await input.press('Control+End');
    await input.pressSequentially('/mode');
    await expect(commands.getByRole('option', { selected: true })).toContainText(
      '在当前对话切换工作模式',
    );
    await input.press('Enter');
    await expect(research).toBeFocused();
    await expect(agree).not.toBeChecked();
    await button('关闭工作面板').click();
    await input.press('Control+Shift+P');
    await query.fill('LaTeX');
    await expect(search.locator('.is-selected[data-search-result]')).toContainText('LaTeX 工作台');
    await query.press('Enter');
    await expect(page.getByRole('tab', { name: /LaTeX/ })).toHaveAttribute('aria-selected', 'true');
    await button('关闭工作面板').click();
    await input.focus();
    await input.press('Control+End');
    await input.pressSequentially('/sources');
    await input.press('Enter');
    await expect(page.getByRole('tab', { name: /来源/ })).toHaveAttribute('aria-selected', 'true');
    await expect(input).toHaveValue(draft);
    await expect(remove).toBeVisible();
    await expect(page.locator('.workspace > .error-banner')).toHaveCount(0);
    expect(await read()).toEqual(after);
    expect(calls()).toBe(1);
    expect(errors).toEqual([]);
  } finally {
    try {
      if (app) await shutdownProjectDesktop(app);
    } finally {
      server.closeAllConnections();
      server.close();
      project.close();
      library.close();
    }
  }
});
