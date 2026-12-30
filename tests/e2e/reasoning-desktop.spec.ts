import { openTaskPanel, selectDeliveredCandidate } from './helpers/model-lifecycle.js';
import { setInterfaceScale } from './helpers/interface-scale.js';
import { electronProcessExit } from './helpers/electron-process.js';
import { seedHistoricalTask } from '../helpers/desktop-resources.js';
import { test, expect, _electron as electron, type ElectronApplication } from '@playwright/test';
import { createRequire } from 'node:module';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, writeFileSync, unlinkSync, existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { KernelClient } from '../../dist/packages/kernel/src/index.js';
import { DesktopService } from '../../dist/packages/control/src/service.js';
import { PipeAuthenticator } from '../../dist/packages/control/src/pipe-auth.js';
import { dataDirectoryHash, endpointPath } from '../../dist/packages/control/src/pipe-server.js';
import { NativePipeServer, protectSecret } from '../../dist/packages/host/src/index.js';
import type { TaskView } from '../../packages/kernel/src/engine.js';
import type { UserTaskView } from '../../packages/contracts/src/user-task.js';

const require = createRequire(import.meta.url);
function proposal(kind: string, message: string, extra: Record<string, unknown> = {}) {
  return {
    version: 1,
    kind,
    message,
    frontier: { summary: message, nextSteps: [], unresolved: [] },
    ...extra,
  };
}
function response(value: unknown) {
  return new Response(
    [
      { type: 'response.output_text.delta', delta: JSON.stringify(value) },
      {
        type: 'response.completed',
        response: {
          status: 'completed',
          model: 'offline-r1-reasoner',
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
}

test('desktop settings govern sealed bilateral rounds and send the shared conclusion to the main conversation', () =>
  runDialogue('manual'));
test('a last-round correction appears once in the conversation and reaches the parent with its review status', () =>
  runDialogue('late-correction'));
test('the main conversation automatically dispatches two reasoning seats for a normal follow-up and consumes their report', () =>
  runDialogue('automatic'));

async function runDialogue(entry: 'manual' | 'late-correction' | 'automatic') {
  test.setTimeout(180000);
  const automatic = entry === 'automatic';
  const lateInput = entry === 'late-correction';
  const directory = mkdtempSync(join(tmpdir(), 'horae-reasoning-desktop-'));
  const dataDir = join(directory, 'runtime');
  const key = randomBytes(32);
  let processExited: Promise<void> | undefined;
  let application: ElectronApplication | undefined,
    kernel: KernelClient | undefined,
    server: NativePipeServer | undefined,
    service: DesktopService | undefined;
  let calls = 0,
    shutdownRequested = false;
  let observedTask: string | undefined;
  let reviewing = false;
  let releaseReview!: () => void;
  const reviewGate = new Promise<void>((resolve) => {
    releaseReview = resolve;
  });
  const question = '在实数 x 的前提下，独立检查中间界 x² ≥ 0，并明确其适用条件。';
  const intent = {
    purpose: 'DIAGNOSE',
    subject: '平方的非负性',
    deliverable: '核对非负性的适用域',
    stageGoal: 'EVALUATION',
    requirements: ['说明实数域条件'],
  };
  const correction = [
    '补充一个反例：我的变量其实允许取虚数 i，所以平方可以是 −1。',
    '论文里的 x 代表测量得到的复振幅。记录时保留了实部和虚部，后续也会用二者的相位关系。',
    '如果你们决定只讨论实数，请写清楚是在哪个步骤取了实部，以及这个操作对原目标函数有什么影响。',
    '另一种情况是模型实际需要的是模平方，这个值确实非负，但对应的表达式应为 x 与其共轭的乘积。',
    '例如同样取 x = i，普通平方给出 −1，模平方给出 1，二者会给优化器完全不同的约束。',
    '请在最后答复中保留这个具体取值，说明需要我确认哪一种物理量，再决定能否把下界带入下一阶段。',
  ].join('');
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
    writeFileSync(
      test.info().outputPath(`horae-reasoning-${name}-r1.png`),
      Buffer.from(shot.png, 'base64'),
    );
  };
  try {
    kernel = await KernelClient.open(dataDir);
    service = new DesktopService(kernel, dataDir, () => {}, undefined, true, {
      modelFetch: async (_url, init) => {
        const body = JSON.parse(String(init?.body));
        const prompt = String(body.input);
        calls++;
        if (prompt.includes('\nBEGIN_TASK_PACKET\n')) {
          const packet = JSON.parse(
            prompt.split('\nBEGIN_TASK_PACKET\n')[1]!.split('\nEND_TASK_PACKET\n')[0]!,
          );
          if (calls === 1) {
            expect(packet.dialogueReports).toBeUndefined();
            return response(proposal('candidate', '原科研候选等待核对实数平方的非负性。'));
          }
          if (automatic && calls === 2) {
            expect(packet.dialogueReports).toBeUndefined();
            expect(JSON.stringify(packet)).toContain(question);
            return response(
              proposal('request_reasoning', '需要判断定义域能否支持这个下界。', {
                requestReasoning: {
                  question,
                  reason: '变量可否取非实数决定论文能否保留这个下界。',
                  premiseVersion: packet.dialogueRequest.consumer.premiseVersion,
                  dialogue: {
                    purpose: intent.purpose,
                    dependsOnResult: true,
                    intent,
                    alternatives: ['实数范围保留平方非负下界', '允许非实输入时撤下这个下界'],
                  },
                },
              }),
            );
          }
          const handoff = packet.dialogueReports[0];
          if (lateInput) {
            expect(handoff.report).toMatchObject({
              limitReason: 'UNREVIEWED_INPUT',
              decisions: [],
              accepted: [],
              supplements: [correction],
            });
            return response(
              proposal(
                'candidate',
                '你补充的 i² = −1 推翻了对复数使用该下界的说法。两席尚未复核这项更正。',
                {
                  dialogueUse: {
                    workUnitId: handoff.workUnitId,
                    reportArtifactHash: handoff.reportArtifactHash,
                    decision: 'QUALIFIED',
                    refs: [],
                    reason: '用户更正了定义域。',
                    unreviewedInputIds: handoff.report.unreviewedInputs.map(
                      (item: { id: string }) => item.id,
                    ),
                  },
                },
              ),
            );
          }
          expect(handoff.report.stage).toMatchObject({
            state: 'READY',
            proposal: { actionKind: 'REVIEW' },
          });
          expect(handoff.report.discussionResults).toHaveLength(3);
          expect(JSON.stringify(packet.dialogueReports)).toContain('在实数域成立');
          expect(
            handoff.report.replies.some((r: { checks?: { observed: string }[] }) =>
              r.checks?.some((c) => c.observed.includes('0² = 0')),
            ),
          ).toBe(true);
          return response(
            proposal('candidate', '实数域下采用 x² ≥ 0，保留它的适用条件。', {
              dialogueUse: {
                workUnitId: handoff.workUnitId,
                reportArtifactHash: handoff.reportArtifactHash,
                decision: 'USED',
                refs: [handoff.report.accepted[0]],
                stageUse: {
                  offerTurnId: handoff.report.stage.offerTurnId,
                  scope: 'ACTION',
                  reservationRefs: [],
                },
                reason: '主张附有实数域条件。',
              },
            }),
          );
        }
        const packet = JSON.parse(prompt.slice(prompt.lastIndexOf('\n\n') + 2));
        if ('userMessage' in packet) {
          expect(packet.userMessage).toBe(question);
          return response({
            relation: 'START',
            affected: [],
            intent,
          });
        }
        expect(packet.question).toBe(question);
        expect(packet.discussion.maximumRounds).toBe(4);
        expect(packet.discussion.minimumRounds).toBeUndefined();
        if (
          packet.discussion.number === (lateInput ? 1 : 2) &&
          packet.phase === 'RESPOND' &&
          packet.seat === 'B'
        ) {
          reviewing = true;
          await reviewGate;
        }
        if (packet.discussion.number === 2 && packet.phase === 'DRAFT') {
          expect(packet.claims[0].text).toContain('在实数域成立');
        }
        const text =
          packet.phase === 'DRAFT' && packet.seat === 'B'
            ? '先明确实数乘法与序关系。'
            : '平方的非负性在实数域成立。';
        const openingRef = packet.claims[0]?.ref;
        const check =
          packet.focus?.method === 'DERIVATION'
            ? {
                method: 'DERIVATION',
                probe: '设 x<0，令 y=-x。',
                observed: 'y>0，且 x²=y²>0。',
                consequence: '平方的下界覆盖负实数。',
              }
            : {
                method: 'BOUNDARY',
                probe: '取 x=0。',
                observed: '0² = 0，等号可达。',
                consequence: '原题的下界应保留等号。',
              };
        const followUp =
          packet.discussion.number === 1
            ? {
                method: 'DERIVATION',
                clue: '负数乘负数的符号决定适用范围。',
                check: '推导负实数平方的符号。',
                ifConfirmed: '维持全体实数域',
                ifRefuted: '收窄至非负输入',
              }
            : {
                method: 'BOUNDARY',
                clue: '取零关系到能否给出更强下界。',
                check: '检查零点能否达到等号。',
                ifConfirmed: '维持非严格下界',
                ifRefuted: '改作严格下界',
              };
        return response({
          proposal: {
            ...proposal('candidate', text),
            frontier: {
              summary: text,
              nextSteps: [],
              unresolved: packet.discussion.number < 3 ? ['需核对乘法与实数序关系。'] : [],
            },
          },
          points: openingRef
            ? []
            : [
                {
                  id: 'square',
                  kind: 'finding',
                  addresses: ['q1'],
                  text,
                  basis: '推断',
                  sources: [],
                  conditions: ['x 是实数'],
                },
              ],
          replies: openingRef
            ? [
                {
                  target: openingRef,
                  disposition: 'ACCEPT',
                  reason: '实数域的条件适用。',
                  ...(packet.seat === 'B'
                    ? {
                        checks: [
                          {
                            ...check,
                            requirement: 'q1',
                            ...(packet.focus
                              ? { focusId: packet.focus.id, probe: packet.focus.check }
                              : {}),
                          },
                        ],
                      }
                    : {}),
                },
              ]
            : [],
          followUps:
            packet.discussion.number < 3 && packet.seat === 'B' && packet.phase === 'RESPOND'
              ? [
                  {
                    ...followUp,
                    target: openingRef,
                    requirement: 'q1',
                    impact: '改变可用下界或实数域条件。',
                    change: {
                      ifConfirmed: 'KEEP',
                      ifRefuted: packet.discussion.number === 1 ? 'NARROW' : 'REVISE',
                    },
                  },
                ]
              : [],
          ...(packet.phase === 'RESPOND'
            ? {
                discussion: {
                  status: packet.discussion.number === 3 ? 'RESOLVED' : 'CONTINUE',
                  agreedRefs: [openingRef],
                },
              }
            : {}),
          ...(packet.phase === 'RESPOND' && packet.discussion.number === 3
            ? {
                stage:
                  packet.seat === 'A'
                    ? {
                        kind: 'PROPOSE',
                        actionKind: 'REVIEW',
                        nextStep: '交回实数域的下界评价。',
                        use: '主会话可在实数域使用该不等式。',
                        items: [{ requirement: 'q1', refs: [openingRef], status: 'ANSWERED' }],
                        reservations: [],
                      }
                    : {
                        kind: 'ASSESS',
                        offerTurnId: packet.stageOffer.turnId,
                        readiness: 'READY',
                        reason: '零点可达下界，负实数也满足该式。',
                        reservations: [],
                      },
              }
            : {}),
        });
      },
      modelRequestTimeoutMs: 30000,
    });
    await service.handle('desktop.saveConnection', {
      id: 'r1-model',
      label: 'R1 离线模型',
      provider: 'openai',
      model: 'offline-r1-reasoner',
      apiKey: 'OFFLINE-FAKE-KEY',
    });
    const rate = { numerator: 0, denominator: 1 };
    const created = (await seedHistoricalTask(kernel!, {
      title: 'R1 同会话推理验收',
      mode: 'research',
      goal: '研究当前方法，在采用中间界之前明确实数域条件。',
      hardConstraints: [{ id: 'scope', text: '中间界不是整个科研任务的完成证据。' }],
      connectionId: 'r1-model',
      connectionRevision: 1,
      budgetMicroUsd: lateInput ? 70 : 10000,
      maxOutputTokens: 100,
      priceProfile: {
        id: 'offline-r1',
        revision: 1,
        provider: 'openai',
        model: 'offline-r1-reasoner',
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
        outputTokenCeiling: 100,
        provenance: {
          kind: 'user-configured',
          reference: 'Offline SDK protocol fixture; no paid API or provider pricing assertion.',
        },
      },
    })) as TaskView;
    await service.handle('desktop.startUserTask', {
      taskId: created.task.id,
      expectedRevision: created.task.revision,
      maxSteps: 1,
    });
    await service.drain();
    await selectDeliveredCandidate(service, created.task.id);
    const before = (await service.handle('desktop.userTask', {
      taskId: created.task.id,
    })) as UserTaskView;
    observedTask = created.task.id;
    expect(before.state.candidate).not.toBeNull();
    expect(calls).toBe(1);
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
    processExited = electronProcessExit(launched);
    const page = await launched.firstWindow();
    await launched.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]!.webContents.setBackgroundThrottling(false),
    );
    await expect
      .poll(() => page.evaluate(() => window.horae.getSnapshot().then((value) => value.backend)))
      .toBe('native-pipe');
    await page.locator('.conversation-name').filter({ hasText: 'R1 同会话推理验收' }).click();
    const input = page.getByLabel('后续补充消息', { exact: true });
    await expect(input).toBeVisible();
    await page.keyboard.press('Control+,');
    const navigation = page.getByRole('navigation', { name: '设置分类' });
    await navigation.getByRole('button', { name: /^深入推理/ }).click();
    const settings = page.getByRole('region', { name: '深入推理', exact: true });
    const maximum = settings.getByRole('spinbutton', { name: '讨论轮数上限' });
    const save = settings.getByRole('button', { name: '保存', exact: true });
    await expect(maximum).toHaveValue('6');
    await expect(settings.getByRole('radio', { name: '手动', exact: true })).toBeChecked();
    await settings.getByRole('radio', { name: '自动', exact: true }).click();
    await save.click();
    await expect(settings.getByText('已保存', { exact: true })).toBeVisible();
    await settings.getByRole('radio', { name: '当前会话', exact: true }).click();
    await expect(settings.getByRole('radio', { name: '手动', exact: true })).toBeChecked();
    await maximum.fill('0');
    await expect(save).toBeDisabled();
    await maximum.fill('1');
    await expect(save).toBeEnabled();
    await maximum.fill('4');
    await save.click();
    await expect(settings.getByText('已保存', { exact: true })).toBeVisible();
    await settings.getByRole('radio', { name: '关闭', exact: true }).click();
    await save.click();
    await expect(settings.getByText('已保存', { exact: true })).toBeVisible();
    await page.keyboard.press('Escape');
    expect(calls).toBe(1);

    await input.fill(question);
    await page.getByRole('button', { name: '添加上下文', exact: true }).click();
    await page.getByRole('menuitem', { name: /深入推理/ }).click();
    const dock = page.getByRole('complementary', { name: '深入推理', exact: true });
    const start = page.getByRole('button', { name: '开始推理', exact: true });
    await expect(start).toBeDisabled();
    await expect(dock.getByLabel('讨论轮数上限')).toHaveCount(0);
    await page.keyboard.press('Control+,');
    await navigation.getByRole('button', { name: /^深入推理/ }).click();
    await settings.getByRole('radio', { name: '当前会话', exact: true }).click();
    await expect(settings.getByRole('radio', { name: '关闭', exact: true })).toBeChecked();
    await expect(maximum).toHaveValue('4');
    await settings.getByRole('radio', { name: automatic ? '自动' : '手动', exact: true }).click();
    await save.click();
    await expect(settings.getByText('已保存', { exact: true })).toBeVisible();
    await capture('settings');
    await page.keyboard.press('Escape');
    await expect(input).toHaveValue(question);
    if (automatic) {
      await page.getByRole('button', { name: '改为普通消息', exact: true }).click();
      await openTaskPanel(page, '运行记录');
      await page.getByLabel('自动推进步数', { exact: true }).fill('24');
      await page.getByRole('button', { name: '关闭工作面板', exact: true }).click();
      expect(calls).toBe(1);
      await page.getByRole('button', { name: '提交并推进', exact: true }).click();
      await expect.poll(() => reviewing, { timeout: 45_000 }).toBe(true);
      if (!(await dock.isVisible())) await openTaskPanel(page, '深入推理');
    } else {
      await expect(start).toBeEnabled();
      await start.click();
    }

    const dialogue = dock.getByRole('region', { name: '双助手推理', exact: true });
    await expect.poll(() => reviewing, { timeout: 45_000 }).toBe(true);
    await expect(dialogue.getByRole('button', { name: '查看主对话答复', exact: true })).toHaveCount(
      0,
    );
    const supplement = dialogue.getByRole('textbox', { name: '补充这次推理需要的信息' });
    if (lateInput) {
      await expect(dialogue.getByText('结束讨论并交给主会话', { exact: true })).toBeVisible();
      await supplement.fill(correction);
      await supplement.press('Enter');
      const bubble = dialogue.getByRole('article', { name: '你的补充', exact: true });
      await expect(bubble).toHaveCount(1);
      await expect(bubble).toContainText(correction);
      await bubble.getByRole('button', { name: '展开全文', exact: true }).click();
      const collapse = bubble.getByRole('button', { name: '收起全文', exact: true });
      await expect(collapse).toHaveAttribute('aria-expanded', 'true');
      await expect(bubble.getByText(correction, { exact: true })).toBeVisible();
      await collapse.click();
      await expect(bubble.getByRole('button', { name: '展开全文', exact: true })).toHaveAttribute(
        'aria-expanded',
        'false',
      );
      await expect(dialogue.getByText('0/4 已提交', { exact: true })).toHaveCount(0);
      await expect(dialogue.getByRole('combobox', { name: '跳到轮次' })).toHaveCount(0);
      await expect(dialogue.getByText('补充待复核', { exact: true })).toBeVisible();
      await expect(dialogue.getByText('等待已发出的调用结算', { exact: true })).toBeVisible();
      await expect(
        page
          .getByRole('region', { name: '工作对话', exact: true })
          .getByText('正在等待首段回复', { exact: true }),
      ).toHaveCount(0);
      await expect(dock.getByText('自动触发记录', { exact: true })).toHaveCount(0);
      await expect(dock.getByText(/^推理记录/)).toHaveCount(0);
      const layout = await bubble.evaluate((node) => {
        const bubble = node.getBoundingClientRect(),
          row = node.parentElement!.getBoundingClientRect();
        const peer = document.querySelector('.rd-message[data-speaker="A"]')!;
        return {
          centerError: Math.abs(bubble.left + bubble.right - row.left - row.right) / 2,
          user: getComputedStyle(node).backgroundColor,
          assistant: getComputedStyle(peer).backgroundColor,
        };
      });
      expect(layout.centerError).toBeLessThan(2);
      expect(layout.user).not.toBe(layout.assistant);
      await capture('user-intervention');
      releaseReview();
      await dialogue.getByRole('button', { name: '报告', exact: true }).click();
      await dialogue.getByText('待复核的补充', { exact: true }).click();
      await expect(dialogue).toContainText(correction);
      await capture('unreviewed-report');
      await page.getByRole('button', { name: '关闭工作面板', exact: true }).click();
      await expect(page.getByRole('region', { name: '工作对话', exact: true })).toContainText(
        '你补充的 i² = −1',
        { timeout: 45_000 },
      );
      const history = await page.evaluate(
        (taskId) => window.horae.getUserReasoningHistory({ taskId }),
        created.task.id,
      );
      const result = await page.evaluate((key) => window.horae.getUserReasoning(key), {
        taskId: created.task.id,
        workUnitId: history.units[0]!.workUnitId,
      });
      expect(result.unit.userMessages).toHaveLength(1);
      expect(result.unit.callsAllocated).toBe(5);
      expect(result.unit.dialogue?.deliveredTurnId).toBeTruthy();
      expect(calls).toBe(7);
      return;
    }
    const unsent = '我的草稿：再考虑不同定义域时等号能否成立。';
    await expect(supplement).toBeEditable();
    await supplement.fill(unsent);
    await expect(dialogue.getByRole('button', { name: '发送', exact: true })).toBeEnabled();
    const colors = await dialogue
      .locator('.rd-message[data-speaker="A"], .rd-message[data-speaker="B"]')
      .evaluateAll((nodes) =>
        Object.fromEntries(
          nodes.map((node) => [
            node.getAttribute('data-speaker'),
            getComputedStyle(node).backgroundColor,
          ]),
        ),
      );
    expect(colors.A).toBeTruthy();
    expect(colors.A).toBe(colors.B);
    await capture('composer');
    releaseReview();
    await expect(dialogue.getByText('未发送草稿', { exact: true })).toBeVisible({
      timeout: 45_000,
    });
    await expect(supplement).toHaveValue(unsent);
    await expect(dialogue.getByRole('button', { name: '发送', exact: true })).toBeDisabled();
    await dialogue.getByRole('button', { name: '报告', exact: true }).click();
    await expect(dialogue.getByRole('heading', { name: '评价依据' })).toBeVisible({
      timeout: 45_000,
    });
    await expect(dialogue.getByText('评价可交付', { exact: true })).toBeVisible();
    await expect(dialogue.locator('.rd-header-meta')).toContainText('结果评估');
    await expect(dialogue.getByRole('heading', { name: '评价结果', exact: true })).toBeVisible();
    await expect(dialogue.getByText('复核意见', { exact: true }).first()).toBeVisible();
    await expect(dialogue.getByText('交回实数域的下界评价。', { exact: true })).toBeVisible();
    const conclusion = dialogue.locator('.rd-section').filter({
      has: page.getByRole('heading', { name: '评价依据', exact: true }),
    });
    await conclusion.locator('.rd-point-responses > summary').first().click();
    await conclusion.getByText('核查依据', { exact: true }).first().click();
    await expect(conclusion.getByText('0² = 0，等号可达。', { exact: true }).first()).toBeVisible();
    await expect.poll(() => calls).toBe(15);
    await service.drain();
    const list = await page.evaluate(
      (taskId) => window.horae.listUserReasoning({ taskId }),
      created.task.id,
    );
    expect(list.units).toHaveLength(1);
    const workUnitId = list.units[0]!.workUnitId;
    const history = await page.evaluate(
      (taskId) => window.horae.getUserReasoningHistory({ taskId, latestPage: true }),
      created.task.id,
    );
    expect(history.latestId).toBe(workUnitId);
    expect(history.units).toHaveLength(1);
    expect(history.units[0]!.dialogue?.report?.delivered).toBe(true);
    expect(history.units[0]!.dialogue).not.toHaveProperty('rounds');
    const unit = await page.evaluate(
      ({ taskId, workUnitId }) => window.horae.getUserReasoning({ taskId, workUnitId }),
      { taskId: created.task.id, workUnitId },
    );
    expect(unit.unit.origin).toBe(automatic ? 'AUTO' : 'MANUAL');
    if (automatic) expect(unit.unit.autoTriggerId).toBeTruthy();
    expect(unit.unit.dialogue?.discussion?.maximumRounds).toBe(4);
    expect(unit.unit.dialogue?.discussion?.results).toHaveLength(3);
    expect(unit.unit.dialogue?.discussion?.results.map((r) => r.agreedRefs.length)).toEqual([
      0, 0, 1,
    ]);
    const dialogueCalls = automatic ? 12 : 13;
    expect(unit.unit.callsAllocated).toBe(dialogueCalls);
    expect(unit.usage.spent).toBe(10 * dialogueCalls);
    expect(unit.unit.dialogue?.deliveredTurnId).toBeTruthy();
    expect(unit.unit.userMessages ?? []).toHaveLength(0);
    const reread = await page.evaluate(
      async (address) => {
        const first = await window.horae.getUserReasoningChanges(address);
        const second = await window.horae.getUserReasoningChanges({
          ...address,
          knownDigest: first.digest,
        });
        return {
          first: first.view?.unit.workUnitId,
          changed: second.view !== null,
          same: first.digest === second.digest,
        };
      },
      { taskId: created.task.id, workUnitId },
    );
    expect(reread).toEqual({ first: workUnitId, changed: false, same: true });
    await dialogue.getByRole('button', { name: '对话', exact: true }).click();
    await expect(supplement).toHaveValue(unsent);
    await supplement.fill('');
    await expect(dialogue.getByRole('heading', { name: /^第 \d+ 轮$/ })).toHaveCount(3);
    await expect(dialogue.getByRole('heading', { name: '第 3 轮', exact: true })).toBeVisible();
    await expect(
      dialogue.getByRole('combobox', { name: '跳到轮次' }).locator('option'),
    ).toHaveCount(4);
    await expect(dialogue.getByText('本轮判断', { exact: true })).toHaveCount(1);
    await expect(dialogue.getByRole('article', { name: '左侧答复' })).toHaveCount(6);
    await expect(dialogue.getByRole('article', { name: '右侧答复' })).toHaveCount(6);
    await expect(dialogue.getByText(/^助手 [AB]$/)).toHaveCount(0);
    if (entry === 'manual') {
      const rounds = dialogue.getByRole('combobox', { name: '跳到轮次' });
      for (const scale of [0.9, 1.25] as const) {
        await setInterfaceScale(page, scale);
        await rounds.selectOption({ index: 1 });
        await rounds.selectOption({ index: 2 });
        const second = dialogue.getByRole('heading', { name: '第 2 轮', exact: true });
        await expect(second).toBeInViewport();
        await expect
          .poll(() =>
            second.evaluate((el) => {
              const turn = el.closest('.rd-conversation-turn')!;
              const dock = turn.closest('.dock-panel-body')!;
              const header = turn.closest('.rd-process')!.querySelector('.rd-process-header')!;
              const y = turn.getBoundingClientRect().top;
              return (
                y >= header.getBoundingClientRect().bottom - 2 &&
                y < dock.getBoundingClientRect().bottom
              );
            }),
          )
          .toBe(true);
      }
      await setInterfaceScale(page, 1);
    }
    const firstReply = dialogue.getByRole('article', { name: '左侧答复' }).first();
    const original = firstReply.locator('.rd-message-toggle');
    await original.click();
    await expect(original).toHaveAttribute('aria-expanded', 'true');
    await dialogue.getByRole('button', { name: '报告', exact: true }).press('Enter');
    await expect(conclusion.getByText('0² = 0，等号可达。', { exact: true }).first()).toBeVisible();
    await dialogue.getByRole('button', { name: '对话', exact: true }).press('Enter');
    await expect(original).toHaveAttribute('aria-expanded', 'true');
    await capture('discussion');

    const after = await page.evaluate(
      (taskId) => window.horae.getUserTask({ taskId }),
      created.task.id,
    );
    expect(after!.root).toEqual(before.root);
    const answer = unit.deliveredAnswer!;
    expect(after!.messages.find((m) => m.id === answer.messageId)?.turnId).toBe(
      unit.unit.dialogue!.deliveredTurnId,
    );
    const target = page.locator(`.chat-main article[data-message-id="${answer.messageId}"]`);
    await launched.evaluate(
      ({ BrowserWindow }, width) => BrowserWindow.getAllWindows()[0]!.setContentSize(width, 900),
      automatic ? 880 : 1440,
    );
    await page.getByRole('button', { name: '关闭工作面板', exact: true }).click();
    const status = page.locator('.reasoning-status-line');
    if (automatic) {
      await expect(page.locator('[data-report-request]')).toHaveCount(0);
    } else {
      await expect(status).toHaveAttribute('data-report-request', workUnitId);
      await expect(status.locator('xpath=following-sibling::*[1]')).toHaveAttribute(
        'data-message-id',
        answer.messageId,
      );
    }
    await status.press('Enter');
    if (automatic) {
      await expect(dock.getByRole('tabpanel')).toBeFocused();
      await page.keyboard.press('Tab');
    }
    await expect(
      dialogue.getByRole('button', { name: '查看主对话答复', exact: true }),
    ).toBeFocused();
    if (automatic) {
      for (let index = 0; index < 21; index++) {
        const current = (await service.handle('desktop.userTask', {
          taskId: created.task.id,
          latest: true,
          limit: 1,
        })) as UserTaskView;
        await service.handle('desktop.appendUserMessage', {
          taskId: created.task.id,
          expectedRevision: current.view.task.revision,
          message: `讨论结束后的备注 ${index + 1}`,
        });
      }
      await expect(target).toHaveCount(0);
    }
    const link = dialogue.getByRole('button', { name: '查看主对话答复', exact: true });
    await link.focus();
    await link.press('Enter');
    await expect(target).toBeFocused();
    await expect(target).toBeInViewport();
    if (automatic) await expect(dialogue).toBeHidden();
    else await expect(dialogue).toBeVisible();
    await expect(target).toHaveAttribute('data-message-hash', answer.artifactHash);
    await expect(target).toHaveAttribute('data-message-sequence', String(answer.sequence));
    await expect(target.getByText('报告对应的答复', { exact: true })).toBeVisible();
    const leaveAnswer = page.getByRole('button', {
      name: automatic ? '回到最新消息' : '结束定位',
      exact: true,
    });
    await expect(leaveAnswer).toBeVisible();
    if (!automatic) {
      await expect(page.locator('.chat-main article[data-root-goal]')).toBeVisible();
    }
    await capture(automatic ? 'delivered-answer-880-history' : 'delivered-answer-1440');
    await page.keyboard.press('Tab');
    await expect(target.getByRole('button', { name: /返回对应报告/ })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(dialogue).toHaveAttribute('data-view', 'report');
    await expect(link).toBeFocused();
    await page.keyboard.press('Space');
    await expect(target).toBeFocused();
    await expect(page.getByRole('region', { name: '工作对话', exact: true })).toContainText(
      '实数域下采用 x² ≥ 0',
    );
    await leaveAnswer.press('Enter');
    await expect(page.locator('[data-report-answer]')).toHaveCount(0);
    await expect(page.getByRole('region', { name: '主对话消息', exact: true })).toBeFocused();
    const final = await page.evaluate(
      (taskId) => window.horae.getUserTask({ taskId }),
      created.task.id,
    );
    expect(final!.view.task.id).toBe(created.task.id);
    expect(final!.view.budget.spent).toBe(150);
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
      if (observedTask && service) {
        const state = (await service.handle('desktop.userTask', {
          taskId: observedTask,
        })) as UserTaskView;
        console.error('Reasoning run at failure', {
          calls,
          task: state.view.task.status,
          stop: state.view.task.stopReason,
          runState: state.run?.state,
          runReason: state.run?.reason,
          steps: state.run?.stepsAllocated,
          budget: state.view.budget,
        });
      }
      await capture('failure').catch(() => {});
      const page = await application.firstWindow();
      console.error('Reasoning UI alerts:', await page.locator('[role="alert"]').allTextContents());
      console.error(
        'Renderer exceptions:',
        (await page.pageErrors()).map((e) => e.message),
      );
      console.error(
        'Renderer errors:',
        (await page.consoleMessages()).filter((m) => m.type() === 'error').map((m) => m.text()),
      );
    }
    throw error;
  } finally {
    releaseReview();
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
      !basename(directory).startsWith('horae-reasoning-desktop-')
    )
      throw new Error('UNSAFE_TEST_CLEANUP');
    await processExited;
    await rm(directory, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  }
}
