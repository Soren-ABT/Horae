import { listenHttpFixture } from '../helpers/loopback-http.js';
import { expect, test } from '@playwright/test';
import { createServer, type ServerResponse } from 'node:http';
import { type AddressInfo } from 'node:net';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { captureDesktopPage } from './helpers/capture-desktop-page.js';
import { evidenceDirectory } from './helpers/evidence.js';
import { electronProcessExit } from './helpers/electron-process.js';
import {
  configureLocalModelProject,
  launchProjectDesktop,
  temporaryProjectSource,
} from './helpers/local-model-project.js';

const model = 'deepseek-flash';
const file = '卷积神经网络.tex';
const source = '% 初稿，请保留\n';
const doc = '\\documentclass{ctexart}\n\\begin{document}\n% NEXT\n\\end{document}\n';
const section = '\\section{研究背景}\n' + '深层卷积与残差学习。\n'.repeat(1350);
const revised = doc.replace('% NEXT', section);
const suffix = '% 核对完成\n';
const completed = revised + suffix;
const tail = '文稿包含研究背景和残差学习的说明。已核对生成文件的内容和版本，并保留了原始文稿。';
const hash = (body: string) => createHash('sha256').update(body).digest('hex');
const answer = '已写入独立的 LaTeX 文件，原稿未改动。';
const blocked = /PRIVATE_FRAGMENT|HALF_WRITE|input_json_delta|expectedRevisionHash|WRITE_RECOVERY/;

function message(response: ServerResponse, turn: number, args?: string) {
  response.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const send = (fields: object) =>
    response.write(
      'data: ' +
        JSON.stringify({
          id: 'reply-' + turn,
          model,
          object: 'chat.completion.chunk',
          created: 1,
          ...fields,
        }) +
        '\n\n',
    );
  const emit = (delta: object, finish_reason: string | null = null) =>
    send({ choices: [{ index: 0, delta, finish_reason }] });
  emit({ role: 'assistant', reasoning_content: 'PRIVATE_FRAGMENT' });
  if (args) {
    emit({
      tool_calls: [
        {
          index: 0,
          id: 'edit-' + turn,
          type: 'function',
          function: { name: 'workspace_', arguments: '' },
        },
      ],
    });
    emit({ tool_calls: [{ index: 0, function: { name: 'edit', arguments: '' } }] });
    for (let i = 0; i < args.length; i += 7)
      emit({ tool_calls: [{ index: 0, function: { arguments: args.slice(i, i + 7) } }] });
  } else if (turn !== 1) emit({ content: turn === 8 ? tail : answer });
  const cutoff = [2, 3, 5, 8].includes(turn);
  emit({}, cutoff ? 'length' : args || turn === 1 ? 'tool_calls' : 'stop');
  const completion_tokens = cutoff ? 32768 : 130;
  send({
    choices: [],
    usage: {
      prompt_tokens: 3200,
      prompt_cache_hit_tokens: 960,
      prompt_cache_miss_tokens: 2240,
      completion_tokens,
      total_tokens: 3200 + completion_tokens,
      completion_tokens_details: { reasoning_tokens: 64 },
    },
  });
  response.end('data: [DONE]\n\n');
}

test('native streaming recovers a missing call, interrupted edits and prose with paired receipts', async () => {
  test.setTimeout(150_000);
  const project = temporaryProjectSource();
  const target = join(project.path, file);
  const original = join(project.path, '原稿.tex');
  writeFileSync(original, source);
  const issues: string[] = [];
  let calls = 0;
  let originalRevision: string | undefined;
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
      expect(body).toMatchObject({ model, max_tokens: 32768, stream: true });
      expect(
        body.tools.some(
          (x: { function: { name: string } }) => x.function.name === 'workspace_edit',
        ),
      ).toBe(true);
      expect(JSON.stringify(body)).not.toContain('HALF_WRITE');
      const content = body.messages.findLast((m: { role: string }) => m.role === 'user').content;
      const outer = JSON.parse(typeof content === 'string' ? content : content[0].text);
      const packet = outer.currentPacket ? JSON.parse(outer.currentPacket) : outer;
      const results = body.messages.filter((m: { role: string }) => m.role === 'tool');
      // In coding-transcript-v1 the immutable opening grant is followed by
      // compact tool receipts. Only the latest successful edit pins this file.
      const result = results.length ? JSON.parse(results.at(-1).content) : null;
      const compact = result?.nextRevisionHash !== undefined;
      const revision = compact ? result.nextRevisionHash : packet.workspaceAccess.revisionHash;
      expect(revision).toMatch(compact ? /^@\d+$/ : /^[a-f0-9]{64}$/);
      const args = (edit: object) =>
        JSON.stringify({ expectedRevisionHash: revision, edits: [edit] });
      if (turn <= 4) {
        expect(results).toHaveLength(0);
        expect(existsSync(target)).toBe(false);
        if (turn === 1) {
          originalRevision = revision;
          message(res, turn);
        } else if (turn < 4) {
          expect(revision).toBe(originalRevision);
          expect(JSON.stringify(body)).toContain(turn === 2 ? 'TOOL_RECOVERY' : 'WRITE_RECOVERY');
          const cut = args({
            op: 'create',
            path: file,
            expectedHash: null,
            content: 'HALF_WRITE_NEXT',
          });
          message(res, turn, cut.slice(0, cut.indexOf('_NEXT')));
        } else {
          expect(revision).toBe(originalRevision);
          expect(JSON.stringify(body)).toContain('WRITE_RECOVERY');
          expect(JSON.stringify(body)).not.toContain('PRIVATE_FRAGMENT');
          message(res, turn, args({ op: 'create', path: file, expectedHash: null, content: doc }));
        }
      } else if (turn <= 9) {
        expect(results.map((r: { tool_call_id: string }) => r.tool_call_id)).toEqual(
          turn <= 6
            ? ['edit-4']
            : turn === 7
              ? ['edit-4', 'edit-6']
              : ['edit-4', 'edit-6', 'edit-7'],
        );
        const expected = turn <= 6 ? doc : turn === 7 ? revised : completed;
        if (compact) {
          expect(
            body.messages.some(
              (m: { role: string; content: string }) =>
                m.role === 'user' && m.content.includes('coding-transcript-v1'),
            ),
          ).toBe(true);
          expect(result).toMatchObject({
            status: 'OK',
            nextRevisionHash: '@' + (results.length - 1),
            updated: [file],
          });
        } else
          expect(result.payload).toMatchObject({
            nextRevisionHash: revision,
            changes: [{ path: file, afterHash: hash(expected) }],
          });
        expect(readFileSync(target, 'utf8')).toBe(expected);
        expect(readFileSync(original, 'utf8')).toBe(source);
        if (turn === 9) {
          expect(JSON.stringify(body)).toContain('ANSWER_CONTINUATION');
          expect(packet.continuationPoint?.publicTail ?? JSON.stringify(packet)).toContain(tail);
        }
        if (turn <= 6) {
          const replacement = args({
            op: 'replace',
            path: file,
            expectedHash: compact ? revision : hash(doc),
            oldText: '% NEXT',
            newText: turn === 5 ? 'HALF_WRITE_NEXT' : section,
          });
          message(
            res,
            turn,
            turn === 5 ? replacement.slice(0, replacement.indexOf('_NEXT')) : replacement,
          );
        } else
          message(
            res,
            turn,
            turn === 7
              ? args({
                  op: 'append',
                  path: file,
                  expectedHash: compact ? revision : hash(revised),
                  content: suffix,
                })
              : undefined,
          );
      } else throw new Error('extra request');
    } catch (error) {
      issues.push(String(error).slice(0, 380));
      if (!res.headersSent) res.writeHead(400);
      res.end();
    }
  });
  await listenHttpFixture(server);
  const app = await launchProjectDesktop(
    test.info().outputPath('runtime'),
    test.info().outputPath('profile'),
  );
  const page = await app.firstWindow();
  const exited = electronProcessExit(app);
  try {
    const runtime = await app.evaluate(({ app }) => ({
      packaged: app.isPackaged,
      version: app.getVersion(),
      profile: app.getPath('userData'),
    }));
    expect(runtime.profile).toBe(test.info().outputPath('profile'));
    expect(runtime.packaged).toBe(Boolean(process.env.HORAE_E2E_WORKBENCH_APP));
    const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
    await configureLocalModelProject(
      app,
      page,
      url,
      model,
      project.path,
      '原生工具测试',
      'openai',
      10,
      { nativeTools: true, contextTokens: 1_048_576, maxOutputTokens: 32768 },
    );
    const transcript = page.getByRole('region', { name: '主对话消息' });
    await page.evaluate((pattern) => {
      const monitor = new MutationObserver(() => {
        if (
          new RegExp(pattern).test(
            document.querySelector('[aria-label="主对话消息"]')?.textContent ?? '',
          )
        )
          document.body.dataset.toolLeak = 'yes';
      });
      monitor.observe(document.body, { childList: true, characterData: true, subtree: true });
    }, blocked.source);
    await page.locator('#root-goal').fill('请把综述写成独立的 LaTeX 文件，保留原稿。');
    await page.getByRole('button', { name: '发送并开始', exact: true }).click();
    const state = () =>
      page.evaluate(async () => {
        const task = (await window.horae.getSnapshot()).tasks[0];
        if (!task) return;
        const s = await window.horae.getUserTask({ taskId: task.task.id });
        if (!s) return;
        return {
          state: s.run?.state,
          reason: s.run?.reason,
          steps: s.run?.stepsAllocated,
          states: s.toolRequests.map((t) => t.state),
        };
      });
    await expect
      .poll(async () => issues[0] ?? (await state())?.state, { timeout: 60000 })
      .toBe('STOPPED');
    const settled = await state();
    expect(issues).toEqual([]);
    expect(settled).toMatchObject({
      reason: 'DELIVERED',
      steps: 9,
      states: ['SUCCEEDED', 'SUCCEEDED', 'SUCCEEDED'],
    });
    expect(calls).toBe(9);
    await expect(transcript).toContainText(answer);
    await expect(transcript).not.toContainText(
      /首次写入超出上限|写入请求过长|工具请求格式有误|正在继续处理|回复达到模型输出上限/,
    );
    await expect(transcript).toContainText(tail);
    await expect(transcript.getByText(answer, { exact: true })).toHaveCount(1);
    await expect(page.getByRole('button', { name: '停止当前执行', exact: true })).toHaveCount(0);
    await expect(transcript.getByText('正在回答', { exact: true })).toHaveCount(0);
    await page.evaluate(
      () =>
        new Promise<void>((done) =>
          requestAnimationFrame(() => requestAnimationFrame(() => done())),
        ),
    );
    await expect(transcript).not.toContainText(blocked);
    await expect(page.locator('body')).not.toHaveAttribute('data-tool-leak', 'yes');
    await captureDesktopPage(app, page, 'native-write', 'completed');
    await page.getByRole('button', { name: '添加上下文', exact: true }).click();
    await page.getByRole('menuitem', { name: /资料与上下文/ }).click();
    const context = page.locator('.request-context');
    await expect(context).toContainText('原生工具');
    await expect(context).toContainText('3,200 个 token');
    await expect(context).toContainText('960 个 token');
    await expect(context.getByText('其中缓存读取', { exact: true })).toHaveCount(1);
    await expect(context).toContainText('130 个 token');
    await expect(context).toContainText('64 个 token');
    await expect(context).toContainText('1,048,576 个 token');
    // The hidden Electron compositor can still show the loading frame after
    // the async usage data has populated the DOM. Wait for its next paint.
    await page.evaluate(
      () =>
        new Promise<void>((done) =>
          requestAnimationFrame(() => requestAnimationFrame(() => done())),
        ),
    );
    await captureDesktopPage(app, page, 'native-write', 'context');

    // A saved revision is opt-in on an existing task. Re-selecting the same
    // resource must update the frozen slot without running the model again.
    const taskId = await page.evaluate(async () => {
      const resource = (await window.horae.listModelResources()).models[0]!;
      await window.horae.saveModelEntry({
        id: resource.id,
        expectedRevision: resource.revision,
        apiConnectionId: resource.apiConnectionId,
        label: resource.label,
        model: resource.model,
        capabilities: { ...resource.capabilities, contextTokens: 1_000_000 },
        maxOutputTokens: 65_536,
      });
      return (await window.horae.getSnapshot()).tasks[0]!.task.id;
    });
    const frozen = () =>
      page.evaluate(async (taskId) => {
        const snapshot = await window.horae.getTaskModelResources({ taskId });
        const primary = snapshot?.pools.find((p) => p.role === snapshot.preferences.executorPool);
        const slot = primary?.members.find((m) => m.modelEntryId === 'fixture-model')?.slot;
        return [slot?.priceProfile.inputTokenCeiling, slot?.maxOutputTokens];
      }, taskId);
    await page.reload();
    await expect(transcript).toContainText(answer);
    expect(await frozen()).toEqual([1_048_576, 32_768]);
    await page.getByRole('button', { name: '模型与协作模式', exact: true }).click();
    const menu = page.getByRole('menu', { name: '模型与协作模式' });
    await expect(menu).toContainText('模型配置已更新');
    await captureDesktopPage(app, page, 'native-write', 'saved-revision');
    await menu.getByRole('menuitemradio', { name: model, exact: true }).click();
    await expect.poll(frozen).toEqual([1_000_000, 65_536]);
    expect(readFileSync(target, 'utf8')).toBe(completed);
    expect(readFileSync(original, 'utf8')).toBe(source);
    expect(issues).toEqual([]);
    expect(calls).toBe(9);
    const evidence = {
      packaged: runtime.packaged,
      version: runtime.version,
      transport: 'offline-openai-chat',
      calls,
      run: settled,
      afterSelection: await frozen(),
      created: { file, sha256: hash(readFileSync(target, 'utf8')) },
      originalUnchanged: hash(readFileSync(original, 'utf8')) === hash(source),
    };
    writeFileSync(
      join(evidenceDirectory('native-write'), 'verification.json'),
      JSON.stringify(evidence, null, 2),
    );
  } finally {
    try {
      await page.evaluate(() => window.horae.shutdownAndExit());
      await exited;
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      project.close();
    }
  }
});
