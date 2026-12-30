import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { createHash } from 'node:crypto';
import { openStore } from '../../packages/storage/src/index.js';
import { legacyReviewDirectory } from '../fixtures/legacy-review-history.js';
import { captureDesktopPage } from './helpers/capture-desktop-page.js';
import { shutdownProjectDesktop } from './helpers/electron-process.js';
import { launchProjectDesktop } from './helpers/local-model-project.js';
import { openTaskPanel } from './helpers/model-lifecycle.js';

// The retired test is preserved as text in tests/fixtures/legacy-review-history/.
// Only restore frozen synthetic fixtures. No provider, API credential, writer or task submission.
type ArchivedTask = { app: ElectronApplication; page: Page; taskId: string };
const draftText = '这条草稿仅用于确认查阅历史后仍保留。';
const panel = (page: Page) => page.getByRole('region', { name: '完整审阅阶段历史', exact: true });
const stages = (page: Page) => panel(page).locator('.past-review-stages button');

function historyDigest(directory: string) {
  const store = openStore(directory);
  try {
    const rows = store.db
      .prepare(
        "SELECT kind, id, json FROM records WHERE kind IN ('user-collaboration', 'user-collaboration-stage', 'user-turn') ORDER BY kind, id",
      )
      .all();
    expect(rows.length).toBeGreaterThan(0);
    return createHash('sha256').update(JSON.stringify(rows)).digest('hex');
  } finally {
    store.close();
  }
}

function state(page: Page, taskId: string) {
  return page.evaluate(async (id) => {
    const task = await window.horae.getUserTask({ taskId: id });
    if (!task) throw Error('Fixture conversation missing');
    return {
      id: task.view.task.id,
      revision: task.view.task.revision,
      status: task.view.task.status,
      budget: task.view.budget,
      turns: task.totalTurns,
      messages: task.totalMessages,
      reviews: task.totalReviews,
      operations: task.view.operations.length,
      plan: task.collaboration?.id ?? null,
      stages: task.turns.filter((turn) => turn.collaboration && turn.responseArtifactHash).length,
    };
  }, taskId);
}

async function expectCurrentMenu(page: Page) {
  const trigger = page.getByRole('button', { name: '模型与协作模式', exact: true });
  const menu = page.getByRole('menu', { name: '模型与协作模式', exact: true });
  await trigger.click();
  await expect(menu).toBeVisible();
  await expect(menu).not.toContainText(/额外审阅|审阅配置|审阅修订轮数/);
  await expect(page.getByRole('menuitemcheckbox', { name: /额外审阅/ })).toHaveCount(0);
  await expect(page.getByRole('region', { name: '额外审阅', exact: true })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden();
}

async function archivedTask(
  sample: 'seventeen' | 'generations',
  inspect: (task: ArchivedTask) => Promise<void>,
) {
  const history = legacyReviewDirectory(sample);
  const { directory, taskId } = history;
  try {
    const before = historyDigest(directory);
    const app = await launchProjectDesktop(directory, test.info().outputPath('profile'));
    try {
      const page = await app.firstWindow();
      let errors = 0;
      page.on('pageerror', () => {
        errors++;
      });
      await app.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows()[0]!.webContents.setBackgroundThrottling(false),
      );
      await expect
        .poll(() => page.evaluate(async () => (await window.horae.getSnapshot()).backend))
        .toBe('native-pipe');
      expect(
        await page.evaluate(() =>
          Object.keys(window.horae).filter((key) => /collaboration/i.test(key)),
        ),
      ).toEqual(['getUserCollaborationStages']);
      await page
        .locator('.conversation-name')
        .filter({ hasText: 'Establish a finite graph claim' })
        .click();
      const draft = page.getByLabel('后续补充消息', { exact: true });
      await draft.fill(draftText);
      await expectCurrentMenu(page);
      const opening = await state(page, taskId);
      await expect(page.locator('.error-banner')).toHaveCount(0);
      expect(opening.stages).toBe(sample === 'seventeen' ? 17 : 4);
      // Startup retires even the last attached review plan in the generations fixture.
      expect(opening.plan).toBeNull();
      await openTaskPanel(page, '运行记录');
      const summary = page.locator('.past-review > summary');
      await expect(summary).toContainText('历史审阅记录');
      await expect(summary).toContainText('只读');
      await expect(page.locator('.past-review-pages')).toHaveCount(0);
      await summary.press('Enter');
      await expect(panel(page)).toBeVisible();
      await inspect({ app, page, taskId });
      await summary.press('Space');
      await expect(page.locator('.past-review-pages')).toHaveCount(0);
      await page.getByRole('button', { name: '关闭工作面板', exact: true }).click();
      await expect(draft).toHaveValue(draftText);
      expect(await state(page, taskId)).toEqual(opening);
      await expect(page.locator('.error-banner')).toHaveCount(0);
      await page.keyboard.press('Control+n');
      await expect(page.locator('#root-goal')).toBeVisible();
      await expect(page.locator('.past-review')).toBeHidden();
      await expectCurrentMenu(page);
      await expect(page.getByRole('button', { name: '保存审阅配置', exact: true })).toHaveCount(0);
      expect(errors).toBe(0);
    } finally {
      await shutdownProjectDesktop(app);
    }
    expect(historyDigest(directory)).toBe(before);
  } finally {
    history.close();
  }
}

async function expectNoOverflow(page: Page) {
  const overflowing = await page
    .locator(
      '.past-review,.past-review-pages,.past-review-stages,.past-review-layer,.past-review-copy',
    )
    .evaluateAll((nodes) =>
      nodes.filter((node) => node.scrollWidth - node.clientWidth > 2).map((node) => node.className),
    );
  expect(overflowing).toEqual([]);
}

test('retired review history opens on demand, pages through 17 stages, and restores focus without a writer', async () => {
  test.setTimeout(110_000);
  await archivedTask('seventeen', async ({ app, page, taskId }) => {
    const list = stages(page);
    const history = panel(page);
    const previous = history.getByRole('button', { name: '上一页阶段', exact: true });
    const next = history.getByRole('button', { name: '下一页阶段', exact: true });
    await expect(list).toHaveCount(16);
    await expect(list.first()).toContainText('#1 主执行推进');
    await expect(list.last()).toContainText('#16 定向审阅');
    await expect(previous).toBeDisabled();
    await expect(history.getByRole('combobox', { name: '配置范围' })).toHaveCount(0);
    await next.press('Enter');
    await expect(list).toHaveCount(1);
    await expect(list.first()).toContainText('#17 主执行修订 · 第 8 轮');
    await expect(list.first()).toBeFocused();
    await expect(history).toContainText('第 2 页');
    await expect(next).toBeDisabled();
    await expectNoOverflow(page);
    await captureDesktopPage(app, page, 'collaboration-history', 'page-two');
    await list.first().press('Enter');
    const dialog = page.getByRole('dialog', { name: /#17 主执行修订/ });
    await expect(dialog.locator('[data-initial-focus]')).toBeFocused();
    await expect(dialog).toContainText('保留原案');
    await expect(dialog).toContainText(
      'Keep unverified criticism separate from candidate authority.',
    );
    await dialog.locator('details > summary').click();
    const hashes = await page.evaluate(async (id) => {
      const page = await window.horae.getUserCollaborationStages({
        taskId: id,
        afterOrdinal: 16,
        limit: 16,
      });
      const stage = page.stages[0]!;
      return {
        ordinal: stage.ordinal,
        total: page.total,
        hashes: [stage.artifactHash, stage.stageArtifactHash],
      };
    }, taskId);
    expect(hashes.ordinal).toBe(17);
    expect(hashes.total).toBe(17);
    await expect(dialog.locator('code')).toHaveText(hashes.hashes);
    await expect(dialog).not.toContainText(
      /modelBinding|endpoint|connectionId|priceProfile|frontier|reviewArtifactHash/i,
    );
    await expect(dialog.locator('a,iframe,img,script,object,form')).toHaveCount(0);
    await expectNoOverflow(page);
    await captureDesktopPage(app, page, 'collaboration-history', 'proposal');
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(list.first()).toBeFocused();
    await expect(history).toContainText('第 2 页');
    await previous.click();
    await expect(list).toHaveCount(16);
    await expect(list.first()).toBeFocused();
    await list.nth(1).click();
    const review = page.getByRole('dialog', { name: /#2 定向审阅/ });
    await expect(review).toContainText('审阅提问');
    await expect(review).toContainText(
      'Check whether the original candidate needs additional assumptions.',
    );
    await review.locator('[data-initial-focus]').click();
    await expect(list.nth(1)).toBeFocused();
  });
});

test('past reviews retain original ordinals across generations after the last plan is retired', async () => {
  test.setTimeout(110_000);
  await archivedTask('generations', async ({ app, page }) => {
    const list = stages(page);
    const history = panel(page);
    const scope = history.getByRole('combobox', { name: '配置范围' });
    const generation = history.getByRole('spinbutton', { name: '接续编号（可选）' });
    await expect(list).toHaveCount(4);
    await expect(scope).toBeVisible();
    await expect(scope.locator('option')).toHaveText(['全部历史配置', '历史配置 1', '历史配置 2']);
    await expect(history).not.toContainText('当前配置');
    await scope.selectOption({ label: '历史配置 2' });
    await expect(history.getByRole('status')).toHaveText('此范围没有已提交的阶段记录。');
    await expect(list).toHaveCount(0);
    await scope.selectOption({ label: '历史配置 1' });
    await expect(list).toHaveCount(4);
    await scope.selectOption({ label: '全部历史配置' });
    await expect(list).toHaveCount(4);
    await generation.fill('3');
    await expect(history.getByRole('status')).toHaveText('此范围没有已提交的阶段记录。');
    await expect(list).toHaveCount(0);
    await generation.fill('');
    await expect(list).toHaveCount(4);
    await generation.fill('0');
    await expect(history.getByRole('alert')).toHaveText('接续编号需要是正整数。');
    await expect(list).toHaveCount(0);
    await generation.fill('2');
    await expect(list).toHaveCount(1);
    await expect(list.first()).toContainText('#4 主执行推进');
    await expect(list.first()).toContainText('接续 2');
    await generation.fill('1');
    await generation.fill('2');
    await generation.fill('1');
    await expect(list).toHaveCount(3);
    await expect(list.last()).toContainText('#3 主执行修订');
    await expect(list.last()).toContainText('历史配置 1 · 接续 1');
    await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]!.setContentSize(800, 730),
    );
    await page.evaluate(() => {
      document.documentElement.dataset.colorScheme = 'dark';
    });
    await list.first().scrollIntoViewIfNeeded();
    await expectNoOverflow(page);
    await captureDesktopPage(app, page, 'collaboration-history', 'scopes-dark');
    await list.last().click();
    const proposal = page.getByRole('dialog', { name: /#3 主执行修订/ });
    await expect(proposal).toContainText(
      'The original position still requires independent acceptance',
    );
    await expectNoOverflow(page);
    await page.keyboard.press('Escape');
    await expect(list.last()).toBeFocused();
    await generation.fill('');
    await expect(list).toHaveCount(4);
  });
});
