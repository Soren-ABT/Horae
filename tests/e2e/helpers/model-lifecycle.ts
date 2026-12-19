import { expect, type Page } from '@playwright/test';
import type { DesktopService } from '../../../packages/control/src/service.js';
import type { UserTaskView } from '../../../packages/contracts/src/user-task.js';
import type { StartUserReasoningInput } from '../../../packages/contracts/src/reasoning-assist.js';

type FixtureReasoning = Omit<
  StartUserReasoningInput,
  'workUnitId' | 'expectedRevision' | 'expectedRunId' | 'expectedOwnerEpoch' | 'target'
> & {
  target?: StartUserReasoningInput['target'];
};

export async function startFixtureReasoning(page: Page, input: FixtureReasoning) {
  return page.evaluate(async (request) => {
    const task = await window.horae.getUserTask({ taskId: request.taskId });
    if (!task) throw new Error('Fixture task is missing');
    return window.horae.startUserReasoning({
      ...request,
      workUnitId: crypto.randomUUID(),
      expectedRevision: task.view.task.revision,
      expectedRunId: task.run?.id ?? null,
      expectedOwnerEpoch: task.view.task.ownerEpoch,
    });
  }, input);
}

/** Explicit selection keeps the delivery available without starting another run or recording a review. */
export async function selectDeliveredCandidate(
  service: Pick<DesktopService, 'handle'>,
  taskId: string,
): Promise<UserTaskView> {
  await expect
    .poll(
      async () =>
        ((await service.handle('desktop.userTask', { taskId })) as UserTaskView).run?.reason,
    )
    .toBe('DELIVERED');
  const delivered = (await service.handle('desktop.userTask', { taskId })) as UserTaskView;
  expect(delivered.view.task.status).toBe('READY');
  expect(delivered.view.task.stopReason).toBeNull();
  expect(delivered.run!.state).toBe('STOPPED');
  expect(delivered.state.candidate).toBeNull();
  expect(delivered.view.budget).toMatchObject({ reserved: 0, unknown: 0 });
  const retained = delivered
    .candidatePortfolio!.candidates.map((item) => item.candidate)
    .filter(
      (candidate) =>
        candidate.scopeId === null &&
        candidate.inputVersion === delivered.view.task.inputVersion &&
        candidate.contractVersion === delivered.view.task.contractVersion,
    )
    .at(-1);
  expect(
    retained,
    'the fixture must deliver a retained candidate, not just arbitrary prose',
  ).toBeTruthy();
  await service.handle('desktop.selectCandidate', {
    taskId,
    expectedRevision: delivered.view.task.revision,
    candidateId: retained!.id,
    artifactHash: retained!.artifactHash,
    reason:
      'Explicit offline fixture selection for independent candidate review; delivery alone is not acceptance.',
  });
  const selected = (await service.handle('desktop.userTask', { taskId })) as UserTaskView;
  expect(selected.view.task).toMatchObject({ status: 'READY', stopReason: null });
  expect(selected.run).toMatchObject({
    id: delivered.run!.id,
    state: 'STOPPED',
    reason: 'DELIVERED',
  });
  expect(selected.reviews).toEqual(delivered.reviews);
  expect(selected.state.candidate).toMatchObject({
    turnId: retained!.turnId,
    artifactHash: retained!.artifactHash,
  });
  expect(selected.view.budget).toEqual(delivered.view.budget);
  return selected;
}

/** Open the current workspace launcher or an existing tab, using the rendered controls. */
export async function openTaskPanel(page: Page, name: string): Promise<void> {
  const tab = page.getByRole('tab', { name, exact: true });
  if (await tab.count()) {
    await tab.click();
    return;
  }
  const launcher = page.getByRole('region', { name: '新标签页工具', exact: true });
  if (await page.getByRole('button', { name: '关闭工作面板', exact: true }).count())
    await page.getByRole('button', { name: '新建工作区标签', exact: true }).click();
  else {
    await page.getByRole('button', { name: '打开工作面板', exact: true }).click();
    const picker = page.getByRole('menu', { name: '已打开的标签页' });
    if (await picker.isVisible())
      await picker.getByRole('menuitemradio', { checked: true }).click();
  }
  if (await tab.count()) {
    await tab.click();
    return;
  }
  if (!(await launcher.isVisible()))
    await page.getByRole('button', { name: '新建工作区标签', exact: true }).click();
  await expect(launcher).toBeVisible();
  const tool = launcher
    .locator('.side-tool-grid-legacy')
    .getByRole('button', { name, exact: true });
  if (!(await tool.isVisible()))
    await launcher.getByRole('button', { name: '更多工具...', exact: true }).click();
  await tool.click();
}
