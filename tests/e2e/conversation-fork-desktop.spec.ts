import { expect, test, _electron as electron, type ElectronApplication } from '@playwright/test';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { PipeAuthenticator } from '../../dist/packages/control/src/pipe-auth.js';
import { dataDirectoryHash, endpointPath } from '../../dist/packages/control/src/pipe-server.js';
import { DesktopService } from '../../dist/packages/control/src/service.js';
import { NativePipeServer, protectSecret } from '../../dist/packages/host/src/index.js';
import { KernelClient } from '../../dist/packages/kernel/src/index.js';
import { TASK_DIAGNOSTICS_MAX_BYTES } from '../../packages/contracts/src/task-diagnostics.js';
import { nativeToolWireName } from '../../packages/providers/src/native-conversation.js';
import type { SubagentRecord } from '../../packages/contracts/src/subagent.js';
import type { ForkUserTaskInput } from '../../packages/contracts/src/task-branch.js';
import type {
  SubmitUserMessageInput,
  UserTaskView,
} from '../../packages/contracts/src/user-task.js';
import { seedResourcePool } from '../helpers/desktop-resources.js';

const require = createRequire(import.meta.url);
const sideQuestion = '两种方案的结果应该怎么对比？';
const sideAnswer = '建议先统一对比口径。';
const sideAnswerDetails = [
  '### 先把样本对齐',
  '在同一批样本上比较两种方案。先逐条配对，再汇总差异，保留每条记录的原始编号。',
  '',
  '| 对比项 | 记录方式 |',
  '| --- | --- |',
  '| 样本 | 固定范围和划分 |',
  '| 条件 | 记录版本与输入 |',
  '| 结果 | 分别保存原值和差值 |',
  '',
  '### 留下可复查的记录',
  '把样本范围、运行条件、指标和误差放在同一份表里。异常点单独标注，便于从汇总结果回到原始记录。',
  '',
  '```text',
  'sample_id, input_condition, method_a, method_b, paired_difference, uncertainty_notes',
  ...Array.from({ length: 12 }, (_, index) => `sample-${index + 1}, stable, 8, 10, 2, checked`),
  '```',
  '',
  '如果不同条件下的结果差异较大，再分组报告。',
].join('\n');

async function captureSidePanel(app: ElectronApplication, directory: string, name: string) {
  const page = await app.firstWindow();
  await page.evaluate(async () => {
    await document.fonts.ready;
    await Promise.all(
      document
        .getAnimations()
        .filter((animation) => Number.isFinite(animation.effect?.getComputedTiming().endTime))
        .map((animation) => animation.finished.catch(() => {})),
    );
  });
  const png = await app.evaluate(async ({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0]!;
    if (win.isVisible()) throw new Error('Expected a hidden test window');
    win.webContents.invalidate();
    await win.capturePage(undefined, { stayHidden: true });
    return (await win.capturePage(undefined, { stayHidden: true })).toPNG().toString('base64');
  });
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, name + '.png'), Buffer.from(png, 'base64'));
}

function modelReply(
  prefix: string,
  suffix: string,
  release: Promise<void>,
  output: unknown[] = [],
) {
  const encoder = new TextEncoder();
  const encode = (frame: unknown) => encoder.encode(`data: ${JSON.stringify(frame)}\n\n`);
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      if (prefix) controller.enqueue(encode({ type: 'response.output_text.delta', delta: prefix }));
      void release.then(() => {
        if (cancelled) return;
        if (suffix)
          controller.enqueue(encode({ type: 'response.output_text.delta', delta: suffix }));
        controller.enqueue(
          encode({
            type: 'response.completed',
            response: {
              status: 'completed',
              model: 'offline-branch',
              service_tier: 'default',
              output,
              usage: {
                input_tokens: 4,
                output_tokens: 2,
                total_tokens: 6,
                input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
              },
            },
          }),
        );
        controller.close();
      });
    },
    cancel() {
      cancelled = true;
    },
  });
  return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
}

test('desktop previews, forks, exports, delegates and runs a versioned plan', async ({}, testInfo) => {
  test.setTimeout(240_000);
  const firstDelta = Promise.withResolvers<void>();
  const modelGates = Array.from({ length: 4 }, () => Promise.withResolvers<void>());
  const directory = mkdtempSync(join(tmpdir(), 'horae-conversation-fork-'));
  const dataDir = join(directory, 'runtime');
  const key = randomBytes(32);
  let application: ElectronApplication | undefined;
  let kernel: KernelClient | undefined;
  let service: DesktopService | undefined;
  let server: NativePipeServer | undefined;
  let webServer: Server | undefined;
  let calls = 0;
  let dropFork = false;
  let dropSubmission = true;
  let previewUnavailable = false;
  let emptyPreviewReads = 0;
  let holdFork: ReturnType<typeof Promise.withResolvers<void>> | undefined;
  const forks: ForkUserTaskInput[] = [];
  const submissions: SubmitUserMessageInput[] = [];
  try {
    kernel = await KernelClient.open(dataDir);
    service = new DesktopService(kernel, dataDir, () => {}, undefined, true, {
      modelFetch: async (_url, init) => {
        const count = ++calls;
        if (count === 1) await firstDelta.promise;
        if (count === 2)
          return modelReply(sideAnswer, '\n\n' + sideAnswerDetails, modelGates[1]!.promise);
        if (count === 4) {
          const name = nativeToolWireName('agent.delegate');
          expect(JSON.parse(String(init?.body)).tools).toEqual(
            expect.arrayContaining([expect.objectContaining({ name })]),
          );
          return modelReply('', '', Promise.resolve(), [
            {
              type: 'function_call',
              id: 'native-delegation-item',
              call_id: 'native-delegation-call',
              name,
              arguments: JSON.stringify({
                goal: '给出独立的离线验收结论。',
                budgetLimit: 2,
                maxSteps: 1,
                timeoutMs: 120_000,
              }),
            },
          ]);
        }
        if (count === 5) return modelReply('子代理已交付离线报告。', '', modelGates[3]!.promise);
        if (count === 6) return modelReply('可以编辑计划。', '', Promise.resolve());
        if (count === 7 || count === 8) {
          const body = JSON.parse(String(init?.body));
          const userPacket = JSON.parse(
            body.input.filter((item: { role?: string }) => item.role === 'user').at(-1).content,
          );
          expect(userPacket.taskPlan).toMatchObject({
            phase: count === 7 ? 'PLANNING' : 'EXECUTING',
            revision: count === 7 ? 1 : 2,
            items: expect.arrayContaining([
              expect.objectContaining({ text: '核对目录', status: 'DONE' }),
            ]),
          });
          const names = (body.tools ?? []).map((tool: { name: string }) => tool.name);
          if (count === 7) expect(names).not.toContain(nativeToolWireName('agent.delegate'));
          else expect(names).toContain(nativeToolWireName('agent.delegate'));
          return modelReply(
            count === 7 ? '只读计划调查完成。' : '已执行第二版计划。',
            '',
            Promise.resolve(),
          );
        }
        const gate = modelGates[count - 1];
        if (!gate) throw new Error('Unexpected model call in the conversation fixture');
        return count === 3
          ? modelReply('取消前的临时片段', '不应提交的尾段', gate.promise)
          : modelReply('离线分支', '回答 ' + count, gate.promise);
      },
    });
    await seedResourcePool(service, {
      id: 'branches',
      model: 'offline-branch',
      nativeTools: true,
      maxSteps: 1,
    });
    const read = (taskId: string) =>
      service!.handle('desktop.userTask', { taskId, latest: true }) as Promise<UserTaskView>;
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
        return true;
      }
      if (method === 'desktop.forkUserTask') forks.push(params as ForkUserTaskInput);
      if (method === 'desktop.submitUserMessage')
        submissions.push(params as SubmitUserMessageInput);
      if (method === 'desktop.readAssistantPreview' && previewUnavailable) {
        emptyPreviewReads++;
        return null;
      }
      const reply = await service!.handle(method, params, mutationId);
      if (method === 'desktop.forkUserTask' && dropFork) {
        dropFork = false;
        throw new Error('Fixture lost the fork acknowledgement after commit');
      }
      if (method === 'desktop.submitUserMessage' && dropSubmission) {
        dropSubmission = false;
        throw new Error('Fixture lost the message acknowledgement after commit');
      }
      if (method === 'desktop.forkUserTask' && holdFork) await holdFork.promise;
      return reply;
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
    const packed = process.env.HORAE_E2E_WORKBENCH_APP;
    application = await electron.launch({
      executablePath: packed ?? (require('electron') as string),
      args: packed ? [] : [resolve('apps/desktop')],
      cwd: resolve('.'),
      env: {
        ...process.env,
        HORAE_E2E: '1',
        HORAE_DATA_DIR: dataDir,
        HORAE_ELECTRON_USER_DATA: join(directory, 'chromium'),
        ...(!packed && { HORAE_NODE_PATH: process.execPath }),
      },
    });
    const launched = application;
    const evidence = process.env.HORAE_E2E_EVIDENCE_ROOT ?? testInfo.outputPath('evidence');
    launched.process().once('exit', () => {
      for (const stream of launched.process().stdio) stream?.destroy();
    });
    const page = await launched.firstWindow();
    await launched.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]!.webContents.setBackgroundThrottling(false),
    );
    await page.locator('#root-goal').fill('分支验收父会话');
    await page.getByRole('button', { name: '发送并开始', exact: true }).click();
    const preview = page.getByLabel('回复预览', { exact: true });
    const liveActivity = page.locator('.live-activity');
    const waiting = liveActivity.locator('[data-icon="hourglass"][data-running]');
    await test.step('show the waiting animation until the first public text arrives', async () => {
      await page.emulateMedia({ reducedMotion: 'no-preference' });
      await expect(liveActivity.getByRole('status')).toHaveText('正在等待首段回复');
      await expect(waiting).toBeVisible();
      await expect(waiting).toHaveAttribute('aria-hidden', 'true');
      await expect(waiting).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      await expect(waiting).toHaveCSS('animation-name', 'sand-turn');
      await expect(waiting.locator('[data-part="grain"]')).toHaveCSS('animation-name', 'sand-drop');
      await expect(preview).toHaveCount(0);
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await expect(waiting).toHaveCSS('animation-name', 'none');
      await expect(waiting.locator('[data-part="grain"]')).toHaveCSS('animation-name', 'none');
      await expect(liveActivity.getByRole('status')).toHaveText('正在等待首段回复');
      await captureSidePanel(launched, evidence, 'reply-loader-waiting');
      await page.emulateMedia({ reducedMotion: 'no-preference' });
    });
    const waitingHeight = await liveActivity.evaluate((row) => getComputedStyle(row).height);
    const deltaReleasedAt = performance.now();
    firstDelta.resolve();
    await expect(preview).toHaveText('离线分支');
    const typography = (element: HTMLElement) => {
      const { fontFamily, fontSize, lineHeight } = getComputedStyle(element);
      return { fontFamily, fontSize, lineHeight };
    };
    const questionBody = page.locator('.chat-message.from-user .chat-content p').first();
    const prose = await questionBody.evaluate(typography);
    expect(prose.fontSize).toBe('16px');
    expect(await preview.locator('.chat-content p').evaluate(typography)).toEqual(prose);
    await expect(liveActivity).toHaveCSS('font-size', '15px');
    await test.step('honor the same custom reading font and size on both sides of a live chat', async () => {
      const measured = await page.evaluate(() => {
        const root = document.documentElement;
        const previous = root.dataset.contentFont;
        try {
          root.dataset.contentFont = 'claude';
          root.style.setProperty('--app-content-size', '19px');
          const read = (selector: string) => {
            const style = getComputedStyle(document.querySelector(selector)!);
            return [style.fontFamily, style.fontSize, style.lineHeight];
          };
          return {
            question: read('.chat-message.from-user .chat-content p'),
            answer: read('[aria-label="回复预览"] .chat-content p'),
            activity: read('.live-activity'),
          };
        } finally {
          if (previous === undefined) delete root.dataset.contentFont;
          else root.dataset.contentFont = previous;
          root.style.removeProperty('--app-content-size');
        }
      });
      expect(measured.question[0]).toContain('Anthropic Serif');
      expect(measured.question[1]).toBe('19px');
      expect(measured.answer).toEqual(measured.question);
      expect(measured.activity.slice(0, 2)).toEqual([measured.question[0], '18px']);
    });
    const mainBody = await preview.locator('.chat-content').elementHandle();
    const deltaToPreviewMs = performance.now() - deltaReleasedAt;
    await expect(liveActivity.getByRole('status')).toHaveText('正在回答');
    await expect(liveActivity).toHaveCSS('height', waitingHeight);
    await expect(waiting).toHaveCount(0);
    const writing = liveActivity.locator('[data-icon="writing"][data-running]');
    await expect(writing).toHaveCSS('width', '18px');
    await expect(writing.locator('[data-part="pen"]')).toHaveCSS('animation-name', 'pen-travel');
    await expect(writing.locator('[data-part="line"]')).toHaveCSS('animation-name', 'pen-ink');
    await expect(liveActivity.getByRole('button', { name: '查看活动', exact: true })).toBeVisible();
    await captureSidePanel(launched, evidence, 'reply-loader-streaming');
    await page.emulateMedia({ reducedMotion: null });
    const parentId = await page.evaluate(
      () => JSON.parse(localStorage.getItem('horae.navigation-view.v1')!).taskId as string,
    );
    expect(
      (await read(parentId)).messages.filter((item) => item.role === 'assistant'),
    ).toHaveLength(0);
    previewUnavailable = true;
    await expect.poll(() => emptyPreviewReads).toBeGreaterThan(1);
    await expect(preview).toHaveText('离线分支');
    const completionReleasedAt = performance.now();
    modelGates[0]!.resolve();
    const answer = page
      .locator('article.chat-message.from-assistant[data-message-id]')
      .filter({ hasText: '离线分支回答 1' });
    await expect(answer).toBeVisible();
    expect(await answer.locator('.chat-content p').first().evaluate(typography)).toEqual(prose);
    expect(
      await mainBody!.evaluate((body) => body.isConnected && !!body.closest('[data-message-id]')),
    ).toBe(true);
    previewUnavailable = false;
    await testInfo.attach('assistant-preview-timing', {
      body: JSON.stringify({
        deltaToPreviewMs,
        completionToSettledMs: performance.now() - completionReleasedAt,
      }),
      contentType: 'application/json',
    });
    await expect(preview).toHaveCount(0);
    await expect(liveActivity).toHaveCount(0);
    const parentBefore = await read(parentId);
    await page.locator('#followup-message').fill('主会话未提交草稿');
    await page.getByRole('button', { name: '打开工作面板', exact: true }).click();
    await page
      .getByRole('region', { name: '新标签页工具', exact: true })
      .getByRole('button', { name: /^侧边聊天/ })
      .click();
    const side = page.getByRole('region', { name: '侧边聊天', exact: true });
    const sideInput = side.getByRole('textbox', { name: '侧边聊天输入' });
    const sideSend = side.getByRole('button', { name: '发送侧边聊天', exact: true });
    await expect(side.getByRole('heading', { name: '接着当前会话提问' })).toBeVisible();
    await expect(side.getByText(parentBefore.view.task.title, { exact: true })).toBeVisible();
    await expect(sideSend).toBeDisabled();
    await captureSidePanel(launched, evidence, 'side-chat-empty');
    await sideInput.fill(sideQuestion);
    await sideInput.press('Shift+Enter');
    await expect(sideInput).toHaveValue(sideQuestion + '\n');
    await sideInput.dispatchEvent('keydown', { key: 'Enter', isComposing: true, keyCode: 229 });
    expect(forks).toHaveLength(0);
    await sideInput.fill(sideQuestion);
    await sideInput.press('Enter');
    await expect(side.getByRole('alert')).toContainText('未收到消息回执');
    const sideId = forks[0]!.forkTaskId;
    await side.getByRole('button', { name: '重试发送侧边聊天', exact: true }).click();
    await expect(sideInput).toHaveValue('');
    const sidePreview = side.getByLabel('回复预览', { exact: true });
    await expect(sidePreview).toHaveText(sideAnswer);
    const sideBody = await sidePreview.locator('.chat-content').elementHandle();
    await expect(side.getByRole('button', { name: '停止当前执行', exact: true })).toBeVisible();
    expect((await read(sideId)).messages.some((item) => item.excerpt === sideAnswer)).toBe(false);
    const replyStyle = (body: HTMLElement) => {
      const style = getComputedStyle(body);
      return {
        size: style.fontSize,
        lineHeight: style.lineHeight,
        x: body.getBoundingClientRect().left,
      };
    };
    const previewStyle = await sidePreview.locator('.chat-content').evaluate(replyStyle);
    expect(await sidePreview.locator('.chat-content p').first().evaluate(typography)).toEqual(
      prose,
    );
    await captureSidePanel(launched, evidence, 'side-chat-streaming');
    modelGates[1]!.resolve();
    const sideReply = side
      .getByRole('article', { name: '侧边回答', exact: true })
      .filter({ hasText: sideAnswer });
    await expect(sideReply.getByRole('heading', { name: '先把样本对齐' })).toBeVisible();
    expect(
      await sideBody!.evaluate(
        (body) => body.isConnected && !!body.closest('[aria-label="侧边回答"]'),
      ),
    ).toBe(true);
    await expect(sideReply.getByRole('table')).toBeVisible();
    await expect(sideReply.locator('pre')).toContainText('paired_difference');
    const foldCode = sideReply.getByRole('button', { name: '折叠13 行代码' });
    await foldCode.click();
    await expect(sideReply.locator('pre')).toBeHidden();
    await expect(sideReply.getByRole('button', { name: '复制代码', exact: true })).toBeVisible();
    await sideReply.getByRole('button', { name: '展开13 行代码' }).click();
    await expect(sideReply.locator('pre')).toContainText('sample-12');
    await expect(side.getByRole('button', { name: '在主窗口打开分支' })).toBeVisible();
    expect(await sideReply.locator('.chat-content').evaluate(replyStyle)).toEqual(previewStyle);
    expect(await sideReply.locator('.chat-content p').first().evaluate(typography)).toEqual(prose);
    await expect(preview).toHaveCount(0);
    await expect(page.locator('#followup-message')).toHaveValue('主会话未提交草稿');
    await captureSidePanel(launched, evidence, 'side-chat-answer');
    await test.step('keep long answers and the side composer usable in a narrow dock', async () => {
      const original = await launched.evaluate(({ BrowserWindow }) => {
        const window = BrowserWindow.getAllWindows()[0]!;
        const size = window.getContentSize();
        window.setContentSize(880, 650);
        return size;
      });
      const messages = side.getByRole('region', { name: '侧聊消息', exact: true });
      const overflow = () =>
        messages.evaluate((element) => element.scrollHeight - element.clientHeight);
      await expect.poll(overflow).toBeGreaterThan(40);
      await messages.evaluate((element) => {
        element.scrollTop = 0;
      });
      const latest = side.getByRole('button', { name: '回到最新', exact: true });
      await latest.click();
      await expect(messages).toBeFocused();
      await expect
        .poll(() =>
          messages.evaluate(
            (element) => element.scrollHeight - element.clientHeight - element.scrollTop,
          ),
        )
        .toBeLessThanOrEqual(1);
      await expect(sideInput).toBeInViewport();
      const dock = page.getByRole('complementary', { name: '侧边聊天', exact: true });
      await expect(dock.getByRole('button', { name: '展开工作面板', exact: true })).toHaveCount(0);
      expect((await dock.boundingBox())!.width).toBeCloseTo(
        (await page.locator('.chat-workspace').boundingBox())!.width,
        0,
      );
      await expect(page.locator('#followup-message')).toBeHidden();
      await expect(sideInput).toBeInViewport();
      await expect
        .poll(() =>
          side.evaluate((panel) => {
            const scroll = panel.querySelector('.side-chat-scroll')!;
            const form = panel.querySelector('.side-chat-composer')!;
            return (
              scroll.scrollWidth === scroll.clientWidth &&
              form.getBoundingClientRect().bottom < panel.getBoundingClientRect().bottom
            );
          }),
        )
        .toBe(true);
      await captureSidePanel(launched, evidence, 'side-chat-narrow');
      await launched.evaluate(({ BrowserWindow }, size) => {
        BrowserWindow.getAllWindows()[0]!.setContentSize(size[0]!, size[1]!);
      }, original);
      await expect(page.locator('#followup-message')).toBeVisible();
      await expect(page.locator('#followup-message')).toHaveValue('主会话未提交草稿');
    });
    expect(forks).toHaveLength(1);
    expect(submissions).toHaveLength(2);
    expect(submissions[1]).toEqual(submissions[0]);
    expect(submissions[0]!.taskId).toBe(sideId);
    expect(
      (await read(sideId)).messages.filter((item) => item.excerpt === sideQuestion),
    ).toHaveLength(1);
    expect((await read(parentId)).view.budget).toEqual(parentBefore.view.budget);
    expect((await read(parentId)).messages.map((item) => item.id)).toEqual(
      parentBefore.messages.map((item) => item.id),
    );
    await page.getByRole('button', { name: '关闭工作面板', exact: true }).click();

    const messageActions = answer.getByLabel('更多消息操作', { exact: true });
    const answerActions = answer.locator('.chat-message-actions');
    await expect(answerActions).toHaveAttribute('data-latest-answer', 'true');
    await expect(answerActions.getByRole('button')).toHaveCount(2);
    await messageActions.focus();
    await page.keyboard.press('Enter');
    await expect(answer.getByRole('menuitem', { name: '复制', exact: true })).toBeFocused();
    await expect(answer.getByRole('menuitem', { name: '朗读', exact: true })).toBeVisible();
    await expect(answer.getByRole('menuitemcheckbox', { name: '标记为有帮助' })).not.toBeChecked();
    await page.keyboard.press('End');
    await expect(answer.getByRole('menuitem', { name: '从此消息分叉', exact: true })).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await expect(answer.getByRole('menuitem', { name: '复制', exact: true })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(answer.getByRole('menu')).toBeHidden();
    await expect(messageActions).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await expect(answer.getByRole('menuitem', { name: '复制', exact: true })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(answer.getByRole('menu')).toBeHidden();
    await expect(messageActions).not.toBeFocused();
    const touch = await page.context().newCDPSession(page);
    try {
      await touch.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
      await page.mouse.move(0, 0);
      await page.locator('#followup-message').focus();
      const actions = answer.locator('.chat-message-actions');
      await expect
        .poll(() => page.evaluate(() => matchMedia('(any-pointer: coarse)').matches))
        .toBe(true);
      await expect(actions).toHaveCSS('opacity', '1');
      const target = await messageActions.boundingBox();
      expect(target!.width).toBeGreaterThanOrEqual(44);
      expect(target!.height).toBeGreaterThanOrEqual(44);
      await messageActions.scrollIntoViewIfNeeded();
      const rect = await messageActions.boundingBox();
      await touch.send('Input.dispatchTouchEvent', {
        type: 'touchStart',
        touchPoints: [{ x: rect!.x + rect!.width / 2, y: rect!.y + rect!.height / 2 }],
      });
      await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await expect(answer.getByRole('menu')).toBeVisible();
      const menuFits = await answer.getByRole('menu').evaluate((element) => {
        const menu = element.getBoundingClientRect();
        const scroll = element.closest('.chat-scroll')!.getBoundingClientRect();
        return menu.top >= scroll.top && menu.bottom <= scroll.bottom;
      });
      expect(menuFits).toBe(true);
      await page.locator('#followup-message').click();
      await expect(answer.getByRole('menu')).toBeHidden();
    } finally {
      await touch.send('Emulation.setTouchEmulationEnabled', { enabled: false });
      await touch.detach();
    }
    await messageActions.click();
    await answer.getByRole('menuitem', { name: '从此消息分叉', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '从此消息分叉', exact: true });
    dropFork = true;
    await dialog.getByRole('button', { name: '创建分支', exact: true }).click();
    await expect(dialog.getByRole('alert')).toContainText('未收到分叉回执');
    await dialog.getByRole('button', { name: '重试分叉', exact: true }).click();
    await expect(dialog).toHaveCount(0);
    const forkId = forks[1]!.forkTaskId;
    await expect
      .poll(() =>
        page.evaluate(() => JSON.parse(localStorage.getItem('horae.navigation-view.v1')!).taskId),
      )
      .toBe(forkId);
    expect(forks).toHaveLength(3);
    expect(forks[2]).toEqual(forks[1]);
    expect((await read(forkId)).messages.map((item) => item.excerpt)).toEqual(
      parentBefore.messages.map((item) => item.excerpt),
    );
    expect((await read(forkId)).view.budget.spent).toBe(0);
    expect(calls).toBe(2);

    const parentRow = page
      .locator('button.conversation-name')
      .and(page.getByRole('button', { name: parentBefore.view.task.title, exact: true }));
    await parentRow.click();
    await expect(page.locator('#followup-message')).toHaveValue('主会话未提交草稿');
    const showFork = async () => {
      await answer.getByLabel('更多消息操作').click();
      await answer.getByRole('menuitem', { name: '从此消息分叉', exact: true }).click();
    };
    await showFork();
    const current = await read(parentId);
    await service.handle('desktop.submitUserMessage', {
      submissionId: randomUUID(),
      taskId: parentId,
      message: '父会话在分叉确认前另有更新',
      intent: 'SAVE',
      expectedInputVersion: current.view.task.inputVersion,
      expectedContractVersion: current.view.task.contractVersion,
      expectedAuthorizationVersion: current.view.task.authorizationVersion,
      expectedOwnerEpoch: current.view.task.ownerEpoch,
      expectedRunId: current.run?.id ?? null,
    });
    await dialog.getByRole('button', { name: '创建分支', exact: true }).click();
    await expect(dialog.getByRole('alert')).toContainText('原会话已更新');
    await dialog.getByRole('button', { name: '关闭', exact: true }).click();
    await expect(page.getByText('父会话在分叉确认前另有更新', { exact: true })).toBeVisible();

    holdFork = Promise.withResolvers<void>();
    await showFork();
    await dialog.getByRole('button', { name: '创建分支', exact: true }).click();
    await expect.poll(() => forks.length).toBe(5);
    await dialog.getByRole('button', { name: '关闭', exact: true }).click();
    const sideRow = page.locator('button.conversation-name').filter({ hasText: '侧聊：' });
    await sideRow.click();
    const selected = () =>
      page.evaluate(
        () => JSON.parse(localStorage.getItem('horae.navigation-view.v1')!).taskId as string | null,
      );
    await expect.poll(selected).toBe(sideId);
    holdFork.resolve();
    await expect
      .poll(() =>
        page.evaluate((id) => localStorage.getItem('horae.pending-fork.v1:' + id), parentId),
      )
      .toBeNull();
    expect(await selected()).toBe(sideId);
    expect((await read(forks[4]!.forkTaskId)).view.budget.spent).toBe(0);

    await parentRow.click();
    await expect(answer).toBeVisible();
    const composer = page.locator('#followup-message');
    await composer.fill('启动可中止的流式回复');
    await expect(composer).toHaveValue('启动可中止的流式回复');
    const advance = page.getByRole('button', { name: '提交并推进', exact: true });
    await expect(advance).toBeEnabled();
    await advance.click();
    await expect(preview).toHaveText('取消前的临时片段');
    await sideRow.click();
    await expect.poll(selected).toBe(sideId);
    await expect(page.getByText(sideAnswer, { exact: true })).toBeVisible();
    await expect(preview).toHaveCount(0);
    await parentRow.click();
    await expect(preview).toHaveText('取消前的临时片段');
    await page.getByRole('button', { name: '停止当前执行', exact: true }).click();
    await expect.poll(async () => (await read(parentId)).run?.state).toBe('STOPPED');
    modelGates[2]!.resolve();
    await expect(preview).toHaveCount(0);
    await expect(liveActivity).toHaveCount(0);
    // Cancellation keeps the already-public prefix only as an interrupted record.
    // Neither the unfinished stream nor its later suffix may become an answer.
    await service.drain();
    const stopped = await read(parentId);
    expect(stopped.run).toMatchObject({ state: 'STOPPED', reason: 'USER_INTERRUPTED' });
    const partial = stopped.messages.filter((item) => item.excerpt.includes('取消前的临时片段'));
    expect(partial).toHaveLength(1);
    expect(partial[0]).toMatchObject({
      role: 'assistant',
      kind: 'invalid',
      excerpt: expect.stringContaining('已收到的部分回复'),
    });
    expect(stopped.messages.some((item) => item.excerpt.includes('不应提交的尾段'))).toBe(false);
    await expect(page.locator('.transcript-failure')).toContainText('取消前的临时片段');

    const diagnosticFile = join(directory, 'task-diagnostics.json');
    await launched.evaluate(({ dialog }, filePath) => {
      dialog.showSaveDialog = async () => ({ canceled: false, filePath });
    }, diagnosticFile);
    await page.getByRole('menuitem', { name: '视图菜单', exact: true }).click();
    await page.getByRole('menuitem', { name: '运行记录', exact: true }).click();
    await page.getByRole('button', { name: '导出诊断包', exact: true }).click();
    const exportDialog = page.getByRole('dialog', { name: '导出任务诊断包', exact: true });
    await exportDialog.getByLabel('开始时间（可选）').fill('2020-01-01T00:00');
    await exportDialog.getByRole('button', { name: '导出 JSON', exact: true }).click();
    await expect(exportDialog.getByRole('status')).toContainText('task-diagnostics.json');
    const diagnostics = readFileSync(diagnosticFile, 'utf8');
    expect(Buffer.byteLength(diagnostics)).toBeLessThan(TASK_DIAGNOSTICS_MAX_BYTES);
    expect(diagnostics).not.toContain('分支验收父会话');
    expect(diagnostics).not.toContain('取消前的临时片段');
    const authoritative = await read(parentId);
    const exported = JSON.parse(diagnostics);
    expect(exported).toMatchObject({
      kind: 'horae-task-diagnostics',
      version: 1,
      task: { id: parentId },
      currentRun: { id: authoritative.run?.id, state: 'STOPPED' },
      budget: authoritative.view.budget,
      operations: expect.arrayContaining([
        expect.objectContaining({ capability: 'model.generate' }),
      ]),
    });
    expect(exported.events.length).toBeGreaterThan(0);
    await page.keyboard.press('Escape');
    await expect(exportDialog).toHaveCount(0);

    await page.getByRole('button', { name: '新任务首页', exact: true }).click();
    await page.locator('#root-goal').fill('子代理显示验收');
    await page.getByRole('button', { name: '发送并开始', exact: true }).click();
    await expect(page.getByText('子代理显示验收', { exact: true }).last()).toBeVisible();
    await expect
      .poll(async () => {
        const id = await selected();
        return !!id && id !== parentId && id !== sideId;
      })
      .toBe(true);
    const delegationParentId = (await selected())!;
    await launched.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]!.setContentSize(1707, 1020),
    );
    const draft = page.getByLabel('后续补充消息', { exact: true });
    await draft.fill('等子代理完成后再继续。');
    const overview = page.getByRole('complementary', { name: '侧栏摘要', exact: true });
    await page.getByRole('button', { name: '切换摘要面板', exact: true }).click();
    await expect(overview.getByRole('button', { name: '打开子智能体', exact: true })).toContainText(
      '1 已开启',
    );
    await page.keyboard.press('Escape');
    const launcher = page.getByRole('region', { name: '新标签页工具', exact: true });
    const openLauncher = async () => {
      const newTab = page.getByRole('button', { name: '新建工作区标签', exact: true });
      if (!(await newTab.isVisible())) {
        await page.getByRole('menuitem', { name: '视图菜单', exact: true }).click();
        await page.getByRole('menuitem', { name: '运行记录', exact: true }).click();
      }
      await newTab.click();
      await expect(launcher).toBeVisible();
    };
    await openLauncher();
    const more = launcher.getByRole('button', { name: '更多工具...', exact: true });
    await more.click();
    await launcher.getByRole('button', { name: '上下文与权限', exact: true }).focus();
    await page.keyboard.press('Escape');
    await expect(more).toBeFocused();
    await expect(more).toHaveAttribute('aria-expanded', 'false');
    const blankTabs = page.getByRole('tab', { name: '新标签页', exact: true });
    const countBeforeNew = await blankTabs.count();
    const addressBar = launcher.getByRole('textbox', { name: '输入网址', exact: true });
    await addressBar.fill('未提交的网址');
    await page.keyboard.press('Control+Shift+B');
    await expect(blankTabs).toHaveCount(countBeforeNew + 1);
    await expect(addressBar).toHaveValue('');
    await expect(addressBar).toBeFocused();
    await launcher.getByRole('button', { name: '新建页面', exact: true }).click();
    await expect(blankTabs).toHaveCount(countBeforeNew + 2);
    await expect(addressBar).toBeFocused();
    await captureSidePanel(launched, evidence, 'right-launcher');
    await page.keyboard.press('Control+w');
    await expect(blankTabs).toHaveCount(countBeforeNew + 1);
    await page.keyboard.press('Control+w');
    await expect(addressBar).toHaveValue('未提交的网址');
    await launcher.getByRole('button', { name: /子智能体/ }).click();
    const list = page.getByRole('region', { name: '子智能体列表', exact: true });
    const agent = list.getByRole('button', { name: /给出独立的离线验收结论/ });
    await expect(list.getByRole('heading', { name: '已开启 · 1', exact: true })).toBeVisible();
    await expect(agent).toContainText('执行中');
    await captureSidePanel(launched, evidence, 'right-agents-list');
    await agent.click();
    const detail = page.getByRole('region', { name: '子智能体详情', exact: true });
    const back = detail.getByRole('button', { name: '返回子智能体列表', exact: true });
    await expect(back).toBeFocused();
    await detail.locator('.side-agent-run summary').click();
    await expect(detail.getByText('2 次', { exact: true })).toBeVisible();
    await expect(detail.getByText('1 轮', { exact: true })).toBeVisible();
    await detail.locator('.side-agent-run summary').click();
    modelGates[3]!.resolve();
    await expect(detail.getByText('已完成', { exact: true })).toBeVisible();
    await expect(detail.getByRole('article', { name: '委派结果' })).toContainText(
      '子代理已交付离线报告。',
    );
    await captureSidePanel(launched, evidence, 'right-agent-result');
    await openLauncher();
    await page.getByRole('tab', { name: '子智能体', exact: true }).click();
    await expect(detail.getByRole('article', { name: '委派结果' })).toContainText(
      '子代理已交付离线报告。',
    );
    await detail.getByRole('button', { name: '查看结果原件', exact: true }).click();
    const reader = page.getByRole('complementary', { name: '保存的公开内容', exact: true });
    await expect(reader).toContainText('子代理已交付离线报告。');
    await page.getByRole('button', { name: '关闭标签 保存的公开内容', exact: true }).click();
    await expect(detail).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(list.getByRole('heading', { name: '完成 · 1', exact: true })).toBeVisible();
    await expect(agent).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('button', { name: '关闭工作面板', exact: true })).toHaveCount(0);
    await expect(draft).toHaveValue('等子代理完成后再继续。');
    await page.getByRole('button', { name: '切换摘要面板', exact: true }).click();
    await expect(overview.getByRole('button', { name: '打开子智能体', exact: true })).toContainText(
      '1 完成',
    );
    await page.keyboard.press('Escape');
    const [delegated] = (await service.handle('desktop.listUserSubagents', {
      taskId: delegationParentId,
    })) as SubagentRecord[];
    expect(delegated).toMatchObject({ state: 'SUCCEEDED', budgetLimit: 2, maxSteps: 1 });
    await expect(
      service.handle('desktop.getUserSubagent', { taskId: parentId, subagentId: delegated!.id }),
    ).rejects.toMatchObject({ code: 'SUBAGENT_NOT_FOUND' });

    await page.getByRole('button', { name: '新任务首页', exact: true }).click();
    const projectRoots = [];
    for (const name of ['次要目录', '主要目录']) {
      const path = join(directory, name);
      mkdirSync(path);
      writeFileSync(join(path, 'README.md'), name);
      const snapshot = (await service.handle('desktop.importProjectSnapshot', {
        rootPath: path,
      })) as { id: string };
      projectRoots.push({ id: randomUUID(), label: name, path, snapshotId: snapshot.id });
    }
    const primary = projectRoots[1]!;
    await service.handle('desktop.createNavigationProject', {
      id: randomUUID(),
      name: '终端验收项目',
      roots: projectRoots,
      primaryRootId: primary.id,
    });
    await page.getByRole('button', { name: '选择项目', exact: true }).click();
    await page.getByRole('option', { name: /终端验收项目/ }).click();
    await page.locator('#root-goal').fill('计划与待办验收');
    await page.getByRole('button', { name: '发送并开始', exact: true }).click();
    await expect(
      page.locator('article[data-message-id]').filter({ hasText: '可以编辑计划。' }),
    ).toBeVisible();
    const planTaskId = (await selected())!;
    await openLauncher();
    await launcher.getByRole('button', { name: '更多工具...', exact: true }).click();
    await launcher.getByRole('button', { name: '计划', exact: true }).click();
    const planPanel = page.locator('.side-plan details.panel-section').filter({
      has: page.locator('summary').filter({ hasText: /^计划与待办$/ }),
    });
    await planPanel.locator('summary').click();
    await planPanel.getByLabel('计划说明（可选）').fill('核对资料并完成指定步骤。');
    await planPanel.getByLabel('待办事项（每行一项）').fill('核对目录\n整理结果');
    await planPanel.getByRole('button', { name: '保存计划', exact: true }).click();
    await expect(planPanel.getByText('第 1 版 · 计划中 · 只读工具')).toBeVisible();
    await planPanel.getByRole('checkbox', { name: '核对目录', exact: true }).click();
    await expect(planPanel.getByRole('checkbox', { name: '核对目录', exact: true })).toBeChecked();
    const beforePlanning = await read(planTaskId);
    await service.handle('desktop.startUserTask', {
      taskId: planTaskId,
      expectedRevision: beforePlanning.view.task.revision,
      maxSteps: 1,
    });
    await expect(
      page.locator('article[data-message-id]').filter({ hasText: '只读计划调查完成。' }),
    ).toBeVisible();
    await expect.poll(async () => (await read(planTaskId)).run?.state).toBe('STOPPED');
    await planPanel.getByRole('button', { name: '批准计划', exact: true }).click();
    const executePlan = planPanel.getByRole('button', { name: '执行计划', exact: true });
    await expect(executePlan).toBeVisible();
    await planPanel.getByRole('button', { name: '编辑计划', exact: true }).click();
    await planPanel.getByLabel('待办事项（每行一项）').fill('核对目录\n整理结果\n检查交付');
    await planPanel.getByRole('button', { name: '保存计划', exact: true }).click();
    await expect(planPanel.getByText('第 2 版 · 计划中 · 只读工具')).toBeVisible();
    await expect(executePlan).toHaveCount(0);
    await expect(planPanel.getByRole('checkbox', { name: '核对目录', exact: true })).toBeChecked();
    await planPanel.getByRole('button', { name: '批准计划', exact: true }).click();
    await executePlan.click();
    await expect(
      page.locator('article[data-message-id]').filter({ hasText: '已执行第二版计划。' }),
    ).toBeVisible();
    const planned = (await service.handle('desktop.getTaskPlan', { taskId: planTaskId })) as {
      runId: string;
    };
    expect(planned).toMatchObject({ revision: 2, approvedRevision: 2, state: 'EXECUTING' });
    expect(planned.runId).toBe((await read(planTaskId)).run?.id);

    await openLauncher();
    await launcher.getByRole('button', { name: /^终端/ }).click();
    const terminal = page.getByRole('region', { name: '终端', exact: true });
    const shellInput = terminal.getByRole('textbox', { name: '终端输入', exact: true });
    const terminalTab = page.getByRole('tab', { name: '终端', exact: true });
    const screen = terminal.locator('.xterm-rows');
    const typeCommand = async (command: string) => {
      await expect(shellInput).toBeFocused();
      await page.keyboard.type(command);
      await page.keyboard.press('Enter');
    };
    await expect(screen).toContainText(primary.label + '>');
    await expect(screen).toHaveCSS('white-space', 'pre');
    await expect(screen).toHaveCSS('font-family', /monospace/i);
    await expect(terminal.locator('.xterm-viewport')).toHaveCSS(
      'background-color',
      await terminal.evaluate((element) => getComputedStyle(element).backgroundColor),
    );
    await expect(shellInput).toBeFocused();
    await captureSidePanel(launched, evidence, 'right-terminal');
    await typeCommand('$horaeN = 40 + 2; $PWD.Path | Set-Content cwd.txt -Encoding UTF8');
    const cwdFile = join(primary.path, 'cwd.txt');
    await expect
      .poll(() => existsSync(cwdFile) && readFileSync(cwdFile, 'utf8').trim())
      .toBe(primary.path);
    await openLauncher();
    await terminalTab.click();
    await typeCommand("Write-Output ('NEXT_VALUE_' + $horaeN)");
    await expect(screen).toContainText('NEXT_VALUE_42');
    await page.getByRole('button', { name: '关闭标签 终端', exact: true }).click();
    await expect(terminalTab).toHaveCount(0);
    await openLauncher();
    await launcher.getByRole('button', { name: /^终端/ }).click();
    await expect(screen).toContainText(primary.label + '>');
    await typeCommand("if (!$horaeN) { Write-Output ('FRESH_' + 'SHELL') }");
    await expect(screen).toContainText('FRESH_SHELL');

    await page.getByRole('menuitem', { name: '视图菜单', exact: true }).click();
    await page.getByRole('menuitem', { name: '运行记录', exact: true }).click();
    const host = page.locator('details').filter({
      has: page.locator('summary').filter({ hasText: /^宿主执行/ }),
    });
    await host.locator('summary').first().click();
    await launched.evaluate(({ dialog }, path) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
    }, projectRoots[0]!.path);
    await host.getByRole('button', { name: '选择目录并授权', exact: true }).click();
    await expect(host.getByRole('textbox', { name: '宿主命令' })).toHaveValue('node --version');
    const jobs = host.getByRole('region', { name: '后台作业', exact: true });
    await host.getByRole('button', { name: '后台运行', exact: true }).click();
    await expect(jobs.getByText('退出码 0', { exact: true })).toBeVisible({ timeout: 20_000 });
    await jobs.getByRole('button', { name: '输出', exact: true }).click();
    await expect(jobs.locator('pre')).toContainText(/v\d+\.\d+\.\d+/);

    webServer = createServer((request, response) => {
      response.setHeader('content-type', 'text/html; charset=utf-8');
      const name = request.url === '/next' ? 'two' : request.url === '/other' ? 'three' : 'one';
      response.end(`<title>Local pane ${name}</title><h1>Local pane ${name}</h1>`);
    }).listen(0, '127.0.0.1');
    await once(webServer, 'listening');
    const webAddress = webServer.address();
    if (!webAddress || typeof webAddress === 'string') throw new Error('Fixture address missing');
    const origin = `http://127.0.0.1:${webAddress.port}`;
    const viewState = () =>
      launched.evaluate(async ({ BrowserWindow }, localOrigin) => {
        const main = BrowserWindow.getAllWindows()[0];
        const view = main?.contentView.children.find(
          (child): child is Electron.WebContentsView =>
            'webContents' in child &&
            (child as Electron.WebContentsView).webContents.getURL().startsWith(localOrigin),
        );
        if (!view || !main) return null;
        return {
          visible: view.getVisible(),
          bounds: view.getBounds(),
          slot: await main.webContents.executeJavaScript(`(() => {
            const slot = document.querySelector('.side-browser-viewport');
            const box = slot?.getBoundingClientRect();
            return box && { bounds: box.toJSON(), hit: document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)?.className };
          })()`),
          isolated: view.webContents.session !== main.webContents.session,
          page: await view.webContents.executeJavaScript(
            "({ heading: document.querySelector('h1')?.textContent, bridge: typeof window.horae, node: typeof require })",
          ),
        };
      }, origin);
    await openLauncher();
    const address = launcher.getByRole('textbox', { name: '输入网址', exact: true });
    await address.fill(origin + '/');
    await address.press('Enter');
    await expect.poll(viewState).toMatchObject({
      visible: true,
      isolated: true,
      page: { heading: 'Local pane one', bridge: 'undefined', node: 'undefined' },
    });
    await address.fill(origin + '/next');
    await address.press('Enter');
    await expect.poll(viewState).toMatchObject({ page: { heading: 'Local pane two' } });
    await page.getByRole('button', { name: '打开资料空间', exact: true }).click();
    await expect
      .poll(viewState)
      .toMatchObject({ visible: false, page: { heading: 'Local pane two' } });
    await page.keyboard.press('Alt+ArrowLeft');
    await expect
      .poll(viewState)
      .toMatchObject({ visible: true, page: { heading: 'Local pane two' } });
    await launcher.getByRole('button', { name: '后退', exact: true }).click();
    await expect.poll(viewState).toMatchObject({ page: { heading: 'Local pane one' } });
    await launcher.getByRole('button', { name: '前进', exact: true }).click();
    await expect.poll(viewState).toMatchObject({ page: { heading: 'Local pane two' } });
    await page.getByRole('tab', { name: '终端', exact: true }).click();
    await expect.poll(viewState).toMatchObject({ visible: false });
    await openLauncher();
    await expect(address).toBeFocused();
    await expect(address).toHaveValue('');
    await address.fill(origin + '/other');
    await address.press('Enter');
    const secondWebTab = page.getByRole('tab', { name: 'Local pane three', exact: true });
    await expect(secondWebTab).toHaveAttribute('aria-selected', 'true');
    const webPages = () =>
      launched.evaluate(
        ({ BrowserWindow }, base) =>
          BrowserWindow.getAllWindows()[0]!
            .contentView.children.filter(
              (child): child is Electron.WebContentsView => 'webContents' in child,
            )
            .filter((child) => child.webContents.getURL().startsWith(base))
            .map((child) => ({
              path: new URL(child.webContents.getURL()).pathname,
              visible: child.getVisible(),
            })),
        origin,
      );
    await expect.poll(webPages).toEqual([
      { path: '/next', visible: false },
      { path: '/other', visible: true },
    ]);
    const pressInWebPage = (keyCode: string, shift = false) =>
      launched.evaluate(
        ({ BrowserWindow }, input) => {
          const view = BrowserWindow.getAllWindows()[0]!.contentView.children.find(
            (child): child is Electron.WebContentsView =>
              'webContents' in child &&
              child.getVisible() &&
              (child as Electron.WebContentsView).webContents.getURL().startsWith(input.origin),
          );
          if (!view) throw Error('Missing visible local page');
          view.webContents.focus();
          const modifiers: Electron.KeyboardInputEvent['modifiers'] = input.shift
            ? ['control', 'shift']
            : ['control'];
          view.webContents.sendInputEvent({ type: 'keyDown', keyCode: input.keyCode, modifiers });
          view.webContents.sendInputEvent({ type: 'keyUp', keyCode: input.keyCode, modifiers });
        },
        { keyCode, shift, origin },
      );
    await pressInWebPage('L');
    await expect(address).toBeFocused();
    await expect
      .poll(() =>
        address.evaluate((input: HTMLInputElement) =>
          input.value.slice(input.selectionStart ?? 0, input.selectionEnd ?? 0),
        ),
      )
      .toBe(origin + '/other');
    await pressInWebPage('T');
    await expect(address).toBeFocused();
    await expect(address).toHaveValue('');
    await page.keyboard.press('Control+w');
    await expect(secondWebTab).toHaveAttribute('aria-selected', 'true');
    await pressInWebPage('Tab', true);
    const firstWebTab = page.getByRole('tab', { name: 'Local pane two', exact: true });
    await expect(firstWebTab).toHaveAttribute('aria-selected', 'true');
    await expect.poll(webPages).toEqual([
      { path: '/next', visible: true },
      { path: '/other', visible: false },
    ]);
    await expect(address).toHaveValue(origin);
    await address.focus();
    await expect(address).toHaveValue(origin + '/next');
    await expect(launcher.getByRole('button', { name: '后退', exact: true })).toBeEnabled();
    await pressInWebPage('Tab');
    await expect(secondWebTab).toHaveAttribute('aria-selected', 'true');
    await expect.poll(webPages).toEqual([
      { path: '/next', visible: false },
      { path: '/other', visible: true },
    ]);
    await pressInWebPage('W');
    await expect.poll(webPages).toEqual([{ path: '/next', visible: true }]);
    await launcher.getByRole('button', { name: '关闭网页', exact: true }).click();
    await expect.poll(viewState).toBeNull();
    await launcher.getByRole('button', { name: '新建页面', exact: true }).click();
    await expect(address).toBeFocused();
    const moreTools = launcher.getByRole('button', { name: '更多工具...', exact: true });
    if ((await moreTools.getAttribute('aria-expanded')) !== 'true') await moreTools.click();
    await launcher.getByRole('button', { name: '上下文与权限', exact: true }).click();
    const rules = page
      .locator('details.panel-section')
      .filter({ has: page.locator('summary').filter({ hasText: /^工具规则$/ }) });
    await rules.locator('summary').click();
    await rules.getByLabel('当前任务的工具规则', { exact: true }).fill('deny browser.control');
    await rules.getByRole('button', { name: '保存工具规则', exact: true }).click();
    await expect(rules.getByText(/当前任务禁用.*browser.control/)).toBeVisible();
  } finally {
    firstDelta.resolve();
    for (const gate of modelGates) gate.resolve();
    holdFork?.resolve();
    if (application) {
      const closed = application.waitForEvent('close');
      await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.close());
      await closed;
    }
    await service?.stopActive().catch(() => {});
    await service?.drain();
    await server?.close();
    await kernel?.close();
    webServer?.closeAllConnections();
    webServer?.close();
    key.fill(0);
    if (
      dirname(resolve(directory)) !== resolve(tmpdir()) ||
      !basename(directory).startsWith('horae-conversation-fork-')
    )
      throw new Error('UNSAFE_TEST_CLEANUP');
    rmSync(directory, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  }
});
