import { test, expect, _electron as electron, type ElectronApplication } from '@playwright/test';
import { createRequire } from 'node:module';
import { randomBytes, randomUUID } from 'node:crypto';
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  rmSync,
  unlinkSync,
  existsSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { seedResourcePool } from '../helpers/desktop-resources.js';
import { KernelClient } from '../../dist/packages/kernel/src/index.js';
import { DesktopService } from '../../dist/packages/control/src/service.js';
import { PipeAuthenticator } from '../../dist/packages/control/src/pipe-auth.js';
import { dataDirectoryHash, endpointPath } from '../../dist/packages/control/src/pipe-server.js';
import { NativePipeServer, protectSecret } from '../../dist/packages/host/src/index.js';
import { Store } from '../../dist/packages/storage/src/index.js';
import {
  createScheduledTask,
  tickScheduledTasks,
  settleScheduledRun,
  pauseScheduledTask,
  listScheduledSlots,
} from '../../dist/packages/kernel/src/scheduled-task-state.js';
import type {
  ScheduledTaskView,
  ScheduledFailurePage,
  ScheduledRunPage,
} from '../../packages/contracts/src/scheduled-task.js';
import type { NavigationProject } from '../../packages/contracts/src/navigation.js';
import type { UserTaskView } from '../../packages/contracts/src/user-task.js';
import { nativeToolWireName } from '../../packages/providers/src/native-conversation.js';

const require = createRequire(import.meta.url);
const historicalTitle = '历史时钟夹具：错过三次与资源拒绝';
const expiredTitle = '历史时钟夹具：超窗未运行';

/**
 * Trusted actor history fixture, not a desktop clock or a fabricated successful model run.
 * The real recurrence/tick/failure owners create a three-occurrence catch-up and failure ledger.
 * Pause it before opening the live service: wall-clock startup must not replay its old schedule.
 */
function seedHistoricalFailure(dataDir: string) {
  const store = new Store(dataDir);
  try {
    return store.transaction(() => {
      const schedule = createScheduledTask(
        store,
        {
          title: historicalTitle,
          instruction: 'Historical clock fixture; this pinned model is deliberately unavailable.',
          recurrence: { kind: 'daily', time: '09:00' },
          timeZone: 'America/New_York',
          template: {
            mode: 'general',
            permissionProfile: 'RESTRICTED',
            maxStepsPerRun: 4,
            timeoutMs: 900_000,
            pinnedModelEntryId: 'deliberately-unavailable-model',
          },
          capabilityHash: 'b'.repeat(64),
          notifyPolicy: 'FAILED_ONLY',
          newConversationPerRun: true,
          runOnDevice: true,
          intensity: 'LOW',
          maxRuns: null,
          origin: {},
        },
        new Date('2020-03-07T00:00:00Z'),
      );
      const clock = new Date('2020-03-09T14:00:00Z');
      const tick = tickScheduledTasks(store, clock);
      expect(tick.dispatched).toHaveLength(1);
      const catchUp = tick.dispatched[0]!;
      expect(catchUp).toMatchObject({
        trigger: 'CATCH_UP',
        missedCount: 3,
        scheduledFor: '2020-03-09T13:00:00.000Z',
      });
      const failed = settleScheduledRun(
        store,
        {
          runId: catchUp.id,
          status: 'FAILED',
          errorCode: 'LOCKED_MODEL_UNAVAILABLE',
          errorMessage: 'Explicit historical resource-refusal fixture; no model was executed.',
        },
        clock,
      );
      pauseScheduledTask(
        store,
        {
          id: schedule.id,
          expectedRevision: failed.task!.revision,
          reason: 'HISTORICAL_FIXTURE_PAUSED',
        },
        clock,
      );
      const expired = createScheduledTask(
        store,
        {
          title: expiredTitle,
          instruction: schedule.instruction,
          recurrence: { kind: 'once', at: '2020-03-07T09:00:00Z' },
          timeZone: schedule.timeZone,
          template: { ...schedule.template, pinnedModelEntryId: 'scheduled-offline-model' },
          capabilityHash: schedule.capabilityHash,
          notifyPolicy: 'ALL',
          newConversationPerRun: true,
          runOnDevice: true,
          intensity: 'LOW',
          maxRuns: null,
          origin: {},
        },
        new Date('2020-03-07T00:00:00Z'),
      );
      const expiredTick = tickScheduledTasks(store, clock);
      expect(expiredTick.dispatched).toHaveLength(0);
      expect(expiredTick.missed).toMatchObject([
        { scheduleId: expired.id, status: 'MISSED', errorCode: 'MISSED_WINDOW', missedCount: 1 },
      ]);
      expect(listScheduledSlots(store)).toHaveLength(1);
      return {
        scheduleId: schedule.id,
        catchUpId: catchUp.id,
        expiredId: expired.id,
        clock: clock.toISOString(),
      };
    });
  } finally {
    store.close();
  }
}

test('native scheduled controls show missed runs accurately and preserve manual and failure behavior', async ({}, testInfo) => {
  test.setTimeout(180000);
  const directory = mkdtempSync(join(tmpdir(), 'horae-scheduled-desktop-'));
  const dataDir = join(directory, 'runtime'),
    key = randomBytes(32);
  const evidence = testInfo.outputPath('scheduled-evidence');
  mkdirSync(evidence, { recursive: true });
  const history = seedHistoricalFailure(dataDir);
  let kernel: KernelClient | undefined, service: DesktopService | undefined;
  let server: NativePipeServer | undefined, application: ElectronApplication | undefined;
  let calls = 0,
    shutdownRequested = false;
  let editRevision: string | null = null;
  const approvalTitle = '定时复用审批验收';
  const responseText = '离线定时交付已完成；未运行工具，未取得人工验收。';
  const searchTitle = '定时搜索验收';
  const firstText = '先显示收到的内容。';
  const rest = '后续内容已到齐。';
  let finishStream!: () => void;
  const streaming = new Promise<void>((resolve) => {
    finishStream = resolve;
  });
  let offeredTools: string[] = [];
  try {
    kernel = await KernelClient.open(dataDir);
    service = new DesktopService(kernel, dataDir, () => {}, undefined, true, {
      modelFetch: async (_url, init) => {
        calls++;
        const raw = String(init?.body);
        const searchTurn = raw.includes(searchTitle);
        if (searchTurn && raw.includes('https://example.org/updates')) {
          const request = JSON.parse(raw);
          offeredTools = (request.tools ?? []).map((tool: { name: string }) => tool.name);
          const encode = (frame: object) =>
            new TextEncoder().encode('data: ' + JSON.stringify(frame) + '\n\n');
          return new Response(
            new ReadableStream({
              async start(controller) {
                controller.enqueue(
                  encode({ type: 'response.output_text.delta', delta: firstText }),
                );
                await streaming;
                controller.enqueue(encode({ type: 'response.output_text.delta', delta: rest }));
                controller.enqueue(
                  encode({
                    type: 'response.completed',
                    response: {
                      status: 'completed',
                      model: 'offline-scheduled',
                      output: [],
                      usage: { input_tokens: 4, output_tokens: 2, total_tokens: 6 },
                    },
                  }),
                );
                controller.close();
              },
            }),
            { headers: { 'content-type': 'text/event-stream' } },
          );
        }
        const revision = editRevision;
        editRevision = null;
        const value = {
          version: 1,
          kind: revision ? 'tool' : searchTurn ? 'needs_input' : 'candidate',
          message: revision
            ? '为定时审批验收新增一个文件。'
            : searchTurn
              ? '请补充来源网址。'
              : responseText,
          frontier: { summary: 'Delivered offline fixture.', nextSteps: [], unresolved: [] },
          ...(revision
            ? {
                tool: {
                  name: 'workspace.edit',
                  arguments: {
                    expectedRevisionHash: revision,
                    edits: [
                      {
                        op: 'create',
                        path: 'approval.txt',
                        expectedHash: null,
                        content: 'approved\n',
                      },
                    ],
                  },
                },
              }
            : {}),
        };
        return new Response(
          [
            { type: 'response.output_text.delta', delta: JSON.stringify(value) },
            {
              type: 'response.completed',
              response: {
                status: 'completed',
                model: 'offline-scheduled',
                service_tier: 'default',
                output: [],
                usage: {
                  input_tokens: 4,
                  output_tokens: 2,
                  total_tokens: 6,
                  input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
                },
              },
            },
          ]
            .map((frame) => `data: ${JSON.stringify(frame)}\n\n`)
            .join(''),
          { headers: { 'content-type': 'text/event-stream' } },
        );
      },
    });
    const catalog = await seedResourcePool(service, {
      id: 'scheduled-offline',
      model: 'offline-scheduled',
      maxSteps: 1,
    });
    const { revision: preferencesRevision, ...preferences } = catalog.preferences;
    await service.handle('desktop.saveResourcePreferences', {
      ...preferences,
      expectedRevision: preferencesRevision,
      workspaceEdits: true,
      approvalMode: 'ASK',
    });
    const readSchedule = (id: string) =>
      service!.handle('desktop.scheduledTask', { id }) as Promise<ScheduledTaskView>;
    const readFailures = () =>
      service!.handle('desktop.scheduledFailures', {
        scheduleId: history.scheduleId,
        includeAcked: true,
        limit: 20,
      }) as Promise<ScheduledFailurePage>;
    const readRuns = (id: string) =>
      service!.handle('desktop.scheduledRuns', {
        scheduleId: id,
        limit: 20,
      }) as Promise<ScheduledRunPage>;
    const readTask = (taskId: string) =>
      service!.handle('desktop.userTask', { taskId }) as Promise<UserTaskView>;
    const slotCount = () => {
      const store = new Store(dataDir);
      try {
        return listScheduledSlots(store).length;
      } finally {
        store.close();
      }
    };
    const identity = {
      protocolVersion: 1,
      instanceId: randomUUID(),
      dataDirHash: dataDirectoryHash(dataDir),
      ownerEpoch: (await kernel.info()).ownerEpoch,
    };
    const auth = new PipeAuthenticator(key, identity, async (method, params, mutationId) => {
      if (method === 'ping')
        return { ...identity, eventCursor: await kernel!.request('event.cursor') };
      if (method === 'shutdown') {
        await service!.stopActive();
        shutdownRequested = true;
        return true;
      }
      if (!method.startsWith('desktop.')) throw new Error('UNKNOWN_DESKTOP_METHOD');
      return service!.handle(method, params, mutationId);
    });
    const pipeName = `horae-${identity.dataDirHash.slice(0, 24)}-${identity.instanceId}`;
    server = await NativePipeServer.open({
      name: pipeName,
      onRequest: (bytes) => auth.handle(bytes),
    });
    writeFileSync(
      endpointPath(dataDir),
      JSON.stringify({
        ...identity,
        pipeName,
        encryptedToken: Buffer.from(await protectSecret(key)).toString('base64'),
      }),
    );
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
    const launched = application;
    launched.process().once('exit', () => {
      for (const stream of launched.process().stdio) stream?.destroy();
    });
    const page = await application.firstWindow();
    await application.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]!.webContents.setBackgroundThrottling(false),
    );
    const osNotificationsSupported = await launched.evaluate(({ Notification }) => {
      const events: Array<{ title: string; body: string; displayed: boolean; failure?: string }> =
        [];
      Reflect.set(globalThis, 'horaeTestNotifications', events);
      const show = Notification.prototype.show;
      Notification.prototype.show = function () {
        const request = {
          title: this.title,
          body: this.body,
          displayed: false,
        } as (typeof events)[number];
        events.push(request);
        this.once('show', () => {
          request.displayed = true;
        });
        this.once('failed', (_event, error) => {
          request.failure = error;
        });
        return show.call(this);
      };
      return Notification.isSupported();
    });
    const notifications = () =>
      launched.evaluate(
        () =>
          Reflect.get(globalThis, 'horaeTestNotifications') as Array<{
            title: string;
            body: string;
            displayed: boolean;
            failure?: string;
          }>,
      );
    await expect
      .poll(() => page.evaluate(() => window.horae.getSnapshot().then((value) => value.backend)))
      .toBe('native-pipe');
    const capture = async (name: string) => {
      await page.evaluate(async () => {
        for (const animation of document.getAnimations()) {
          if (Number.isFinite(animation.effect?.getComputedTiming().endTime)) animation.finish();
          else animation.pause();
        }
        await new Promise<void>((done) =>
          requestAnimationFrame(() => requestAnimationFrame(() => done())),
        );
      });
      const png = await application!.evaluate(async ({ BrowserWindow }) =>
        (await BrowserWindow.getAllWindows()[0]!.capturePage()).toPNG().toString('base64'),
      );
      writeFileSync(join(evidence, name + '.png'), Buffer.from(png, 'base64'));
    };
    await page.getByRole('button', { name: '定时任务', exact: true }).click();
    const sidebar = page.getByRole('complementary', { name: '定时任务导航', exact: true });
    await page.getByRole('button', { name: /寻找周末读物/ }).click();
    const suggestion = page.getByRole('dialog', { name: '设置定时任务', exact: true });
    await expect(suggestion.getByRole('textbox', { name: '任务名称' })).toHaveValue('寻找周末读物');
    await expect(suggestion.getByRole('combobox', { name: '重复', exact: true })).toHaveValue(
      'weekly',
    );
    await expect(suggestion.getByRole('button', { name: '星期六', exact: true })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await suggestion.getByRole('button', { name: '取消', exact: true }).click();
    const filterButton = sidebar.getByRole('button', { name: '筛选定时任务' });
    await expect(filterButton.locator('svg')).toBeVisible();
    await filterButton.focus();
    await page.keyboard.press('ArrowDown');
    await expect(sidebar.getByRole('menuitemcheckbox').first()).toBeFocused();
    await page.keyboard.press('End');
    await expect(sidebar.getByRole('menuitemcheckbox').last()).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(filterButton).toBeFocused();
    const newSchedule = sidebar.getByRole('button', { name: '新建任务', exact: true });
    await newSchedule.click();
    const draftDialog = page.getByRole('dialog', { name: '设置定时任务', exact: true });
    await expect(draftDialog.getByRole('textbox', { name: '任务说明' })).toBeFocused();
    await expect(draftDialog.getByRole('button', { name: '创建', exact: true })).toBeDisabled();
    const frequency = draftDialog.getByRole('combobox', { name: '重复', exact: true });
    await frequency.click();
    const firstOption = frequency.getByRole('option').first();
    const lastOption = frequency.getByRole('option').last();
    await expect(firstOption).toBeVisible();
    const anchor = (await frequency.boundingBox())!;
    const first = (await firstOption.boundingBox())!;
    const last = (await lastOption.boundingBox())!;
    expect(Math.abs(first.x + first.width - (anchor.x + anchor.width))).toBeLessThan(12);
    expect(
      Math.min(
        Math.abs(first.y - (anchor.y + anchor.height)),
        Math.abs(last.y + last.height - anchor.y),
      ),
    ).toBeLessThan(16);
    await page.keyboard.press('Escape');
    const time = draftDialog.getByRole('combobox', { name: '时间', exact: true });
    await time.click();
    await expect(time.getByRole('option', { name: '09:00', exact: true })).toBeInViewport();
    await expect(time.getByRole('option', { name: '00:00', exact: true })).not.toBeInViewport();
    await page.keyboard.press('Home');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    await expect(time).toHaveValue('00:15');
    await page.keyboard.press('Escape');
    await expect(newSchedule).toBeFocused();
    const pausedGroup = sidebar.getByRole('button', { name: '已暂停', exact: true });
    await expect(pausedGroup).toBeVisible();
    if ((await pausedGroup.getAttribute('aria-expanded')) === 'false') await pausedGroup.click();
    const historyRow = sidebar.locator('.scheduled-task').filter({ hasText: historicalTitle });
    await expect(historyRow.locator('.scheduled-task-missed')).toHaveText('错过 3 次');
    const doneGroup = sidebar.getByRole('button', { name: '已完成', exact: true });
    if ((await doneGroup.getAttribute('aria-expanded')) === 'false') await doneGroup.click();
    const expiredRow = sidebar.locator('.scheduled-task').filter({ hasText: expiredTitle });
    await expect(expiredRow.locator('.scheduled-task-missed')).toHaveText('错过 1 次');
    expect((await readRuns(history.expiredId)).items).toMatchObject([
      { status: 'MISSED', errorCode: 'MISSED_WINDOW', taskId: null },
    ]);
    await expect(historyRow).toContainText('任务模型不可用');
    expect((await readSchedule(history.scheduleId)).state).toBe('PAUSED');
    expect((await readRuns(history.scheduleId)).items).toHaveLength(1);
    expect(calls).toBe(0);
    const failure = (await readFailures()).items[0]!;
    expect(failure).toMatchObject({ state: 'UNACKED', occurrences: 1 });
    await capture('historical-missed-three-unread-failure');

    await historyRow.getByRole('button', { name: '已读', exact: true }).click();
    await expect.poll(async () => (await readFailures()).items[0]?.state).toBe('ACKED');
    await expect(historyRow.locator('.scheduled-task-failure')).toHaveCount(0);
    await historyRow.getByRole('button', { name: historicalTitle + ' 菜单', exact: true }).click();
    await historyRow.getByRole('menuitem', { name: '立即运行', exact: true }).click();
    await expect.poll(async () => (await readFailures()).items[0]?.occurrences).toBe(2);
    const repeatedFailure = (await readFailures()).items[0]!;
    expect(repeatedFailure).toMatchObject({
      id: failure.id,
      signature: failure.signature,
      state: 'ACKED',
      occurrences: 2,
      code: 'LOCKED_MODEL_UNAVAILABLE',
    });
    await expect(historyRow.locator('.scheduled-task-failure')).toHaveCount(0);
    expect(
      (await readRuns(history.scheduleId)).items.filter((run) => run.trigger === 'MANUAL'),
    ).toMatchObject([{ status: 'FAILED', errorCode: 'LOCKED_MODEL_UNAVAILABLE' }]);
    expect(calls).toBe(0);
    expect(slotCount()).toBe(1);

    await historyRow.getByRole('button', { name: historicalTitle + ' 菜单', exact: true }).click();
    await historyRow.getByRole('menuitem', { name: '编辑', exact: true }).click();
    const historicEditor = page.getByRole('dialog', { name: '编辑定时任务', exact: true });
    await expect(historicEditor.getByRole('combobox', { name: '时间', exact: true })).toHaveValue(
      '09:00',
    );
    await historicEditor
      .getByRole('textbox', { name: '任务说明', exact: true })
      .fill('更新说明，保留跨夏令时的九点规则');
    await historicEditor.getByRole('button', { name: '保存', exact: true }).click();
    await expect(historicEditor).toHaveCount(0);
    expect(await readSchedule(history.scheduleId)).toMatchObject({
      instruction: '更新说明，保留跨夏令时的九点规则',
      timeZone: 'America/New_York',
      recurrence: { kind: 'daily', time: '09:00' },
    });

    await sidebar.getByRole('button', { name: '新建任务', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '设置定时任务', exact: true });
    const title = '本机离线定时验收';
    await dialog.getByRole('textbox', { name: '任务说明', exact: true }).fill(title);
    await dialog.getByRole('button', { name: /^高级/ }).click();
    await dialog.getByRole('combobox', { name: /^通知/ }).selectOption('FAILED_ONLY');
    await dialog.getByRole('combobox', { name: /^强度/ }).selectOption('LOW');
    await dialog.getByRole('button', { name: '创建', exact: true }).click();
    await expect(dialog).toHaveCount(0);
    const row = sidebar.locator('.scheduled-task').filter({ hasText: title });
    await expect(row).toBeVisible();
    const list = (await service.handle('desktop.scheduledTasks', { limit: 20 })) as {
      items: ScheduledTaskView[];
    };
    const created = list.items.find((item) => item.title === title)!;
    expect(created).toMatchObject({
      state: 'ACTIVE',
      notifyPolicy: 'FAILED_ONLY',
      intensity: 'LOW',
      template: { permissionProfile: 'RESTRICTED', maxStepsPerRun: 4 },
    });
    expect((await readRuns(created.id)).items).toHaveLength(0);
    const menu = async (name: string) => {
      const trigger = row.getByRole('button', { name: title + ' 菜单', exact: true });
      if ((await trigger.getAttribute('aria-expanded')) !== 'true') await trigger.click();
      await row.getByRole('menuitem', { name, exact: true }).click();
      if (name !== '编辑') await expect(trigger).toHaveAttribute('aria-expanded', 'false');
    };
    await menu('编辑');
    const edit = page.getByRole('dialog', { name: '编辑定时任务', exact: true });
    const instruction = edit.getByRole('textbox', { name: '任务说明', exact: true });
    const otherEdit = '其他窗口已保存的说明。';
    const myDraft = '本窗口仍在编辑的草稿。';
    await instruction.fill(myDraft);
    await service.handle('desktop.scheduledTaskUpdate', {
      id: created.id,
      expectedRevision: created.revision,
      instruction: otherEdit,
    });
    await edit.getByRole('button', { name: '保存', exact: true }).click();
    await expect(edit.getByRole('alert')).toContainText('定时任务已更新');
    await expect(instruction).toHaveValue(myDraft);
    expect((await readSchedule(created.id)).instruction).toBe(otherEdit);
    await page.keyboard.press('Escape');
    await expect(row.getByRole('button', { name: title + ' 菜单', exact: true })).toBeFocused();
    await menu('编辑');
    await expect(instruction).toHaveValue(otherEdit);
    await instruction.fill(title + '：保存修订后的说明。');
    await edit.getByRole('combobox', { name: /^重复/ }).selectOption('weekdays');
    await edit.getByRole('button', { name: '保存', exact: true }).click();
    await expect(edit).toHaveCount(0);
    const saved = await readSchedule(created.id);
    expect(saved).toMatchObject({
      instruction: title + '：保存修订后的说明。',
      recurrence: { kind: 'weekdays' },
    });
    expect(saved.revision).toBeGreaterThan(created.revision);
    await menu('暂停');
    await expect.poll(async () => (await readSchedule(created.id)).state).toBe('PAUSED');
    const pausedTasks = sidebar.getByRole('region', { name: '已暂停', exact: true });
    await expect(pausedTasks.getByText(title, { exact: true })).toBeVisible();
    await expect(row.locator('.scheduled-task-when')).toHaveText('工作日 09:00');
    expect((await readSchedule(created.id)).nextAt).toBeNull();
    expect((await readRuns(created.id)).items).toHaveLength(0);
    expect(calls).toBe(0);
    await menu('恢复');
    await expect.poll(async () => (await readSchedule(created.id)).state).toBe('ACTIVE');
    const resumed = await readSchedule(created.id);
    expect(Date.parse(resumed.nextAt!)).toBeGreaterThan(Date.now());
    expect((await readRuns(created.id)).items).toHaveLength(0);
    await menu('立即运行');
    await expect
      .poll(async () => (await readSchedule(created.id)).lastStatus, { timeout: 30000 })
      .toBe('SUCCEEDED');
    await service.drain();
    const runs = (await readRuns(created.id)).items;
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ trigger: 'MANUAL', status: 'SUCCEEDED', missedCount: 0 });
    expect(slotCount()).toBe(1);
    expect(calls).toBe(1);
    const delivered = (await service.handle('desktop.userTask', {
      taskId: runs[0]!.taskId,
    })) as UserTaskView;
    expect(delivered.run).toMatchObject({ state: 'STOPPED', reason: 'DELIVERED', maxSteps: 4 });
    expect(runs[0]?.runId).toBe(delivered.run?.id);
    expect(delivered.view.task).toMatchObject({ status: 'READY', stopReason: null });
    expect(delivered.state.candidate).toBeNull();
    expect(delivered.reviews).toHaveLength(0);
    expect(delivered.view.evidence).toHaveLength(0);
    expect(delivered.view.budget).toMatchObject({ reserved: 0, unknown: 0 });
    expect(delivered.toolBudget.callsAllocated).toBe(0);
    expect(delivered.messages.some((message) => message.excerpt === responseText)).toBe(true);
    expect((await readSchedule(created.id)).failureStreak).toBe(0);
    await capture('saved-resumed-manual-offline-delivery');
    await expiredRow.getByRole('button', { name: expiredTitle + ' 菜单', exact: true }).click();
    await expiredRow.getByRole('menuitem', { name: '运行历史', exact: true }).click();
    const runHistory = page.getByRole('dialog', { name: '定时运行历史', exact: true });
    const missed = runHistory.getByRole('listitem').filter({ hasText: '错过未运行' });
    await expect(missed).toBeVisible();
    await missed.getByRole('button', { name: '补跑该次预约', exact: true }).click();
    await expect(page.getByRole('region', { name: '应用内通知' })).toContainText('定时任务已完成', {
      timeout: 20_000,
    });
    await expect
      .poll(async () => (await readRuns(history.expiredId)).items[0]?.status)
      .toBe('SUCCEEDED');
    const [retried, originalMiss] = (await readRuns(history.expiredId)).items;
    expect(retried).toMatchObject({ trigger: 'MANUAL', retryOf: originalMiss!.id });
    expect(originalMiss).toMatchObject({ status: 'MISSED', errorCode: 'MISSED_WINDOW' });
    expect((await readSchedule(history.expiredId)).state).toBe('COMPLETED');
    expect(slotCount()).toBe(1);
    expect(calls).toBe(2);
    if (osNotificationsSupported) {
      await expect
        .poll(
          async () =>
            (await notifications()).filter(
              (item) => item.title === '定时任务已完成' && item.body === expiredTitle,
            ).length,
        )
        .toBe(1);
    }
    await runHistory.getByRole('button', { name: '打开会话', exact: true }).click();
    await expect(page.locator('article.chat-message.from-assistant')).toContainText(responseText);

    const projectPath = join(directory, 'approval-project');
    mkdirSync(projectPath);
    writeFileSync(join(projectPath, 'README.md'), '# Scheduled approval fixture\n');
    const snapshot = (await service.handle('desktop.importProjectSnapshot', {
      rootPath: projectPath,
    })) as { id: string };
    const project = (await service.handle('desktop.createNavigationProject', {
      id: 'scheduled-approval-project',
      name: approvalTitle,
      roots: [
        { id: 'root-approval', label: '审批测试', path: projectPath, snapshotId: snapshot.id },
      ],
      primaryRootId: 'root-approval',
    })) as NavigationProject;
    const approvalSchedule = (await service.handle('desktop.scheduledTaskCreate', {
      requestId: randomUUID(),
      title: approvalTitle,
      instruction: '按计划处理审批测试工作副本。',
      recurrence: { kind: 'daily', time: '09:00' },
      timeZone: 'UTC',
      template: {
        mode: 'coding',
        projectId: project.id,
        projectRevision: project.revision,
        permissionProfile: 'RESTRICTED',
        maxStepsPerRun: 3,
        timeoutMs: 900_000,
      },
      notifyPolicy: 'ALL',
      newConversationPerRun: false,
    })) as ScheduledTaskView;
    await service.handle('desktop.scheduledTaskRun', {
      id: approvalSchedule.id,
      requestId: randomUUID(),
    });
    await expect
      .poll(async () => (await readSchedule(approvalSchedule.id)).lastStatus)
      .toBe('SUCCEEDED');
    await service.drain();
    const [firstThreadRun] = (await readRuns(approvalSchedule.id)).items;
    const threadId = firstThreadRun!.taskId!;
    const threadBefore = await readTask(threadId);
    expect(threadBefore.run).toMatchObject({ id: firstThreadRun!.runId, maxSteps: 3 });
    expect((await readSchedule(approvalSchedule.id)).threadTaskId).toBe(threadId);

    // Restore a real legacy read-only boundary so the next write requires human approval.
    const store = new Store(dataDir);
    try {
      store.transaction(() =>
        store.putRecord('permission-state', threadId, {
          taskId: threadId,
          sandbox: 'read-only',
          approval: 'ask',
          revision: 1,
          updatedAt: new Date().toISOString(),
          dangerAcknowledgedAt: null,
        }),
      );
    } finally {
      store.close();
    }
    const head = threadBefore.workspace!.revisionHash;
    editRevision = head;
    await page.getByRole('button', { name: '定时任务', exact: true }).click();
    const approvalRow = sidebar.locator('.scheduled-task').filter({ hasText: approvalTitle });
    const expandPaused = async () => {
      await expect(pausedGroup).toBeVisible();
      if ((await pausedGroup.getAttribute('aria-expanded')) === 'false') await pausedGroup.click();
    };
    const openApprovalMenu = async (name: string) => {
      await approvalRow.getByRole('button', { name: approvalTitle + ' 菜单', exact: true }).click();
      await approvalRow.getByRole('menuitem', { name, exact: true }).click();
    };
    await openApprovalMenu('立即运行');
    await expect
      .poll(async () => (await readSchedule(approvalSchedule.id)).pauseReason)
      .toBe('WAITING_APPROVAL');
    await service.drain();
    const [blocked] = (await readRuns(approvalSchedule.id)).items;
    expect(blocked).toMatchObject({ taskId: threadId, status: 'BLOCKED', approvalPending: true });
    expect(blocked!.runId).not.toBe(firstThreadRun!.runId);
    const threadWaiting = await readTask(threadId);
    expect(threadWaiting.run).toMatchObject({ id: blocked!.runId, state: 'PAUSED', maxSteps: 3 });
    expect(threadWaiting.workspace?.revisionHash).toBe(head);
    expect(existsSync(join(projectPath, 'approval.txt'))).toBe(false);
    const paused = await readSchedule(approvalSchedule.id);
    await expect(
      service.handle('desktop.scheduledTaskResume', {
        id: paused.id,
        expectedRevision: paused.revision,
      }),
    ).rejects.toMatchObject({ code: 'SCHEDULED_APPROVAL_PENDING' });
    await expect(
      service.handle('desktop.scheduledTaskRun', {
        id: paused.id,
        requestId: randomUUID(),
      }),
    ).rejects.toMatchObject({ code: 'SCHEDULED_APPROVAL_PENDING' });
    expect((await readRuns(approvalSchedule.id)).items).toHaveLength(2);
    expect(calls).toBe(4);
    await expandPaused();
    await openApprovalMenu('运行历史');
    await runHistory.getByRole('button', { name: '处理审批', exact: true }).click();
    const card = page.getByRole('region', { name: '待批准操作', exact: true });
    await expect(card).toContainText('approval.txt');
    await card.getByRole('button', { name: '允许这次操作', exact: true }).click();
    await expect.poll(async () => (await readTask(threadId)).run?.reason).toBe('DELIVERED');
    await expect(card).toHaveCount(0);
    const threadAfter = await readTask(threadId);
    expect(threadAfter.run?.id).toBe(blocked!.runId);
    expect(threadAfter.workspace?.revisionHash).not.toBe(head);
    expect(readFileSync(join(projectPath, 'approval.txt'), 'utf8')).toBe('approved\n');
    expect((await readRuns(approvalSchedule.id)).items[0]).toMatchObject({
      id: blocked!.id,
      status: 'BLOCKED',
      approvalPending: false,
    });
    expect(calls).toBe(5);
    await page.getByRole('button', { name: '定时任务', exact: true }).click();
    await expandPaused();
    await openApprovalMenu('恢复');
    await expect.poll(async () => (await readSchedule(approvalSchedule.id)).state).toBe('ACTIVE');
    await seedResourcePool(service, {
      id: 'scheduled-search-offline',
      model: 'offline-scheduled',
      nativeTools: true,
      maxSteps: 4,
    });
    const searchSchedule = (await service.handle('desktop.scheduledTaskCreate', {
      requestId: randomUUID(),
      title: searchTitle,
      instruction: searchTitle,
      recurrence: { kind: 'daily', time: '09:00' },
      timeZone: 'UTC',
      template: {
        mode: 'general',
        permissionProfile: 'RESTRICTED',
        maxStepsPerRun: 4,
        timeoutMs: 900_000,
      },
    })) as ScheduledTaskView;
    await service.handle('desktop.scheduledTaskRun', {
      id: searchSchedule.id,
      requestId: randomUUID(),
    });
    await expect
      .poll(async () => (await readRuns(searchSchedule.id)).items[0])
      .toMatchObject({ status: 'BLOCKED', errorCode: 'NEEDS_INPUT' });
    expect(calls).toBe(6);
    const searchRow = sidebar.locator('.scheduled-task').filter({ hasText: searchTitle });
    await expect(searchRow).toContainText('需要补充信息');
    await searchRow.getByRole('button', { name: '补充说明', exact: true }).click();
    const searchEditor = page.getByRole('dialog', { name: '编辑定时任务', exact: true });
    await searchEditor
      .getByLabel('任务说明')
      .fill(searchTitle + '，来源 https://example.org/updates');
    await searchEditor.getByRole('button', { name: '高级', exact: true }).click();
    await expect(searchEditor.getByRole('combobox', { name: '网页搜索', exact: true })).toHaveValue(
      'public',
    );
    await expect(searchEditor.getByLabel('自有 Brave Search 密钥')).toHaveCount(0);
    await searchEditor.getByRole('button', { name: '保存并恢复', exact: true }).click();
    await expect(searchEditor).toHaveCount(0);
    expect(await readSchedule(searchSchedule.id)).toMatchObject({
      state: 'ACTIVE',
      instruction: searchTitle + '，来源 https://example.org/updates',
    });
    await service.handle('desktop.scheduledTaskRun', {
      id: searchSchedule.id,
      requestId: randomUUID(),
    });
    await expect
      .poll(async () => (await readRuns(searchSchedule.id)).items[0], { timeout: 12000 })
      .toMatchObject({ status: 'RUNNING', taskId: expect.any(String) });
    const activeSearch = (await readRuns(searchSchedule.id)).items[0]!;
    expect((await readTask(activeSearch.taskId!)).view.task.allowedCapabilities).toContain(
      'net.search',
    );
    await expect
      .poll(() => offeredTools, { timeout: 12000 })
      .toContain(nativeToolWireName('net.search'));
    expect(offeredTools).not.toContain(nativeToolWireName('net.fetch'));
    await searchRow.getByRole('button', { name: searchTitle + ' 菜单', exact: true }).click();
    await searchRow.getByRole('menuitem', { name: '运行历史', exact: true }).click();
    await runHistory.getByRole('button', { name: '打开会话', exact: true }).click();
    await expect(page.getByText(firstText, { exact: true })).toBeVisible();
    await expect(page.getByText(rest, { exact: true })).toHaveCount(0);
    finishStream();
    await expect(page.getByText(firstText + rest, { exact: true })).toHaveCount(1);
    await expect
      .poll(async () => (await readSchedule(searchSchedule.id)).lastStatus)
      .toBe('SUCCEEDED');
    const osNotifications = await notifications();
    writeFileSync(
      join(evidence, 'native-scheduled-summary.json'),
      JSON.stringify(
        {
          fixture: {
            ...history,
            source: 'trusted actor history via real recurrence/tick/failure owners',
            modelExecution: false,
          },
          repeatedFailure,
          retried,
          saved,
          resumed,
          runs,
          approval: { firstThreadRun, blocked, resumedRun: threadAfter.run },
          osNotifications: { supported: osNotificationsSupported, events: osNotifications },
          delivered: {
            task: delivered.view.task,
            run: delivered.run,
            budget: delivered.view.budget,
          },
          calls,
          slots: slotCount(),
          notCovered: [
            'live OS sleep and resume transitions',
            'OS rendering of a failure notification',
          ],
        },
        null,
        2,
      ),
    );
    const closed = application.waitForEvent('close');
    try {
      await page.evaluate(() => window.horae.shutdownAndExit());
    } catch (error) {
      if (
        !(error instanceof Error) ||
        !error.message.startsWith('page.evaluate: Target page, context or browser has been closed')
      )
        throw error;
    }
    await closed;
    application = undefined;
    expect(shutdownRequested).toBe(true);
  } catch (error) {
    if (application) {
      try {
        const png = await application.evaluate(async ({ BrowserWindow }) =>
          (await BrowserWindow.getAllWindows()[0]!.capturePage()).toPNG().toString('base64'),
        );
        writeFileSync(join(evidence, 'failure.png'), Buffer.from(png, 'base64'));
      } catch {
        /* Preserve the original assertion failure. */
      }
    }
    throw error;
  } finally {
    finishStream();
    if (application) {
      const closed = application.waitForEvent('close');
      await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.close());
      await closed;
    }
    await service?.stopActive().catch(() => {});
    await service?.drain();
    await server?.close();
    await kernel?.close();
    if (existsSync(endpointPath(dataDir))) unlinkSync(endpointPath(dataDir));
    key.fill(0);
    if (
      dirname(resolve(directory)) !== resolve(tmpdir()) ||
      !basename(directory).startsWith('horae-scheduled-desktop-')
    )
      throw new Error('UNSAFE_TEST_CLEANUP');
    rmSync(directory, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  }
});
