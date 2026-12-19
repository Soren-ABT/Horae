import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { endpointPath, servePipeDaemon } from '../../dist/packages/control/src/pipe-server.js';
import { createDesktopController } from '../../dist/packages/control/src/index.js';
import { electronProcessExit } from './helpers/electron-process.js';
import {
  configureLocalModelProject,
  launchProjectDesktop,
  temporaryProjectSource,
} from './helpers/local-model-project.js';

function gate() {
  let release!: () => void;
  const reached = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { reached, release };
}

const model = 'deepseek-v4-pro';

function messageStream(res: ServerResponse) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const send = (type: string, value: object = {}) =>
    res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...value }) + '\n\n');
  send('message_start', {
    message: {
      id: randomUUID(),
      model,
      role: 'assistant',
      type: 'message',
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: {
        input_tokens: 20,
        output_tokens: 0,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      },
    },
  });
  send('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
  return {
    delta: (text: string) =>
      send('content_block_delta', { index: 0, delta: { type: 'text_delta', text } }),
    finish() {
      send('content_block_stop', { index: 0 });
      send('message_delta', {
        delta: { stop_reason: 'end_turn', stop_sequence: null },
        usage: {
          input_tokens: 20,
          output_tokens: 15,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
        },
      });
      send('message_stop');
      res.end();
    },
  };
}

async function state(page: Page) {
  return page.evaluate(async () => {
    const { tasks } = await window.horae.getSnapshot();
    return tasks[0] && window.horae.getUserTask({ taskId: tasks[0].task.id });
  });
}

interface ToolObservation {
  name: string;
  status: string;
  content: string;
  requestId: string;
  resultArtifactHash: string;
  receiptArtifactHash: string;
}

function readEnvelope(path: string, message: string) {
  return JSON.stringify({
    version: 1,
    kind: 'tool',
    message,
    frontier: { summary: '读取工程文件', nextSteps: [], unresolved: [] },
    tool: { name: 'project.read', arguments: { path, offsetBytes: 0, maxBytes: 4096 } },
  });
}

async function verifyMixedRead(sameRun: boolean) {
  test.setTimeout(150_000);
  const project = temporaryProjectSource();
  const flag = 'probe-' + randomUUID();
  const path = 'firmware.c';
  writeFileSync(join(project.path, path), '/* ' + flag + ' */\n');
  const warmupFiles = sameRun
    ? Array.from({ length: 5 }, (_, index) => ({
        path: 'operator-' + (index + 1) + '.c',
        content: '/* ' + randomUUID() + ' */\n',
      }))
    : [];
  for (const file of warmupFiles) writeFileSync(join(project.path, file.path), file.content);
  const lead =
    '我先读取工程文件，逐项仔细核对里面保存的固件标记，并检查文件内容与当前项目是否一致，再把读到的具体结果告诉你。';
  const first = '工程已就绪，可以检查文件了。';
  const answer = '实际读到的标记是 ' + flag + '。';
  const request = '请打开 firmware.c，把里面的标记告诉我。';
  const resumeText = gate(),
    resumeTool = gate();
  const issues: string[] = [];
  let calls = 0,
    mixedStage = 0;
  const observations: ToolObservation[] = [];
  const rememberRead = (reads: ToolObservation[], path: string, expectedText: string) => {
    const matches = reads.filter(
      (read) =>
        read.name === 'project.read' &&
        read.status === 'OK' &&
        JSON.parse(read.content).payload.path === path,
    );
    expect(matches).toHaveLength(1);
    const read = matches[0]!;
    const payload = JSON.parse(read.content).payload;
    expect(payload).toMatchObject({ kind: 'read', path, text: expectedText });
    observations.push(read);
    return payload.text as string;
  };
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url?.split('?')[0] !== '/v1/messages') {
      res.writeHead(404).end();
      return;
    }
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString());
      expect(body.model).toBe(model);
      expect(body.stream).toBe(true);
      expect(body.tools ?? []).toHaveLength(0);
      const { messages } = body;
      const content = messages.at(-1).content;
      const prompt =
        typeof content === 'string'
          ? content
          : content.map((part: { text?: string }) => part.text ?? '').join('');
      const packet = JSON.parse(/BEGIN_TASK_PACKET\n([\s\S]*?)\nEND_TASK_PACKET/.exec(prompt)![1]!);
      const stream = messageStream(res);
      calls++;
      const previousFile = warmupFiles[calls - 2];
      if (previousFile)
        rememberRead(packet.projectToolObservations, previousFile.path, previousFile.content);
      switch (calls) {
        case 1:
        case 2:
        case 3:
        case 4:
        case 5:
          if (sameRun) {
            const file = warmupFiles[calls - 1]!;
            stream.delta(readEnvelope(file.path, '我先检查 ' + file.path + '。'));
          } else {
            stream.delta(calls === 1 ? first : '已记录第' + calls + '轮。');
          }
          break;
        case 6: {
          expect(prompt).toContain(request);
          expect(packet.projectSnapshotAccess).toBeTruthy();
          stream.delta(lead + '\n\n');
          mixedStage = 1;
          await resumeText.reached;
          const envelope = readEnvelope(path, lead);
          for (let offset = 0; offset < envelope.length - 1; offset += 3)
            stream.delta(envelope.slice(offset, Math.min(offset + 3, envelope.length - 1)));
          mixedStage = 2;
          await resumeTool.reached;
          stream.delta('}');
          break;
        }
        case 7: {
          const text = rememberRead(packet.projectToolObservations, path, '/* ' + flag + ' */\n');
          const readFlag = /probe-[\w-]+/.exec(text)![0];
          stream.delta('实际读到的标记是 ');
          stream.delta(readFlag + '。');
          break;
        }
        default:
          throw new Error('Unexpected repeat of a completed model request');
      }
      stream.finish();
    } catch (error) {
      issues.push(String(error));
      if (!res.headersSent) res.writeHead(400);
      res.end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const local = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const endpoint = 'https://anthropic-messages.invalid';
  const runtime = test.info().outputPath('runtime');
  // Anthropic connections require remote HTTPS. Only the test daemon's fetch is routed
  // to loopback after the real SDK has constructed and scoped its Messages request.
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    if (url.origin !== endpoint) return originalFetch(input, init);
    return originalFetch(new URL(url.pathname + url.search, local), init);
  };
  let daemon: Promise<void> | undefined;
  const launch = async () => {
    daemon = servePipeDaemon(runtime);
    await Promise.race([
      expect.poll(() => existsSync(endpointPath(runtime)), { timeout: 20_000 }).toBe(true),
      daemon.then(() => {
        throw new Error('Test daemon closed before publishing its endpoint');
      }),
    ]);
    return launchProjectDesktop(runtime, test.info().outputPath('profile'));
  };
  let app: ElectronApplication | undefined;
  const close = async () => {
    if (app) {
      const exited = electronProcessExit(app);
      await (await app.firstWindow()).evaluate(() => window.horae.shutdownAndExit());
      await exited;
    } else if (daemon && existsSync(endpointPath(runtime))) {
      const controller = await createDesktopController({
        dataDir: runtime,
        backend: 'native',
      });
      await controller.shutdown();
    }
    await daemon;
    daemon = undefined;
    app = undefined;
  };
  const wire = /\{\s*"ver|"(?:version|frontier|toolCall|arguments)"\s*:/;
  try {
    app = await launch();
    const page = await app.firstWindow();
    await configureLocalModelProject(
      app,
      page,
      endpoint,
      model,
      project.path,
      '多轮读取',
      'anthropic',
      8,
    );
    const transcript = page.getByRole('region', { name: '主对话消息' });
    const captures = await page.evaluateHandle(
      ({ lead, forbidden }) => {
        const problems: string[] = [];
        const regex = new RegExp(forbidden);
        const monitor = () => {
          const text =
            document.querySelector<HTMLElement>('[aria-label="主对话消息"]')?.innerText ?? '';
          if (regex.test(text) || text.split(lead).length > 2) problems.push(text.slice(-600));
        };
        const observer = new MutationObserver(monitor);
        observer.observe(document.body, { subtree: true, childList: true, characterData: true });
        return { problems, stop: () => observer.disconnect() };
      },
      { lead, forbidden: wire.source },
    );
    await page.locator('#root-goal').fill(sameRun ? request : '开始这次固件检查。');
    await page.getByRole('button', { name: '发送并开始', exact: true }).click();
    if (!sameRun) {
      const committed = transcript.locator('.chat-message.from-assistant[data-message-id]');
      await expect(committed.filter({ hasText: first })).toBeVisible({ timeout: 30_000 });
      for (let turn = 2; turn <= 5; turn++) {
        const input = page.locator('#followup-message');
        await input.fill('请记录这是第' + turn + '轮。');
        await input.press('Enter');
        await expect(committed.filter({ hasText: '已记录第' + turn + '轮。' })).toBeVisible({
          timeout: 20_000,
        });
      }
      await page.locator('#followup-message').fill(request);
      await page.locator('#followup-message').press('Enter');
    }
    await expect.poll(() => issues[0] ?? mixedStage, { timeout: 30_000 }).toBe(1);
    await expect(transcript).toContainText(lead, { timeout: 10_000 });
    resumeText.release();
    await expect.poll(() => issues[0] ?? mixedStage).toBe(2);
    // Give the real renderer time to consume the incomplete envelope, including its tool arguments.
    await page.waitForTimeout(450);
    const prior = (await state(page))!;
    expect(prior.toolRequests.map((item) => item.state)).toEqual(
      warmupFiles.map(() => 'SUCCEEDED'),
    );
    const runId = prior.run!.id;
    await expect(transcript).not.toContainText(wire);
    resumeTool.release();
    await expect
      .poll(async () => issues[0] ?? (await state(page))?.run?.reason, { timeout: 35_000 })
      .toBe('DELIVERED');
    await expect(transcript.getByText(answer, { exact: true })).toHaveCount(1);
    const delivered = await state(page);
    const expectedIds = observations.map((item) => item.requestId);
    expect(new Set(expectedIds).size).toBe(warmupFiles.length + 1);
    expect(delivered?.run?.id).toBe(runId);
    if (sameRun) {
      expect(delivered!.turns).toHaveLength(7);
      expect(delivered!.turns.every((turn) => turn.runId === runId)).toBe(true);
    }
    expect(delivered!.toolRequests.map((read) => read.id)).toEqual(expectedIds);
    for (const [index, read] of delivered!.toolRequests.entries()) {
      const observed = observations[index]!;
      expect(read).toMatchObject({
        id: observed.requestId,
        state: 'SUCCEEDED',
        resultArtifactHash: observed.resultArtifactHash,
        receiptArtifactHash: observed.receiptArtifactHash,
      });
      expect(read.resultArtifactHash).toBeTruthy();
      expect(read.receiptArtifactHash).toBeTruthy();
    }
    const published = delivered!.messages.filter((m) => m.role === 'assistant' && !m.internal);
    expect(published.map((m) => m.excerpt).join('\n')).not.toMatch(wire);
    expect(published.filter((m) => m.excerpt === answer)).toHaveLength(1);
    expect(
      published
        .map((m) => m.excerpt)
        .join('\n')
        .split(lead).length - 1,
    ).toBeLessThanOrEqual(1);
    const activity = transcript.locator('details[data-activity-turn-id]');
    await expect(activity).toHaveCount(sameRun ? 2 : 1);
    if (sameRun) {
      await expect(activity.first().locator('summary')).toContainText('已读取 5 个文件');
      await expect(activity.first()).not.toContainText('我先检查');
      await activity.first().locator('summary').click();
      await expect(activity.first().locator('.activity-inline-row')).toHaveCount(5);
    }
    await expect(transcript.getByText(lead, { exact: true })).toHaveCount(1);
    await activity.last().locator('summary').click();
    await expect(activity.last()).toContainText(path);
    await expect(activity.last().locator('.activity-inline-row')).toHaveCount(1);
    await expect(transcript).not.toContainText(wire);
    expect(
      await captures.evaluate((record) => {
        record.stop();
        return record.problems;
      }),
    ).toEqual([]);
    await close();
    app = await launch();
    const reopened = await app.firstWindow();
    const history = reopened.getByRole('region', { name: '主对话消息' });
    if (!sameRun) await expect(history.getByText(first, { exact: true })).toHaveCount(1);
    await expect(history.getByText(answer, { exact: true })).toHaveCount(1);
    await expect(history.getByText(lead, { exact: true })).toHaveCount(1);
    await expect(history.locator('details[data-activity-turn-id]')).toHaveCount(sameRun ? 2 : 1);
    await expect(history).not.toContainText(wire);
    const restored = (await state(reopened))!;
    expect(restored.run!.id).toBe(runId);
    expect(restored.toolRequests.map((item) => item.id)).toEqual(expectedIds);
    expect(calls).toBe(7);
    expect(issues).toEqual([]);
  } finally {
    resumeText.release();
    resumeTool.release();
    try {
      await close();
    } finally {
      globalThis.fetch = originalFetch;
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      project.close();
    }
  }
}

test('one user send runs five tools before the sixth mixed Anthropic Messages response and reopens the same six receipts', () =>
  verifyMixedRead(true));
test('a sixth user send streams prose and project.read over Anthropic Messages and reopens once', () =>
  verifyMixedRead(false));
