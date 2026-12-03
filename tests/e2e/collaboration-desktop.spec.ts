import { openTaskPanel, selectDeliveredCandidate } from './helpers/model-lifecycle.js';
import { seedHistoricalTask } from '../helpers/desktop-resources.js';
import { test, expect, _electron as electron, type ElectronApplication } from '@playwright/test';
import { createRequire } from 'node:module';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, unlinkSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { KernelClient } from '../../dist/packages/kernel/src/index.js';
import { WorkProposalSchema } from '../../dist/packages/contracts/src/user-task.js';
import { createCallProfile } from '../../dist/packages/contracts/src/pricing.js';
import { DesktopService } from '../../dist/packages/control/src/service.js';
import { PipeAuthenticator } from '../../dist/packages/control/src/pipe-auth.js';
import { dataDirectoryHash, endpointPath } from '../../dist/packages/control/src/pipe-server.js';
import { NativePipeServer, protectSecret } from '../../dist/packages/host/src/index.js';
import type { TaskView } from '../../packages/kernel/src/index.js';
import type { UserTaskView, WorkProposal } from '../../packages/contracts/src/user-task.js';
import type { ConnectionSummary } from '../../packages/contracts/src/connections.js';
import type { DesktopApi } from '../../apps/desktop/src/shared/types.js';

const require = createRequire(import.meta.url);

/** Valid public proposals near the protocol cap; this tests rendering, not model reasoning quality. */
function fullLengthProposal(input: WorkProposal): WorkProposal {
  const proposal = structuredClone(input);
  proposal.frontier = {
    summary: 's'.repeat(8192),
    nextSteps: ['n'.repeat(8192), 'n'.repeat(8192), 'x'],
    unresolved: [],
  };
  let low = 1,
    high = 8192;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    proposal.frontier.nextSteps[2] = 'x'.repeat(middle);
    if (WorkProposalSchema.safeParse(proposal).success) low = middle;
    else high = middle - 1;
  }
  proposal.frontier.nextSteps[2] = 'x'.repeat(low);
  const checked = WorkProposalSchema.parse(proposal);
  expect(Buffer.byteLength(JSON.stringify(checked))).toBe(65536);
  return checked;
}

test('desktop sequential collaboration persists solve, directed review, pause and revision under one task budget', async () => {
  test.setTimeout(120000);
  const directory = mkdtempSync(join(tmpdir(), 'horae-collaboration-desktop-'));
  const dataDir = join(directory, 'runtime');
  const goal = '围绕同一个论证形成候选，再定向审阅并逐条回应。';
  const constraint = '保留原始问题；审阅意见不是独立验证，也不能抹去正确少数路线。';
  let application: ElectronApplication | undefined, kernel: KernelClient | undefined;
  let server: NativePipeServer | undefined, service: DesktopService | undefined;
  const key = randomBytes(32);
  let modelCalls = 0,
    shutdownRequested = false;
  let releaseReview!: () => void;
  const reviewGate = new Promise<void>((resolve) => {
    releaseReview = resolve;
  });
  const packets: Array<Record<string, any>> = [];
  const capture = async (name: string) => {
    await application!.evaluate(async ({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0]!;
      window.webContents.invalidate();
      await window.capturePage(undefined, { stayHidden: true });
    });
    const page = await application!.firstWindow();
    await page.evaluate(async () => {
      for (const animation of document.getAnimations()) animation.finish();
      await new Promise<void>((done) =>
        requestAnimationFrame(() => requestAnimationFrame(() => done())),
      );
    });
    const screenshot = await application!.evaluate(async ({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0]!;
      window.webContents.invalidate();
      await window.capturePage(undefined, { stayHidden: true });
      return (await window.capturePage(undefined, { stayHidden: true })).toPNG().toString('base64');
    });
    writeFileSync(
      test.info().outputPath(`horae-collaboration-${name}-m8.png`),
      Buffer.from(screenshot, 'base64'),
    );
    const archive = resolve(
      process.env.HORAE_E2E_EVIDENCE_ROOT ?? test.info().outputPath('evidence'),
      'collaboration',
    );
    mkdirSync(archive, { recursive: true });
    writeFileSync(join(archive, `collaboration-${name}.png`), Buffer.from(screenshot, 'base64'));
  };
  try {
    kernel = await KernelClient.open(dataDir);
    service = new DesktopService(kernel, dataDir, () => {}, undefined, true, {
      // Production SDK/accounting; only its outbound HTTP response is synthetic.
      modelFetch: async (_url, init) => {
        modelCalls++;
        const request = JSON.parse(String(init?.body));
        const packet = JSON.parse(
          request.input.split('\nBEGIN_TASK_PACKET\n')[1].split('\nEND_TASK_PACKET\n')[0],
        );
        packets.push(packet);
        const phase = packet.collaboration.phase;
        expect(phase).toBe(['SOLVE', 'REVIEW', 'REVISE'][modelCalls - 1]);
        expect(request.model).toBe(phase === 'REVIEW' ? 'offline-reviewer' : 'offline-primary');
        expect(JSON.stringify(packet)).toContain(goal);
        expect(JSON.stringify(packet)).toContain(constraint);
        let proposal: WorkProposal;
        const frontier = { summary: '保留主线与未决义务。', nextSteps: [], unresolved: [] };
        if (phase === 'SOLVE')
          proposal = {
            version: 1,
            kind: 'candidate',
            message: '主执行候选：保留条件 C，等待定向审阅。',
            frontier,
          };
        else if (phase === 'REVIEW') {
          expect(packet.collaboration.candidate.content).toContain('保留条件 C');
          await reviewGate;
          proposal = fullLengthProposal({
            version: 1,
            kind: 'review',
            message:
              '审阅意见：请求解释条件 C 的作用。<iframe src="https://example.invalid"></iframe><script>window.__collaborationInjected=true</script>' +
              'r'.repeat(32600),
            frontier,
            review: {
              candidateTurnId: packet.collaboration.candidate.turnId,
              candidateArtifactHash: packet.collaboration.candidate.artifactHash,
              findings: [
                {
                  id: 'condition-c',
                  kind: 'QUESTION',
                  message: '条件 C 是否确有必要？给出检查依据。',
                },
                ...Array.from({ length: 31 }, (_, index) => ({
                  id: `display-${index}`,
                  kind: 'SUPPORT' as const,
                  message: `REVIEW_BODY_${index}：离线公开意见长度检查，不是正确性证明。`,
                })),
              ],
            },
          });
        } else {
          expect(packet.collaboration.review.content).toContain('condition-c');
          proposal = fullLengthProposal({
            version: 1,
            kind: 'candidate',
            message:
              '修订候选：保留条件 C，并说明它防止边界反例。这是离线协议夹具，仍需独立核验。' +
              'c'.repeat(32700),
            frontier,
            reviewResponse: {
              reviewArtifactHash: packet.collaboration.review.artifactHash,
              responses: [
                {
                  id: 'condition-c',
                  disposition: 'RETAIN',
                  reason: '条件 C 在当前范围必要；保留它并补充说明，未把审阅者的疑问当成反证。',
                },
                ...Array.from({ length: 31 }, (_, index) => ({
                  id: `display-${index}`,
                  disposition: 'ACCEPT' as const,
                  reason: `DISPLAY_RESPONSE_${index}：保留这条公开长度夹具的来源。`,
                })),
              ],
            },
          });
        }
        const output = JSON.stringify(proposal);
        const inputTokens = Math.ceil(Buffer.byteLength(request.input) / 4);
        const outputTokens = Math.ceil(Buffer.byteLength(output) / 4);
        return new Response(
          [
            { type: 'response.output_text.delta', delta: output },
            {
              type: 'response.completed',
              response: {
                status: 'completed',
                model: request.model,
                service_tier: 'default',
                output: [],
                usage: {
                  input_tokens: inputTokens,
                  output_tokens: outputTokens,
                  total_tokens: inputTokens + outputTokens,
                  input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
                },
              },
            },
          ]
            .map((event) => `data: ${JSON.stringify(event)}\n\n`)
            .join(''),
          { headers: { 'content-type': 'text/event-stream' } },
        );
      },
    });
    const primary = (await service.handle('desktop.saveConnection', {
      id: 'primary',
      provider: 'openai',
      model: 'offline-primary',
      label: '主执行离线夹具',
      apiKey: 'OFFLINE-FAKE-A',
    })) as ConnectionSummary;
    const reviewer = (await service.handle('desktop.saveConnection', {
      id: 'reviewer',
      provider: 'openai',
      model: 'offline-reviewer',
      label: '审阅离线夹具',
      apiKey: 'OFFLINE-FAKE-B',
    })) as ConnectionSummary;
    const initial = (await seedHistoricalTask(kernel!, {
      mode: 'general',
      title: '额外审阅 · 离线协议验收',
      goal,
      hardConstraints: [{ id: 'root', text: constraint }],
      connectionId: primary.id,
      connectionRevision: primary.revision,
      budgetMicroUsd: 20,
      maxOutputTokens: 20000,
      priceProfile: createCallProfile({
        id: 'offline-primary-calls',
        provider: 'openai',
        model: primary.model,
        inputTokenCeiling: 100000,
        maxOutputTokens: 20000,
      }),
    })) as TaskView;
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
    await expect
      .poll(() => page.evaluate(() => window.horae.getSnapshot().then((value) => value.backend)))
      .toBe('native-pipe');
    await page.locator('.conversation-name').filter({ hasText: '额外审阅 · 离线协议验收' }).click();
    const draft = page.getByLabel('后续补充消息', { exact: true });
    await draft.fill('这份补充在保存审阅配置时保留。');
    await page.getByRole('button', { name: '模型与协作模式', exact: true }).click();
    await page.getByRole('menuitemcheckbox', { name: /额外审阅/ }).click();
    const panel = page.getByRole('region', { name: '额外审阅', exact: true });
    await panel.getByRole('combobox', { name: '审阅修订轮数', exact: true }).selectOption('1');
    await panel
      .getByLabel('审阅配置说明', { exact: true })
      .fill('对关键条件进行审阅，并允许主执行保留有依据的路线。');
    await panel
      .getByRole('combobox', { name: '模型连接', exact: true })
      .selectOption(JSON.stringify([reviewer.id, reviewer.revision]));
    for (const label of [
      '输入费率',
      '缓存读取费率',
      '输出费率',
      '每请求固定费用（USD）',
      '定价来源',
    ])
      await expect(panel.getByLabel(label, { exact: true })).toHaveCount(0);
    await panel.locator('.model-advanced summary').click();
    await panel.getByLabel('输出上限（tokens）', { exact: true }).fill('20000');
    await expect(panel.getByRole('button', { name: '保存审阅配置', exact: true })).toBeDisabled();
    await expect(panel.getByLabel('内部任务预算（USD）', { exact: true })).toHaveCount(0);
    await expect(panel.getByLabel('任务调用上限', { exact: true })).toHaveCount(0);
    await panel.getByRole('checkbox').check();
    await panel.getByRole('button', { name: '保存审阅配置', exact: true }).click();
    await expect(draft).toHaveValue('这份补充在保存审阅配置时保留。');
    const getState = () =>
      page.evaluate(
        (taskId) => (window as unknown as { horae: DesktopApi }).horae.getUserTask({ taskId }),
        initial.task.id,
      );
    let configured = await getState();
    expect(configured!.collaboration!.reviewer).toMatchObject({
      modelBinding: {
        connectionId: reviewer.id,
        connectionRevision: reviewer.revision,
        model: reviewer.model,
      },
      priceProfile: { unit: 'modelCalls' },
    });
    expect(configured!.view.budget).toEqual(initial.budget);
    expect(modelCalls).toBe(0);
    await openTaskPanel(page, '运行记录');
    await page.getByLabel('消息投递方式', { exact: true }).selectOption('save');
    await page.getByRole('button', { name: '保存为任务消息', exact: true }).click();
    await expect(draft).toHaveValue('');
    await page.getByLabel('消息投递方式', { exact: true }).selectOption('advance');
    await page.getByRole('spinbutton', { name: '自动推进步数', exact: true }).fill('3');
    await page.getByRole('button', { name: '关闭工作面板', exact: true }).click();
    await page.getByRole('button', { name: '继续任务', exact: true }).click();
    await expect.poll(() => modelCalls).toBe(2);
    const intermediate = await getState();
    expect(intermediate!.collaboration!.state.phase).toBe('REVIEW');
    expect(intermediate!.allowedActions.review).toBe(false);
    expect(intermediate!.state.candidate).toBeNull();
    await expect(page.getByRole('button', { name: '确认完成此版本', exact: true })).toHaveCount(0);
    await openTaskPanel(page, '运行记录');
    await page.getByRole('button', { name: '暂停后续推进', exact: true }).click();
    releaseReview();
    await expect.poll(async () => (await getState())!.run!.state).toBe('PAUSED');
    expect(modelCalls).toBe(2);
    await page.keyboard.press('Escape');
    await expect(page.getByRole('button', { name: '恢复任务', exact: true })).toBeEnabled();
    await page.getByRole('button', { name: '恢复任务', exact: true }).click();
    await selectDeliveredCandidate(service, initial.task.id);
    await expect(page.getByRole('region', { name: '候选结果决定', exact: true })).toContainText(
      '当前候选等待你的决定',
    );
    configured = await getState();
    expect(modelCalls).toBe(3);
    expect(configured!.collaboration!.state.phase).toBe('COMPLETE');
    expect(configured!.view.task.id).toBe(initial.task.id);
    expect(configured!.view.task.modelBinding).toEqual(initial.task.modelBinding);
    expect(configured!.view.budget.limit).toBe(initial.budget.limit);
    expect(configured!.view.task.budgetUnit).toBe('modelCalls');
    expect(configured!.view.budget).toMatchObject({ spent: 3, reserved: 0, unknown: 0 });
    expect(configured!.view.operations).toHaveLength(3);
    for (const operation of configured!.view.operations) expect(operation.actualCost).toBe(1);
    expect(configured!.view.evidence).toHaveLength(0);
    expect(configured!.root.hardConstraints).toEqual([{ id: 'root', text: constraint }]);
    expect(configured!.collaboration!.recentStages.map((stage) => stage.phase)).toEqual([
      'SOLVE',
      'REVIEW',
      'REVISE',
    ]);
    expect(JSON.stringify(packets[2])).toContain('condition-c');
    const approve = page.getByRole('button', { name: '确认完成此版本', exact: true });
    await expect(approve).toBeDisabled();
    const candidateHash = configured!.state.candidate!.artifactHash;
    const candidateArtifact = await page.evaluate(
      (hash) => window.horae.getArtifact(hash),
      candidateHash,
    );
    const candidateProposal = WorkProposalSchema.parse(JSON.parse(candidateArtifact.content));
    const reviewHash = candidateProposal.reviewResponse!.reviewArtifactHash;
    const reviewArtifact = await page.evaluate(
      (hash) => window.horae.getArtifact(hash),
      reviewHash,
    );
    const reviewProposal = WorkProposalSchema.parse(JSON.parse(reviewArtifact.content));
    expect(Buffer.byteLength(JSON.stringify(candidateProposal))).toBe(65536);
    expect(Buffer.byteLength(JSON.stringify(reviewProposal))).toBe(65536);
    expect(
      Buffer.byteLength(JSON.stringify(candidateProposal, null, 2)) +
        Buffer.byteLength(JSON.stringify(reviewProposal, null, 2)),
    ).toBeGreaterThan(131072);
    await openTaskPanel(page, '证据与验收');
    await page.getByRole('button', { name: '查看待审阅候选 ↗', exact: true }).click();
    const reader = page.getByRole('complementary', { name: '保存的公开内容', exact: true });
    const sourceToggle = reader.getByRole('button', { name: '切换文档源码', exact: true });
    await expect(sourceToggle).toHaveAttribute('aria-pressed', 'false');
    const displayed = reader.getByRole('region', { name: '文档预览内容', exact: true });
    await expect(displayed).toContainText('RETAIN');
    await expect(displayed).toContainText('条件 C 是否确有必要？给出检查依据。');
    await expect(displayed).toContainText('REVIEW_BODY_30');
    await expect(displayed).toContainText('DISPLAY_RESPONSE_30');
    expect(Buffer.byteLength((await displayed.textContent())!)).toBeGreaterThan(131072);
    await sourceToggle.click();
    expect(await reader.locator('pre.document-reader-source').textContent()).toBe(
      candidateArtifact.content,
    );
    await reader.getByText('文件信息与保存版本', { exact: true }).click();
    await expect(reader).toContainText(candidateHash);
    await expect(reader).toContainText(reviewHash);
    expect(
      await page.evaluate(
        () => (window as unknown as { __collaborationInjected?: boolean }).__collaborationInjected,
      ),
    ).toBeUndefined();
    await expect(page.locator('iframe')).toHaveCount(0);
    await sourceToggle.click();
    await expect(displayed).toContainText('REVIEW_BODY_30');
    await capture('review');
    await page.keyboard.press('Escape');
    await expect(approve).toBeEnabled();
    // Read both configuration and the immutable stage receipts through the normal IPC.
    for (const hash of [
      configured!.collaboration!.configArtifactHash,
      ...configured!.collaboration!.recentStages.map((stage) => stage.stageArtifactHash),
    ]) {
      const artifact = await page.evaluate(
        (value) => (window as unknown as { horae: DesktopApi }).horae.getArtifact(value),
        hash,
      );
      expect(artifact.content).toContain(initial.task.id);
    }
    await openTaskPanel(page, '模型与协作');
    await panel.locator(':scope > details > summary').click();
    await panel.locator('.collaboration-history-details > summary').click();
    const history = page.getByRole('region', { name: '完整审阅阶段历史', exact: true });
    await expect(history.locator('.collaboration-history > button')).toHaveCount(3);
    await history.getByRole('combobox', { name: '配置范围', exact: true }).selectOption('current');
    await history
      .getByRole('spinbutton', { name: '接续编号（可选）', exact: true })
      .fill(String(configured!.collaboration!.state.generation));
    await expect(history.locator('.collaboration-history > button')).toHaveCount(3);
    await history
      .getByRole('spinbutton', { name: '接续编号（可选）', exact: true })
      .fill(String(configured!.collaboration!.state.generation + 1));
    await expect(history).toContainText('此范围没有已提交的阶段记录。');
    await history.getByRole('spinbutton', { name: '接续编号（可选）', exact: true }).fill('');
    await history.getByRole('combobox', { name: '配置范围', exact: true }).selectOption('all');
    await expect(history.locator('.collaboration-history > button')).toHaveCount(3);
    await history.locator('.collaboration-history > button').first().click();
    await expect(
      page
        .getByRole('complementary', { name: '保存的公开内容', exact: true })
        .getByRole('region', { name: /^文档(?:预览|原文)内容$/ }),
    ).toContainText(initial.task.id);
    await page.keyboard.press('Escape');
    const firstPage = await page.evaluate(
      (taskId) =>
        (window as unknown as { horae: DesktopApi }).horae.getUserCollaborationStages({
          taskId,
          limit: 2,
        }),
      initial.task.id,
    );
    expect(firstPage.total).toBe(3);
    expect(firstPage.stages).toHaveLength(2);
    expect(firstPage.hasMore).toBe(true);
    const secondPage = await page.evaluate(
      ({ taskId, afterOrdinal }) =>
        (window as unknown as { horae: DesktopApi }).horae.getUserCollaborationStages({
          taskId,
          afterOrdinal,
          limit: 2,
        }),
      { taskId: initial.task.id, afterOrdinal: firstPage.nextAfterOrdinal! },
    );
    expect(secondPage.stages).toHaveLength(1);
    expect(secondPage.hasMore).toBe(false);
    expect([...firstPage.stages, ...secondPage.stages].map((stage) => stage.ordinal)).toEqual([
      1, 2, 3,
    ]);
    expect((await getState())!.view).toEqual(configured!.view);
    expect(modelCalls).toBe(3);
    await openTaskPanel(page, '模型与协作');
    await page.evaluate(async () => {
      for (const animation of document.getAnimations()) animation.finish();
      const details = document.querySelector<HTMLDetailsElement>('.task-collaboration > details')!;
      details.open = true;
      document.querySelector('.task-collaboration')!.scrollIntoView({ block: 'start' });
      await new Promise<void>((done) =>
        requestAnimationFrame(() => requestAnimationFrame(() => done())),
      );
    });
    await capture('workspace');
    await page.getByRole('button', { name: '关闭工作面板', exact: true }).click();
    await approve.click();
    await expect.poll(async () => (await getState())!.view.task.status).toBe('ACCEPTED');
    await expect(page.getByRole('region', { name: '候选结果决定', exact: true })).toHaveCount(0);
    await expect(draft).toBeVisible();
    const accepted = (await getState())!;
    expect(accepted.view.task.status).toBe('ACCEPTED');
    expect(accepted.reviews.at(-1)).toMatchObject({
      artifactHash: candidateHash,
      decision: 'APPROVE',
      assurance: 'human-review-not-automated-proof',
    });
    const closed = application.waitForEvent('close');
    try {
      await page.evaluate(() =>
        (window as unknown as { horae: DesktopApi }).horae.shutdownAndExit(),
      );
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
  } finally {
    releaseReview?.();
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
      !basename(directory).startsWith('horae-collaboration-desktop-')
    )
      throw new Error('UNSAFE_TEST_CLEANUP');
    rmSync(directory, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  }
});
