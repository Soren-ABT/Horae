import { listenHttpFixture } from '../helpers/loopback-http.js';
import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { captureDesktopPage } from './helpers/capture-desktop-page.js';
import { electronProcessExit } from './helpers/electron-process.js';
import {
  configureLocalModelProject,
  launchProjectDesktop,
  temporaryProjectSource,
} from './helpers/local-model-project.js';

const lead = '我会先核对几篇经典 CNN 论文的正式出处。';
const notice = '工具请求格式有误，未执行。将重新生成。';
const bait = /bad\.tex|BAD_EDIT_CONTENT|BAD_FRONTIER/;
const wire = /"(?:version|tool|frontier|arguments|expectedRevisionHash)"\s*:|TOOL_RECOVERY/;

async function state(page: Page) {
  return page.evaluate(async () => {
    const { tasks } = await window.horae.getSnapshot();
    return tasks[0] && window.horae.getUserTask({ taskId: tasks[0].task.id });
  });
}

test('a near-duplicate tool preamble fails closed after one automatic correction', () =>
  runProtocolRecovery(false));
test('a trailing version without a closing brace stays out of the transcript and workspace', () =>
  runProtocolRecovery(true));

async function runProtocolRecovery(truncated: boolean) {
  test.setTimeout(110_000);
  const project = temporaryProjectSource();
  writeFileSync(join(project.path, '原稿.tex'), '% CNN');
  const target = join(project.path, 'bad.tex');
  const model = 'local-tool-recovery';
  let releaseRetry!: () => void;
  const retryGate = new Promise<void>((resolve) => {
    releaseRetry = resolve;
  });
  const issues: string[] = [];
  let calls = 0;
  let retryReady = false;
  let revision: string;
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url?.split('?')[0] !== '/v1/chat/completions') {
      res.writeHead(404).end();
      return;
    }
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const turn = ++calls;
      expect(turn).toBeLessThanOrEqual(2);
      expect(body).toMatchObject({ model, stream: true });
      const content = body.messages.at(-1).content;
      const prompt =
        typeof content === 'string'
          ? content
          : content.map((p: { text?: string }) => p.text ?? '').join('');
      const packet = JSON.parse(/BEGIN_TASK_PACKET\n([\s\S]*?)\nEND_TASK_PACKET/.exec(prompt)![1]!);
      expect(packet.workspaceAccess.writeScope).toBe('PROJECT_DIRECTORY');
      expect(packet.projectToolObservations).toHaveLength(0);
      expect(JSON.stringify(body.messages)).not.toMatch(bait);
      if (turn === 1) {
        expect(JSON.stringify(body.messages)).not.toContain('TOOL_RECOVERY');
        revision = packet.workspaceAccess.revisionHash;
      } else {
        expect(JSON.stringify(body.messages)).toContain('TOOL_RECOVERY');
        expect(packet.workspaceAccess.revisionHash).toBe(revision);
        retryReady = true;
        await retryGate;
      }
      const proposal = {
        kind: 'tool',
        message: truncated ? lead : '我先核对几篇经典 CNN 论文的正式出处。',
        tool: {
          name: 'workspace.edit',
          arguments: {
            expectedRevisionHash: packet.workspaceAccess.revisionHash,
            edits: [
              { op: 'create', path: 'bad.tex', expectedHash: null, content: 'BAD_EDIT_CONTENT' },
            ],
          },
        },
        frontier: { summary: 'BAD_FRONTIER', nextSteps: [], unresolved: [] },
      };
      const envelope = truncated
        ? JSON.stringify({ ...proposal, version: 1 }).slice(0, -1)
        : JSON.stringify({ version: 1, ...proposal });
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const common = { id: randomUUID(), model, object: 'chat.completion.chunk', created: 1 };
      const send = (fields: object) =>
        res.write('data: ' + JSON.stringify({ ...common, ...fields }) + '\n\n');
      const chunk = (delta: object, finish_reason: string | null = null) =>
        send({ choices: [{ index: 0, delta, finish_reason }] });
      chunk({ content: lead + '\n\n' });
      for (let i = 0; i < envelope.length; i += 7) chunk({ content: envelope.slice(i, i + 7) });
      chunk({}, 'stop');
      send({ choices: [], usage: { prompt_tokens: 20, completion_tokens: 15, total_tokens: 35 } });
      res.end('data: [DONE]\n\n');
    } catch (error) {
      issues.push(String(error));
      if (!res.headersSent) res.writeHead(400);
      res.end();
    }
  });
  await listenHttpFixture(server);
  const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  let instance: ElectronApplication | undefined;
  try {
    const app = (instance = await launchProjectDesktop(
      test.info().outputPath('runtime'),
      test.info().outputPath('profile'),
    ));
    const page = await app.firstWindow();
    page.on('pageerror', (error) => issues.push(error.message));
    const capture = (name: string) => captureDesktopPage(app, page, 'tool-protocol-recovery', name);
    await configureLocalModelProject(
      app,
      page,
      url,
      model,
      project.path,
      'CNN 论文综述',
      'openai',
      5,
    );
    const transcript = page.getByRole('region', { name: '主对话消息' });
    const checkSafe = async () => {
      expect(existsSync(target)).toBe(false);
      await expect(transcript).not.toContainText(wire);
      await expect(transcript).not.toContainText(bait);
      const task = (await state(page))!;
      expect(task.toolRequests).toHaveLength(0);
      expect(task.workspace?.revisionHash).toBe(revision);
      expect(task.messages.map((m) => m.excerpt).join('\n')).not.toMatch(bait);
      return task;
    };
    await page.locator('#root-goal').fill('帮我核对经典 CNN 论文的出处。');
    await page.getByRole('button', { name: '发送并开始', exact: true }).click();
    let initialRunId: string | undefined;
    // Regenerate from the current authority. Never repair or execute the broken call.
    {
      await expect.poll(() => issues[0] ?? retryReady, { timeout: 30_000 }).toBe(true);
      await expect(transcript).not.toContainText(notice);
      const initial = await checkSafe();
      expect(initial.run?.state).toBe('ACTIVE');
      initialRunId = initial.run!.id;
      await capture('retry');
      releaseRetry();
    }
    await expect
      .poll(async () => issues[0] ?? (await state(page))?.run?.reason, { timeout: 30_000 })
      .toBe('MODEL_TOOL_PROTOCOL_ERROR');
    await expect(transcript).toContainText('没有执行');
    await expect(transcript.locator('.transcript-failure')).toHaveCount(1);
    const final = await checkSafe();
    await expect(transcript).not.toContainText(notice);
    const expectedCalls = 2;
    expect(final.run).toMatchObject({
      state: 'STOPPED',
      stepsAllocated: expectedCalls,
      maxSteps: 5,
    });
    expect(final.turns.map((turn) => turn.runId)).toEqual(
      Array(expectedCalls).fill(initialRunId ?? final.run!.id),
    );
    await capture('stopped');
    await page.keyboard.press('Control+k');
    const palette = page.getByRole('dialog', { name: '搜索与命令', exact: true });
    await palette.getByRole('searchbox').fill('上下文与权限');
    await palette
      .getByRole('group', { name: '搜索分类' })
      .getByRole('button', { name: '操作', exact: true })
      .click();
    await palette
      .getByRole('region', { name: '快捷操作' })
      .getByRole('button', { name: /^上下文与权限/ })
      .click();
    const context = page.getByRole('complementary', { name: '上下文与权限', exact: true });
    await expect(context).toBeVisible();
    await expect(context).not.toContainText(bait);
    await capture('context');
    expect(existsSync(target)).toBe(false);
    expect(calls).toBe(expectedCalls);
    expect(issues).toEqual([]);
  } finally {
    releaseRetry();
    try {
      if (instance) {
        const exited = electronProcessExit(instance);
        await (await instance.firstWindow()).evaluate(() => window.horae.shutdownAndExit());
        await exited;
      }
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      project.close();
    }
  }
}
