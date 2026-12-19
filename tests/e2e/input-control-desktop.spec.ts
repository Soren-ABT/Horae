import { evidenceDirectory } from './helpers/evidence.js';
import {
  test,
  expect,
  _electron as electron,
  type ElectronApplication,
  type Page,
  type Locator,
} from '@playwright/test';
import { createRequire } from 'node:module';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { KernelClient } from '../../dist/packages/kernel/src/index.js';
import type { TaskView } from '../../packages/kernel/src/engine.js';
import type { ListActivityView } from '../../packages/contracts/src/activity.js';
import type { UserTaskView } from '../../packages/contracts/src/user-task.js';
import { canonicalJson } from '../../packages/contracts/src/index.js';
import type { PaperCard } from '../../packages/contracts/src/paper-search.js';

const require = createRequire(import.meta.url);
type InputHost = {
  running: ElectronApplication;
  page: Page;
  message: Locator;
  activity: ListActivityView;
  turnId: string;
  previousTurnId: string;
  evidence: string;
};

async function saveInputScreenshot(
  page: Page,
  running: ElectronApplication,
  path: string,
  clip?: { x: number; y: number; width: number; height: number } | null,
) {
  await page.evaluate(async () => {
    await document.fonts.ready;
    await Promise.all(
      document
        .getAnimations()
        .filter((animation) => animation.effect?.getTiming().iterations !== Infinity)
        .map((animation) => animation.finished.catch(() => {})),
    );
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
    );
  });
  const png = await running.evaluate(async ({ BrowserWindow }, box) => {
    const contents = BrowserWindow.getAllWindows()[0]!.webContents;
    const frame = await new Promise<Electron.NativeImage>((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('No offscreen Electron paint received')), 5000);
      contents.once('paint', (_event, _dirty, frame) => {
        clearTimeout(timer);
        resolve(frame);
      });
      contents.invalidate();
    });
    return (
      box
        ? frame.crop({
            x: Math.round(box.x),
            y: Math.round(box.y),
            width: Math.round(box.width),
            height: Math.round(box.height),
          })
        : frame
    )
      .toPNG()
      .toString('base64');
  }, clip ?? null);
  writeFileSync(path, Buffer.from(png, 'base64'));
}

test('paper results expand inline, paginate, save, open in a side tab and survive a reload', async () => {
  test.setTimeout(120_000);
  const examples = [
    ['Attention Is All You Need', 'Ashish Vaswani', 2017, '1706.03762'],
    ['Universal Transformers', 'Mostafa Dehghani', 2018, '1807.03819'],
    ['Adaptive Computation Time for Recurrent Neural Networks', 'Alex Graves', 2016, '1603.08983'],
    ['Deep Equilibrium Models', 'Shaojie Bai', 2019, '1909.01377'],
    ['Recurrent Independent Mechanisms', 'Anirudh Goyal', 2019, '1909.10893'],
    [
      'Transformer-XL: Attentive Language Models Beyond a Fixed-Length Context',
      'Zihang Dai',
      2019,
      '1901.02860',
    ],
  ] as const;
  const sample: Omit<PaperCard, 'taskId' | 'turnId'> = {
    id: 'literature-card',
    source: 'arXiv',
    query: '共享深度与循环计算',
    goal: '比较循环计算对序列建模的影响。',
    total: 216,
    createdAt: new Date().toISOString(),
    papers: Array.from({ length: 16 }, (_, i) => {
      const work = examples[i];
      return {
        id: 'arxiv:' + (work?.[3] ?? 'fixture-' + i),
        title: work?.[0] ?? '分页测试记录 ' + (i + 1),
        authors: work ? [work[1]] : [],
        venue: 'arXiv',
        year: work?.[2] ?? null,
        abstract: '界面示例，比较重复计算与不同深度下的表现。',
        citations: null,
        doi: null,
        pdf: work ? 'https://arxiv.org/pdf/' + work[3] : null,
        url: work ? 'https://arxiv.org/abs/' + work[3] : 'https://arxiv.org',
      };
    }),
    review: {
      summary:
        '通用 Transformer 在深度方向重复使用同一计算块，是这个问题最直接的阅读起点 [2]。可以先与标准 Transformer 的逐层变换作比较 [1]，再看自适应计算时间如何让不同输入使用不同数量的计算步骤 [3]。如果关注迭代是否必须持续到稳定状态，平衡模型提供了另一种建模思路 [4]。整理这些工作时，可分别记录参数是否共享、模型如何决定停止，以及实验对照是否匹配计算预算。',
      assessments: [
        { ordinal: 2, score: 94, reason: '直接讨论跨深度共享计算及自适应迭代。' },
        { ordinal: 3, score: 89, reason: '给出了随输入调整计算量的机制。' },
        { ordinal: 4, score: 82, reason: '描述固定点形式的深度计算。' },
      ],
    },
    receipts: {},
  };
  await withInputHost(
    false,
    async ({ page, running, evidence, message }) => {
      await message.fill('');
      const row = page.getByRole('region', { name: '论文检索 · 共享深度与循环计算', exact: true });
      const open = row.getByRole('button', { name: '显示论文检索结果' });
      await expect(open).toBeVisible();
      await open.click();
      await expect(row.locator('[data-paper-ordinal]')).toHaveCount(5);
      await saveInputScreenshot(
        page,
        running,
        join(evidence, 'paper-results-inline.png'),
        await row.boundingBox(),
      );
      await row.getByRole('button', { name: '展开综述' }).click();
      await expect(row.getByRole('button', { name: '收起综述' })).toBeVisible();
      await row.getByRole('button', { name: '再显示 10 篇' }).click();
      await expect(row.locator('[data-paper-ordinal]')).toHaveCount(15);
      await row.getByRole('button', { name: '相关性' }).click();
      await expect(row.locator('[data-paper-ordinal]').first()).toHaveAttribute(
        'data-paper-ordinal',
        '2',
      );
      await row.getByRole('button', { name: '第 2 篇详情' }).click();
      await row.getByRole('button', { name: '核查来源与相关性' }).click();
      await expect(row.getByText('arXiv 编号一致')).toBeVisible();
      await expect(row.getByText('摘要命中 循环计算', { exact: false })).toBeVisible();
      await row.getByRole('button', { name: '收录到资料库' }).click();
      await expect(
        row.getByRole('button', { name: '已收录到「研究项目 / 参考文献」' }),
      ).toBeVisible();
      await row.getByRole('button', { name: '全屏查看' }).click();
      const full = page.getByRole('dialog', { name: '全屏论文检索' });
      await expect(full.locator('[data-paper-ordinal]')).toHaveCount(16);
      await page.keyboard.press('Escape');
      await expect(full).toHaveCount(0);
      await row.getByRole('button', { name: '在侧栏标签页中打开检索结果' }).click();
      const dock = page.getByRole('region', { name: '论文检索标签页' });
      await expect(dock.locator('[data-paper-ordinal]')).toHaveCount(16);
      await expect(row.getByRole('button', { name: '已打开论文检索结果' })).toBeVisible();
      await expect(row.getByRole('table')).toHaveCount(0);
      await expect(
        dock.getByRole('heading', { name: '论文检索 · 共享深度与循环计算' }),
      ).toBeInViewport();
      const dockBounds = await dock.boundingBox();
      expect(dockBounds!.x).toBeGreaterThan((await page.locator('body').boundingBox())!.width / 2);
      await saveInputScreenshot(page, running, join(evidence, 'paper-results-sidebar.png'));
      await page.reload();
      await page.locator('.conversation-name').filter({ hasText: '研究资料检索' }).click();
      await expect(row.getByText('1 篇已收录到「研究项目 / 参考文献」')).toBeVisible();
      await page.getByRole('button', { name: '打开资料空间', exact: true }).click();
      await page.getByRole('button', { name: /研究项目 \/ 参考文献/ }).click();
      await expect(page.getByRole('button', { name: '返回全部资料' })).toBeVisible();
      await expect(
        page.locator('.library-results').getByText('Universal Transformers.md'),
      ).toBeVisible();
    },
    sample,
  );
});

async function withInputHost(
  paginated: boolean,
  use: (host: InputHost) => Promise<void>,
  paperCard?: Omit<PaperCard, 'taskId' | 'turnId'>,
) {
  // This is a renderer/isolated-preload test. Kernel/pipe authorization and
  // submission transactions are covered separately by real actor tests.
  const directory = mkdtempSync(join(tmpdir(), 'horae-input-renderer-'));
  const evidence = evidenceDirectory(paginated ? 'activity-keyboard' : 'input-control');
  let client: KernelClient | undefined, application: ElectronApplication | undefined;
  try {
    client = await KernelClient.open(join(directory, 'seed-runtime'));
    await client.request('connection.save', {
      expectedRevision: null,
      record: {
        id: 'fixture-connection',
        label: 'Offline renderer fixture',
        provider: 'openai',
        model: 'fixture-model',
        revision: 1,
        credentialRef: randomUUID(),
        verification: 'UNTESTED',
        deleted: false,
      },
    });
    const rate = { numerator: 1000000, denominator: 1 };
    const input = {
      mode: 'research',
      title: '停止与输入投递 · 离线界面验证',
      goal: 'Inspect source evidence.',
      hardConstraints: [{ id: 'evidence', text: 'Do not treat observations as proof.' }],
      connectionId: 'fixture-connection',
      connectionRevision: 1,
      budgetMicroUsd: 1000000,
      maxOutputTokens: 1000,
      priceProfile: {
        id: 'fixture-price',
        revision: 1,
        provider: 'openai',
        model: 'fixture-model',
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
        fixedRequestMicroUsd: 0,
        inputTokenCeiling: 10000,
        outputTokenCeiling: 1000,
        provenance: {
          kind: 'user-configured',
          reference: 'Offline renderer fixture, no API calls',
        },
      },
    };
    const taskId = randomUUID();
    const created = await client.request<{ result: TaskView }>('control.userCreate', {
      id: randomUUID(),
      hash: createHash('sha256')
        .update(canonicalJson({ method: 'Create', input }))
        .digest('hex'),
      taskId,
      input,
    });
    const task = await client.request<UserTaskView>('control.userTask', { taskId });
    const [reasoning, reasoningHistory, reasoningPolicy, reasoningTriggers, jobs, network] =
      await Promise.all([
        client.request('control.userReasoningList', { taskId, offset: 0, limit: 16 }),
        client.request('control.userReasoningHistory', { taskId, offset: 0, limit: 16 }),
        client.request('control.userReasoningPolicyGet', { taskId }),
        client.request('control.userReasoningTriggers', { taskId, offset: 0, limit: 16 }),
        client.request('control.userJobs', { taskId, limit: 20 }),
        client.request('control.userNetwork', { taskId, limit: 20 }),
      ]);
    await client.close();
    client = undefined;
    // Named UI fixture state, not a claim that an actual model ran.
    task.run = {
      id: 'current-run',
      taskId,
      inputVersion: 1,
      contractVersion: 1,
      state: 'ACTIVE',
      reason: null,
      maxSteps: 5,
      stepsAllocated: 1,
      runtimeOwnerEpoch: 1,
    };
    task.state.runId = 'current-run';
    task.state.nextMessageSequence = paginated ? 22 : 2;
    const turnId = randomUUID();
    const previousTurnId = randomUUID();
    task.messages = [
      {
        id: 'fixture-message',
        taskId,
        sequence: paginated ? 21 : 1,
        role: 'assistant',
        inputVersion: 1,
        contractVersion: 1,
        artifactHash: 'a'.repeat(64),
        operationId: null,
        turnId,
        kind: 'progress',
        excerpt: 'Offline renderer fixture observation.',
        truncated: false,
        historical: false,
        modelSource: null,
      },
    ];
    const newestMessage = task.messages[0]!;
    if (paperCard) {
      task.paperSearchTurnIds = [turnId];
      newestMessage.kind = 'tool';
      newestMessage.excerpt = '检索论文的标题和摘要。';
      task.view.task.title = '研究资料检索';
      task.root.goal = '帮我找几篇关于共享深度与循环计算的论文，看看哪些适合写进综述。';
    }
    if (paginated)
      task.messages.unshift(
        {
          ...newestMessage,
          id: 'earlier-reply',
          sequence: 1,
          turnId: previousTurnId,
          excerpt: 'Earlier observation.',
        },
        ...Array.from({ length: 19 }, (_, i) => ({
          ...newestMessage,
          id: 'follow-up-' + i,
          sequence: i + 2,
          role: 'user' as const,
          kind: 'supplement' as const,
          turnId: null,
          excerpt: 'Fixture follow-up ' + i,
        })),
      );
    task.totalMessages = task.messages.length;
    task.totalTools = paginated ? 2 : 1;
    task.allowedActions.pause = true;
    task.allowedActions.start = false;
    const activity: ListActivityView = {
      taskId,
      total: task.totalTools,
      running: 0,
      entries: [
        {
          id: randomUUID(),
          taskId,
          turnId,
          tool: 'workspace.edit',
          kind: 'file-edit',
          status: 'OK',
          target: null,
          startedAt: null,
          endedAt: null,
          durationMs: null,
          reason: null,
          files: Array.from({ length: 8 }, (_, index) => ({
            path: `notes/file-${index + 1}.md`,
            status: 'modified',
            added: 1,
            removed: 1,
            lines: 'exact',
          })),
        },
      ],
    };
    if (paginated)
      activity.entries.push({
        ...activity.entries[0]!,
        id: randomUUID(),
        turnId: previousTurnId,
        files: [],
      });
    const fixture = join(directory, 'renderer-fixture.json');
    writeFileSync(
      fixture,
      JSON.stringify({
        task,
        paperCards: paperCard ? [{ ...paperCard, taskId, turnId }] : [],
        activity,
        reasoning,
        reasoningHistory,
        reasoningPolicy,
        reasoningTriggers,
        jobs,
        network,
        snapshot: {
          tasks: [created.result],
          runtime: { node: 'fixture', sqlite: 'fixture', protocolVersion: 1, ownerEpoch: 1 },
          capabilities: {
            modelExecution: true,
            codeExecution: false,
            ultra: false,
            background: false,
            credentials: false,
          },
          connectionCount: 1,
          backend: 'stdio-preview',
          notice: 'Offline renderer fixture',
        },
        connections: [
          {
            id: 'fixture-connection',
            provider: 'openai',
            model: 'fixture-model',
            revision: 1,
            label: 'Offline renderer fixture',
            hasCredential: true,
            verification: 'UNTESTED',
          },
        ],
        executions: {
          grant: null,
          jobs: [],
          totalJobs: 0,
          nextAfterJobId: null,
          hasMore: false,
          budget: { jobsAllocated: 0, timeMsUsed: 0, timeMsReserved: 0 },
          allowedActions: { enable: false, revoke: false, cancel: false, reconcile: false },
        },
      }),
    );
    application = await electron.launch({
      executablePath: require('electron') as string,
      args: [resolve('tests/fixtures/renderer-input-host.cjs')],
      cwd: resolve('.'),
      env: {
        ...process.env,
        HORAE_RENDERER_FIXTURE: fixture,
        HORAE_ELECTRON_USER_DATA: join(directory, 'chromium'),
      },
    });
    const running = application;
    running.process().once('exit', () => {
      for (const stream of running.process().stdio) stream?.destroy();
    });
    const page = await running.firstWindow();
    await page.locator('.conversation-name').filter({ hasText: task.view.task.title }).click();
    const message = page.getByLabel('后续补充消息', { exact: true });
    await expect(message).toBeVisible();
    await message.fill('这份本机草稿尚未提交。');
    await use({ running, page, message, evidence, activity, turnId, previousTurnId });
  } finally {
    await application?.close();
    await client?.close();
    if (
      dirname(resolve(directory)) !== resolve(tmpdir()) ||
      !basename(directory).startsWith('horae-input-renderer-')
    )
      throw new Error('UNSAFE_CLEANUP');
    rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

test('reorders queued messages by drag, keyboard and priority controls in the composer', async () => {
  test.setTimeout(60_000);
  await withInputHost(false, async ({ running, page, message, evidence }) => {
    const list = page.getByRole('list', { name: '待发消息', exact: true });
    const previews = list.locator('.queued-input-preview');
    const samples = [
      '先列出实验真实输入与假设。',
      '整理对照实验中需要复查的原始数据。',
      '最后把实验说明补到项目文档。',
    ];
    for (const [index, text] of samples.entries()) {
      await message.fill(text);
      await message.press('Enter');
      await expect(previews).toHaveText(samples.slice(0, index + 1));
    }

    const handleAt = (position: number) =>
      list.getByRole('button', { name: `排序第 ${position} 条待发消息` });
    const dragBetween = async (from: number, to: number) => {
      const handle = handleAt(from);
      await expect(handle).toBeEnabled();
      await handle.hover();
      const start = (await handle.boundingBox())!;
      const end = (await handleAt(to).boundingBox())!;
      const x = start.x + start.width / 2;
      await page.mouse.down();
      await page.mouse.move(x, to < from ? end.y + 2 : end.y + end.height, { steps: 14 });
    };
    await dragBetween(3, 1);
    await expect(previews).toHaveText([samples[2]!, samples[0]!, samples[1]!]);
    await page.mouse.up();
    await expect
      .poll(() => running.evaluate(() => (globalThis as any).horaeInputFixture.queueOrder.length))
      .toBe(3);
    await page.reload();
    await expect(previews).toHaveText([samples[2]!, samples[0]!, samples[1]!]);

    await dragBetween(1, 3);
    await expect(previews).toHaveText(samples);
    await page.mouse.up();
    const firstHandle = handleAt(1);
    await expect(firstHandle).toBeEnabled();
    await firstHandle.press('ArrowDown');
    await expect(previews).toHaveText([samples[1]!, samples[0]!, samples[2]!]);
    await expect(handleAt(2)).toBeFocused();
    await list.getByRole('listitem').last().getByRole('button', { name: '优先发送' }).click();
    await expect(previews).toHaveText([samples[2]!, samples[1]!, samples[0]!]);
    const removeLast = list.getByRole('listitem').last().getByRole('button', { name: '移出队列' });
    await expect(removeLast).toBeEnabled();
    await page.mouse.move(8, 8);
    await page.evaluate(() => {
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    });
    await saveInputScreenshot(
      page,
      running,
      join(evidence, 'queued-input-order.png'),
      await page.locator('.chat-composer-width').boundingBox(),
    );

    await removeLast.click();
    await expect(previews).toHaveText([samples[2]!, samples[1]!]);
    await page.reload();
    await expect(previews).toHaveText([samples[2]!, samples[1]!]);
  });
});

test('production renderer keeps stop available during blocked reads and recovers a lost submission ACK without resending', async () => {
  await withInputHost(false, async ({ running, page, message, evidence }) => {
    await test.step('inspect a long activity list and return to the same reply', async () => {
      const group = page.getByRole('region', { name: '工具活动', exact: true });
      const header = group.getByRole('button', { name: '编辑了文件', exact: true });
      await expect(header).toHaveAttribute('aria-expanded', 'false');
      await header.click();
      await expect(group.getByRole('listitem')).toHaveCount(6);
      const more = group.getByRole('button', { name: '再显示 2 项' });
      await more.press('Enter');
      await expect(group.getByRole('listitem')).toHaveCount(8);
      const less = group.getByRole('button', { name: '收起其余记录' });
      await expect(less).toBeFocused();
      await less.press('Space');
      await expect(more).toBeFocused();
      await expect(group.getByRole('listitem')).toHaveCount(6);
      await header.click();
      await expect(group.getByRole('list')).toHaveCount(0);
      await expect(
        page.getByText('Offline renderer fixture observation.', { exact: true }),
      ).toBeVisible();
      await expect(message).toHaveValue('这份本机草稿尚未提交。');
    });
    await page.reload();
    await expect(message).toHaveValue('这份本机草稿尚未提交。');
    expect(
      await running.evaluate(
        () =>
          (globalThis as any).horaeInputFixture.calls.filter(
            (call: any) => call.method === 'submitUserMessage',
          ).length,
      ),
    ).toBe(0);

    await running.evaluate(() => {
      (globalThis as any).horaeInputFixture.hangSubmit = true;
      (globalThis as any).horaeInputFixture.holdReceiptReads = true;
      (globalThis as any).horaeInputFixture.holdInboxReads = true;
    });
    await message.fill('下一边界检查原始实验条件。');
    await page.getByRole('menuitem', { name: '视图菜单', exact: true }).click();
    await page.getByRole('menuitem', { name: '运行记录', exact: true }).click();
    await page.getByLabel('自动推进步数', { exact: true }).fill('3');
    await page.getByRole('button', { name: '下个边界应用并推进', exact: true }).click();
    await expect
      .poll(() => running.evaluate(() => (globalThis as any).horaeInputFixture.receipts.length))
      .toBe(1);
    await expect(
      page.locator('.composer-feedback').filter({ hasText: '正在发送消息' }),
    ).toBeVisible();
    await message.fill('等待回执期间写下的新草稿。');
    await page.reload();
    await expect(message).toHaveValue('等待回执期间写下的新草稿。');
    await page.getByRole('menuitem', { name: '视图菜单', exact: true }).click();
    await page.getByRole('menuitem', { name: '运行记录', exact: true }).click();
    await expect(page.getByLabel('自动推进步数', { exact: true })).toHaveValue('3');
    await expect(page.getByLabel('自动推进步数', { exact: true })).toBeDisabled();
    await expect(
      page.locator('.composer-feedback').filter({ hasText: '尚未确认发送' }),
    ).toBeVisible();
    await expect
      .poll(() =>
        page.getByText('Unexpected renderer fixture call:', { exact: false }).allTextContents(),
      )
      .toEqual([]);
    await running.evaluate(({ BrowserWindow }) => {
      const fixture = (globalThis as any).horaeInputFixture;
      // The inbox reads the same durable receipt while the individual read is unavailable.
      fixture.holdInboxReads = false;
      fixture.task.view.task.revision++;
      BrowserWindow.getAllWindows()[0]!.webContents.send('horae:changed');
    });
    const outbox = page.locator('.queued-input');
    await expect(outbox.getByRole('status')).toHaveText('1 条待发消息');
    await expect(
      page.locator('.composer-feedback').filter({ hasText: '尚未确认发送' }),
    ).toHaveCount(0);
    await expect(outbox.getByRole('listitem')).toHaveText('下一边界检查原始实验条件。');
    await page.reload();
    await expect(outbox.locator('.queued-input-preview')).toHaveText('下一边界检查原始实验条件。');
    await page.getByRole('menuitem', { name: '视图菜单', exact: true }).click();
    await page.getByRole('menuitem', { name: '运行记录', exact: true }).click();
    const submitted = await running.evaluate(() =>
      (globalThis as any).horaeInputFixture.calls.filter(
        (call: any) => call.method === 'submitUserMessage',
      ),
    );
    expect(submitted).toHaveLength(1);
    expect(submitted[0].args).toMatchObject({
      intent: 'QUEUE',
      expectedRunId: 'current-run',
      runPolicy: { maxSteps: 3 },
    });
    const geometry = await page.evaluate(() => ({
      overflow: document.documentElement.scrollWidth > innerWidth,
      inputBottom: document.querySelector('#followup-message')!.getBoundingClientRect().bottom,
      height: innerHeight,
    }));
    expect(geometry.overflow).toBe(false);
    expect(geometry.inputBottom).toBeLessThan(geometry.height);
    await saveInputScreenshot(page, running, join(evidence, 'submission-ui.png'));

    await outbox.getByRole('button', { name: '移出队列' }).focus();
    await running.evaluate(({ BrowserWindow }) => {
      const fixture = (globalThis as any).horaeInputFixture;
      fixture.receipts[0].status = 'APPLIED';
      fixture.task.view.task.revision++;
      BrowserWindow.getAllWindows()[0]!.webContents.send('horae:changed');
    });
    await expect(outbox).toHaveCount(0);
    await expect(message).toBeFocused();
    await expect(message).toHaveValue('等待回执期间写下的新草稿。');

    await page.getByRole('button', { name: '关闭工作面板', exact: true }).click();
    await page
      .locator('[data-message-id="fixture-message"]')
      .getByLabel('更多消息操作', { exact: true })
      .click();
    await page.getByRole('menuitem', { name: '查看原件', exact: true }).click();
    await expect
      .poll(() =>
        running.evaluate(() =>
          (globalThis as any).horaeInputFixture.calls.some(
            (call: any) => call.method === 'getArtifact',
          ),
        ),
      )
      .toBe(true);
    await page.getByRole('menuitem', { name: '视图菜单', exact: true }).click();
    await page.getByRole('menuitem', { name: '运行记录', exact: true }).click();
    await expect(page.getByRole('button', { name: '暂停后续推进', exact: true })).toBeEnabled();
    await page.getByRole('button', { name: '暂停后续推进', exact: true }).click();
    await expect(page.locator('.stop-feedback')).toContainText('目标执行已确认静止');
    const pause = await running.evaluate(() =>
      (globalThis as any).horaeInputFixture.calls.find(
        (call: any) => call.method === 'stopUserTask',
      ),
    );
    expect(pause.args).toMatchObject({ expectedRunId: 'current-run', action: 'PAUSE' });
    await page.getByRole('button', { name: '关闭工作面板', exact: true }).click();

    await running.evaluate(({ BrowserWindow }) => {
      const fixture = (globalThis as any).horaeInputFixture;
      fixture.task.run.state = 'ACTIVE';
      fixture.task.allowedActions.pause = true;
      fixture.staleOnNextStop = true;
      fixture.task.view.task.revision++;
      BrowserWindow.getAllWindows()[0]!.webContents.send('horae:changed');
    });
    await page.getByRole('menuitem', { name: '视图菜单', exact: true }).click();
    await page.getByRole('menuitem', { name: '运行记录', exact: true }).click();
    await expect(page.getByRole('button', { name: '暂停后续推进', exact: true })).toBeEnabled();
    await page.getByRole('button', { name: '取消任务', exact: true }).click();
    await expect(page.locator('.stop-feedback')).toContainText('未对后继执行发送停止');
    expect(await running.evaluate(() => (globalThis as any).horaeInputFixture.task.run.state)).toBe(
      'ACTIVE',
    );
    expect(
      await running.evaluate(() =>
        (globalThis as any).horaeInputFixture.calls.filter((call: any) =>
          ['appendUserMessage', 'startUserTask', 'cancelTask'].includes(call.method),
        ),
      ),
    ).toEqual([]);
    const readMethods = await running.evaluate(() =>
      (globalThis as any).horaeInputFixture.calls.map((call: any) => call.method),
    );
    expect(readMethods).toContain('readDesktop');
    expect(readMethods).not.toContain('getSnapshot');
    expect(readMethods).not.toContain('listNavigation');
  });
});

test('latest activity returns to the draft on an older page and respects other controls', async () => {
  await withInputHost(
    true,
    async ({ running, page, message, turnId, previousTurnId, activity }) => {
      await test.step('inspect the task-wide latest receipt without leaving an older message page', async () => {
        await page.getByRole('button', { name: '更早的消息' }).click();
        const history = page.locator('.chat-scroll');
        const old = history.getByText('Earlier observation.', { exact: true });
        await expect(old).toBeVisible();
        await expect(history.locator(`[data-activity-turn-id="${previousTurnId}"]`)).toBeVisible();
        await expect(history.locator(`[data-activity-turn-id="${turnId}"]`)).toHaveCount(0);
        await message.focus();
        await message.evaluate((input: HTMLTextAreaElement) => input.setSelectionRange(2, 5));
        await message.press('F4');
        const run = page.getByRole('region', { name: '执行活动', exact: true });
        const head = run.locator(`[data-activity-entry-id="${activity.entries[0]!.id}"] > button`);
        await expect(head).toBeFocused();
        await head.press('Enter');
        await expect(run.getByText('notes/file-8.md', { exact: true })).toBeVisible();
        await head.press('Escape');
        await expect(message).toBeFocused();
        await expect(message).toHaveValue('这份本机草稿尚未提交。');
        expect(
          await message.evaluate((input: HTMLTextAreaElement) => [
            input.selectionStart,
            input.selectionEnd,
          ]),
        ).toEqual([2, 5]);
        await expect(run).toHaveCount(0);
        await expect(old).toBeVisible();
        await page.getByRole('button', { name: '回到最新消息' }).click();
      });
      await test.step('leave modified keys and unrelated controls alone', async () => {
        await page.getByRole('menuitem', { name: '视图菜单', exact: true }).click();
        await page.getByRole('menuitem', { name: '运行记录', exact: true }).click();
        const steps = page.getByLabel('自动推进步数', { exact: true });
        await steps.press('F4');
        await expect(steps).toBeFocused();
        await message.focus();
        expect(
          await message.evaluate((input) => {
            return input.dispatchEvent(
              new KeyboardEvent('keydown', {
                key: 'F4',
                altKey: true,
                bubbles: true,
                cancelable: true,
              }),
            );
          }),
        ).toBe(true);
        await expect(message).toBeFocused();
        await page.getByRole('button', { name: '关闭工作面板', exact: true }).click();
      });
      await test.step('cancel a pending lookup before it can take focus', async () => {
        await running.evaluate(() => {
          (globalThis as any).horaeInputFixture.holdLatestActivity = true;
        });
        await message.focus();
        await message.press('F4');
        await expect
          .poll(() =>
            running.evaluate(
              () => typeof (globalThis as any).horaeInputFixture.releaseLatestActivity,
            ),
          )
          .toBe('function');
        await message.press('Escape');
        await running.evaluate(() => {
          const fixture = (globalThis as any).horaeInputFixture;
          fixture.holdLatestActivity = false;
          fixture.releaseLatestActivity();
        });
        // A subsequent completed IPC read puts us past delivery of the held reply.
        await page.evaluate(
          (id) => window.horae.listActivity({ taskId: id, limit: 2 }),
          activity.taskId,
        );
        await expect(message).toBeFocused();
      });
      await test.step('keep the draft focused when the task has no recorded tools', async () => {
        const reads = await running.evaluate(() => {
          const fixture = (globalThis as any).horaeInputFixture;
          fixture.activity.entries = [];
          return fixture.calls.filter(
            (call: any) => call.method === 'listActivity' && call.args.limit === 1,
          ).length;
        });
        await message.focus();
        expect(
          await message.evaluate((input) =>
            input.dispatchEvent(
              new KeyboardEvent('keydown', { key: 'F4', bubbles: true, cancelable: true }),
            ),
          ),
        ).toBe(true);
        await expect
          .poll(() =>
            running.evaluate(
              () =>
                (globalThis as any).horaeInputFixture.calls.filter(
                  (call: any) => call.method === 'listActivity' && call.args.limit === 1,
                ).length,
            ),
          )
          .toBe(reads + 1);
        await expect(message).toBeFocused();
        await expect(page.getByRole('region', { name: '执行活动', exact: true })).toHaveCount(0);
        await running.evaluate((_electron, entries) => {
          (globalThis as any).horaeInputFixture.activity.entries = entries;
        }, activity.entries);
      });
    },
  );
});
test('opening long code preserves the first lines until the reader returns to the latest reply', async () => {
  await withInputHost(false, async ({ running, page, evidence }) => {
    await running.evaluate(({ BrowserWindow }) => {
      const task = (globalThis as any).horaeInputFixture.task;
      const lines = Array.from({ length: 90 }, (_, i) => 'L' + (i + 1));
      task.messages[0].excerpt = [
        '这次记录如下。',
        '```text',
        ...lines,
        '```',
        '结论见下条。',
      ].join('\n');
      task.view.task.revision++;
      BrowserWindow.getAllWindows()[0]!.webContents.send('horae:changed');
    });
    const viewport = page.getByRole('region', { name: '主对话消息' });
    const toggle = viewport.locator('.code-block-fold');
    const latest = page.getByRole('button', { name: '回到最新', exact: true });
    const samples: Record<string, unknown> = {};
    const sample = async (stage: string) => {
      const point = await viewport.evaluate(async (node) => {
        await new Promise<void>((done) =>
          requestAnimationFrame(() => requestAnimationFrame(() => done())),
        );
        const box = node.getBoundingClientRect();
        const header = node.querySelector('.code-block-fold')!.getBoundingClientRect();
        // A folded code block releases its text nodes. Only an open block can
        // supply a range for the first three lines of this plain-text fixture.
        const code = node.querySelector('.code-block pre:not([hidden]) code');
        let firstLines: [number, number] | null = null;
        if (code) {
          const source = code.firstChild;
          if (!(source instanceof Text) || !source.data.startsWith('L1\nL2\nL3\nL4'))
            throw new Error('The open code block is missing the first lines of the fixture.');
          const text = document.createRange();
          text.setStart(source, 0);
          text.setEnd(source, source.data.indexOf('L4'));
          const first = text.getBoundingClientRect();
          firstLines = [first.top - box.top, first.bottom - box.top];
        }
        return {
          top: node.scrollTop,
          height: node.clientHeight,
          total: node.scrollHeight,
          remaining: node.scrollHeight - node.clientHeight - node.scrollTop,
          button: [header.top - box.top, header.bottom - box.top],
          firstLines,
        };
      });
      samples[stage] = point;
      writeFileSync(join(evidence, 'expansion-positions.json'), JSON.stringify(samples, null, 2));
      return point;
    };
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    const before = await sample('collapsed');
    expect(before.firstLines).toBeNull();
    expect(before.remaining).toBeLessThanOrEqual(2);
    await expect(latest).toHaveCount(0);
    for (const method of ['mouse', 'keyboard']) {
      if (method === 'mouse') await toggle.click();
      else await toggle.press('Enter');
      await expect(toggle).toHaveAttribute('aria-expanded', 'true');
      const opened = await sample(method);
      expect(opened.total - before.total).toBeGreaterThan(opened.height);
      expect(opened.top).toBeCloseTo(before.top, 0);
      expect(opened.button[0]).toBeCloseTo(before.button[0]!, 0);
      expect(opened.firstLines).not.toBeNull();
      expect(opened.firstLines![0]).toBeGreaterThanOrEqual(0);
      expect(opened.firstLines![1]).toBeGreaterThan(opened.firstLines![0]);
      expect(opened.firstLines![1]).toBeLessThan(opened.height);
      await expect(latest).toBeVisible();
      if (method === 'mouse') {
        await toggle.click();
        await expect(toggle).toHaveAttribute('aria-expanded', 'false');
        expect((await sample('closedAgain')).top).toBeCloseTo(before.top, 0);
      }
    }
    const append = async (message: string) => {
      await running.evaluate(({ BrowserWindow }, excerpt) => {
        const task = (globalThis as any).horaeInputFixture.task;
        const sequence = task.state.nextMessageSequence++;
        task.messages.push({
          ...task.messages[0],
          id: 'append-' + sequence,
          sequence,
          turnId: null,
          excerpt,
        });
        task.totalMessages++;
        task.view.task.revision++;
        BrowserWindow.getAllWindows()[0]!.webContents.send('horae:changed');
      }, message);
      await expect(viewport.getByText(message.split('\n')[0]!, { exact: false })).toHaveCount(1);
    };
    await append('正在阅读时追加的回复');
    expect((await sample('newReplyWhileReading')).top).toBeCloseTo(before.top, 0);
    await running.evaluate(() => {
      (globalThis as any).horaeInputFixture.previewChunks = ['正在生成第一段'];
    });
    const preview = viewport.getByLabel('回复预览', { exact: true });
    await expect(preview).toContainText('正在生成第一段');
    expect((await sample('previewWhileReading')).top).toBeCloseTo(before.top, 0);
    await latest.click();
    expect((await sample('returned')).remaining).toBeLessThanOrEqual(2);
    await running.evaluate(() => {
      (globalThis as any).horaeInputFixture.previewChunks.push('\n预览续写'.repeat(20));
    });
    await expect(preview).toContainText('预览续写');
    expect((await sample('streamWhileFollowing')).remaining).toBeLessThanOrEqual(2);
    await append('已恢复跟随后追加的回复' + '\n新行'.repeat(20));
    expect((await sample('newReplyWhileFollowing')).remaining).toBeLessThanOrEqual(2);
  });
});

test('chat table actions copy spreadsheet cells and return focus after expanded reading', async () => {
  await withInputHost(false, async ({ running, page, message }) => {
    const markdown = '| 项目 | 说明 |\n| --- | ---: |\n| **引语** | 发言人说"好" |\n| 空白 | |';
    await running.evaluate(({ BrowserWindow }, excerpt) => {
      const task = (globalThis as any).horaeInputFixture.task;
      task.messages[0].excerpt = excerpt;
      task.view.task.revision++;
      BrowserWindow.getAllWindows()[0]!.webContents.send('horae:changed');
    }, markdown);
    const frame = page.locator('.chat-table-frame');
    const actions = frame.locator('.chat-table-actions');
    const copy = frame.getByRole('button', { name: '复制表格' });
    const expand = frame.getByRole('button', { name: '展开表格' });
    await expect(frame.getByRole('table')).toHaveCount(1);
    await message.focus();
    await page.mouse.move(0, 0);
    await expect(actions).toHaveCSS('opacity', '0');
    await frame.hover();
    await expect(actions).toHaveCSS('opacity', '1');
    await expect(actions).toHaveAttribute('data-above', '');
    const cell = frame.getByRole('columnheader', { name: '说明' });
    const textY = await cell.evaluate((element) => {
      const range = document.createRange();
      range.selectNodeContents(element);
      return range.getBoundingClientRect().top;
    });
    const toolbar = await actions.boundingBox();
    expect(toolbar!.y + toolbar!.height).toBeLessThanOrEqual(textY);
    // Approach from the left, crossing the gap before entering the raised toolbar.
    const bounds = (await frame.boundingBox())!;
    await page.mouse.move(bounds.x + 24, bounds.y + bounds.height / 2);
    await page.mouse.move(toolbar!.x - 80, bounds.y - 8, { steps: 12 });
    await expect(actions).toHaveCSS('pointer-events', 'auto');
    const target = (await expand.boundingBox())!;
    await page.mouse.move(target.x + target.width / 2, target.y + target.height / 2, { steps: 5 });
    await page.mouse.down();
    await page.mouse.up();
    await expect(page.getByRole('dialog', { name: '展开的表格' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(expand).toBeFocused();
    // Exercise multiline cells and retained tabs independently of GFM's single-line syntax.
    await frame.getByRole('cell', { name: '空白' }).evaluate((element) => {
      const second = document.createElement('span');
      second.style.whiteSpace = 'pre';
      second.textContent = '第二行\t值';
      element.replaceChildren('第一行', document.createElement('br'), second);
    });
    await page.mouse.move(0, 0);
    await copy.focus();
    await expect(actions).toHaveCSS('opacity', '1');
    await copy.press('Enter');
    await expect(page.getByRole('status').filter({ hasText: '已复制表格' })).toBeVisible();
    expect(
      await running.evaluate(
        () =>
          (globalThis as any).horaeInputFixture.calls.findLast((c: any) => c.method === 'copyText')
            .args.text,
      ),
    ).toBe('项目\t说明\r\n引语\t"发言人说""好"""\r\n"第一行\n第二行\t值"\t');
    await page.keyboard.press('Tab');
    await expect(expand).toBeFocused();
    await expect(expand).toHaveCSS('outline-style', 'none');
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('dialog', { name: '展开的表格' });
    await expect(dialog.getByRole('columnheader', { name: '说明' })).toBeVisible();
    await expect(page.getByRole('table')).toHaveCount(1);
    await expect(dialog.getByRole('button', { name: '关闭表格' })).toBeFocused();
    await expect(dialog.getByRole('button', { name: '关闭表格' })).toHaveCSS(
      'outline-style',
      'none',
    );
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(expand).toBeFocused();
    await expect(frame.getByRole('table')).toHaveCount(1);
  });
});

test('expanding a long tool list keeps the first rows and their reply in place', async () => {
  await withInputHost(false, async ({ running, page, evidence }) => {
    await running.evaluate(({ BrowserWindow }) => {
      const fixture = (globalThis as any).horaeInputFixture;
      const entry = fixture.activity.entries[0];
      entry.files = Array.from({ length: 48 }, (_, i) => ({
        ...entry.files[0],
        path: 'notes/file-' + (i + 1) + '.md',
      }));
      fixture.task.view.task.revision++;
      BrowserWindow.getAllWindows()[0]!.webContents.send('horae:changed');
    });
    const viewport = page.getByRole('region', { name: '主对话消息' });
    const group = viewport.getByRole('region', { name: '工具活动', exact: true });
    const header = group.getByRole('button', { name: '编辑了文件', exact: true });
    await header.click();
    const more = group.getByRole('button', { name: '再显示 42 项' });
    await expect(more).toBeVisible();
    const measure = () =>
      group.evaluate(async (el) => {
        await new Promise<void>((done) =>
          requestAnimationFrame(() => requestAnimationFrame(() => done())),
        );
        const box = el.closest('.chat-scroll')!;
        const top = box.getBoundingClientRect().top;
        return {
          scroll: box.scrollTop,
          height: box.clientHeight,
          total: box.scrollHeight,
          title: el.querySelector('button')!.getBoundingClientRect().top - top,
          rows: [...el.querySelectorAll('li')]
            .slice(0, 3)
            .map((li) => li.getBoundingClientRect().top - top),
          toggle: el.querySelector('.text-button')!.getBoundingClientRect().top - top,
        };
      });
    const before = await measure();
    expect(before.total - before.height).toBeLessThanOrEqual(2);
    await more.press('Enter');
    await expect(group.getByRole('listitem')).toHaveCount(48);
    const after = await measure();
    writeFileSync(
      join(evidence, 'tool-list-positions.json'),
      JSON.stringify({ before, after }, null, 2),
    );
    expect(after.total - before.total).toBeGreaterThan(after.height);
    expect(after.scroll).toBeCloseTo(before.scroll, 0);
    expect(after.rows).toEqual(before.rows);
    expect(after.rows[0]).toBeGreaterThanOrEqual(0);
    expect(after.rows[2]).toBeLessThan(after.height);
    await expect(page.getByRole('button', { name: '回到最新', exact: true })).toBeVisible();
    await header.click();
    await expect(group.getByRole('list')).toHaveCount(0);
    expect(await viewport.evaluate((el) => el.scrollTop)).toBe(0);
    await expect(viewport.getByText('Offline renderer fixture observation.')).toBeInViewport();
  });
});
