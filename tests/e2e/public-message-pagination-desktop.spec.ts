import { electronProcessExit } from './helpers/electron-process.js';
import { evidenceDirectory } from './helpers/evidence.js';
import { seedHistoricalTask } from '../helpers/desktop-resources.js';
import { test, expect, _electron as electron, type ElectronApplication } from '@playwright/test';
import { createRequire } from 'node:module';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, unlinkSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { KernelClient } from '../../dist/packages/kernel/src/index.js';
import { DesktopService } from '../../dist/packages/control/src/service.js';
import { PipeAuthenticator } from '../../dist/packages/control/src/pipe-auth.js';
import { dataDirectoryHash, endpointPath } from '../../dist/packages/control/src/pipe-server.js';
import { NativePipeServer, protectSecret } from '../../dist/packages/host/src/index.js';
import { Store } from '../../dist/packages/storage/src/index.js';
import type { TaskView } from '../../packages/kernel/src/index.js';
import type { Operation } from '../../packages/contracts/src/index.js';
import type { UserMessageRecord, UserTaskView } from '../../packages/contracts/src/user-task.js';
import type { UserReasoningView } from '../../packages/contracts/src/reasoning-assist.js';

const require = createRequire(import.meta.url);
const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};
const proposal = (kind: string, message: string, extra: Record<string, unknown> = {}) => ({
  version: 1,
  kind,
  message,
  frontier: { summary: message, nextSteps: [], unresolved: [] },
  ...extra,
});
const response = (value: unknown) =>
  new Response(
    [
      { type: 'response.output_text.delta', delta: JSON.stringify(value) },
      {
        type: 'response.completed',
        response: {
          status: 'completed',
          model: 'offline-public-pagination',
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
      .map((event) => `data: ${JSON.stringify(event)}\n\n`)
      .join(''),
    { headers: { 'content-type': 'text/event-stream' } },
  );

test('latest public pages survive genuine local reasoning sequence gaps without hiding the goal or changing execution', async () => {
  test.setTimeout(240000);
  const directory = mkdtempSync(join(tmpdir(), 'horae-public-pagination-'));
  const dataDir = join(directory, 'runtime'),
    key = randomBytes(32);
  const evidence = evidenceDirectory('public-pagination');
  const rootEntered = deferred(),
    rootRelease = deferred(),
    checkpointEntered = deferred(),
    candidateRelease = deferred();
  let processExited: Promise<void> | undefined;
  let application: ElectronApplication | undefined, kernel: KernelClient | undefined;
  let service: DesktopService | undefined, server: NativePipeServer | undefined;
  let rootCalls = 0,
    localCalls = 0,
    shutdownRequested = false;
  const packets: Array<{ root: boolean; workUnitId?: string }> = [];
  const readCalls: Array<{ method: string; params: unknown }> = [];
  const goal =
    'PUBLIC_ROOT_GOAL: keep the main research goal visible throughout a long local derivation.';
  const rootProgress =
    'PUBLIC_ROOT_PROGRESS: the mainline waits for a bounded independent derivation.';
  const workUnitId = 'genuine-long-local-derivation';
  const readStore = () => {
    const store = new Store(dataDir);
    try {
      return {
        authority: {
          records: store.db.prepare('SELECT kind,id,json FROM records ORDER BY kind,id').all(),
          receipts: store.db.prepare('SELECT id,hash,json FROM receipts ORDER BY id').all(),
          events: store.events(),
        },
        messages: store.listRecords('user-message') as UserMessageRecord[],
        operations: store.listRecords('operation') as Operation[],
      };
    } finally {
      store.close();
    }
  };
  const capture = async (name: string) => {
    const page = await application!.firstWindow();
    await page.evaluate(async () => {
      for (const animation of document.getAnimations()) {
        if (Number.isFinite(animation.effect?.getComputedTiming().endTime)) animation.finish();
        else animation.pause();
      }
      await new Promise<void>((done) =>
        requestAnimationFrame(() => requestAnimationFrame(() => done())),
      );
    });
    const shot = await application!.evaluate(async ({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0]!;
      window.webContents.invalidate();
      await window.capturePage(undefined, { stayHidden: true });
      return {
        visible: window.isVisible(),
        png: (await window.capturePage(undefined, { stayHidden: true })).toPNG().toString('base64'),
      };
    });
    expect(shot.visible).toBe(false);
    writeFileSync(join(evidence, name + '.png'), Buffer.from(shot.png, 'base64'));
  };
  try {
    kernel = await KernelClient.open(dataDir);
    service = new DesktopService(kernel, dataDir, () => {}, undefined, true, {
      modelRequestTimeoutMs: 120000,
      modelFetch: async (_url: unknown, init: RequestInit | undefined) => {
        const request = JSON.parse(String(init?.body)) as { input: string };
        const packet = JSON.parse(
          request.input.split('\nBEGIN_TASK_PACKET\n')[1]!.split('\nEND_TASK_PACKET\n')[0]!,
        ) as { reasoning?: { workUnitId: string } };
        if (!packet.reasoning) {
          rootCalls++;
          packets.push({ root: true });
          expect(rootCalls).toBe(1);
          rootEntered.resolve();
          await rootRelease.promise;
          return response(proposal('progress', rootProgress));
        }
        localCalls++;
        packets.push({ root: false, workUnitId: packet.reasoning.workUnitId });
        expect(packet.reasoning.workUnitId).toBe(workUnitId);
        if (localCalls <= 21)
          return response(
            proposal(
              'progress',
              `LOCAL_ONLY_PROGRESS ${String(localCalls).padStart(2, '0')}: refine a distinct intermediate case.`,
            ),
          );
        expect(localCalls).toBe(22);
        checkpointEntered.resolve();
        await candidateRelease.promise;
        return response(
          proposal(
            'candidate',
            'LOCAL_ONLY_CANDIDATE: this bounded derivation does not finish the main task.',
            {
              reasoningReport: {
                result: 'PARTIAL',
                claims: [
                  {
                    id: 'bounded-cases',
                    text: 'The enumerated intermediate cases were separated.',
                  },
                ],
                assumptions: ['Only the explicitly bounded intermediate problem was considered.'],
                unresolved: ['The main research remains open.'],
              },
            },
          ),
        );
      },
    });
    await service.handle('desktop.saveConnection', {
      id: 'public-pagination-model',
      provider: 'openai',
      model: 'offline-public-pagination',
      label: 'Offline genuine R1 pagination fixture',
      apiKey: 'OFFLINE-FAKE-PUBLIC-PAGINATION',
    });
    const rate = { numerator: 0, denominator: 1 };
    const created = (await seedHistoricalTask(kernel!, {
      title: 'Public pagination through long local reasoning',
      mode: 'research',
      goal,
      hardConstraints: [
        {
          id: 'public-boundary',
          text: 'Local progress and a local candidate are not mainline completion evidence.',
        },
      ],
      connectionId: 'public-pagination-model',
      connectionRevision: 1,
      budgetMicroUsd: 10000,
      maxOutputTokens: 1000,
      priceProfile: {
        id: 'public-pagination-price',
        revision: 1,
        provider: 'openai',
        model: 'offline-public-pagination',
        usageProfile: 'openai-responses-text-v1',
        currency: 'USD',
        unit: 'microUSD',
        requestShape: 'text-single-standard-no-tools-v1',
        rates: {
          input: rate,
          cachedInput: rate,
          output: rate,
          cacheWriteShort: rate,
          cacheWriteLong: rate,
        },
        fixedRequestMicroUsd: 10,
        inputTokenCeiling: 100000,
        outputTokenCeiling: 1000,
        provenance: {
          kind: 'user-configured',
          reference:
            'Offline SDK protocol fixture; no paid API or actual provider pricing assertion.',
        },
      },
    })) as TaskView;
    const taskId = created.task.id;
    await service.handle('desktop.startUserTask', {
      taskId,
      expectedRevision: created.task.revision,
      maxSteps: 64,
    });
    await expect.poll(() => rootCalls, { timeout: 30000 }).toBe(1);
    await rootEntered.promise;
    const active = (await service.handle('desktop.userTask', { taskId })) as UserTaskView;
    expect(active.run?.state).toBe('ACTIVE');
    await service.handle('desktop.startUserReasoning', {
      taskId,
      workUnitId,
      expectedRevision: active.view.task.revision,
      expectedRunId: active.run!.id,
      expectedOwnerEpoch: active.view.task.ownerEpoch,
      target: { kind: 'ROOT' },
      maxCalls: 24,
      question:
        'Independently refine twenty-one intermediate cases, preserving the public mainline and returning a scoped partial report.',
    });
    rootRelease.resolve();
    // Twenty-two durable model operations precede this checkpoint.
    await expect.poll(() => localCalls, { timeout: 90000 }).toBe(22);
    await checkpointEntered.promise;
    const checkpoint = (await service.handle('desktop.userTask', {
      taskId,
      latest: true,
    })) as UserTaskView;
    expect(checkpoint.state.nextMessageSequence).toBe(23);
    expect(checkpoint.totalMessages).toBe(1);
    expect(checkpoint.messages.map((message) => message.sequence)).toEqual([1]);
    expect(checkpoint.messagePage).toEqual({
      afterSequence: 0,
      atStart: true,
      hasEarlier: false,
      latest: true,
    });
    expect(checkpoint.view.budget).toMatchObject({ spent: 220, reserved: 10, unknown: 0 });
    expect(checkpoint.state.candidate).toBeNull();
    expect(checkpoint.run?.id).toBe(active.run!.id);
    expect(checkpoint.run?.maxSteps).toBe(64);
    const stored = readStore();
    expect(
      stored.messages
        .filter((message) => !message.reasoningWorkUnitId)
        .map((message) => message.sequence),
    ).toEqual([1]);
    expect(
      stored.messages
        .filter((message) => message.reasoningWorkUnitId === workUnitId)
        .map((message) => message.sequence)
        .sort((a, b) => a - b),
    ).toEqual(Array.from({ length: 21 }, (_, index) => index + 2));
    const pending = stored.operations.filter((operation) => operation.status === 'DISPATCHED');
    expect(pending).toHaveLength(1);
    expect(stored.operations.filter((operation) => operation.status === 'SUCCEEDED')).toHaveLength(
      22,
    );
    await service!.handle('desktop.initializeModelResources');
    let stableAuthority = readStore().authority;
    const publicMessage = checkpoint.messages[0]!;
    expect(publicMessage.excerpt).toBe(rootProgress);
    const identity = {
      protocolVersion: 1,
      instanceId: randomUUID(),
      dataDirHash: dataDirectoryHash(dataDir),
      ownerEpoch: (await kernel.info()).ownerEpoch,
    };
    const auth = new PipeAuthenticator(key, identity, async (method: string, params: unknown) => {
      if (method === 'ping')
        return { ...identity, eventCursor: await kernel!.request('event.cursor') };
      if (method === 'shutdown') {
        await service!.stopActive();
        shutdownRequested = true;
        return true;
      }
      if (!method.startsWith('desktop.')) throw new Error('UNKNOWN_DESKTOP_METHOD');
      if (
        method === 'desktop.userTask' ||
        method === 'desktop.queryUserMessages' ||
        method === 'desktop.openUserMessageSearchSource'
      )
        readCalls.push({ method, params: structuredClone(params) });
      return service!.handle(method, params);
    });
    const pipeName = `horae-${identity.dataDirHash.slice(0, 24)}-${identity.instanceId}`;
    server = await NativePipeServer.open({
      name: pipeName,
      onRequest: (bytes: Uint8Array) => auth.handle(bytes),
    });
    writeFileSync(
      endpointPath(dataDir),
      JSON.stringify({
        ...identity,
        pipeName,
        encryptedToken: Buffer.from(await protectSecret(key)).toString('base64'),
      }),
    );
    // Complete the one-time compatibility migration before the UI read-only baseline.
    await service!.handle('desktop.initializeModelResources');
    application = await electron.launch({
      executablePath: require('electron') as string,
      args: [resolve('apps/desktop')],
      cwd: resolve('.'),
      env: {
        ...Object.fromEntries(
          Object.entries(process.env).filter(
            (entry): entry is [string, string] => typeof entry[1] === 'string',
          ),
        ),
        HORAE_E2E: '1',
        HORAE_DATA_DIR: dataDir,
        HORAE_ELECTRON_USER_DATA: join(directory, 'chromium'),
        HORAE_NODE_PATH: process.execPath,
      },
    });
    const launched = application;
    processExited = electronProcessExit(launched);
    const page = await launched.firstWindow();
    await launched.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]!.webContents.setBackgroundThrottling(false),
    );
    await expect
      .poll(() => page.evaluate(() => window.horae.getSnapshot().then((value) => value.backend)))
      .toBe('native-pipe');
    await page
      .locator('.conversation-name')
      .filter({ hasText: 'Public pagination through long local reasoning' })
      .click();
    const conversation = page.getByRole('region', { name: '工作对话', exact: true });
    const draft = page.getByLabel('后续补充消息', { exact: true });
    await draft.fill(
      'Unsent mainline draft survives local reasoning, page changes and exact search.',
    );
    await expect(conversation).toContainText(goal);
    await expect(conversation).toContainText(rootProgress);
    await expect(conversation).not.toContainText('LOCAL_ONLY_PROGRESS');
    await expect(conversation.locator('[data-message-id]')).toHaveCount(1);
    await expect(conversation.locator(`[data-message-id="${publicMessage.id}"]`)).toHaveAttribute(
      'data-message-sequence',
      '1',
    );
    expect(readStore().authority).toEqual(stableAuthority);
    expect(rootCalls).toBe(1);
    expect(localCalls).toBe(22);
    await capture('checkpoint-21-local-public-latest-visible');
    await page.keyboard.press('Control+k');
    const palette = page.getByRole('dialog', { name: '搜索与命令', exact: true });
    await palette
      .getByRole('group', { name: '搜索分类', exact: true })
      .getByRole('button', { name: '操作', exact: true })
      .click();
    await palette.getByRole('searchbox').fill('深入推理');
    await palette
      .getByRole('region', { name: '快捷操作', exact: true })
      .getByRole('button', { name: /^深入推理/ })
      .click();
    const details = page.getByRole('region', { name: '推理子过程详情', exact: true });
    await expect(details).toContainText('LOCAL_ONLY_PROGRESS 21');
    await page.getByRole('button', { name: '关闭工作面板', exact: true }).click();
    expect(readStore().authority).toEqual(stableAuthority);
    expect(
      ((await service.handle('desktop.userTask', { taskId, latest: true })) as UserTaskView).view
        .budget,
    ).toMatchObject({ spent: 220, reserved: 10, unknown: 0 });
    candidateRelease.resolve();
    await service.drain();
    const checked = (await service.handle('desktop.getUserReasoning', {
      taskId,
      workUnitId,
    })) as UserReasoningView;
    const stable = (await service.handle('desktop.userTask', {
      taskId,
      latest: true,
    })) as UserTaskView;
    expect(checked.unit.state).toBe('RETURNED');
    expect(checked.unit.waitReason).toBeNull();
    expect(checked.unit.callsAllocated).toBe(22);
    expect(checked.unit.checks).toHaveLength(0);
    expect(stable.state.nextMessageSequence).toBe(24);
    expect(stable.view.budget).toMatchObject({ spent: 230, reserved: 0, unknown: 0 });
    expect(stable.state.frontier).toEqual(checkpoint.state.frontier);
    expect(stable.state.frontierSourceMessageId).toBe(publicMessage.id);
    expect(stable.state.candidate).toBeNull();
    stableAuthority = readStore().authority;
    await expect(conversation).toContainText(rootProgress);
    await expect(conversation).toContainText(goal);
    await expect(conversation).not.toContainText('LOCAL_ONLY_CANDIDATE');
    await expect(page.getByRole('button', { name: '最新消息', exact: true })).toHaveCount(0);
    await expect(conversation.locator('[data-message-id]')).toHaveCount(1);
    expect(readStore().authority).toEqual(stableAuthority);
    expect(rootCalls).toBe(1);
    expect(localCalls).toBe(22);
    const additions: UserMessageRecord[] = [];
    for (let index = 0; index < 24; index++) {
      const current = (await service.handle('desktop.userTask', { taskId })) as UserTaskView;
      await service.handle('desktop.appendUserMessage', {
        taskId,
        expectedRevision: current.view.task.revision,
        message:
          `PUBLIC_APPEND ${String(index).padStart(2, '0')}: saved after the local derivation; do not execute the mainline.` +
          (index === 21 ? '\n\n' + '公开记录。'.repeat(615) + '全文结束标记' : ''),
      });
      const appended = (await service.handle('desktop.userTask', {
        taskId,
        latest: true,
      })) as UserTaskView;
      additions.push(appended.messages.at(-1)!);
      expect(appended.messages.at(-1)!.sequence).toBe(24 + index);
      if (index === 0) {
        expect(appended.messages.map((message) => message.sequence)).toEqual([1, 24]);
        expect(appended.messagePage.atStart).toBe(true);
        const afterFirstAppend = readStore().authority;
        await expect(conversation.locator('[data-message-id]')).toHaveCount(2);
        await expect(conversation).toContainText(goal);
        await expect(conversation).toContainText(rootProgress);
        await expect(conversation).toContainText('PUBLIC_APPEND 00');
        await expect(conversation).not.toContainText('LOCAL_ONLY_');
        expect(readStore().authority).toEqual(afterFirstAppend);
        expect(rootCalls).toBe(1);
        expect(localCalls).toBe(22);
        await capture('first-public-append-after-private-gap');
      }
    }
    const tail = (await service.handle('desktop.userTask', {
      taskId,
      latest: true,
    })) as UserTaskView;
    expect(tail.totalMessages).toBe(25);
    expect(tail.messages.map((message) => message.sequence)).toEqual(
      Array.from({ length: 20 }, (_, index) => index + 28),
    );
    expect(tail.messagePage).toEqual({
      afterSequence: 27,
      atStart: false,
      hasEarlier: true,
      latest: true,
    });
    expect(tail.hasMore).toBe(false);
    expect(tail.nextSequence).toBe(47);
    expect(tail.view.budget).toMatchObject({ spent: 230, reserved: 0, unknown: 0 });
    expect(tail.run?.state).toBe('STOPPED');
    stableAuthority = readStore().authority;
    await expect(conversation.locator('[data-message-id]')).toHaveCount(20);
    await expect(conversation.locator('[data-message-id]').first()).toHaveAttribute(
      'data-message-sequence',
      '28',
    );
    await expect(conversation.locator('[data-message-id]').last()).toHaveAttribute(
      'data-message-sequence',
      '47',
    );
    await expect(conversation.locator('[data-root-goal]')).toHaveCount(0);
    await expect(conversation).not.toContainText('LOCAL_ONLY_');
    await expect(draft).toHaveValue(
      'Unsent mainline draft survives local reasoning, page changes and exact search.',
    );
    await capture('true-last-20-public-messages');
    const longMessage = conversation
      .locator('[data-message-id]')
      .filter({ hasText: 'PUBLIC_APPEND 21' });
    await expect(longMessage).not.toContainText('全文结束标记');
    await longMessage.getByRole('button', { name: '展开完整消息' }).click();
    await expect(longMessage).toContainText('全文结束标记');
    await longMessage.getByRole('button', { name: '收起全文' }).click();
    await expect(longMessage).not.toContainText('全文结束标记');
    await conversation.getByRole('region', { name: '主对话消息' }).evaluate((el) => {
      el.scrollTop = el.scrollHeight;
    });
    await test.step('keep the reading position when a multiline draft changes the transcript height', async () => {
      const viewport = conversation.getByRole('region', { name: '主对话消息' });
      const latest = conversation.getByRole('button', { name: '回到最新', exact: true });
      const before = await draft.inputValue();
      await viewport.evaluate((element) => {
        element.scrollTop -= 180;
      });
      await expect(latest).toBeVisible();
      const detachedTop = await viewport.evaluate((element) => element.scrollTop);
      await draft.fill(
        Array.from({ length: 12 }, (_, index) => '草稿中的第 ' + (index + 1) + ' 行').join('\n'),
      );
      await expect
        .poll(() => draft.evaluate((element) => element.clientHeight))
        .toBeGreaterThan(150);
      expect(await viewport.evaluate((element) => element.scrollTop)).toBeCloseTo(detachedTop, 0);
      expect((await latest.boundingBox())!.y + (await latest.boundingBox())!.height).toBeLessThan(
        (await draft.boundingBox())!.y,
      );
      await latest.click();
      await expect(viewport).toBeFocused();
      await expect(latest).toHaveCount(0);
      await draft.fill(before);
      await expect
        .poll(() =>
          viewport.evaluate(
            (element) => element.scrollHeight - element.clientHeight - element.scrollTop,
          ),
        )
        .toBeLessThanOrEqual(2);
    });
    await page.getByRole('button', { name: '更早的消息', exact: true }).click();
    await expect(conversation.locator('[data-message-id]').first()).toHaveAttribute(
      'data-message-sequence',
      '1',
    );
    await expect(conversation.locator('[data-message-id]')).toHaveCount(5);
    expect(
      await conversation
        .locator('[data-message-id]')
        .evaluateAll((elements) =>
          elements.map((element) => Number(element.getAttribute('data-message-sequence'))),
        ),
    ).toEqual([1, 24, 25, 26, 27]);
    await expect(conversation).toContainText(goal);
    const previousPublicPage = (await service.handle('desktop.userTask', {
      taskId,
      beforeSequence: tail.messages[0]!.sequence,
      limit: 20,
    })) as UserTaskView;
    expect(previousPublicPage.messages.map((message) => message.sequence)).toEqual([
      1, 24, 25, 26, 27,
    ]);
    expect(previousPublicPage.messagePage).toMatchObject({
      atStart: true,
      hasEarlier: false,
      latest: false,
    });
    expect(previousPublicPage.view.budget).toEqual(tail.view.budget);
    expect(readStore().authority).toEqual(stableAuthority);
    const firstPublicPage = (await service.handle('desktop.userTask', {
      taskId,
      afterSequence: 0,
      limit: 20,
    })) as UserTaskView;
    expect(firstPublicPage.messages.map((message) => message.sequence)).toEqual([
      1,
      ...Array.from({ length: 19 }, (_, index) => index + 24),
    ]);
    const remainingPublicPage = (await service.handle('desktop.userTask', {
      taskId,
      afterSequence: firstPublicPage.nextSequence,
      limit: 20,
    })) as UserTaskView;
    expect(remainingPublicPage.messages.map((message) => message.sequence)).toEqual([
      43, 44, 45, 46, 47,
    ]);
    await conversation.getByRole('button', { name: '较新的消息', exact: true }).click();
    await expect(conversation.locator('[data-message-id]')).toHaveCount(20);
    await expect(conversation.locator('[data-message-id]').first()).toHaveAttribute(
      'data-message-sequence',
      '28',
    );
    await expect(conversation.locator('[data-message-id]').last()).toHaveAttribute(
      'data-message-sequence',
      '47',
    );
    await expect(conversation.getByRole('button', { name: '较新的消息' })).toHaveCount(0);
    await expect(draft).toHaveValue(
      'Unsent mainline draft survives local reasoning, page changes and exact search.',
    );
    await page.getByRole('button', { name: '回到最新消息', exact: true }).click();
    await expect(conversation.locator('[data-message-id]')).toHaveCount(20);
    await expect(conversation.locator('[data-message-id]').first()).toHaveAttribute(
      'data-message-sequence',
      '28',
    );
    await page.keyboard.press('Control+k');
    await palette
      .getByRole('group', { name: '搜索分类', exact: true })
      .getByRole('button', { name: '文本', exact: true })
      .click();
    await palette.getByRole('searchbox').fill('PUBLIC_ROOT_PROGRESS');
    const results = palette.getByRole('region', { name: '当前对话搜索结果', exact: true });
    await expect(results.locator('[data-search-result]')).toHaveCount(1);
    await results
      .locator(`[data-search-result="message:${publicMessage.id}:${publicMessage.artifactHash}"]`)
      .click();
    const reader = page.getByRole('complementary', { name: '消息 #1', exact: true });
    await expect(reader).toBeVisible();
    expect(await reader.locator('.document-reader-source').textContent()).toBe(rootProgress);
    expect(createHash('sha256').update(rootProgress).digest('hex')).toBe(
      publicMessage.artifactHash,
    );
    const target = conversation.locator(`[data-message-id="${publicMessage.id}"]`);
    await expect(target).toHaveAttribute('data-message-sequence', '1');
    await expect(target).toHaveAttribute('data-message-hash', publicMessage.artifactHash);
    await expect(target).toHaveClass(/search-message-target/);
    await expect(conversation).toContainText(goal);
    await page.keyboard.press('Escape');
    await expect(reader).toHaveCount(0);
    await expect(target).toBeFocused();
    await page.getByRole('button', { name: '回到最新消息', exact: true }).click();
    await expect(conversation.locator('.search-message-target')).toHaveCount(0);
    await expect(conversation.locator('[data-message-id]')).toHaveCount(20);
    await expect(conversation.locator('[data-message-id]').first()).toHaveAttribute(
      'data-message-sequence',
      '28',
    );
    await expect(conversation.locator('[data-message-id]').last()).toHaveAttribute(
      'data-message-sequence',
      '47',
    );
    await expect(conversation.locator('[data-root-goal]')).toHaveCount(0);
    await expect(draft).toHaveValue(
      'Unsent mainline draft survives local reasoning, page changes and exact search.',
    );
    expect(readStore().authority).toEqual(stableAuthority);
    expect(rootCalls).toBe(1);
    expect(localCalls).toBe(22);
    expect(packets).toHaveLength(23);
    expect(
      readCalls.some(
        (call) =>
          call.method === 'desktop.userTask' &&
          (call.params as { latest?: boolean }).latest === true,
      ),
    ).toBe(true);
    expect((await page.evaluate(() => window.horae.getSnapshot())).tasks).toHaveLength(1);
    const final = await page.evaluate(
      (id) => window.horae.getUserTask({ taskId: id, latest: true }),
      taskId,
    );
    expect(final!.state.candidate).toBeNull();
    expect(final!.reviews).toHaveLength(0);
    expect(final!.view.evidence).toHaveLength(0);
    expect(final!.view.task.status).not.toBe('ACCEPTED');
    await capture('search-old-public-message-return-latest');
    writeFileSync(
      join(evidence, 'native-read-summary.json'),
      JSON.stringify(
        {
          rootCalls,
          localCalls,
          checkpoint: {
            messagePage: checkpoint.messagePage,
            nextMessageSequence: checkpoint.state.nextMessageSequence,
            budget: checkpoint.view.budget,
          },
          pagination: {
            latest: tail.messages.map((message) => message.sequence),
            previous: previousPublicPage.messages.map((message) => message.sequence),
            forwardFirst: firstPublicPage.messages.map((message) => message.sequence),
            forwardRemaining: remainingPublicPage.messages.map((message) => message.sequence),
            previousBudget: previousPublicPage.view.budget,
          },
          final: {
            messagePage: final!.messagePage,
            sequences: final!.messages.map((message) => message.sequence),
            budget: final!.view.budget,
          },
          readCalls,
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
    await test.info().attach('pagination-error', {
      body: String(error instanceof Error ? error.stack : error),
      contentType: 'text/plain',
    });
    if (application) {
      try {
        await capture('failure-context');
      } catch {
        /* Keep the original assertion failure. */
      }
    }
    throw error;
  } finally {
    rootRelease.resolve();
    candidateRelease.resolve();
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
      !basename(directory).startsWith('horae-public-pagination-')
    )
      throw new Error('UNSAFE_TEST_CLEANUP');
    await processExited;
    rmSync(directory, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  }
});
