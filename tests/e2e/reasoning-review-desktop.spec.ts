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
function response(provider: Provider, model: string, value: unknown) {
  const text = JSON.stringify(value),
    frames: unknown[] =
      provider === 'openai'
        ? [
            { type: 'response.output_text.delta', delta: text },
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
          ]
        : provider === 'anthropic'
          ? [
              {
                type: 'message_start',
                message: {
                  id: randomUUID(),
                  model,
                  role: 'assistant',
                  type: 'message',
                  content: [],
                  usage: {
                    input_tokens: 4,
                    output_tokens: 1,
                    cache_read_input_tokens: 0,
                    cache_creation_input_tokens: 0,
                    service_tier: 'standard',
                    speed: 'standard',
                    inference_geo: null,
                  },
                },
              },
              { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
              {
                type: 'message_delta',
                delta: { stop_reason: 'end_turn' },
                usage: { output_tokens: 2 },
              },
              { type: 'message_stop' },
            ]
          : [
              {
                modelVersion: model,
                candidates: [{ index: 0, content: { parts: [{ text }] }, finishReason: 'STOP' }],
                usageMetadata: {
                  promptTokenCount: 4,
                  candidatesTokenCount: 2,
                  totalTokenCount: 6,
                  cachedContentTokenCount: 0,
                  thoughtsTokenCount: 0,
                  toolUsePromptTokenCount: 0,
                  serviceTier: 'standard',
                  trafficType: 'ON_DEMAND',
                },
              },
            ];
  return new Response(
    frames
      .map(
        (event) =>
          `${provider === 'anthropic' ? `event: ${(event as { type: string }).type}\n` : ''}data: ${JSON.stringify(event)}\n\n`,
      )
      .join(''),
    { headers: { 'content-type': 'text/event-stream' } },
  );
}

test('three explicitly selected providers run two local review rounds, retain original reasoning and return a checked result to the same task', async () => {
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
    releaseCritic!: () => void;
  let heldArtifactHash: string | null = null,
    artifactHeld = false,
    releaseArtifactRead: (() => void) | null = null;
  const holdArtifactRead = () =>
    new Promise<void>((resolve) => {
      releaseArtifactRead = resolve;
    });
  let artifactReadGate: Promise<void> | null = null;
  const criticGate = new Promise<void>((resolve) => {
    releaseCritic = resolve;
  });
  const stages: string[] = [];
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
        if (body.model === 'r3-root') {
          rootCalls++;
          if (rootCalls === 2) expect(String(init?.body)).toContain('reasoningHandoffs');
          return response(
            'openai',
            'r3-root',
            proposal(
              'candidate',
              rootCalls === 1
                ? '原科研候选：采用结论前必须单独核对假设 A。'
                : '主线继续使用假设 A 下的条件结论，其他研究义务仍待核对。',
            ),
          );
        }
        const listed = (await service!.handle('desktop.listUserReasoning', {
          taskId,
        })) as UserReasoningList;
        const current = (await service!.handle('desktop.getUserReasoning', {
          taskId,
          workUnitId: listed.units.at(-1)!.workUnitId,
        })) as UserReasoningView;
        const execution = current.unit.executionState!;
        stages.push(`${provider}:${execution.phase}:${execution.round}`);
        if (execution.phase === 'SOLVE')
          return response(
            'openai',
            'r3-solver',
            proposal('candidate', '原始求解候选：保留假设 A，给出条件范围内的论证。', {
              reasoningReport: report,
            }),
          );
        if (execution.phase === 'CRITIQUE') {
          expect(provider).toBe('anthropic');
          if (execution.round === 1) await criticGate;
          return response(
            'anthropic',
            'r3-critic',
            proposal('review', `第 ${execution.round} 轮定向批判：确认 A 的适用边界。`, {
              review: {
                candidateTurnId: execution.actorCandidateRef!.turnId,
                candidateArtifactHash: execution.actorCandidateRef!.artifactHash,
                findings: [
                  {
                    id: 'scope-' + execution.round,
                    kind: 'QUESTION',
                    message: '保留 A 的前提性质，不要把它冒充已证明事实。',
                  },
                ],
              },
            }),
          );
        }
        expect(provider).toBe('google');
        return response(
          'google',
          'r3-synthesis',
          proposal(
            'candidate',
            `第 ${execution.round} 轮回应合成：保留原结论的假设 A，并明确其适用边界。`,
            {
              reasoningReport: report,
              reviewResponse: {
                reviewArtifactHash: execution.critiqueRef!.artifactHash,
                responses: [
                  {
                    id: 'scope-' + execution.round,
                    disposition: 'RETAIN',
                    reason:
                      '原候选已明确 A 为给定前提，保留这项条件；批判建议不自动成为反证或独立证明。',
                  },
                ],
              },
            },
          ),
        );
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
    await page.getByRole('button', { name: '查看待审阅候选 ↗', exact: true }).click();
    await expect.poll(() => artifactHeld).toBe(true);
    await expect(
      page.getByRole('button', { name: '查看待审阅候选 ↗', exact: true }),
    ).toBeDisabled();
    await page.getByRole('button', { name: '新建工作区标签', exact: true }).click();
    releaseArtifactRead!();
    artifactReadGate = null;
    heldArtifactHash = null;
    await expect(page.getByRole('region', { name: '新标签页工具', exact: true })).toBeVisible();
    await expect(page.getByRole('tab', { name: '保存的公开内容', exact: true })).toHaveCount(0);
    await openTaskPanel(page, '证据与验收');
    await expect(page.getByRole('button', { name: '查看待审阅候选 ↗', exact: true })).toBeEnabled();
    await page.getByRole('button', { name: '新建工作区标签', exact: true }).click();
    expect(rootCalls).toBe(1);
    await capture('workarea-launcher-tabs');
    await page.keyboard.press('Escape');
    await expect(page.getByRole('button', { name: '关闭工作面板', exact: true })).toHaveCount(0);
    await openTaskPanel(page, '证据与验收');
    await page.getByRole('button', { name: '查看待审阅候选 ↗', exact: true }).click();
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
    await startFixtureReasoning(page, {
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
    await page.getByRole('button', { name: '改为普通消息', exact: true }).click();
    await input.fill('');
    await expect.poll(() => stages.length).toBe(2);
    await expect(page.locator('.reasoning-status-line')).toContainText('定向批判');
    await expect(page.locator('.reasoning-status-line')).toContainText('第 1/2 轮');
    await capture('critic-round1');
    releaseCritic();
    await service.drain();
    const list = await page.evaluate(
      (taskId) => window.horae.listUserReasoning({ taskId }),
      taskId,
    );
    expect(list.total).toBe(1);
    const workUnitId = list.units[0]!.workUnitId;
    let unit = await page.evaluate(
      ({ taskId, workUnitId }) => window.horae.getUserReasoning({ taskId, workUnitId }),
      { taskId, workUnitId },
    );
    expect(stages).toEqual([
      'openai:SOLVE:1',
      'anthropic:CRITIQUE:1',
      'google:SYNTHESIZE:1',
      'anthropic:CRITIQUE:2',
      'google:SYNTHESIZE:2',
    ]);
    expect(unit.unit.executionState).toMatchObject({ phase: 'COMPLETE', round: 2 });
    expect(unit.unit.callsAllocated).toBe(5);
    expect(unit.usage.spent).toBe(5);
    expect(unit.unit.executionPlan).toMatchObject({
      solver: {
        modelBinding: { provider: 'openai', model: 'r3-solver' },
        priceProfile: { unit: 'modelCalls' },
      },
      critic: {
        modelBinding: { provider: 'anthropic', model: 'r3-critic' },
        priceProfile: { unit: 'modelCalls' },
      },
      synthesis: {
        modelBinding: { provider: 'google', model: 'r3-synthesis' },
        priceProfile: { unit: 'modelCalls' },
      },
    });
    expect(unit.unit.checks).toEqual([]);
    expect(unit.unit.executionState!.initialCandidateRef?.artifactHash).not.toBe(
      unit.unit.candidate?.artifactHash,
    );
    const details = page.getByRole('region', { name: '推理子过程详情', exact: true });
    await expect(details.getByRole('button', { name: '保存人工检查', exact: true })).toBeDisabled();
    await details.getByRole('button', { name: '查看完整推理候选与报告', exact: true }).click();
    await expect(details.getByLabel('公开推理报告', { exact: true })).toContainText('RETAIN');
    await expect(details.getByLabel('公开推理报告', { exact: true })).toContainText('scope-2');
    await capture('final-candidate');
    await details.getByLabel('人工检查结论', { exact: true }).selectOption('PASS');
    await details
      .getByLabel('检查范围与理由', { exact: true })
      .fill(
        '已看完整条件结论、定向批判及 RETAIN 理由；仅确认给定 A 的适用范围，不把模型互评当独立证明。',
      );
    await details.getByRole('button', { name: '保存人工检查', exact: true }).click();
    await details
      .getByLabel('交接说明', { exact: true })
      .fill('将 A 下的条件结论交回原科研主线，保留其余研究义务。');
    await details.getByRole('button', { name: '交回当前任务', exact: true }).click();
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
    const after = await page.evaluate((taskId) => window.horae.getUserTask({ taskId }), taskId);
    expect(after!.state.candidate).toEqual(before.state.candidate);
    expect(after!.root).toEqual(before.root);
    expect(after!.view.task.budgetUnit).toBe('modelCalls');
    expect(after!.view.budget).toMatchObject({ spent: 6, reserved: 0, unknown: 0 });
    expect(after!.view.operations).toHaveLength(6);
    expect(after!.view.operations.every((operation) => operation.actualCost === 1)).toBe(true);
    expect(after!.view.task.status).not.toBe('ACCEPTED');
    expect(after!.view.evidence).toEqual([]);
    expect(rootCalls).toBe(1);
    await page.getByRole('button', { name: '关闭工作面板', exact: true }).click();
    await page.getByRole('button', { name: '继续任务', exact: true }).click();
    await expect.poll(() => rootCalls).toBe(2);
    await service.drain();
    const final = await page.evaluate((taskId) => window.horae.getUserTask({ taskId }), taskId);
    expect(final!.view.budget).toMatchObject({ spent: 7, reserved: 0, unknown: 0 });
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
    releaseCritic();
    releaseArtifactRead?.();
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
