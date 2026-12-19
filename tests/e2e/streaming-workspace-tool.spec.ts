import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import {
  configureLocalModelProject,
  launchProjectDesktop,
  temporaryProjectSource,
} from './helpers/local-model-project.js';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { electronProcessExit } from './helpers/electron-process.js';

type Observation = {
  name: string;
  requestId: string;
  resultArtifactHash: string;
  status: string;
  content: string;
};

function workTool(message: string, name: string, args: Record<string, unknown>) {
  return JSON.stringify({
    version: 1,
    kind: 'tool',
    message,
    frontier: { summary: '检查 Keil 工程', nextSteps: [], unresolved: [] },
    toolCall: { name, arguments: args },
  });
}

async function currentTask(page: Page) {
  return page.evaluate(async () => {
    const { tasks } = await window.horae.getSnapshot();
    if (!tasks[0]) return null;
    return window.horae.getUserTask({ taskId: tasks[0].task.id });
  });
}

test('streamed Keil project and source copies reach the bound directory and survive reopening', async () => {
  test.setTimeout(180_000);
  const profile = test.info().outputPath('profile');
  const runtime = test.info().outputPath('runtime');
  const source = temporaryProjectSource();
  const project = source.path;
  const projectFile = 'board.uvprojx';
  const filename = 'Source/firmware-' + randomUUID().slice(0, 8) + '.c';
  mkdirSync(join(project, 'Source'));
  const projectXml = `<?xml version="1.0" encoding="UTF-8"?>\r\n<Project><Targets><Target><Groups><Group><Files><File><FilePath>${filename}</FilePath></File></Files></Group></Groups></Target></Targets></Project>\r\n`;
  const contents =
    '\uFEFF// Keil 验证标记 ' + randomUUID() + '\r\nint main(void) { return 0; }\r\n';
  writeFileSync(join(project, projectFile), projectXml);
  writeFileSync(join(project, filename), contents);
  const copies = [projectFile, filename];
  const destination = '独立工程';
  const digest = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');
  const originals = copies.map((path) => digest(join(project, path)));
  const answer = '已复制工程描述和 C 源文件到独立工程目录。';

  const model = 'keil-e2e';
  const observations: Observation[][] = [];
  const problems: string[] = [];
  let invalid = false;
  let prefixSent = false;
  let release!: () => void;
  const resumeFirst = new Promise<void>((done) => {
    release = done;
  });
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url?.split('?')[0] !== '/v1/chat/completions') {
      res.writeHead(404).end();
      return;
    }
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const { messages } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const content = messages.at(-1).content;
      const prompt =
        typeof content === 'string'
          ? content
          : content.map((p: { text?: string }) => p.text ?? '').join('');
      const match = /BEGIN_TASK_PACKET\n([\s\S]*?)\nEND_TASK_PACKET/.exec(prompt);
      if (!match) throw new Error('Expected a frozen text-proposal task packet');
      const packet = JSON.parse(match[1]!);
      const observed: Observation[] = packet.projectToolObservations;
      observations.push(observed);
      let text: string;
      if (invalid || observations.length === 1) {
        text = workTool('我先查看工作区目录结构，定位现有 Keil 工程文件。', 'workspace.list', {
          cursor: 0,
          limit: invalid ? 101 : 100,
        });
      } else if (observations.length === 2) {
        const list = observed.find(
          (tool) => tool.name === 'workspace.list' && tool.status === 'OK',
        );
        if (!list) throw new Error('Second request did not receive a successful list receipt');
        const entries: { path: string }[] = JSON.parse(list.content).payload.entries;
        const descriptor = entries.find((entry) => entry.path.endsWith('.uvprojx'));
        if (!descriptor) throw new Error('Directory receipt did not list the project');
        text = workTool('读取 Keil 工程描述。', 'workspace.read', { path: descriptor.path });
      } else if (observations.length === 3 || observations.length === 4) {
        const reads = observations
          .flat()
          .filter((tool) => tool.name === 'workspace.read' && tool.status === 'OK');
        const sources = new Map<string, string>();
        for (const read of reads) {
          const { path, text } = JSON.parse(read.content).payload;
          sources.set(path, text);
        }
        const sourcePath = /<FilePath>([^<]+)<\/FilePath>/.exec(
          sources.get(projectFile) ?? '',
        )?.[1];
        if (!sourcePath) throw new Error('Project receipt did not describe a source file');
        if (observations.length === 3) {
          text = workTool('读取工程引用的 C 源码。', 'workspace.read', { path: sourcePath });
        } else {
          if (
            !sources.has(sourcePath) ||
            packet.workspaceAccess?.writeScope !== 'PROJECT_DIRECTORY'
          )
            throw new Error('Missing source receipt or bound project directory');
          text = workTool('在独立目录保留原工程结构。', 'workspace.edit', {
            expectedRevisionHash: packet.workspaceAccess.revisionHash,
            edits: [...sources].map(([path, content]) => ({
              op: 'create',
              path: `${destination}/${path}`,
              expectedHash: null,
              content,
            })),
          });
        }
      } else {
        const edit = observed.find(
          (tool) => tool.name === 'workspace.edit' && tool.status === 'OK',
        );
        if (!edit) throw new Error('Final request did not receive a successful edit receipt');
        const published = JSON.parse(edit.content).payload;
        if (
          published.kind !== 'edit' ||
          packet.workspaceAccess.revisionHash !== published.nextRevisionHash
        )
          throw new Error('Published revision does not match the edit receipt');
        for (const [index, path] of copies.entries()) {
          const change = published.changes.find(
            (item: { path: string }) => item.path === `${destination}/${path}`,
          );
          if (change?.afterHash !== originals[index] || change.beforeHash !== null)
            throw new Error('Copied bytes differ from source');
        }
        text = answer;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const common = { id: randomUUID(), model, object: 'chat.completion.chunk', created: 1 };
      const write = (fields: Record<string, unknown>) =>
        res.write('data: ' + JSON.stringify({ ...common, ...fields }) + '\n\n');
      for (let offset = 0; offset < text.length; offset += 13) {
        write({
          choices: [
            { index: 0, delta: { content: text.slice(offset, offset + 13) }, finish_reason: null },
          ],
        });
        if (observations.length === 1 && !prefixSent && offset > text.indexOf('"toolCall"')) {
          prefixSent = true;
          await resumeFirst;
        }
      }
      write({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
      write({ choices: [], usage: { prompt_tokens: 20, completion_tokens: 15, total_tokens: 35 } });
      res.end('data: [DONE]\n\n');
    } catch (error) {
      problems.push(String(error));
      if (!res.headersSent) res.writeHead(400);
      res.end();
    }
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const launch = () => launchProjectDesktop(runtime, profile);
  let app: ElectronApplication | undefined;
  const close = async () => {
    if (!app) return;
    const exited = electronProcessExit(app);
    const page = await app.firstWindow();
    await page.evaluate(() => window.horae.shutdownAndExit());
    await exited;
    app = undefined;
  };
  try {
    app = await launch();
    const page = await app.firstWindow();
    await configureLocalModelProject(app, page, url, model, project, 'Keil 流式测试');
    await page
      .locator('#root-goal')
      .fill('读取 Keil 工程，把工程描述和它引用的 C 源码按原目录结构复制到独立工程目录。');
    await page.getByRole('button', { name: '发送并开始', exact: true }).click();
    const transcript = page.getByRole('region', { name: '主对话消息' });
    await expect
      .poll(() => (problems.length ? problems[0] : prefixSent), { timeout: 30_000 })
      .toBe(true);
    expect((await currentTask(page))?.toolRequests).toHaveLength(0);
    expect(existsSync(join(project, destination))).toBe(false);
    await expect(transcript).not.toContainText('"toolCall"');
    await expect(transcript).not.toContainText('"frontier"');
    release();
    await expect
      .poll(async () => problems[0] ?? (await currentTask(page))?.run?.reason, { timeout: 45_000 })
      .toBe('DELIVERED');
    await expect(transcript.getByText(answer, { exact: true })).toHaveCount(1);
    const toolHistory = transcript.getByLabel('工具过程', { exact: true });
    // Each distinct public update starts a disclosure. The final edit has two file rows.
    await expect(toolHistory).toHaveCount(4);
    for (const group of await toolHistory.all()) {
      await expect(group).toBeVisible();
      await group.locator('summary').first().click();
    }
    await expect(toolHistory.getByRole('listitem')).toHaveCount(5);
    await expect(toolHistory.nth(2)).toContainText(filename);
    await expect(toolHistory.last()).toContainText('项目目录已创建');
    expect(copies.map((path) => digest(join(project, destination, path)))).toEqual(originals);
    expect(copies.map((path) => digest(join(project, path)))).toEqual(originals);
    await expect(transcript).not.toContainText('"toolCall"');
    await expect(transcript).not.toContainText('"frontier"');
    const delivered = await currentTask(page);
    expect(delivered?.toolRequests.map((r) => [r.call.name, r.state])).toEqual([
      ['workspace.list', 'SUCCEEDED'],
      ['workspace.read', 'SUCCEEDED'],
      ['workspace.read', 'SUCCEEDED'],
      ['workspace.edit', 'SUCCEEDED'],
    ]);
    for (const [i, receipt] of delivered!.toolRequests.entries()) {
      expect(observations[i + 1]).toContainEqual(
        expect.objectContaining({
          requestId: receipt.id,
          resultArtifactHash: receipt.resultArtifactHash,
        }),
      );
      expect(receipt.receiptArtifactHash).toBeTruthy();
    }
    expect(observations).toHaveLength(5);
    invalid = true;
    await page.locator('#followup-message').fill('再检查一次目录。');
    await page.locator('#followup-message').press('Enter');
    await expect
      .poll(async () => (await currentTask(page))?.run?.reason, { timeout: 30_000 })
      .toBe('MODEL_TOOL_PROTOCOL_ERROR');
    await expect(transcript).toContainText('没有执行');
    expect((await currentTask(page))?.toolRequests).toHaveLength(4);
    expect(observations).toHaveLength(6);
    expect(problems).toEqual([]);
    await close();
    app = await launch();
    const reopened = await app.firstWindow();
    const history = reopened.getByRole('region', { name: '主对话消息' });
    await expect(history.getByText(answer, { exact: true })).toHaveCount(1);
    await expect(history).toContainText('没有执行');
    await expect(history).not.toContainText('"toolCall"');
    await expect(history).not.toContainText('"frontier"');
    expect(copies.map((path) => digest(join(project, destination, path)))).toEqual(originals);
    expect((await currentTask(reopened))?.toolRequests.map((r) => r.id)).toEqual(
      delivered!.toolRequests.map((r) => r.id),
    );
    expect(observations).toHaveLength(6);
  } finally {
    release();
    try {
      await close();
    } finally {
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
      source.close();
    }
  }
});
