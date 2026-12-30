import { listenHttpFixture } from '../helpers/loopback-http.js';
import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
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

const model = 'local-file-recovery';
const filename = '综述.tex';
const anchor = '% INSERT_REVIEW';
const skeleton = '\\documentclass{ctexart}\n\\begin{document}\n' + anchor + '\n\\end{document}\n';
const section = '\\section{卷积神经网络}\n本文梳理从 LeNet 到 ResNet 的演进。';
const completed = skeleton.replace(anchor, section);
const answer = '已创建独立文件《综述.tex》，原稿保持不变。';
const wire =
  /\{\s*"ver|"(?:version|kind|frontier|toolCall|tool|arguments|expectedRevisionHash)"\s*:|WRITE_RECOVERY|DROPPED_CONTENT/;
const digest = (text: string) => createHash('sha256').update(text).digest('hex');

interface Observation {
  name: string;
  requestId: string;
  resultArtifactHash: string;
  receiptArtifactHash: string;
  status: string;
  currentVersion: boolean;
  content: string;
}

function edit(message: string, revision: string, change: object, truncated = false) {
  const json = JSON.stringify({
    version: 1,
    kind: 'tool',
    message,
    [truncated ? 'tool' : 'toolCall']: {
      name: 'workspace.edit',
      arguments: { expectedRevisionHash: revision, edits: [{ path: filename, ...change }] },
    },
    frontier: { summary: '撰写 CNN 综述', nextSteps: [], unresolved: [] },
  });
  // The provider stops inside the quoted LaTeX content, before the rest of the envelope.
  return truncated ? json.slice(0, json.indexOf('CUT_HERE')) : json;
}

async function state(page: Page) {
  return page.evaluate(async () => {
    const { tasks } = await window.horae.getSnapshot();
    return tasks[0] && window.horae.getUserTask({ taskId: tasks[0].task.id });
  });
}

test('a truncated file creation recovers once in the same run and edits only the new file', async () => {
  test.setTimeout(180_000);
  const project = temporaryProjectSource();
  const original = join(project.path, '原稿.tex');
  const originalText = '% 请保留原稿 ' + randomUUID() + '\r\n';
  writeFileSync(original, originalText);
  const output = join(project.path, filename);
  const gates = Array.from({ length: 3 }, () => Promise.withResolvers<void>());
  const receipts: Observation[] = [];
  const issues: string[] = [];
  let calls = 0;
  let stage = 0;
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
      expect(body).toMatchObject({ model, stream: true });
      const content = body.messages.at(-1).content;
      const prompt =
        typeof content === 'string'
          ? content
          : content.map((p: { text?: string }) => p.text ?? '').join('');
      const packet = JSON.parse(/BEGIN_TASK_PACKET\n([\s\S]*?)\nEND_TASK_PACKET/.exec(prompt)![1]!);
      const current = packet.workspaceAccess.revisionHash;
      const observations: Observation[] = packet.projectToolObservations;
      expect(packet.workspaceAccess.writeScope).toBe('PROJECT_DIRECTORY');
      let text: string;
      if (turn === 1) {
        expect(prompt).toContain('创建独立文件');
        expect(JSON.stringify(body.messages)).not.toContain('WRITE_RECOVERY');
        revision = current;
        text = edit(
          '我会将综述写入独立的 LaTeX 文件。',
          current,
          {
            op: 'create',
            expectedHash: null,
            content: skeleton.replace(
              anchor,
              'DROPPED_CONTENT\n' + section.repeat(12) + 'CUT_HERE',
            ),
          },
          true,
        );
      } else if (turn === 2) {
        expect(JSON.stringify(body.messages)).toContain('WRITE_RECOVERY');
        expect(observations).toHaveLength(0);
        expect(current).toBe(revision);
        text = edit('先创建文档骨架。', current, {
          op: 'create',
          expectedHash: null,
          content: skeleton,
        });
      } else if (turn === 3 || turn === 4) {
        const fresh = observations.filter(
          (item) => item.name === 'workspace.edit' && item.currentVersion,
        );
        expect(fresh).toHaveLength(1);
        const receipt = fresh[0]!;
        expect(receipt.status).toBe('OK');
        const result = JSON.parse(receipt.content);
        expect(result).toMatchObject({
          revisionHash: revision,
          payload: {
            kind: 'edit',
            nextRevisionHash: current,
            changes: [
              {
                path: filename,
                beforeHash: turn === 3 ? null : digest(skeleton),
                afterHash: digest(turn === 3 ? skeleton : completed),
              },
            ],
          },
        });
        expect(current).not.toBe(revision);
        receipts.push(receipt);
        revision = result.payload.nextRevisionHash;
        text =
          turn === 3
            ? edit('补入卷积神经网络的发展脉络。', revision, {
                op: 'replace',
                expectedHash: result.payload.changes[0].afterHash,
                oldText: anchor,
                newText: section,
              })
            : answer;
      } else throw new Error('Unexpected model request after delivery');

      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const common = { id: randomUUID(), model, object: 'chat.completion.chunk', created: 1 };
      const send = (fields: object) =>
        res.write('data: ' + JSON.stringify({ ...common, ...fields }) + '\n\n');
      const chunk = (delta: object, finish_reason: string | null = null) =>
        send({ choices: [{ index: 0, delta, finish_reason }] });
      // Pause before each complete edit so the disk and the public transcript can be checked.
      if (turn === 2 || turn === 3) {
        stage = turn;
        await gates[turn - 1]!.promise;
      }
      for (let offset = 0; offset < text.length; offset += 11)
        chunk({ content: text.slice(offset, offset + 11) });
      if (turn === 1) {
        stage = turn;
        await gates[0]!.promise;
      }
      chunk({}, turn === 1 ? 'length' : 'stop');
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
  const launch = () =>
    launchProjectDesktop(test.info().outputPath('runtime'), test.info().outputPath('profile'));
  let app: ElectronApplication | undefined;
  const close = async () => {
    if (!app) return;
    const exited = electronProcessExit(app);
    await (await app.firstWindow()).evaluate(() => window.horae.shutdownAndExit());
    await exited;
    app = undefined;
  };
  try {
    app = await launch();
    const page = await app.firstWindow();
    page.on('pageerror', (error) => issues.push(error.message));
    await configureLocalModelProject(
      app,
      page,
      url,
      model,
      project.path,
      'CNN 论文综述',
      'openai',
      4,
    );
    const transcript = page.getByRole('region', { name: '主对话消息' });
    const monitor = await page.evaluateHandle((pattern) => {
      const forbidden = new RegExp(pattern);
      const leaks: string[] = [];
      const observer = new MutationObserver(() => {
        const text =
          document.querySelector<HTMLElement>('[aria-label="主对话消息"]')?.innerText ?? '';
        const match = forbidden.exec(text);
        if (match && !leaks.length) leaks.push(match[0]);
      });
      observer.observe(document.body, { subtree: true, childList: true, characterData: true });
      return { leaks, stop: () => observer.disconnect() };
    }, wire.source);
    await page.locator('#root-goal').fill('创建独立文件');
    await page.getByRole('button', { name: '发送并开始', exact: true }).click();
    await expect(transcript).toContainText('创建独立文件');
    const waitFor = (n: number) =>
      expect.poll(() => issues[0] ?? stage, { timeout: 30_000 }).toBe(n);
    await waitFor(1);
    const initial = (await state(page))!;
    const runId = initial.run!.id;
    expect(initial.toolRequests).toHaveLength(0);
    expect(existsSync(output)).toBe(false);
    await expect(transcript).not.toContainText(wire);
    gates[0]!.resolve();
    await waitFor(2);
    expect((await state(page))!.toolRequests).toHaveLength(0);
    expect(existsSync(output)).toBe(false);
    expect(readFileSync(original, 'utf8')).toBe(originalText);
    await expect(transcript).not.toContainText(wire);
    await captureDesktopPage(app, page, 'file-creation-recovery', 'recovering');
    gates[1]!.resolve();
    await waitFor(3);
    expect(readFileSync(output, 'utf8')).toBe(skeleton);
    expect(readFileSync(original, 'utf8')).toBe(originalText);
    await captureDesktopPage(app, page, 'file-creation-recovery', 'skeleton');
    gates[2]!.resolve();
    await expect
      .poll(async () => issues[0] ?? (await state(page))?.run?.reason, { timeout: 45_000 })
      .toBe('DELIVERED');

    const verify = async (window: Page) => {
      const history = window.getByRole('region', { name: '主对话消息' });
      await expect(history.getByText(answer, { exact: true })).toHaveCount(1);
      await expect(history).not.toContainText(wire);
      const saved = (await state(window))!;
      expect(saved.run).toMatchObject({
        id: runId,
        reason: 'DELIVERED',
        maxSteps: 4,
        stepsAllocated: 4,
      });
      expect(saved.turns).toHaveLength(4);
      expect(saved.turns.every((turn) => turn.runId === runId)).toBe(true);
      expect(
        saved.messages
          .filter((m) => !m.internal)
          .map((m) => m.excerpt)
          .join('\n'),
      ).not.toMatch(wire);
      expect(saved.toolRequests).toHaveLength(2);
      expect(receipts).toHaveLength(2);
      for (const [i, item] of saved.toolRequests.entries()) {
        const receipt = receipts[i]!;
        expect(item).toMatchObject({
          id: receipt.requestId,
          call: {
            name: 'workspace.edit',
            arguments: { edits: [{ path: filename, op: i === 0 ? 'create' : 'replace' }] },
          },
          state: 'SUCCEEDED',
          sourceTurnId: saved.turns[i + 1]!.id,
          resultArtifactHash: receipt.resultArtifactHash,
          receiptArtifactHash: receipt.receiptArtifactHash,
        });
        expect(item.resultArtifactHash).toBeTruthy();
        expect(item.receiptArtifactHash).toBeTruthy();
      }
      expect(readFileSync(original, 'utf8')).toBe(originalText);
      expect(readFileSync(output, 'utf8')).toBe(completed);
      expect(calls).toBe(4);
      expect(issues).toEqual([]);
    };
    await verify(page);
    await captureDesktopPage(app, page, 'file-creation-recovery', 'delivered');
    expect(
      await monitor.evaluate((record) => {
        record.stop();
        return record.leaks;
      }),
    ).toEqual([]);
    await close();
    app = await launch();
    const reopened = await app.firstWindow();
    await verify(reopened);
    await captureDesktopPage(app, reopened, 'file-creation-recovery', 'reopened');
  } finally {
    gates.forEach((gate) => gate.resolve());
    try {
      await close();
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      project.close();
    }
  }
});
