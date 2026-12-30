import { evidenceDirectory } from './helpers/evidence.js';
import { setInterfaceScale } from './helpers/interface-scale.js';
import { seedHistoricalTask } from '../helpers/desktop-resources.js';
import { test, expect, _electron as electron, type ElectronApplication } from '@playwright/test';
import { createRequire } from 'node:module';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, writeFileSync, rmSync, unlinkSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { KernelClient } from '../../dist/packages/kernel/src/index.js';
import { DesktopService } from '../../dist/packages/control/src/service.js';
import { PipeAuthenticator } from '../../dist/packages/control/src/pipe-auth.js';
import { dataDirectoryHash, endpointPath } from '../../dist/packages/control/src/pipe-server.js';
import { NativePipeServer, protectSecret } from '../../dist/packages/host/src/index.js';
import { ArtifactStore, Store } from '../../dist/packages/storage/src/index.js';
import type { TaskView } from '../../packages/kernel/src/index.js';
import type {
  UserMessageRecord,
  UserTaskState,
  UserTaskView,
} from '../../packages/contracts/src/user-task.js';
import type {
  UserMessageSearchPage,
  UserMessageSearchSource,
} from '../../packages/contracts/src/message-search.js';

const require = createRequire(import.meta.url);
type ReadGate = {
  method: string;
  matches: (params: unknown) => boolean;
  entered: Promise<void>;
  enter: () => void;
  released: Promise<void>;
  release: () => void;
  used: boolean;
  finished: boolean;
};
const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

test('native message search scans frozen public bodies, opens exact full originals and ignores late reads without execution or review authority', async () => {
  test.setTimeout(300000);
  const directory = mkdtempSync(join(tmpdir(), 'horae-message-search-'));
  const dataDir = join(directory, 'runtime'),
    key = randomBytes(32);
  let application: ElectronApplication | undefined, kernel: KernelClient | undefined;
  let service: DesktopService | undefined, server: NativePipeServer | undefined;
  let calls = 0,
    shutdownRequested = false;
  const gates: ReadGate[] = [];
  const readCalls: Array<{ method: string; params: unknown; result: unknown }> = [];
  const evidence = evidenceDirectory('message-search');
  const rootGoal =
    'ROOT_GOAL_ONLY_NEEDLE: preserve exact public bodies without advancing this task.';
  const assistantText =
    'ASSISTANT_ONLY_RESULT: this candidate remains unreviewed. SAME_PUBLIC_TEXT';
  const bulkText = (index: number) =>
    `# Public root message ${index}\nBULK_PUBLIC ${String(index).padStart(2, '0')}\n` +
    '正文 mixed text. '.repeat(650) +
    (index === 31 ? '\nDEEP_NEEDLE_AFTER_8K\n' : '\nOrdinary public body.\n') +
    'x'.repeat(20000) +
    '研'.repeat(2500);
  const seeded: Array<{ record: UserMessageRecord; text: string }> = [];
  const holdRead = (method: string, matches: ReadGate['matches']) => {
    const entered = deferred(),
      released = deferred();
    const gate: ReadGate = {
      method,
      matches,
      entered: entered.promise,
      enter: entered.resolve,
      released: released.promise,
      release: released.resolve,
      used: false,
      finished: false,
    };
    gates.push(gate);
    return gate;
  };
  const persistReadSummary = (name: string) =>
    writeFileSync(
      join(evidence, name),
      JSON.stringify(
        readCalls.map((call) => {
          const result = call.result as Partial<UserMessageSearchPage> & {
            size?: number;
            contentHash?: string;
          };
          return {
            method: call.method,
            params: call.params,
            taskId: result.taskId,
            query: result.query,
            itemCount: result.items?.length,
            scannedSources: result.scannedSources,
            scannedBytes: result.scannedBytes,
            complete: result.complete,
            total: result.total,
            catalogHash: result.catalogHash,
            newerMessagesAvailable: result.newerMessagesAvailable,
            size: result.size,
            contentHash: result.contentHash,
          };
        }),
        null,
        2,
      ),
    );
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
    const screenshot = await application!.evaluate(async ({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0]!;
      window.webContents.invalidate();
      await window.capturePage(undefined, { stayHidden: true });
      return {
        visible: window.isVisible(),
        png: (await window.capturePage(undefined, { stayHidden: true })).toPNG().toString('base64'),
      };
    });
    expect(screenshot.visible).toBe(false);
    writeFileSync(join(evidence, name + '.png'), Buffer.from(screenshot.png, 'base64'));
  };
  const authority = () => {
    const store = new Store(dataDir);
    try {
      return {
        records: store.db.prepare('SELECT kind,id,json FROM records ORDER BY kind,id').all(),
        receipts: store.db.prepare('SELECT id,hash,json FROM receipts ORDER BY id').all(),
        events: store.events(),
      };
    } finally {
      store.close();
    }
  };
  const openService = async () => {
    kernel = await KernelClient.open(dataDir);
    service = new DesktopService(kernel, dataDir, () => {}, undefined, true, {
      modelFetch: async () => {
        calls++;
        const proposal = JSON.stringify({
          version: 1,
          kind: 'candidate',
          message: assistantText,
          frontier: {
            summary: 'Only a prepared offline candidate.',
            nextSteps: [],
            unresolved: [],
          },
        });
        return new Response(
          [
            { type: 'response.output_text.delta', delta: proposal },
            {
              type: 'response.completed',
              response: {
                status: 'completed',
                model: 'offline-message-search',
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
            .map((value) => `data: ${JSON.stringify(value)}\n\n`)
            .join(''),
          { headers: { 'content-type': 'text/event-stream' } },
        );
      },
    });
  };
  try {
    await openService();
    await service!.handle('desktop.saveConnection', {
      id: 'message-model',
      provider: 'openai',
      model: 'offline-message-search',
      label: 'Offline public message search',
      apiKey: 'OFFLINE-FAKE-MESSAGE-SEARCH',
    });
    const zero = { numerator: 0, denominator: 1 };
    const priceProfile = {
      id: 'message-price',
      revision: 1,
      provider: 'openai' as const,
      model: 'offline-message-search',
      usageProfile: 'openai-responses-text-v1' as const,
      currency: 'USD' as const,
      unit: 'microUSD' as const,
      requestShape: 'text-single-standard-no-tools-v1' as const,
      rates: {
        input: zero,
        cachedInput: zero,
        output: zero,
        cacheWriteShort: zero,
        cacheWriteLong: zero,
      },
      fixedRequestMicroUsd: 10,
      inputTokenCeiling: 100000,
      outputTokenCeiling: 1000,
      provenance: {
        kind: 'user-configured' as const,
        reference: 'Offline fixture; no paid API or provider tariff claim.',
      },
    };
    const create = (title: string, goal: string) =>
      seedHistoricalTask(kernel!, {
        title,
        mode: 'general',
        goal,
        connectionId: 'message-model',
        connectionRevision: 1,
        budgetMicroUsd: 1000,
        maxOutputTokens: 1000,
        priceProfile,
      }) as Promise<TaskView>;
    const createdA = await create('Message search A', rootGoal),
      createdB = await create('Message search B', 'B_ONLY_GOAL_NEEDLE');
    const taskId = createdA.task.id;
    expect(createdB.task.id).not.toBe(taskId);
    const versioned = (await service!.handle('desktop.appendUserMessage', {
      taskId,
      expectedRevision: createdA.task.revision,
      message: 'Version anchor for current and historical body filters.',
    })) as TaskView;
    await service!.handle('desktop.startUserTask', {
      taskId,
      expectedRevision: versioned.task.revision,
      maxSteps: 1,
    });
    await service!.drain();
    const delivered = (await service!.handle('desktop.userTask', { taskId })) as UserTaskView;
    expect(delivered.run).toMatchObject({ state: 'STOPPED', reason: 'DELIVERED' });
    const retained = delivered.candidatePortfolio!.candidates.find(
      (item) => item.candidate.scopeId === null,
    )!.candidate;
    const prepared = delivered;
    expect(calls).toBe(1);
    expect(prepared.state.candidate).toBeNull();
    await kernel!.close();
    kernel = undefined;
    service = undefined;
    const store = new Store(dataDir),
      artifacts = new ArtifactStore(dataDir);
    try {
      store.transaction(() => {
        const state = store.getRecord('user-state', taskId) as UserTaskState;
        const add = (text: string, overrides: Partial<UserMessageRecord> = {}) => {
          const record: UserMessageRecord = {
            id: randomUUID(),
            taskId,
            sequence: state.nextMessageSequence++,
            role: 'user',
            kind: 'supplement',
            inputVersion: prepared.view.task.inputVersion,
            contractVersion: prepared.view.task.contractVersion,
            artifactHash: artifacts.put(text).hash,
            operationId: null,
            turnId: null,
            ...overrides,
          };
          store.putRecord('user-message', record.id, record);
          seeded.push({ record, text });
          return record;
        };
        add('HISTORICAL_PUBLIC_NEEDLE', { inputVersion: 1 });
        add('SAME_PUBLIC_TEXT');
        add('SAME_PUBLIC_TEXT');
        for (let index = 0; index < 36; index++) {
          add(bulkText(index), {
            role: 'assistant',
            kind: 'progress',
            operationId: retained.operationId,
            turnId: retained.turnId,
          });
          if (index % 3 === 0)
            add('EXCLUDED_SCOPE_NEEDLE: local reasoning.', {
              role: 'assistant',
              kind: 'progress',
              reasoningWorkUnitId: 'fixture-local-reasoning',
            });
        }
        for (const kind of ['tool', 'recall', 'cluster', 'invalid'] as const)
          add(`EXCLUDED_SCOPE_NEEDLE: ${kind} activity.`, { role: 'assistant', kind });
        // These are public persistence fixtures, not a claim that every body was produced by an SDK call.
        store.putRecord('user-state', taskId, state);
      });
    } finally {
      store.close();
    }
    expect(
      seeded
        .filter((item) => item.text.includes('BULK_PUBLIC'))
        .reduce((sum, item) => sum + Buffer.byteLength(item.text), 0),
    ).toBeGreaterThan(1024 * 1024);
    const deep = seeded.find((item) => item.text.includes('DEEP_NEEDLE_AFTER_8K'))!;
    expect(deep.text.indexOf('DEEP_NEEDLE_AFTER_8K')).toBeGreaterThan(8192);
    expect(deep.text.length).toBeLessThanOrEqual(32768);
    expect(Buffer.byteLength(deep.text)).toBeLessThanOrEqual(65536);
    await openService();
    // Explicit selection retains an artifact for the search fixture. It does
    // not reopen the delivered run or grant review authority.
    const reopened = (await service!.handle('desktop.userTask', { taskId })) as UserTaskView;
    await service!.handle('desktop.selectCandidate', {
      taskId,
      expectedRevision: reopened.view.task.revision,
      candidateId: retained.id,
      artifactHash: retained.artifactHash,
      reason: 'Explicit offline fixture selection for candidate-source search.',
    });
    const baseline = (await service!.handle('desktop.userTask', { taskId })) as UserTaskView;
    expect(baseline.state.candidate).toMatchObject({
      turnId: retained.turnId,
      artifactHash: retained.artifactHash,
    });
    expect(baseline.run).toMatchObject({
      id: delivered.run!.id,
      state: 'STOPPED',
      reason: 'DELIVERED',
    });
    expect(baseline.allowedActions).toMatchObject({ review: false, start: true });
    expect(baseline.reviews).toEqual(delivered.reviews);
    expect(baseline.view.budget).toEqual(reopened.view.budget);
    await service!.handle('desktop.initializeModelResources', {});
    let stableAuthority = authority();
    const identity = {
      protocolVersion: 1 as const,
      instanceId: randomUUID(),
      dataDirHash: dataDirectoryHash(dataDir),
      ownerEpoch: (await kernel!.info()).ownerEpoch,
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
      const result = await service!.handle(method, params);
      if (
        method === 'desktop.queryUserMessages' ||
        method === 'desktop.openUserMessageSearchSource'
      ) {
        readCalls.push({
          method,
          params: structuredClone(params),
          result: structuredClone(result),
        });
        const gate = gates.find(
          (item) => !item.used && item.method === method && item.matches(params),
        );
        if (gate) {
          gate.used = true;
          gate.enter();
          const timer = setTimeout(gate.release, 20000);
          try {
            await gate.released;
          } finally {
            clearTimeout(timer);
            gate.finished = true;
          }
        }
      }
      return result;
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
    await service!.handle('desktop.initializeModelResources', {});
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
    launched.process().once('exit', () => {
      for (const stream of launched.process().stdio) stream?.destroy();
    });
    const page = await launched.firstWindow();
    await launched.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]!.webContents.setBackgroundThrottling(false),
    );
    await expect
      .poll(() => page.evaluate(() => window.horae.getSnapshot().then((value) => value.backend)))
      .toBe('native-pipe');
    const welcomeDraft = page.getByLabel('任务目标', { exact: true });
    await welcomeDraft.fill('Welcome draft stays local during public message search.');
    await page.locator('.conversation-name').filter({ hasText: 'Message search A' }).click();
    const draft = page.getByLabel('后续补充消息', { exact: true });
    await draft.fill('Task A unsent draft; never submit from search.');
    const palette = page.getByRole('dialog', { name: '搜索与命令', exact: true });
    const search = palette.getByRole('searchbox');
    const group = palette.getByRole('region', { name: '当前对话搜索结果', exact: true });
    const searchMessages = async (query: string) => {
      if (!(await palette.count())) await page.keyboard.press('Control+k');
      await expect(palette).toBeVisible();
      await palette
        .getByRole('group', { name: '搜索分类', exact: true })
        .getByRole('button', { name: '文本', exact: true })
        .click();
      await search.fill(query);
    };
    await searchMessages('ROOT_GOAL_ONLY_NEEDLE');
    await expect(group.locator('[data-search-result]')).toHaveCount(1);
    await capture('root-goal-result');
    await group.getByRole('button', { name: '初始目标', exact: false }).click();
    const goalReader = page.getByRole('complementary', { name: '根目标', exact: true });
    await expect(goalReader).toBeVisible();
    expect(await goalReader.locator('.document-reader-source').textContent()).toBe(rootGoal);
    await expect(goalReader.getByLabel('搜索命中', { exact: true })).toHaveText(
      'ROOT_GOAL_ONLY_NEEDLE',
    );
    const rootArticle = page.locator(`[data-root-goal="${taskId}"]`);
    await expect(rootArticle).toHaveClass(/search-message-target/);
    await page.keyboard.press('Escape');
    await expect(goalReader).toHaveCount(0);
    await expect(rootArticle).toBeFocused();
    await expect(draft).toHaveValue('Task A unsent draft; never submit from search.');
    const query = async (text: string, extra: Record<string, unknown> = {}) =>
      page.evaluate((input) => window.horae.queryUserMessages(input), {
        taskId,
        query: text,
        limit: 20,
        ...extra,
      });
    const finish = async (first: UserMessageSearchPage): Promise<UserMessageSearchPage[]> => {
      const pages = [first];
      while (pages.at(-1)!.nextCursor) {
        expect(pages.length).toBeLessThan(12);
        const previous = pages.at(-1)!;
        const next = await query(previous.query, {
          role: previous.role,
          history: previous.history,
          cursor: previous.nextCursor!,
        });
        expect(next.catalogHash).toBe(first.catalogHash);
        expect(next.scannedSources).toBeGreaterThanOrEqual(previous.scannedSources);
        expect(next.scannedBytes).toBeGreaterThanOrEqual(previous.scannedBytes);
        pages.push(next);
      }
      expect(pages.at(-1)!.complete).toBe(true);
      expect(pages.at(-1)!.total).not.toBeNull();
      return pages;
    };
    const firstDeep = await query('DEEP_NEEDLE_AFTER_8K');
    expect(firstDeep.complete).toBe(false);
    expect(firstDeep.total).toBeNull();
    expect(firstDeep.scannedBytes).toBeLessThanOrEqual(1024 * 1024);
    expect(firstDeep.items).toHaveLength(0);
    const deepPages = await finish(firstDeep);
    const deepHits = deepPages.flatMap((item) => item.items);
    expect(deepPages.at(-1)!.total).toBe(1);
    expect(deepHits[0]!.source).toEqual({
      kind: 'MESSAGE',
      taskId,
      messageId: deep.record.id,
      sequence: deep.record.sequence,
      artifactHash: deep.record.artifactHash,
    });
    expect(deepHits[0]!.matchStart).toBe(deep.text.indexOf('DEEP_NEEDLE_AFTER_8K'));
    const original = await page.evaluate(
      (source) => window.horae.openUserMessageSearchSource({ source }),
      deepHits[0]!.source,
    );
    expect(original.text).toBe(deep.text);
    expect(original.size).toBe(Buffer.byteLength(deep.text));
    expect(original.contentHash).toBe(createHash('sha256').update(deep.text).digest('hex'));
    const excluded = await finish(await query('EXCLUDED_SCOPE_NEEDLE'));
    expect(excluded.flatMap((item) => item.items)).toHaveLength(0);
    expect(excluded.at(-1)!.total).toBe(0);
    const duplicatePages = await finish(await query('SAME_PUBLIC_TEXT', { role: 'user' }));
    const duplicates = duplicatePages.flatMap((item) => item.items);
    expect(duplicates).toHaveLength(2);
    expect(
      new Set(
        duplicates.map((item) => (item.source.kind === 'MESSAGE' ? item.source.messageId : 'goal')),
      ).size,
    ).toBe(2);
    const assistantPages = await finish(
      await query('ASSISTANT_ONLY_RESULT', { role: 'assistant', history: 'current-at-start' }),
    );
    expect(assistantPages.at(-1)!.total).toBe(1);
    expect(assistantPages.flatMap((item) => item.items)[0]!.role).toBe('assistant');
    expect(
      (await finish(await query('HISTORICAL_PUBLIC_NEEDLE', { history: 'current-at-start' }))).at(
        -1,
      )!.total,
    ).toBe(0);
    const historyPages = await finish(await query('HISTORICAL_PUBLIC_NEEDLE'));
    expect(historyPages.at(-1)!.total).toBe(1);
    expect(historyPages.flatMap((item) => item.items)[0]!.historicalAtStart).toBe(true);
    expect(authority()).toEqual(stableAuthority);
    await setInterfaceScale(page, 1.25);
    await searchMessages('DEEP_NEEDLE_AFTER_8K');
    const scanToEnd = async () => {
      const restart = group.getByRole('button', { name: '重新搜索当前对话', exact: true });
      const next = group.getByRole('button', { name: /^(继续扫描当前对话|载入更多匹配消息)$/ });
      let emptyCompletion: UserMessageSearchPage | undefined;
      await expect(restart).toBeEnabled();
      for (let count = 0; await next.count(); count++) {
        expect(count).toBeLessThan(10);
        const beforeContinue = readCalls.length;
        await next.click();
        await expect
          .poll(async () => {
            const completed = readCalls
              .slice(beforeContinue)
              .filter((call) => call.method === 'desktop.queryUserMessages')
              .at(-1)?.result as UserMessageSearchPage | undefined;
            if (completed?.complete && completed.total === 0) {
              emptyCompletion = completed;
              return true;
            }
            return restart.isEnabled().catch(() => false);
          })
          .toBe(true);
        if (emptyCompletion) break;
      }
      if (emptyCompletion) {
        // A completed empty scope is hidden; its actual final scan receipt still proves zero.
        expect(emptyCompletion.scannedSources).toBe(emptyCompletion.totalSources);
        expect(emptyCompletion.total).toBe(0);
        await expect(group).toHaveCount(0);
      } else await expect(group.getByText('扫描完成', { exact: true })).toBeVisible();
      await expect
        .poll(() => palette.evaluate((dialog) => dialog.contains(document.activeElement)))
        .toBe(true);
    };
    await scanToEnd();
    await expect(group.locator('[data-search-result]')).toHaveCount(1);
    await group
      .locator(`[data-search-result="message:${deep.record.id}:${deep.record.artifactHash}"]`)
      .click();
    const deepReader = page.getByRole('complementary', {
      name: `消息 #${deep.record.sequence}`,
      exact: true,
    });
    await expect(deepReader).toBeVisible();
    expect(await deepReader.locator('.document-reader-source').textContent()).toBe(deep.text);
    await expect(deepReader.getByLabel('搜索命中', { exact: true })).toHaveText(
      'DEEP_NEEDLE_AFTER_8K',
    );
    await expect(deepReader.getByLabel('搜索命中', { exact: true })).toBeInViewport();
    const readerBounds = await deepReader.boundingBox();
    expect(readerBounds).not.toBeNull();
    for (const control of [
      deepReader.getByRole('heading', { name: `消息 #${deep.record.sequence}`, exact: true }),
      deepReader.getByRole('button', { name: '关闭产物', exact: true }),
      deepReader.getByLabel('文档视图状态', { exact: true }),
    ]) {
      await expect(control).toBeInViewport();
      const bounds = await control.boundingBox();
      expect(bounds).not.toBeNull();
      expect(bounds!.x).toBeGreaterThanOrEqual(readerBounds!.x - 1);
      expect(bounds!.y).toBeGreaterThanOrEqual(readerBounds!.y - 1);
      expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(
        readerBounds!.x + readerBounds!.width + 1,
      );
      expect(bounds!.y + bounds!.height).toBeLessThanOrEqual(
        readerBounds!.y + readerBounds!.height + 1,
      );
    }
    const target = page.locator(`[data-message-id="${deep.record.id}"]`);
    await expect(target).toHaveAttribute('data-message-sequence', String(deep.record.sequence));
    await expect(target).toHaveAttribute('data-message-hash', deep.record.artifactHash);
    await expect(target).toHaveClass(/search-message-target/);
    await expect
      .poll(() =>
        target.evaluate((article) => {
          const scroll = article.closest('.chat-scroll')!,
            bounds = article.getBoundingClientRect(),
            viewport = scroll.getBoundingClientRect();
          return (
            bounds.top >= viewport.top - 2 &&
            bounds.top < viewport.bottom &&
            bounds.bottom > viewport.top
          );
        }),
      )
      .toBe(true);
    await capture('full-body-after-8k-and-exact-source');
    await setInterfaceScale(page, 0.9);
    await expect(deepReader.getByLabel('搜索命中', { exact: true })).toBeInViewport();
    await setInterfaceScale(page, 1);
    await expect(deepReader.getByLabel('搜索命中', { exact: true })).toBeInViewport();
    await page.keyboard.press('Control+k');
    await expect(palette).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(deepReader).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(deepReader).toHaveCount(0);
    await expect(target).toBeFocused();
    await page.getByRole('button', { name: '回到最新消息', exact: true }).click();
    await expect(page.locator('.search-message-target')).toHaveCount(0);
    await expect(draft).toHaveValue('Task A unsent draft; never submit from search.');
    await draft.fill('');
    const continueTask = page.getByRole('button', { name: '继续任务', exact: true });
    const accept = page.getByRole('button', { name: '确认完成此版本', exact: true });
    await expect(continueTask).toBeEnabled();
    await expect(accept).toHaveCount(0);
    await searchMessages('ASSISTANT_ONLY_RESULT');
    await scanToEnd();
    await group.locator('[data-search-result]').click();
    const assistant = baseline.messages.find(
      (item) => item.role === 'assistant' && item.turnId === retained.turnId,
    )!;
    const assistantReader = page.getByRole('complementary', {
      name: `消息 #${assistant.sequence}`,
      exact: true,
    });
    await expect(assistantReader).toBeVisible();
    expect(await assistantReader.locator('.document-reader-source').textContent()).toBe(
      assistantText,
    );
    await page.keyboard.press('Escape');
    await expect(assistantReader).toHaveCount(0);
    await expect(continueTask).toBeEnabled();
    await expect(accept).toHaveCount(0);
    const afterRead = (await service!.handle('desktop.userTask', { taskId })) as UserTaskView;
    expect(afterRead.allowedActions.review).toBe(false);
    expect(afterRead.reviews).toEqual(baseline.reviews);
    expect(afterRead.state.candidate).toEqual(baseline.state.candidate);
    await page.getByRole('button', { name: '回到最新消息', exact: true }).click();
    await draft.fill('Task A unsent draft; never submit from search.');
    expect(authority()).toEqual(stableAuthority);
    await searchMessages('SAME_PUBLIC_TEXT');
    await palette.getByLabel('消息发言者', { exact: true }).selectOption('user');
    await scanToEnd();
    await expect(group.locator('[data-search-result]')).toHaveCount(2);
    await palette.getByLabel('消息发言者', { exact: true }).selectOption('assistant');
    await scanToEnd();
    await expect(group.locator('[data-search-result]')).toHaveCount(1);
    await palette.getByLabel('消息发言者', { exact: true }).selectOption('all');
    await search.fill('HISTORICAL_PUBLIC_NEEDLE');
    await palette.getByLabel('消息版本范围', { exact: true }).selectOption('current-at-start');
    await scanToEnd();
    await expect(group.locator('[data-search-result]')).toHaveCount(0);
    await palette.getByLabel('消息版本范围', { exact: true }).selectOption('all');
    await scanToEnd();
    await expect(group.locator('[data-search-result]')).toHaveCount(1);
    await search.fill('EXCLUDED_SCOPE_NEEDLE');
    await scanToEnd();
    await expect(group.locator('[data-search-result]')).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(palette).toHaveCount(0);
    expect(authority()).toEqual(stableAuthority);
    await searchMessages('BULK_PUBLIC');
    const firstBulk = group.getByRole('button', { name: '重新搜索当前对话', exact: true });
    await expect(firstBulk).toBeEnabled();
    await expect(group.getByText('扫描尚未完成', { exact: true })).toBeVisible();
    const frozenFirst = readCalls
      .filter(
        (item) =>
          item.method === 'desktop.queryUserMessages' &&
          (item.params as { query: string }).query === 'BULK_PUBLIC',
      )
      .at(-1)!.result as UserMessageSearchPage;
    expect(frozenFirst.complete).toBe(false);
    expect(frozenFirst.total).toBeNull();
    const beforeAppend = (await service!.handle('desktop.userTask', { taskId })) as UserTaskView;
    await service!.handle('desktop.appendUserMessage', {
      taskId,
      expectedRevision: beforeAppend.view.task.revision,
      message: 'BULK_PUBLIC APPENDED_FROZEN_ONLY: visible only after an explicit refresh.',
    });
    stableAuthority = authority();
    await scanToEnd();
    await expect(group).toContainText('对话已更新，重新搜索可核对新增正文。');
    await expect(group.locator('[data-search-result]')).toHaveCount(36);
    await expect(group).not.toContainText('APPENDED_FROZEN_ONLY');
    const frozenEnd = readCalls
      .filter(
        (item) =>
          item.method === 'desktop.queryUserMessages' &&
          (item.params as { query: string }).query === 'BULK_PUBLIC',
      )
      .at(-1)!.result as UserMessageSearchPage;
    expect(frozenEnd.catalogHash).toBe(frozenFirst.catalogHash);
    expect(frozenEnd.maxSequence).toBe(frozenFirst.maxSequence);
    expect(frozenEnd.total).toBe(36);
    expect(frozenEnd.newerMessagesAvailable).toBe(true);
    await capture('frozen-scan-new-message-refresh');
    await firstBulk.click();
    await scanToEnd();
    await expect(group.locator('[data-search-result]')).toHaveCount(37);
    await expect(group).toContainText('APPENDED_FROZEN_ONLY');
    await page.keyboard.press('Escape');
    await expect(palette).toHaveCount(0);
    await expect(draft).toHaveValue('Task A unsent draft; never submit from search.');
    expect(authority()).toEqual(stableAuthority);
    const settleGate = async (gate: ReadGate) => {
      gate.release();
      await expect.poll(() => gate.finished).toBe(true);
      await page.evaluate(() => window.horae.getSnapshot());
      await page.evaluate(
        () =>
          new Promise<void>((done) =>
            requestAnimationFrame(() => requestAnimationFrame(() => done())),
          ),
      );
    };
    const delayedQuery = holdRead(
      'desktop.queryUserMessages',
      (input) => (input as { query: string }).query === 'LATE_OLD_QUERY',
    );
    await searchMessages('LATE_OLD_QUERY');
    await expect.poll(() => delayedQuery.used).toBe(true);
    await search.fill('ROOT_GOAL_ONLY_NEEDLE');
    await expect(search).toHaveValue('ROOT_GOAL_ONLY_NEEDLE');
    // The native host serializes frames. Let the old ACK go before expecting a later RPC;
    // the renderer must still discard the reply for its previous query generation.
    await settleGate(delayedQuery);
    await expect(search).toHaveValue('ROOT_GOAL_ONLY_NEEDLE');
    await expect(group.locator('[data-search-result]')).toHaveCount(1);
    await expect(group).toContainText('ROOT_GOAL_ONLY_NEEDLE');
    await page.keyboard.press('Escape');
    const delayedTask = holdRead(
      'desktop.queryUserMessages',
      (input) =>
        (input as { taskId: string; query: string }).taskId === taskId &&
        (input as { query: string }).query === 'ROOT_GOAL_ONLY_NEEDLE',
    );
    await searchMessages('ROOT_GOAL_ONLY_NEEDLE');
    await expect.poll(() => delayedTask.used).toBe(true);
    await page.keyboard.press('Escape');
    await page.locator('.conversation-name').filter({ hasText: 'Message search B' }).click();
    await settleGate(delayedTask);
    await expect(page.locator('.breadcrumb')).toContainText('Message search B');
    await draft.fill('Task B unsent draft must remain separate.');
    await searchMessages('B_ONLY_GOAL_NEEDLE');
    await expect(group.locator('[data-search-result]')).toHaveCount(1);
    await expect(search).toHaveValue('B_ONLY_GOAL_NEEDLE');
    await expect(group).toContainText('B_ONLY_GOAL_NEEDLE');
    await expect(group).not.toContainText('ROOT_GOAL_ONLY_NEEDLE');
    await page.keyboard.press('Escape');
    await expect(draft).toHaveValue('Task B unsent draft must remain separate.');
    await page.keyboard.press('Control+,');
    const settingsSearch = page.getByRole('searchbox', { name: '搜索设置分类', exact: true });
    await expect(settingsSearch).toBeVisible();
    await searchMessages('B_ONLY_GOAL_NEEDLE');
    await expect(group.locator('[data-search-result]')).toHaveCount(1);
    await group.locator('[data-search-result]').click();
    await expect(goalReader).toBeVisible();
    expect(await goalReader.locator('.document-reader-source').textContent()).toBe(
      'B_ONLY_GOAL_NEEDLE',
    );
    await expect(settingsSearch).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(draft).toHaveValue('Task B unsent draft must remain separate.');
    await page.locator('.conversation-name').filter({ hasText: 'Message search A' }).click();
    await expect(draft).toHaveValue('Task A unsent draft; never submit from search.');
    const activation = holdRead(
      'desktop.openUserMessageSearchSource',
      (input) =>
        (input as { source: UserMessageSearchSource }).source.kind === 'ROOT_GOAL' &&
        (input as { source: UserMessageSearchSource }).source.taskId === taskId,
    );
    await searchMessages('ROOT_GOAL_ONLY_NEEDLE');
    await group.locator('[data-search-result]').click();
    await expect.poll(() => activation.used).toBe(true);
    await expect(palette).toHaveCount(0);
    await page.keyboard.press('Control+k');
    await searchMessages('SAME_PUBLIC_TEXT');
    await expect(search).toHaveValue('SAME_PUBLIC_TEXT');
    await settleGate(activation);
    await scanToEnd();
    await expect(group.locator('[data-search-result]')).toHaveCount(3);
    await expect(palette).toBeVisible();
    await expect(search).toHaveValue('SAME_PUBLIC_TEXT');
    await expect(group.locator('[data-search-result]')).toHaveCount(3);
    await expect(goalReader).toHaveCount(0);
    await expect(page.locator('.search-message-target')).toHaveCount(0);
    await capture('reopened-search-rejects-late-activation');
    await page.keyboard.press('Escape');
    await expect(palette).toHaveCount(0);
    await expect(draft).toHaveValue('Task A unsent draft; never submit from search.');
    await page.keyboard.press('Control+n');
    await expect(welcomeDraft).toHaveValue(
      'Welcome draft stays local during public message search.',
    );
    await searchMessages('BULK_PUBLIC');
    // Querying without a confirmed chat hides its empty scope instead of rendering a placeholder.
    await expect(group).toHaveCount(0);
    await expect(group.locator('[data-search-result]')).toHaveCount(0);
    await page.keyboard.press('Escape');
    expect(calls).toBe(1);
    expect(authority()).toEqual(stableAuthority);
    persistReadSummary('native-read-summary.json');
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
    persistReadSummary('failure-read-summary.json');
    if (application) {
      try {
        await capture('failure-context');
      } catch {
        /* Preserve the original failure if the window has already closed. */
      }
    }
    throw error;
  } finally {
    for (const gate of gates) gate.release();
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
      !basename(directory).startsWith('horae-message-search-')
    )
      throw new Error('UNSAFE_TEST_CLEANUP');
    rmSync(directory, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  }
});
