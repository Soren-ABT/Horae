import { expect, test, type ElectronApplication } from '@playwright/test';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import {
  configureLocalModelProject,
  launchProjectDesktop,
  temporaryProjectSource,
} from './helpers/local-model-project.js';
import { evidenceDirectory } from './helpers/evidence.js';
import { electronProcessExit } from './helpers/electron-process.js';

test('previews an actual edit before writing and sends the denial reason to the model', async () => {
  test.setTimeout(90_000);
  const source = temporaryProjectSource();
  const project = source.path;
  const path = 'approval.txt';
  const original = 'first line\r\n';
  writeFileSync(join(project, path), original);
  const feedback = '保留这个文件，改用新增的测试文件。';
  const model = 'offline-approval';
  const requests: string[] = [];
  let release!: (revision: string) => void;
  const revision = new Promise<string>((resolve) => {
    release = resolve;
  });
  const server = createServer(async (req, res) => {
    if (req.url !== '/v1/chat/completions' || req.method !== 'POST') {
      res.writeHead(404).end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push(Buffer.concat(chunks).toString('utf8'));
    const answer =
      requests.length === 1
        ? JSON.stringify({
            version: 1,
            kind: 'tool',
            message: '准备修改文档。',
            frontier: { summary: '等待审批', nextSteps: [], unresolved: [] },
            toolCall: {
              name: 'workspace.edit',
              arguments: {
                expectedRevisionHash: await revision,
                edits: [
                  {
                    op: 'replace',
                    path,
                    expectedHash: createHash('sha256').update(original).digest('hex'),
                    oldText: 'first line',
                    newText: 'second line',
                  },
                ],
              },
            },
          })
        : '已保留原文件。';
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const common = { id: randomUUID(), model, object: 'chat.completion.chunk', created: 1 };
    for (const fields of [
      { choices: [{ index: 0, delta: { content: answer }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
      { choices: [], usage: { prompt_tokens: 20, completion_tokens: 20, total_tokens: 40 } },
    ])
      res.write('data: ' + JSON.stringify({ ...common, ...fields }) + '\n\n');
    res.end('data: [DONE]\n\n');
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  let app: ElectronApplication | undefined;
  try {
    app = await launchProjectDesktop(
      test.info().outputPath('runtime'),
      test.info().outputPath('profile'),
    );
    const page = await app.firstWindow();
    await configureLocalModelProject(app, page, url, model, project, '审批预览');
    await page.locator('#root-goal').fill('请修改 approval.txt 的第一行。');
    await page.getByRole('button', { name: '发送并开始', exact: true }).click();
    await expect.poll(() => requests.length, { timeout: 30_000 }).toBe(1);
    const head = await page.evaluate(async () => {
      const { tasks } = await window.horae.getSnapshot();
      const taskId = tasks[0]!.task.id;
      const permission = await window.horae.getPermissionState({ taskId });
      await window.horae.setPermission({
        taskId,
        expectedRevision: permission.revision,
        sandbox: 'read-only',
        approval: 'ask',
      });
      return (await window.horae.getUserTask({ taskId }))!.workspace!.revisionHash;
    });
    release(head);
    const card = page.getByRole('region', { name: '待批准操作', exact: true });
    await expect(card).toBeVisible({ timeout: 20_000 });
    await card.locator('summary').filter({ hasText: path }).click();
    const preview = card.getByRole('region', { name: '待写入差异', exact: true });
    await expect(preview.locator('.diff-remove code')).toContainText('first line');
    await expect(preview.locator('.diff-add code')).toContainText('second line');
    expect(readFileSync(join(project, path), 'utf8')).toBe(original);
    await card.locator('summary').filter({ hasText: '拒绝理由' }).click();
    await card.getByRole('textbox', { name: '拒绝理由' }).fill(feedback);
    await card.screenshot({ path: join(evidenceDirectory('approval'), 'approval-preview.png') });
    await card.getByRole('button', { name: '拒绝', exact: true }).click();
    await expect(card).toHaveCount(0);
    await expect.poll(() => requests[1], { timeout: 25_000 }).toContain(feedback);
    await expect(page.getByRole('region', { name: '主对话消息' })).toContainText('已保留原文件。');
    expect(readFileSync(join(project, path), 'utf8')).toBe(original);
  } finally {
    release('');
    try {
      if (app) {
        const exit = electronProcessExit(app);
        await (await app.firstWindow()).evaluate(() => window.horae.shutdownAndExit());
        await exit;
      }
    } finally {
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
      source.close();
    }
  }
});
