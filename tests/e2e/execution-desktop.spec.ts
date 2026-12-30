import { electronProcessExit } from './helpers/electron-process.js';
import { evidenceDirectory } from './helpers/evidence.js';
import { seedHistoricalTask } from '../helpers/desktop-resources.js';
import {
  test,
  expect,
  _electron as electron,
  type ElectronApplication,
  type Page,
} from '@playwright/test';
import { createRequire } from 'node:module';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { KernelClient } from '../../dist/packages/kernel/src/index.js';
import { DesktopService } from '../../dist/packages/control/src/service.js';
import { createDesktopController } from '../../dist/packages/control/src/index.js';
import { ArtifactStore } from '../../dist/packages/storage/src/index.js';
import { EXECUTION_ENVIRONMENT } from '../../packages/contracts/src/execution.js';
import type {
  ExecutionObservation,
  PreparedExecution,
  ExecutionProbe,
} from '../../packages/contracts/src/execution.js';
import type { ExecutionBackend } from '../../packages/kernel/src/execution-runner.js';
import type { TaskView } from '../../packages/kernel/src/index.js';
import type { UserTaskView, WorkProposal } from '../../packages/contracts/src/user-task.js';
import type { UserExecutionsView } from '../../packages/contracts/src/user-execution.js';
import type { ProjectSnapshotSummary } from '../../packages/contracts/src/project.js';
import type { DesktopApi } from '../../apps/desktop/src/shared/types.js';

const require = createRequire(import.meta.url);
async function openTaskPanel(page: Page, title: string) {
  await page.keyboard.press('Control+k');
  const palette = page.getByRole('dialog', { name: '搜索与命令', exact: true });
  await palette.getByRole('searchbox').fill(title);
  await palette
    .getByRole('group', { name: '搜索分类', exact: true })
    .getByRole('button', { name: '操作', exact: true })
    .click();
  await palette
    .getByRole('region', { name: '快捷操作', exact: true })
    .getByRole('button', { name: new RegExp('^' + title) })
    .click();
}

const stdoutText =
  'OFFLINE PROTOCOL FIXTURE — no container was run.\n<iframe src="app://local/index.html"></iframe>\n' +
  'Recorded output '.repeat(60) +
  '\n' +
  'Saved fixture output.\n'.repeat(1000) +
  'END OF FIXTURE OUTPUT\n';

/** Constructor-only protocol fixture: exercises the real ledger, not Docker execution. */
class OfflineExecutionFixture implements ExecutionBackend {
  state: ExecutionObservation['state'] = 'MISSING';
  starts = 0;
  constructor(readonly dataDir: string) {}
  async probe(): Promise<ExecutionProbe> {
    return {
      status: 'AVAILABLE',
      reasonCode: 'READY',
      reason: 'Offline protocol fixture; no container exists.',
      checkedAt: new Date().toISOString(),
      environment: EXECUTION_ENVIRONMENT,
      engineVersion: 'fixture',
      apiVersion: '1.51',
    };
  }
  handle(prepared: PreparedExecution) {
    return {
      requestHash: prepared.requestHash,
      containerId: 'a'.repeat(64),
      stagingContainerId: 'b'.repeat(64),
    };
  }
  async prepare(prepared: PreparedExecution) {
    this.state = 'CREATED';
    return {
      status: 'PREPARED' as const,
      handle: this.handle(prepared),
      reason: 'Offline protocol fixture',
    };
  }
  async inspect(prepared: PreparedExecution): Promise<ExecutionObservation> {
    return {
      state: this.state,
      handle: this.state === 'MISSING' ? null : this.handle(prepared),
      exitCode: this.state === 'EXITED' ? 0 : null,
      oomKilled: false,
      startedAt: null,
      finishedAt: null,
      observedAt: new Date().toISOString(),
      reason: 'Offline protocol fixture; no container was run.',
    };
  }
  async start(prepared: PreparedExecution) {
    this.starts++;
    this.state = 'EXITED';
    return this.inspect(prepared);
  }
  async cancel(prepared: PreparedExecution) {
    this.state = 'EXITED';
    return this.inspect(prepared);
  }
  async collect(prepared: PreparedExecution) {
    const artifacts = new ArtifactStore(this.dataDir),
      stdout = artifacts.put(stdoutText),
      stderr = artifacts.put('OFFLINE FIXTURE STDERR\n');
    return {
      status: 'COLLECTED' as const,
      reason: 'Offline fixture output only',
      output: {
        stdoutHash: stdout.hash,
        stderrHash: stderr.hash,
        stdoutBytes: stdout.size,
        stderrBytes: stderr.size,
        truncated: false,
        completeness: 'NOT_PROVEN' as const,
        observation: await this.inspect(prepared),
      },
    };
  }
  async cleanup() {
    this.state = 'MISSING';
    return { status: 'CLEANED' as const, reason: 'Offline fixture resource state cleared' };
  }
}

test('offline protocol fixture: recoverable run requests and model log pages remain distinct from execution and verification', async () => {
  const evidence = evidenceDirectory('execution');
  test.setTimeout(120000);
  const directory = mkdtempSync(join(tmpdir(), 'horae-execution-desktop-'));
  const dataDir = join(directory, 'runtime'),
    source = join(directory, 'project');
  mkdirSync(source);
  writeFileSync(join(source, 'answer.js'), 'console.log(42);\n');
  let processExited: Promise<void> | undefined;
  let kernel: KernelClient | undefined, application: ElectronApplication | undefined;
  try {
    kernel = await KernelClient.open(dataDir);
    const backend = new OfflineExecutionFixture(dataDir);
    let revisionHash = '';
    let modelCalls = 0;
    const service = new DesktopService(kernel, dataDir, () => {}, undefined, true, {
      executionBackend: backend,
      modelFetch: async (_url, init) => {
        modelCalls++;
        const prompt = JSON.parse(String(init?.body)).input as string;
        const packet = JSON.parse(
          prompt.split('\nBEGIN_TASK_PACKET\n')[1]!.split('\nEND_TASK_PACKET\n')[0]!,
        );
        const executionResult = packet.projectToolObservations
          .map((observation: { content: string }) => JSON.parse(observation.content))
          .find((result: { payload: { kind: string } }) =>
            ['execution', 'execution_log'].includes(result.payload.kind),
          );
        const tool: WorkProposal['tool'] =
          modelCalls <= 3
            ? {
                name: 'workspace.run',
                arguments: {
                  argv: ['node', 'answer.js'],
                  timeoutMs: 1000,
                  expectedRevisionHash: modelCalls === 1 ? 'f'.repeat(64) : revisionHash,
                  ...(modelCalls === 2 ? { cwdRelative: 'missing-directory' } : {}),
                },
              }
            : {
                name: 'workspace.log',
                arguments: {
                  jobId: executionResult.payload.jobId,
                  stream: 'stdout',
                  offsetBytes: modelCalls === 4 ? 0 : Buffer.byteLength(stdoutText) - 128,
                  maxBytes: 4096,
                },
              };
        const proposal: WorkProposal = {
          version: 1,
          kind: 'tool',
          message:
            modelCalls < 3
              ? '我会用离线记录核对版本和工作目录。'
              : modelCalls === 3
                ? '前两次请求都没能启动。我会用修正后的请求检查模拟输出。'
                : '记录里有两路输出，我再检查日志分页。这里没有启动容器。',
          frontier: {
            summary: 'Explicit synthetic protocol fixture.',
            nextSteps: [],
            unresolved: ['No independent verification has occurred.'],
          },
          tool,
        };
        return new Response(
          [
            { type: 'response.output_text.delta', delta: JSON.stringify(proposal) },
            {
              type: 'response.completed',
              response: {
                status: 'completed',
                model: 'offline-e2e',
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
      },
    });
    const connection = (await service.handle('desktop.saveConnection', {
      id: 'offline-execution',
      provider: 'openai',
      model: 'offline-e2e',
      label: 'Offline protocol fixture',
      apiKey: 'FAKE-OFFLINE-KEY',
    })) as { id: string; revision: number };
    const snapshot = (await service.handle('desktop.importProjectSnapshot', {
      rootPath: source,
    })) as ProjectSnapshotSummary;
    const rate = { numerator: 1000000, denominator: 1 };
    let view = (await seedHistoricalTask(kernel!, {
      mode: 'coding',
      title: '执行回执协议夹具 · 未运行容器',
      goal: 'Inspect synthetic execution receipts without treating them as verification.',
      hardConstraints: [
        { id: 'fixture', text: 'No real container was run; do not claim execution validation.' },
      ],
      connectionId: connection.id,
      connectionRevision: connection.revision,
      projectSnapshotId: snapshot.id,
      budgetMicroUsd: 1000000,
      maxOutputTokens: 1024,
      priceProfile: {
        id: 'offline-price',
        revision: 1,
        provider: 'openai',
        model: 'offline-e2e',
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
        outputTokenCeiling: 1024,
        provenance: { kind: 'user-configured', reference: 'Offline protocol fixture rates' },
      },
    })) as TaskView;
    view = (await service.handle('desktop.enableUserWorkspace', {
      taskId: view.task.id,
      expectedRevision: view.task.revision,
    })) as TaskView;
    view = (await service.handle('desktop.enableUserExecution', {
      taskId: view.task.id,
      expectedRevision: view.task.revision,
      environmentId: EXECUTION_ENVIRONMENT.id,
      environmentRevision: EXECUTION_ENVIRONMENT.revision,
    })) as TaskView;
    const initial = (await service.handle('desktop.userTask', {
      taskId: view.task.id,
    })) as UserTaskView;
    revisionHash = initial.workspace!.revisionHash;
    await service.handle('desktop.startUserTask', {
      taskId: view.task.id,
      expectedRevision: view.task.revision,
      maxSteps: 5,
    });
    await service.drain();
    const ledger = (await service.handle('desktop.userExecutions', {
      taskId: view.task.id,
    })) as UserExecutionsView;
    expect(backend.starts).toBe(1);
    expect(modelCalls).toBe(5);
    expect(ledger.totalJobs).toBe(1);
    expect(ledger.budget.jobsAllocated).toBe(1);
    expect(ledger.jobs[0]).toMatchObject({
      state: 'CLEANED',
      outcome: 'EXITED',
      output: { completeness: 'NOT_PROVEN' },
    });
    const completed = (await service.handle('desktop.userTask', {
      taskId: view.task.id,
    })) as UserTaskView;
    expect(completed.toolRequests.map((request) => request.resultStatus)).toEqual([
      'CONFLICT',
      'INVALID_REQUEST',
      'OK',
      'OK',
      'OK',
    ]);
    expect(completed.toolRequests.slice(0, 2).every((request) => !request.executionJobId)).toBe(
      true,
    );
    await service.handle('desktop.deleteConnection', connection.id);
    await kernel.close();
    kernel = undefined;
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
    processExited = electronProcessExit(application);
    const page = await application.firstWindow();
    await application.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]!.webContents.setBackgroundThrottling(false),
    );
    await page
      .locator('.conversation-name')
      .filter({ hasText: '执行回执协议夹具 · 未运行容器' })
      .click();
    await expect(
      page.locator('.topbar .breadcrumb').filter({ hasText: '执行回执协议夹具 · 未运行容器' }),
    ).toBeVisible();
    await test.step('inspect the newest recorded tool from the composer and resume its draft', async () => {
      const input = page.locator('#followup-message');
      const record = (
        await page.evaluate(
          (taskId) => window.horae.listActivity({ taskId, limit: 1 }),
          view.task.id,
        )
      ).entries[0]!;
      const latest = page.locator(
        '.chat-scroll [data-activity-turn-id="' + record.turnId + '"] > summary',
      );
      await expect(latest).toBeVisible();
      const draft = '请保留本条草稿和选区';
      await input.fill(draft);
      await input.evaluate((element: HTMLTextAreaElement) => element.setSelectionRange(2, 5));
      await input.dispatchEvent('keydown', { key: 'F4', isComposing: true });
      await expect(input).toBeFocused();
      await input.press('F4');
      await expect(latest).toBeFocused();
      await latest.press('Enter');
      await expect(latest.locator('..')).toHaveAttribute('open', '');
      await latest.press('Escape');
      await expect(input).toBeFocused();
      await expect(input).toHaveValue(draft);
      expect(
        await input.evaluate((element: HTMLTextAreaElement) => [
          element.selectionStart,
          element.selectionEnd,
        ]),
      ).toEqual([2, 5]);
      await input.fill('');
    });
    await test.step('inspect recorded stdout and stderr in their original transcript row', async () => {
      const record = await page.evaluate(async (taskId) => {
        const [activity, executions] = await Promise.all([
          window.horae.listActivity({ taskId, limit: 100 }),
          window.horae.getUserExecutions({ taskId, limit: 20 }),
        ]);
        const request = executions.jobs.find((job) => job.output)?.toolRequestId;
        return activity.entries.find((entry) => entry.id === request);
      }, view.task.id);
      expect(record?.turnId).toBeTruthy();
      const group = page
        .locator('.chat-scroll')
        .locator(
          '[data-activity-turn-id="' +
            record!.turnId +
            '"],[data-activity-turns~="' +
            record!.turnId +
            '"]',
        )
        .first();
      const trigger = group.locator(':scope > summary');
      await expect(group).toHaveAttribute('data-direct-command', 'true');
      await trigger.click();
      await expect(group.getByRole('img', { name: /展开查看原因/ })).toHaveCount(0);
      await expect(group.locator('.command-trigger')).toBeHidden();
      const output = group.locator('.command-output');
      await expect(output.locator('.command-outcome')).toHaveText('成功');
      await expect(output.locator('pre')).toContainText('OFFLINE PROTOCOL FIXTURE');
      await expect(trigger).toHaveCSS('font-size', '15px');
      await expect(output.locator('pre')).toHaveCSS('font-size', '15px');
      await expect(output.locator('pre')).toHaveCSS('font-family', /monospace/i);
      await expect(
        group.getByText(/查看原始提议|查看最初提议|结构化提议|查看公开原件/),
      ).toHaveCount(0);
      await expect(output.getByRole('button', { name: '复制输出' })).toBeVisible();
      await expect(output.getByRole('button', { name: '复制命令' })).toBeVisible();
      const command = output.locator('.command-line code');
      const log = output.getByRole('region', { name: '命令输出' });
      await expect(command).toHaveText('node answer.js');
      // A disclosure can still be moving even when its text is readable.
      // Compare the same resting geometry before and after scrolling the log.
      await command.evaluate(async (node) => {
        const settling: Promise<Animation>[] = [];
        for (let element: Element | null = node; element; element = element.parentElement) {
          for (const animation of element.getAnimations()) {
            if (
              animation.playState === 'running' &&
              Number.isFinite(animation.effect?.getComputedTiming().endTime)
            ) {
              settling.push(animation.finished);
            }
          }
        }
        await Promise.allSettled(settling);
      });
      const beforeScroll = await command.boundingBox();
      expect(
        await log.evaluate((node) => {
          node.scrollLeft = 100;
          node.scrollTop = 130;
          return node.scrollLeft > 0 && node.scrollTop > 0;
        }),
      ).toBe(true);
      expect(await command.boundingBox()).toEqual(beforeScroll);
      const wrap = output.getByRole('button', { name: '输出自动换行' });
      await wrap.click();
      await expect(log).toHaveCSS('white-space', 'pre-wrap');
      await expect
        .poll(() => log.evaluate((node) => node.scrollWidth <= node.clientWidth + 1))
        .toBe(true);
      await output.getByRole('button', { name: '后续输出' }).click();
      await expect(output.locator('pre')).toContainText('END OF FIXTURE OUTPUT');
      await output.getByRole('button', { name: '错误', exact: true }).click();
      await expect(output.locator('pre')).toContainText('OFFLINE FIXTURE STDERR');
      await expect(wrap).toHaveAttribute('aria-pressed', 'true');
      await wrap.click();
      await expect(log).toHaveCSS('white-space', 'pre');
      await expect(output.getByRole('button', { name: '错误', exact: true })).toHaveAttribute(
        'aria-pressed',
        'true',
      );
      await expect(output.getByRole('button', { name: '输出', exact: true })).toHaveAttribute(
        'aria-pressed',
        'false',
      );
      await expect(output.locator('pre')).not.toContainText('END OF FIXTURE OUTPUT');
      await expect(output.getByRole('button', { name: '复制输出' })).toBeEnabled();
      await group.scrollIntoViewIfNeeded();
      const screenshot = await application!.evaluate(async ({ BrowserWindow }) => {
        const window = BrowserWindow.getAllWindows()[0]!;
        window.webContents.invalidate();
        await window.capturePage(undefined, { stayHidden: true });
        return (await window.capturePage(undefined, { stayHidden: true }))
          .toPNG()
          .toString('base64');
      });
      writeFileSync(join(evidence, 'chat-command.png'), Buffer.from(screenshot, 'base64'));
      const bounds = (await group.boundingBox())!;
      const detail = await application!.evaluate(
        async ({ BrowserWindow }, rect) =>
          (await BrowserWindow.getAllWindows()[0]!.capturePage(rect, { stayHidden: true }))
            .toPNG()
            .toString('base64'),
        {
          x: Math.floor(bounds.x),
          y: Math.floor(bounds.y),
          width: Math.ceil(bounds.width),
          height: Math.ceil(bounds.height),
        },
      );
      writeFileSync(join(evidence, 'chat-command-detail.png'), Buffer.from(detail, 'base64'));
      const stdout = output.getByRole('button', { name: '输出', exact: true });
      const stderr = output.getByRole('button', { name: '错误', exact: true });
      await stdout.press('Enter');
      await expect(log).toContainText('END OF FIXTURE OUTPUT');
      await expect(output.getByRole('button', { name: '后续输出' })).toBeDisabled();
      const previous = output.getByRole('button', { name: '前一段输出' });
      await previous.press('Enter');
      await expect(log).toContainText('OFFLINE PROTOCOL FIXTURE');
      await expect(previous).toBeFocused();
      await expect(previous).toBeDisabled();
      const position = await log.evaluate((node) => {
        node.scrollLeft = 92;
        node.scrollTop = 117;
        return [node.scrollLeft, node.scrollTop];
      });
      expect(position.every((value) => value > 0)).toBe(true);
      await stderr.press('Enter');
      await expect(log).toContainText('OFFLINE FIXTURE STDERR');
      await stdout.press('Enter');
      await expect(log).toContainText('OFFLINE PROTOCOL FIXTURE');
      await expect
        .poll(() => log.evaluate((node) => [node.scrollLeft, node.scrollTop]))
        .toEqual(position);
      await log.press('Escape');
      await expect(output).toHaveCount(0);
      await expect(trigger).toBeFocused();
      const rejected = page.locator('.chat-scroll .flow-burst[data-tone="attention"]').first();
      await expect(rejected.getByRole('img', { name: /展开查看原因/ })).toBeVisible();
      await rejected.locator(':scope > summary').click();
      await expect(rejected.getByRole('img', { name: /展开查看原因/ })).toHaveCount(0);
      const denied = rejected.locator('.activity-inline-row.is-denied').first();
      const reason = denied.getByRole('button', { name: /查看拒绝原因/ });
      await expect(reason).toHaveCSS('font-size', '15px');
      await reason.click();
      await expect(denied.locator('.activity-row-explanation')).toBeVisible();
      await expect(denied.locator('.command-output')).toHaveCount(0);
      await reason.press('Escape');
      await expect(reason).toBeFocused();
      await expect(denied.locator('.activity-row-explanation')).toHaveCount(0);
      await expect(rejected).toHaveAttribute('open', '');
    });
    await page.getByRole('button', { name: '添加上下文', exact: true }).click();
    await page.getByRole('menuitem', { name: /文件与工作副本/ }).click();
    const history = page.getByRole('region', { name: '工具回执', exact: true });
    await expect(history.getByText('请求未执行 · 可修正', { exact: true })).toHaveCount(2);
    await history.locator('.tool-receipt').first().locator('summary').first().click();
    await history
      .locator('.tool-receipt')
      .first()
      .getByRole('button', { name: '查看工具产物 ↗', exact: true })
      .click();
    const artifactDialog = page.getByRole('complementary', { name: '工具产物', exact: true });
    await expect(artifactDialog).toContainText('STALE_WORKSPACE');
    await expect(artifactDialog).toContainText('没有创建运行任务');
    await page.keyboard.press('Escape');
    const modelLogReceipt = history
      .locator('.tool-receipt')
      .filter({ hasText: '读取已保存日志' })
      .last();
    await modelLogReceipt.locator('summary').first().click();
    await modelLogReceipt.getByRole('button', { name: '查看工具产物 ↗', exact: true }).click();
    await expect(artifactDialog).toContainText('未重新执行命令');
    await expect(artifactDialog).toContainText('END OF FIXTURE OUTPUT');
    await expect(artifactDialog).toContainText('来源副本 ' + revisionHash);
    await expect(artifactDialog).toContainText('NOT_PROVEN');
    await application.evaluate(async ({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0]!;
      window.webContents.invalidate();
      await window.capturePage(undefined, { stayHidden: true });
    });
    await page.evaluate(async () => {
      for (const animation of document.getAnimations()) animation.finish();
      await new Promise<void>((done) =>
        requestAnimationFrame(() => requestAnimationFrame(() => done())),
      );
    });
    const receiptCapture = await application.evaluate(async ({ BrowserWindow }) =>
      (await BrowserWindow.getAllWindows()[0]!.capturePage(undefined, { stayHidden: true }))
        .toPNG()
        .toString('base64'),
    );
    writeFileSync(
      join(evidence, 'horae-model-log-protocol-fixture-m6.png'),
      Buffer.from(receiptCapture, 'base64'),
    );
    await page.keyboard.press('Escape');
    await openTaskPanel(page, '运行记录');
    const card = page.getByRole('region', { name: '构建与测试', exact: true });
    await expect(card.locator('.execution-disclosure')).not.toHaveAttribute('open');
    await card.locator('.execution-summary').click();
    await expect(card).toContainText('运行已收束');
    await expect(card).toContainText('退出码 0');
    await expect(card).toContainText('完整性未独立证明');
    await expect(card).not.toContainText('测试通过');
    const openLog = card.getByRole('button', { name: '查看执行日志 ↗', exact: true });
    await openLog.click();
    const dialog = page.getByRole('complementary', { name: '执行日志', exact: true });
    await expect(dialog).toBeVisible();
    await expect(dialog.locator('pre')).toContainText('OFFLINE PROTOCOL FIXTURE');
    await expect(dialog.locator('pre')).toContainText('<iframe');
    expect(await page.locator('iframe').count()).toBe(0);
    await dialog.getByRole('button', { name: '下一段', exact: true }).click();
    await expect(dialog.locator('pre')).toContainText('END OF FIXTURE OUTPUT');
    await dialog.getByRole('button', { name: '上一段', exact: true }).click();
    await expect(dialog.locator('pre')).toContainText('OFFLINE PROTOCOL FIXTURE');
    await dialog.getByRole('tab', { name: '标准输出', exact: true }).focus();
    await page.keyboard.press('ArrowRight');
    await expect(dialog.getByRole('tab', { name: '标准错误', exact: true })).toBeFocused();
    await expect(dialog.locator('pre')).toContainText('OFFLINE FIXTURE STDERR');
    await dialog.getByRole('tab', { name: '标准输出', exact: true }).click();
    await expect(dialog.locator('pre')).toContainText('OFFLINE PROTOCOL FIXTURE');
    await application.evaluate(async ({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0]!;
      window.webContents.invalidate();
      await window.capturePage(undefined, { stayHidden: true });
    });
    await page.evaluate(async () => {
      for (const animation of document.getAnimations()) animation.finish();
      await new Promise<void>((done) =>
        requestAnimationFrame(() => requestAnimationFrame(() => done())),
      );
    });
    const capture = await application.evaluate(async ({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0]!;
      return {
        png: (await window.capturePage(undefined, { stayHidden: true })).toPNG().toString('base64'),
        visible: window.isVisible(),
      };
    });
    expect(capture.visible).toBe(false);
    writeFileSync(
      join(evidence, 'horae-execution-log-protocol-fixture-m6.png'),
      Buffer.from(capture.png, 'base64'),
    );
    await page.keyboard.press('Escape');
    await expect(openLog).toBeFocused();
    await card.getByRole('button', { name: '撤销执行权限', exact: true }).click();
    await expect(card).toContainText('执行权限已撤销');
    await expect(card).toContainText('历史版本');
    const final = await page.evaluate(
      (taskId) => (window as unknown as { horae: DesktopApi }).horae.getUserTask({ taskId }),
      view.task.id,
    );
    expect(final?.view.task.status).not.toBe('ACCEPTED');
    expect(final?.view.evidence).toHaveLength(0);
    expect(readFileSync(join(source, 'answer.js'), 'utf8')).toBe('console.log(42);\n');
    const closed = application.waitForEvent('close');
    await page.evaluate(() => (window as unknown as { horae: DesktopApi }).horae.shutdownAndExit());
    await closed;
    application = undefined;
    await expect.poll(() => existsSync(join(dataDir, 'control-endpoint.json'))).toBe(false);
  } finally {
    await kernel?.close();
    if (application) {
      const closed = application.waitForEvent('close');
      await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.close());
      await closed;
    }
    if (existsSync(join(dataDir, 'control-endpoint.json'))) {
      const controller = await createDesktopController({
        dataDir,
        nodePath: process.execPath,
        daemonPath: resolve('dist/apps/daemon/src/main.js'),
        backend: 'native',
      });
      await controller.shutdown();
      await new Promise<void>((done) => setTimeout(done, 200));
    }
    if (
      dirname(resolve(directory)) !== resolve(tmpdir()) ||
      !basename(directory).startsWith('horae-execution-desktop-')
    )
      throw new Error('UNSAFE_TEST_CLEANUP');
    await processExited;
    rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
