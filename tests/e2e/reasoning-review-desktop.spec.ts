import {
  openTaskPanel,
  selectDeliveredCandidate,
  startFixtureReasoning,
} from './helpers/model-lifecycle.js';
import { seedHistoricalTask } from '../helpers/desktop-resources.js';
import { test, expect, _electron as electron, type ElectronApplication } from '@playwright/test';
import { createRequire } from 'node:module';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, unlinkSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { KernelClient } from '../../dist/packages/kernel/src/index.js';
import { DesktopService } from '../../dist/packages/control/src/service.js';
import { PipeAuthenticator } from '../../dist/packages/control/src/pipe-auth.js';
import { dataDirectoryHash, endpointPath } from '../../dist/packages/control/src/pipe-server.js';
import { NativePipeServer, protectSecret } from '../../dist/packages/host/src/index.js';
import { createCallProfile } from '../../dist/packages/contracts/src/pricing.js';
import type { TaskView } from '../../packages/kernel/src/engine.js';
import type { UserTaskView } from '../../packages/contracts/src/user-task.js';
import type {
  UserReasoningList,
  UserReasoningView,
} from '../../packages/contracts/src/reasoning-assist.js';

const require = createRequire(import.meta.url);
type Provider = 'openai' | 'anthropic' | 'google';
const proposal = (kind: string, message: string, extra: Record<string, unknown> = {}) => ({
  version: 1,
  kind,
  message,
  frontier: { summary: message, nextSteps: [], unresolved: [] },
  ...extra,
});
function response(model: string, value: unknown) {
  const frames = [
    { type: 'response.output_text.delta', delta: JSON.stringify(value) },
    {
      type: 'response.completed',
      response: {
        status: 'completed',
        model,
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
  ];
  return new Response(frames.map((event) => 'data: ' + JSON.stringify(event) + '\n\n').join(''), {
    headers: { 'content-type': 'text/event-stream' },
  });
}

test('a saved sequential review runs its solver once and returns the inspected report to the same task', async () => {
  test.setTimeout(240000);
  const directory = mkdtempSync(join(tmpdir(), 'horae-reasoning-review-desktop-')),
    dataDir = join(directory, 'runtime'),
    key = randomBytes(32);
  let application: ElectronApplication | undefined,
    kernel: KernelClient | undefined,
    service: DesktopService | undefined,
    server: NativePipeServer | undefined;
  let taskId = '',
    rootCalls = 0,
    shutdownRequested = false,
    releaseSolver!: () => void;
  let heldArtifactHash: string | null = null,
    artifactHeld = false,
    releaseArtifactRead: () => void = () => {};
  const holdArtifactRead = () =>
    new Promise<void>((resolve) => {
      releaseArtifactRead = resolve;
    });
  let artifactReadGate: Promise<void> | null = null;
  const solverGate = new Promise<void>((resolve) => {
    releaseSolver = resolve;
  });
  const calls: string[] = [];
  let resumedPrompt = '';
  const solution = '原始求解候选：保留假设 A，给出条件范围内的论证。';
  const report = {
    result: 'RESOLVED_IN_SCOPE',
    claims: [{ id: 'scope-a', text: '仅在明确给定的假设 A 下使用本次条件结论。' }],
    assumptions: ['A 是明确给定的前提，未被模型意见升级为已验证事实。'],
    unresolved: [],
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
    const evidence = resolve(
      process.env.HORAE_E2E_EVIDENCE_ROOT ?? test.info().outputPath('evidence'),
      'reasoning-review',
    );
    mkdirSync(evidence, { recursive: true });
    writeFileSync(
      join(evidence, `horae-reasoning-review-${name}-r3.png`),
      Buffer.from(shot.png, 'base64'),
    );
  };
  try {
    kernel = await KernelClient.open(dataDir);
    service = new DesktopService(kernel, dataDir, () => {}, undefined, true, {
      modelFetch: async (url, init) => {
        const provider: Provider = String(url).includes('anthropic')
          ? 'anthropic'
          : String(url).includes('googleapis')
            ? 'google'
            : 'openai';
        const body = JSON.parse(String(init?.body));
        calls.push(provider + ':' + String(body.model));
        if (provider === 'openai' && body.model === 'r3-root') {
          rootCalls++;
          if (rootCalls === 2) resumedPrompt = String(init?.body);
          return response(
            'r3-root',
            proposal(
              'candidate',
              rootCalls === 1
                ? '原科研候选：采用结论前必须单独核对假设 A。'
                : '主线继续使用假设 A 下的条件结论，其他研究义务仍待核对。',
            ),
          );
        }
        // The saved plan's critic and synthesis seats are no longer dispatched.
        if (provider !== 'openai' || body.model !== 'r3-solver')
          throw new Error('Unexpected offline reasoning call: ' + calls.at(-1));
        await solverGate;
        return response('r3-solver', proposal('candidate', solution, { reasoningReport: report }));
      },
      modelRequestTimeoutMs: 120000,
    });
    for (const [id, provider] of [
      ['r3-root', 'openai'],
      ['r3-solver', 'openai'],
      ['r3-critic', 'anthropic'],
      ['r3-synthesis', 'google'],
    ] as const)
      await service.handle('desktop.saveConnection', {
        id,
        label: id,
        provider,
        model: id,
        apiKey: 'OFFLINE-FAKE-' + id,
      });
    const created = (await seedHistoricalTask(kernel!, {
      title: 'R3 三模型两轮推理验收',
      mode: 'research',
      goal: '保留假设 A 的条件性质，让独立的推理审阅过程给出可追溯的结论。',
      connectionId: 'r3-root',
      connectionRevision: 1,
      budgetMicroUsd: 20,
      maxOutputTokens: 1000,
      priceProfile: createCallProfile({
        id: 'root-calls',
        provider: 'openai',
        model: 'r3-root',
        inputTokenCeiling: 100000,
        maxOutputTokens: 1000,
      }),
    })) as TaskView;
    taskId = created.task.id;
    await service.handle('desktop.startUserTask', {
      taskId,
      expectedRevision: created.task.revision,
      maxSteps: 1,
    });
    await service.drain();
    await selectDeliveredCandidate(service, taskId);
    const before = (await service.handle('desktop.userTask', { taskId })) as UserTaskView;
    expect(before.state.candidate).not.toBeNull();
    const identity = {
      protocolVersion: 1 as const,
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
      const result = await service!.handle(method, params, mutationId);
      if (method === 'desktop.artifact' && params === heldArtifactHash && artifactReadGate) {
        artifactHeld = true;
        await artifactReadGate;
      }
      return result;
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
    await page.locator('.conversation-name').filter({ hasText: 'R3 三模型两轮推理验收' }).click();
    const input = page.getByLabel('后续补充消息', { exact: true });
    const overviewTrigger = page.getByRole('button', { name: '切换摘要面板', exact: true });
    const overview = page.getByRole('complementary', { name: '侧栏摘要', exact: true });
    await expect(page.locator('.conversation-tools')).toHaveCount(0);
    await overviewTrigger.click();
    await expect(overview).toBeVisible();
    await expect(overview.getByRole('button', { name: '打开子智能体', exact: true })).toContainText(
      '没有已开启的子代理',
    );
    await capture('overview-video2');
    await page.keyboard.press('Escape');
    await expect(overview).toHaveCount(0);
    await expect(overviewTrigger).toBeFocused();
    await overviewTrigger.click();
    await page.getByRole('button', { name: '打开工作面板', exact: true }).click();
    await expect(overview).toHaveCount(0);
    await expect(page.getByRole('button', { name: '关闭工作面板', exact: true })).toBeVisible();
    await expect(page.getByRole('region', { name: '新标签页工具', exact: true })).toBeVisible();
    expect(
      await page.evaluate(() =>
        Math.abs(
          document.querySelector('.dock-panel-header')!.getBoundingClientRect().top -
            document.querySelector('.topbar')!.getBoundingClientRect().top,
        ),
      ),
    ).toBeLessThan(1);
    await expect(page.getByRole('tab', { name: '新标签页', exact: true })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await page
      .getByRole('region', { name: '新标签页工具', exact: true })
      .getByRole('button', { name: /运行记录/ })
      .click();
    await expect(page.getByRole('tab', { name: '运行记录', exact: true })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await page.getByRole('button', { name: '新建工作区标签', exact: true }).click();
    await expect(page.getByRole('region', { name: '新标签页工具', exact: true })).toBeVisible();
    // A/B -> A -> hide -> reopen keeps A, rather than choosing the last-created B.
    await page.getByRole('tab', { name: '运行记录', exact: true }).click();
    await page.getByRole('button', { name: '关闭工作面板', exact: true }).click();
    await expect(page.getByRole('button', { name: '打开工作面板', exact: true })).toBeFocused();
    await page.getByRole('button', { name: '打开工作面板', exact: true }).click();
    await page.getByRole('menuitemradio', { name: /运行记录/, checked: true }).click();
    await expect(page.getByRole('tab', { name: '运行记录', exact: true })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await page.getByRole('tab', { name: '运行记录', exact: true }).click();
    await page.getByRole('button', { name: '关闭标签 运行记录', exact: true }).click();
    await expect(page.getByRole('tab', { name: '运行记录', exact: true })).toHaveCount(0);
    await expect(
      page.getByRole('tab', { name: '新标签页', exact: true, selected: true }),
    ).toBeFocused();
    // Delay an actual authorized original read after the service has produced it.
    // Local navigation stays usable and its later delivery cannot reopen the tab.
    heldArtifactHash = before.state.candidate!.artifactHash;
    artifactReadGate = holdArtifactRead();
    await openTaskPanel(page, '证据与验收');
    const currentAnswer = page
      .getByRole('complementary', { name: '证据与验收', exact: true })
      .getByRole('button', { name: '查看当前答复 ↗', exact: true });
    await currentAnswer.click();
    await expect.poll(() => artifactHeld).toBe(true);
    await expect(currentAnswer).toBeDisabled();
    await page.getByRole('button', { name: '新建工作区标签', exact: true }).click();
    releaseArtifactRead();
    artifactReadGate = null;
    heldArtifactHash = null;
    await expect(page.getByRole('region', { name: '新标签页工具', exact: true })).toBeVisible();
    await expect(page.getByRole('tab', { name: '保存的公开内容', exact: true })).toHaveCount(0);
    await openTaskPanel(page, '证据与验收');
    await expect(currentAnswer).toBeEnabled();
    await page.getByRole('button', { name: '新建工作区标签', exact: true }).click();
    expect(rootCalls).toBe(1);
    await capture('workarea-launcher-tabs');
    await page.keyboard.press('Escape');
    await expect(page.getByRole('button', { name: '关闭工作面板', exact: true })).toHaveCount(0);
    await openTaskPanel(page, '证据与验收');
    await currentAnswer.click();
    const reader = page.getByRole('complementary', { name: '保存的公开内容', exact: true });
    await expect(reader).toContainText('原科研候选');
    await expect(reader.getByRole('button', { name: '切换文档源码', exact: true })).toHaveAttribute(
      'aria-pressed',
      'false',
    );
    await expect(reader.getByRole('button', { name: '显示更改', exact: true })).toHaveCount(0);
    await reader.getByRole('button', { name: '切换文档源码', exact: true }).click();
    const originalCandidate = await page.evaluate(
      (hash) => window.horae.getArtifact(hash),
      before.state.candidate!.artifactHash,
    );
    expect(await reader.locator('.document-reader-source').textContent()).toBe(
      originalCandidate.content,
    );
    await reader.locator('.document-reader-info > summary').click();
    await expect(reader.locator('.document-reader-info')).toContainText(originalCandidate.hash);
    await expect(reader.locator('.document-reader-info')).toContainText(
      `${originalCandidate.size.toLocaleString()} bytes`,
    );
    await reader.locator('.document-reader-info > summary').click();
    await reader.getByRole('button', { name: '切换文档源码', exact: true }).click();
    await reader.getByRole('button', { name: '展开工作面板', exact: true }).click();
    await expect(reader.getByRole('button', { name: '返回工作对话', exact: true })).toBeVisible();
    await expect(input).toBeVisible();
    await expect(input).toHaveCount(1);
    const compactGeometry = await page.evaluate(() => {
      const composer = document.querySelector('.chat-composer')!.getBoundingClientRect();
      const panel = document.querySelector('.dock-panel-expanded')!.getBoundingClientRect();
      const container = document.querySelector('.chat-workspace')!.getBoundingClientRect();
      return {
        height: composer.height,
        left: composer.left,
        right: composer.right,
        panelLeft: panel.left,
        panelRight: panel.right,
        panelWidth: panel.width,
        containerWidth: container.width,
      };
    });
    expect(compactGeometry.height).toBeLessThan(65);
    expect(compactGeometry.left).toBeGreaterThan(compactGeometry.panelLeft);
    expect(compactGeometry.right).toBeLessThan(compactGeometry.panelRight);
    expect(Math.abs(compactGeometry.panelWidth - compactGeometry.containerWidth)).toBeLessThan(2);
    await capture('expanded-reader-video2');
    await reader.getByRole('button', { name: '返回工作对话', exact: true }).click();
    await expect(reader).toBeHidden();
    await expect(input).toBeVisible();
    await page.getByRole('button', { name: '打开工作面板', exact: true }).click();
    await page
      .getByRole('menu', { name: '已打开的标签页' })
      .getByRole('menuitemradio', { checked: true })
      .click();
    await expect(reader).toBeVisible();
    await expect(reader.getByRole('button', { name: '切换文档源码', exact: true })).toHaveAttribute(
      'aria-pressed',
      'false',
    );
    await reader.getByRole('button', { name: '展开工作面板', exact: true }).click();
    await input.fill('这份未发送的阅读批注在设置往返后仍保留。');
    await expect(page.getByRole('button', { name: '模型与协作模式', exact: true })).toBeVisible();
    await page.keyboard.press('Control+,');
    await expect(page.getByRole('searchbox', { name: '搜索设置分类' })).toBeVisible();
    await expect(input).toBeHidden();
    await expect(overviewTrigger).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(reader).toBeVisible();
    await expect(reader.getByRole('button', { name: '还原工作面板', exact: true })).toBeVisible();
    await expect(input).toHaveValue('这份未发送的阅读批注在设置往返后仍保留。');
    await page.keyboard.press('Escape');
    await expect(reader.getByRole('button', { name: '展开工作面板', exact: true })).toBeVisible();
    await expect(reader).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(reader).toHaveCount(0);
    const question = '以假设 A 为明确前提，保留原始路线，批判其适用边界并逐项回应。';
    await input.fill(question);
    await page.getByRole('button', { name: '添加上下文', exact: true }).click();
    await page.getByRole('menuitem', { name: /深入推理/ }).click();
    const dock = page.getByRole('complementary', { name: '深入推理', exact: true });
    await expect(page.getByRole('button', { name: '改为普通消息', exact: true })).toBeVisible();
    if (!(await dock.isVisible()))
      await page
        .locator('.reasoning-draft-chip')
        .getByRole('button', { name: '深入推理', exact: true })
        .click();
    await expect(dock).toBeVisible();
    await expect(dock.getByLabel('本次推理执行方式', { exact: true })).toHaveCount(0);
    const stage = (id: string, provider: 'openai' | 'anthropic' | 'google') => ({
      connectionId: id,
      connectionRevision: 1,
      maxOutputTokens: 1000,
      priceProfile: createCallProfile({
        id: id + '-calls',
        provider,
        model: id,
        inputTokenCeiling: 100000,
        maxOutputTokens: 1000,
      }),
    });
    // Finish the UI draft exercise before starting the historical API request.
    // Once submitted, the solver must reach its gate without a second UI action.
    await page.getByRole('button', { name: '改为普通消息', exact: true }).click();
    await input.fill('');
    await expect(input).toHaveValue('');
    expect(calls).toEqual(['openai:r3-root']);
    const submitted: UserReasoningView = await startFixtureReasoning(page, {
      taskId,
      question,
      maxCalls: 5,
      runPolicy: { maxSteps: 8 },
      execution: {
        kind: 'SEQUENTIAL_REVIEW',
        solver: stage('r3-solver', 'openai'),
        critic: stage('r3-critic', 'anthropic'),
        synthesis: stage('r3-synthesis', 'google'),
        rounds: 2,
        reason: 'Explicitly exercise the historical sequential review API',
      },
    });
    expect(submitted.unit.executionPlan).toBeUndefined();
    expect(submitted.unit.executionState).toBeUndefined();
    const workUnitId = submitted.unit.workUnitId;
    await expect
      .poll(() => calls, { timeout: 30_000 })
      .toEqual(['openai:r3-root', 'openai:r3-solver']);
    const status = page.locator('.reasoning-status-line');
    await expect(status).toHaveAttribute('data-pending-report-request', workUnitId);
    await expect(status).toContainText('正在深入推理');
    await expect(status).toContainText(question);
    await expect(status.locator('[data-icon="reasoning"][data-running]')).toBeVisible();
    const details = dock.getByRole('region', { name: '推理子过程详情', exact: true });
    await expect(details).toContainText('r3-solver');
    await expect(details).not.toContainText('定向批判');
    await capture('solver-running');
    releaseSolver();
    await service.drain();
    const list: UserReasoningList = await page.evaluate(
      (taskId) => window.horae.listUserReasoning({ taskId }),
      taskId,
    );
    expect(list.total).toBe(1);
    expect(list.units[0]!.workUnitId).toBe(workUnitId);
    const readUnit = (): Promise<UserReasoningView> =>
      page.evaluate(
        ({ taskId, workUnitId }) => window.horae.getUserReasoning({ taskId, workUnitId }),
        { taskId, workUnitId },
      );
    const unit = await readUnit();
    expect(calls).toEqual(['openai:r3-root', 'openai:r3-solver']);
    expect(unit.unit).toMatchObject({
      state: 'RETURNED',
      origin: 'MANUAL',
      callsAllocated: 1,
      waitReason: null,
      slot: {
        modelBinding: { provider: 'openai', model: 'r3-solver' },
        priceProfile: { unit: 'modelCalls' },
      },
      checks: [],
    });
    expect(unit.unit.executionState).toBeUndefined();
    expect(unit.unit.executionPlan).toBeUndefined();
    expect(unit.usage).toMatchObject({ spent: 1, reserved: 0, unknown: 0 });
    expect(unit.handoffs).toEqual([]);
    expect(unit.adoptions).toEqual([]);
    const candidate = unit.unit.candidate!;
    expect(candidate.artifactHash).not.toBe(before.state.candidate!.artifactHash);
    const originalReport = await page.evaluate(
      (hash) => window.horae.getArtifact(hash),
      candidate.reportArtifactHash,
    );
    expect(JSON.parse(originalReport.content)).toEqual(report);
    await expect(details.getByRole('button', { name: '保存人工检查', exact: true })).toHaveCount(0);
    const handoff = details.getByRole('button', { name: '交回当前任务', exact: true });
    await details
      .getByLabel('交接说明', { exact: true })
      .fill('将 A 下的条件结论交回原科研主线，保留其余研究义务。');
    await expect(handoff).toBeDisabled();
    await details.getByRole('button', { name: '查看完整推理候选与报告', exact: true }).click();
    const publicReport = details.getByLabel('公开推理报告', { exact: true });
    await expect(publicReport).toContainText(solution);
    await expect(publicReport).toContainText(report.claims[0]!.text);
    await expect(publicReport).toContainText(report.assumptions[0]!);
    await expect(handoff).toBeEnabled();
    await capture('final-candidate');
    await handoff.click();
    await details.getByLabel('当前任务如何使用结论', { exact: true }).selectOption('INCLUDE');
    await details
      .getByLabel('使用条件与理由', { exact: true })
      .fill('仅在明确前提 A 下使用该结论，原任务继续独立审阅。');
    await details.getByRole('button', { name: '记录结论处置', exact: true }).click();
    await expect(
      details.locator('.reasoning-handoff strong').filter({ hasText: '纳入当前任务' }),
    ).toBeVisible();
    await expect(details.getByRole('button', { name: '记录结论处置', exact: true })).toHaveCount(0);
    await capture('adopted');
    const adopted = await readUnit();
    expect(adopted.unit.candidate).toEqual(candidate);
    expect(adopted.unit.checks).toEqual([]);
    expect(adopted.handoffs).toHaveLength(1);
    expect(adopted.handoffs[0]).toMatchObject({
      reportArtifactHash: candidate.reportArtifactHash,
      candidateArtifactHash: candidate.artifactHash,
      consumerScopeId: 'root',
    });
    expect(adopted.adoptions).toHaveLength(1);
    expect(adopted.adoptions[0]).toMatchObject({
      handoffId: adopted.handoffs[0]!.id,
      decision: 'INCLUDE',
    });
    const after = await page.evaluate((taskId) => window.horae.getUserTask({ taskId }), taskId);
    expect(after!.state.candidate).toEqual(before.state.candidate);
    expect(after!.root).toEqual(before.root);
    expect(after!.view.task.budgetUnit).toBe('modelCalls');
    expect(after!.view.budget).toMatchObject({ spent: 2, reserved: 0, unknown: 0 });
    expect(after!.view.operations).toHaveLength(2);
    expect(after!.view.operations.every((operation) => operation.actualCost === 1)).toBe(true);
    expect(after!.view.task.status).not.toBe('ACCEPTED');
    expect(after!.view.evidence).toEqual([]);
    expect(rootCalls).toBe(1);
    await page.getByRole('button', { name: '关闭工作面板', exact: true }).click();
    await page.getByRole('button', { name: '继续任务', exact: true }).click();
    await expect.poll(() => rootCalls).toBe(2);
    await service.drain();
    const final = await page.evaluate((taskId) => window.horae.getUserTask({ taskId }), taskId);
    expect(calls).toEqual(['openai:r3-root', 'openai:r3-solver', 'openai:r3-root']);
    expect(resumedPrompt).toContain('reasoningHandoffs');
    expect(resumedPrompt).toContain(candidate.reportArtifactHash);
    expect(final!.view.budget).toMatchObject({ spent: 3, reserved: 0, unknown: 0 });
    expect(final!.view.task.id).toBe(taskId);
    expect(final!.view.task.mode).toBe('research');
    expect((await page.evaluate(() => window.horae.getSnapshot())).tasks).toHaveLength(1);
    const closed = launched.waitForEvent('close');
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
      await capture('failure').catch(() => {});
      console.error(
        'Sequential reasoning UI alerts:',
        await (await application.firstWindow()).locator('[role="alert"]').allTextContents(),
      );
    }
    throw error;
  } finally {
    releaseSolver();
    releaseArtifactRead();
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
      !basename(directory).startsWith('horae-reasoning-review-desktop-')
    )
      throw new Error('UNSAFE_TEST_CLEANUP');
    rmSync(directory, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  }
});
