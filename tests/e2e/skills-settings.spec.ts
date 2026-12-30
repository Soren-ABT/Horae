import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import {
  configureLocalModelProject,
  launchProjectDesktop,
  temporaryProjectSource,
} from './helpers/local-model-project.js';
import { electronProcessExit } from './helpers/electron-process.js';
import { captureDesktopPage } from './helpers/capture-desktop-page.js';
import { integrationLanguage, largeEnglishIntegration } from './helpers/integration-appearance.js';

const model = 'skills-offline-model';
function loopbackReply() {
  let calls = 0;
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions')
      return void res.writeHead(404).end();
    for await (const _part of req) {
      /* consume the request in this process only */
    }
    calls++;
    const content = JSON.stringify({
      version: 1,
      kind: 'candidate',
      message: '已准备好查阅项目说明。',
      frontier: { summary: '准备完成', nextSteps: [], unresolved: [] },
    });
    const head = { id: randomUUID(), model, object: 'chat.completion.chunk', created: 1 };
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    for (const data of [
      { choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
      { choices: [], usage: { prompt_tokens: 20, completion_tokens: 20, total_tokens: 40 } },
    ])
      res.write('data: ' + JSON.stringify({ ...head, ...data }) + '\n\n');
    res.end('data: [DONE]\n\n');
  });
  return { server, calls: () => calls };
}

async function openSkills(page: Page) {
  await page.keyboard.press('Control+,');
  await page
    .getByRole('navigation', { name: '设置分类' })
    .getByRole('button', { name: '技能', exact: true })
    .click();
  await expect(page.locator('.st-skills')).toBeVisible();
}

async function previewRootSkill(
  app: ElectronApplication,
  page: Page,
  rootHash: string,
  priorHash: string,
) {
  // A nested pin and a root entry can have the same name, owner and version.
  // Only the root identity selected from the menu may be previewed here.
  await page.keyboard.press('Escape');
  const input = page.locator('#followup-message');
  const draft = '尚未发送的修订说明\n  保留空格和换行。  \n';
  await input.fill(draft);
  await input.pressSequentially('/skills proof');
  const list = page.getByRole('listbox', { name: '查找技能' });
  const choice = list.getByRole('option').filter({ hasText: '项目技能' });
  await expect(choice).toHaveCount(1);
  await expect(choice).toContainText('proof');
  await expect(choice).toHaveAttribute('aria-selected', 'true');
  await captureDesktopPage(app, page, 'skills-settings', 'composer-preview');
  await input.press('Enter');
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('button', { name: '取消', exact: true })).toBeFocused();
  await expect(dialog.getByRole('button', { name: '替换技能' })).toBeEnabled();
  await expect(dialog).toContainText('项目校对指南');
  await expect(dialog).not.toContainText('ONLY_THE_KERNEL_READS_THIS_BODY');
  const prior = dialog.locator('.skill-prior');
  await expect(prior).toContainText('src/skills/proof/SKILL.md');
  await expect(prior).toContainText(priorHash.slice(0, 12));
  const identity = dialog.locator('.skill-identity');
  await expect(identity).not.toContainText('src/skills/proof/SKILL.md');
  await expect(identity).toContainText('skills/proof/SKILL.md');
  await expect(identity).toContainText(rootHash);
  await checkLayout(page);
  await captureDesktopPage(app, page, 'skills-settings', 'same-name-preview');
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('.skills-current')).toContainText('已选技能不在当前路径');
  await page.keyboard.press('Escape');
  await expect(input).toBeFocused();
  await expect(input).toHaveValue(draft);
  // The one-shot request must be gone on an ordinary visit.
  await input.press('Control+End');
  await input.pressSequentially('/skills');
  await input.press('Enter');
  await expect(page.locator('.skills-current')).toContainText('已选技能不在当前路径');
  await expect(dialog).toHaveCount(0);
}

async function rejectOutdatedPreview(
  app: ElectronApplication,
  page: Page,
  taskId: string,
  contentHash: string,
) {
  const input = page.locator('#followup-message');
  const draft = '再次核对选择\n';
  await input.fill(draft);
  await input.pressSequentially('/skills proof');
  const choice = page
    .getByRole('listbox', { name: '查找技能' })
    .getByRole('option', { selected: true });
  await expect(choice).toContainText('proof');
  // Another valid client changes the pin after the menu read but before navigation.
  const changed = await page.evaluate((input) => window.horae.activateSkill(input), {
    taskId,
    path: null,
    name: 'ieee-citation',
    contentHash,
    expectedRevision: 4,
  });
  expect(changed.revision).toBe(5);
  await input.press('Enter');
  await expect(page.locator('.st-skills').getByRole('alert')).toContainText('请从当前目录重新选择');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.locator('.skill-pin')).toContainText('IEEE 引用与参考文献');
  await checkLayout(page);
  await captureDesktopPage(app, page, 'skills-settings', 'stale-command-dark');
  const read = await page.evaluate(
    (id) => window.horae.skillCatalog({ taskId: id, path: null }),
    taskId,
  );
  expect(read.activation).toEqual(changed);
  await page.keyboard.press('Escape');
  await expect(input).toHaveValue(draft);
}

async function checkLayout(page: Page, catalog: 'populated' | 'empty' = 'populated') {
  const query = page.locator('.skills-filter input[type="search"]');
  if (catalog === 'empty') {
    await expect(query).toHaveCount(0);
    await expect(page.locator('.skills-guide[open]')).toBeVisible();
  } else {
    expect(await query.evaluate((node) => node.clientWidth)).toBeGreaterThan(160);
  }
  const overflow = await page.evaluate(() =>
    Array.from(
      document.querySelectorAll<HTMLElement>(
        '.st-skills,.skills-empty,.skills-guide,.skills-guide pre,.skills-list,.skills-current,.skill-entry,.skill-detail,.skill-layer,.skill-identity',
      ),
    )
      .filter((item) => item.clientWidth && item.scrollWidth > item.clientWidth + 2)
      .map((item) => item.className),
  );
  expect(overflow).toEqual([]);
}

test('desktop skills keep the draft, expose scoped metadata and require explicit verified changes', async () => {
  test.setTimeout(160_000);
  const source = temporaryProjectSource();
  for (const [root, description] of [
    ['', '项目校对指南'],
    ['src', '模块校对指南'],
  ] as const) {
    const dir = join(source.path, root, 'skills', 'proof');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'SKILL.md'),
      [
        '---',
        'name: proof',
        'description: ' + description,
        'version: 2026.12',
        '---',
        'ONLY_THE_KERNEL_READS_THIS_BODY',
        '',
      ].join('\n'),
    );
  }
  writeFileSync(join(source.path, 'src', 'index.ts'), 'export const amount = 1;\n');
  const fixture = loopbackReply();
  await new Promise<void>((resolve) => fixture.server.listen(0, '127.0.0.1', resolve));
  const url = 'http://127.0.0.1:' + (fixture.server.address() as AddressInfo).port;
  let app: ElectronApplication | undefined;
  try {
    app = await launchProjectDesktop(
      test.info().outputPath('runtime'),
      test.info().outputPath('profile'),
    );
    const page = await app.firstWindow();
    const errors: string[] = [];
    page.on('pageerror', (failure) => errors.push(failure.message));
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    const dialog = page.getByRole('dialog');
    const row = (name: string) => page.locator('.skill-entry').filter({ hasText: name });
    const goal = page.locator('#root-goal');
    await goal.fill('先保留这条草稿');
    await openSkills(page);
    await expect(page.getByText('暂无个人技能')).toBeVisible();
    await expect(page.locator('.st-skills')).toContainText('发送第一条消息后');
    const guide = page.locator('.skills-guide');
    await guide.locator('summary').press('Enter');
    await expect(guide).toContainText('skills/proof/SKILL.md');
    await expect(guide).toContainText('skills propose ./SKILL.md');
    await expect(guide.locator('button,a,form')).toHaveCount(0);
    await checkLayout(page, 'empty');
    await captureDesktopPage(app, page, 'skills-settings', 'first-use');
    await guide.locator('summary').press('Space');
    await expect(button('激活技能')).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(goal).toHaveValue('先保留这条草稿');
    await goal.fill('');
    await configureLocalModelProject(app, page, url, model, source.path, '文档校对');
    // Importing a project does not bind an existing unscoped draft to it.
    await expect(page.getByRole('dialog', { name: '创建项目', exact: true })).toHaveCount(0);
    const picker = button('选择项目');
    await picker.click();
    await page
      .getByRole('dialog', { name: '选择项目' })
      .getByRole('option', { name: /文档校对/ })
      .click();
    await expect(picker).toContainText('文档校对');
    await goal.fill('请准备查阅项目说明。');
    await button('发送并开始').click();
    await expect(page.locator('.chat-main')).toContainText('已准备好查阅项目说明。', {
      timeout: 40000,
    });
    const taskId = await page.evaluate(
      async () => (await window.horae.getSnapshot()).tasks[0]!.task.id,
    );
    const read = () =>
      page.evaluate((id) => window.horae.skillCatalog({ taskId: id, path: null }), taskId);
    const before = await read();
    expect(before.activation).toBeNull();
    expect(JSON.stringify(before)).not.toContain('ONLY_THE_KERNEL_READS_THIS_BODY');
    expect(before.catalog.find((card) => card.name === 'proof')).toMatchObject({
      owner: 'PROJECT',
      description: '项目校对指南',
    });
    await openSkills(page);
    await expect(page.getByRole('radio', { name: '当前对话' })).toBeChecked();
    await expect(row('项目校对指南')).toBeVisible();
    await checkLayout(page);
    await captureDesktopPage(app, page, 'skills-settings', 'catalog');
    await page.getByRole('radio', { name: '当前对话' }).press('ArrowRight');
    await expect(page.getByText('暂无个人技能')).toBeVisible();
    await page.getByRole('radio', { name: '个人技能' }).press('ArrowLeft');
    await page.getByLabel('筛选技能来源').selectOption('PROJECT');
    await expect(page.locator('.skill-entry')).toHaveCount(1);
    await page.locator('.skills-scope summary').click();
    const path = page.getByRole('textbox', { name: '相对项目路径' });
    await path.fill('../outside');
    await expect(button('查看目录')).toBeDisabled();
    await path.fill('src/index.ts');
    await button('查看目录').click();
    const nested = row('模块校对指南');
    await nested.click();
    await expect(dialog).toContainText('src/skills/proof/SKILL.md');
    await expect(dialog).not.toContainText('ONLY_THE_KERNEL_READS_THIS_BODY');
    await expect(dialog).toContainText('内容哈希');
    await expect(button('取消')).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(nested).toBeFocused();
    expect((await read()).activation).toBeNull();
    await nested.click();
    await button('激活技能').click();
    await expect(page.locator('.skill-pin')).toContainText('proof');
    const original = (await read()).activation;
    expect(original).toMatchObject({
      revision: 1,
      requestedPath: 'src/index.ts',
      card: { scope: 'src' },
    });
    await button('清除路径').click();
    await expect(page.locator('.skills-current')).toContainText('已选技能不在当前路径');
    await previewRootSkill(
      app,
      page,
      before.catalog.find((card) => card.name === 'proof')!.contentHash,
      original!.card!.contentHash,
    );
    expect((await read()).activation).toEqual(original);
    expect(fixture.calls()).toBe(1);
    const query = page.getByRole('searchbox', { name: '搜索技能、说明或来源' });
    await query.fill('核对 证据');
    await query.dispatchEvent('keydown', { key: 'Escape', keyCode: 229 });
    await query.dispatchEvent('keydown', { key: 'Escape', isComposing: true });
    await query.dispatchEvent('keydown', { key: 'ArrowDown', isComposing: true });
    await expect(query).toBeFocused();
    await expect(query).toHaveValue('核对 证据');
    await expect(page.locator('.skill-entry')).toHaveCount(1);
    await query.press('ArrowDown');
    await expect(row('research-evidence-check')).toBeFocused();
    await page.keyboard.press('ArrowUp');
    await expect(query).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    await expect(button('取消')).toBeFocused();
    expect((await read()).activation?.revision).toBe(1);
    await expect(dialog).toContainText('将替换 proof');
    await expect(dialog).toContainText('根据原始证据核对研究结论');
    const digest = before.catalog.find(
      (card) => card.name === 'research-evidence-check',
    )!.contentHash;
    const contentHash = dialog.locator('code').filter({ hasText: digest });
    await expect(contentHash).toHaveText(digest);
    await expect(contentHash.locator('wbr')).toHaveCount(1);
    await checkLayout(page);
    await captureDesktopPage(app, page, 'skills-settings', 'replace');
    await button('替换技能').click();
    await expect(page.locator('.skill-pin')).toContainText('核对研究证据');
    expect((await read()).activation).toMatchObject({
      revision: 2,
      card: { name: 'research-evidence-check' },
    });

    // A second valid client changes the selection while the original confirmation is open.
    await query.fill('论文写作');
    await row('ieee-writing').click();
    await expect(button('替换技能')).toBeVisible();
    await page.evaluate(async (id) => {
      const { catalog, activation } = await window.horae.skillCatalog({ taskId: id, path: null });
      const other = catalog.find((item) => item.name === 'ieee-citation')!;
      await window.horae.activateSkill({
        taskId: id,
        path: null,
        name: other.name,
        contentHash: other.contentHash,
        expectedRevision: activation!.revision,
      });
    }, taskId);
    await button('替换技能').click();
    await expect(page.getByRole('alert')).toContainText('请核对最新目录');
    await expect(page.locator('.skill-pin')).toContainText('IEEE 引用与参考文献');
    expect((await read()).activation).toMatchObject({
      revision: 3,
      card: { name: 'ieee-citation' },
    });
    await app.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows()[0]!;
      win.webContents.setBackgroundThrottling(false);
      win.setContentSize(800, 730);
    });
    await expect.poll(() => page.evaluate(() => innerWidth)).toBe(800);
    await page.evaluate(() => {
      document.documentElement.dataset.colorScheme = 'dark';
    });
    await query.fill('IEEE');
    await checkLayout(page);
    await captureDesktopPage(app, page, 'skills-settings', 'selected-dark');
    await button('停用技能').click();
    await page.keyboard.press('Escape');
    await expect(button('停用技能')).toBeFocused();
    await button('停用技能').click();
    await button('确认停用技能').click();
    await expect(page.locator('.skills-current')).toContainText('已停用');
    expect((await read()).activation).toMatchObject({
      revision: 4,
      card: null,
      requestedPath: null,
    });
    expect(fixture.calls()).toBe(1);
    await page.keyboard.press('Escape');
    await rejectOutdatedPreview(
      app,
      page,
      taskId,
      before.catalog.find((card) => card.name === 'ieee-citation')!.contentHash,
    );
    expect(fixture.calls()).toBe(1);
    await page.keyboard.press('Control+n');
    await picker.click();
    await page.getByRole('option', { name: '不在项目中工作' }).click();
    await goal.fill('打开一条独立的对话。');
    await button('发送并开始').click();
    await expect.poll(() => fixture.calls(), { timeout: 20000 }).toBe(2);
    await expect(page.locator('.chat-main')).toContainText('已准备好查阅项目说明。', {
      timeout: 20000,
    });
    await openSkills(page);
    await expect(page.locator('.skills-current')).toContainText('仅显示全局技能');
    await expect(page.locator('.skills-scope')).toHaveCount(0);
    await expect(row('项目校对指南')).toHaveCount(0);
    await expect(row('ieee-writing')).toBeVisible();
    await expect(page.locator('.skill-pin')).toHaveCount(0);
    await largeEnglishIntegration(page);
    await expect(page.locator('.skills-current')).toContainText('Only global skills');
    await page
      .getByRole('searchbox', { name: 'Search skills, descriptions, or sources' })
      .fill('write an IEEE paper');
    await expect(row('ieee-writing')).toContainText('Write an IEEE paper');
    await checkLayout(page);
    await row('ieee-writing').click();
    await expect(dialog.getByRole('button', { name: 'Activate skill' })).toBeEnabled();
    await expect(dialog).toContainText('methods of an IEEE paper.');
    await checkLayout(page);
    const body = dialog.locator('.hp-dialog-body');
    expect(
      await body.evaluate((node) => node.scrollHeight - node.clientHeight),
    ).toBeLessThanOrEqual(2);
    await captureDesktopPage(app, page, 'skills-settings', 'english-large-dark');
    const cancel = dialog.getByRole('button', { name: 'Cancel', exact: true });
    await expect(cancel).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(dialog.getByRole('button', { name: 'Activate skill' })).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await integrationLanguage(page, 'zh-CN');
    await expect(dialog.getByRole('button', { name: '取消', exact: true })).toBeFocused();
    await expect(dialog).toContainText('IEEE 论文写作');
    await expect(row('ieee-writing')).toHaveCount(1);
    await expect(page.locator('.skills-filter input')).toHaveValue('write an IEEE paper');
    await checkLayout(page);
    await captureDesktopPage(app, page, 'skills-settings', 'chinese-large-dark');
    await integrationLanguage(page, 'en-US');
    await expect(cancel).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(row('ieee-writing')).toBeFocused();
    await expect(page.locator('.skill-pin')).toHaveCount(0);
    expect(fixture.calls()).toBe(2);
    expect(errors).toEqual([]);
  } finally {
    if (app) {
      const closing = electronProcessExit(app);
      await (await app.firstWindow()).evaluate(() => window.horae.shutdownAndExit());
      await closing;
    }
    fixture.server.closeAllConnections();
    fixture.server.close();
    source.close();
  }
});
