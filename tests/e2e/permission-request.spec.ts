import { listenHttpFixture } from '../helpers/loopback-http.js';
import { expect, test, type ElectronApplication } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { captureDesktopPage } from './helpers/capture-desktop-page.js';
import { shutdownProjectDesktop } from './helpers/electron-process.js';
import { launchProjectDesktop, temporaryProjectSource } from './helpers/local-model-project.js';

type CompletionRequest = {
  tools?: Array<{
    function: { name: string; parameters: { properties: Record<string, unknown> } };
  }>;
  messages: Array<{
    role: string;
    tool_call_id?: string;
    content: string;
    tool_calls?: { id: string }[];
  }>;
};

const questionCallId = 'request-workspace-1';
const editCallId = 'create-document-2';
function functionCall(id: string, name: string, args: object) {
  return {
    tool_calls: [
      { index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } },
    ],
  };
}

function checkNativeQuestion(packet: CompletionRequest) {
  const declaration = packet.tools?.find(
    (tool) => tool.function.name === 'horae_request_workspace',
  );
  expect(declaration?.function.parameters).toMatchObject({
    type: 'object',
    properties: { question: { type: 'string' } },
    required: ['question'],
    additionalProperties: false,
  });
  expect(Object.keys(declaration!.function.parameters.properties)).toEqual(['question']);
  expect(packet.tools?.some((tool) => tool.function.name === 'workspace_edit')).toBe(false);
}

function checkNativeContinuation(packet: CompletionRequest) {
  expect(packet.tools?.some((tool) => tool.function.name === 'workspace_edit')).toBe(false);
  expect(packet.messages.flatMap((m) => m.tool_calls?.map((call) => call.id) ?? [])).toEqual([
    questionCallId,
  ]);
  const results = packet.messages.filter((message) => message.role === 'tool');
  expect(results.map((message) => message.tool_call_id)).toEqual([questionCallId]);
  expect(JSON.parse(results[0]!.content)).toMatchObject({ status: 'REQUESTED', granted: false });
}

for (const scenario of [
  'text',
  'native',
  'keep-read-only',
  'kernel-native',
  'kernel-text',
  'followup-native',
  'followup-text',
]) {
  const nativeTools = !scenario.endsWith('text');
  const followup = scenario.startsWith('followup-');
  const generated = scenario.startsWith('kernel-');
  const keepReadOnly = scenario === 'keep-read-only';
  test(
    keepReadOnly
      ? 'native workspace question returns an ungranted tool result until the user authorizes a project'
      : scenario +
          ' workspace question opens trusted setup and each write still needs its own decision',
    async () => {
      test.setTimeout(100_000);
      const project = temporaryProjectSource();
      const file = 'notes.md';
      const target = join(project.path, file);
      writeFileSync(join(project.path, 'anchor.md'), 'Existing file.\n');
      const model = 'local-permission-test';
      const goal = followup
        ? '请创建 notes.md，内容必须精确为“# Notes\\n”（\\n 表示换行）。不要改动其他文件。'
        : '请在项目目录中单独创建 notes.md 文件。';
      const initial = followup ? '简要说明 Markdown 标题的用途。' : goal;
      let welcome = followup;
      const content = '# Notes\n';
      let revision = '';
      let calls = 0;
      let ready!: () => void;
      const configured = new Promise<void>((resolve) => {
        ready = resolve;
      });
      const requests: CompletionRequest[] = [];
      const frontier = { summary: '处理项目请求。', nextSteps: [], unresolved: [] };
      const server = createServer(async (req, res) => {
        if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
          res.writeHead(404).end();
          return;
        }
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk);
        const packet = JSON.parse(Buffer.concat(chunks).toString('utf8')) as CompletionRequest;
        const attempt = welcome ? 0 : ++calls;
        welcome = false;
        if (attempt > 0) requests.push(packet);
        if (attempt === 1) await configured;
        const edit = {
          expectedRevisionHash: revision,
          edits: [{ op: 'create', path: file, expectedHash: null, content }],
        };
        const answer =
          attempt === 1
            ? {
                version: 1,
                kind: 'needs_input',
                message: '需要先确认目标目录。',
                question: {
                  prompt: '选择保存方式。',
                  options: [
                    { id: 'workspace_access', label: 'MODEL_LABEL_MUST_NOT_AUTHORIZE' },
                    { id: 'keep_read_only', label: '保持只读' },
                  ],
                },
                frontier,
              }
            : attempt === 2
              ? {
                  version: 1,
                  kind: 'tool',
                  message: '将说明保存为单独的文档。',
                  toolCall: {
                    name: 'workspace.edit',
                    arguments: edit,
                  },
                  frontier,
                }
              : { version: 1, kind: 'candidate', message: '已创建 notes.md。', frontier };
        const delta =
          attempt === 0
            ? {
                content: nativeTools
                  ? '标题可以划分章节。'
                  : JSON.stringify({
                      version: 1,
                      kind: 'candidate',
                      message: '标题可以划分章节。',
                      frontier,
                    }),
              }
            : generated && attempt === 1
              ? {
                  content: nativeTools
                    ? 'Here is your document.'
                    : JSON.stringify({
                        version: 1,
                        kind: 'candidate',
                        message: '已保存。',
                        frontier,
                      }),
                }
              : !nativeTools
                ? { content: JSON.stringify(answer) }
                : attempt === 1
                  ? functionCall(questionCallId, 'horae_request_workspace', {
                      question: answer.message,
                    })
                  : keepReadOnly
                    ? { content: '未获得写入权限，文件未更改。' }
                    : attempt === 2
                      ? {
                          content: answer.message,
                          ...functionCall(editCallId, 'workspace_edit', edit),
                        }
                      : { content: answer.message };
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const common = { id: randomUUID(), model, object: 'chat.completion.chunk', created: 1 };
        for (const fields of [
          { choices: [{ index: 0, delta: { role: 'assistant', ...delta }, finish_reason: null }] },
          {
            choices: [
              { index: 0, delta: {}, finish_reason: 'tool_calls' in delta ? 'tool_calls' : 'stop' },
            ],
          },
          { choices: [], usage: { prompt_tokens: 20, completion_tokens: 20, total_tokens: 40 } },
        ])
          res.write('data: ' + JSON.stringify({ ...common, ...fields }) + '\n\n');
        res.end('data: [DONE]\n\n');
      });
      await listenHttpFixture(server);
      const endpoint = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/v1';
      let app: ElectronApplication | undefined;
      try {
        app = await launchProjectDesktop(
          test.info().outputPath('runtime'),
          test.info().outputPath('profile'),
        );
        const page = await app.firstWindow();
        const root = page.locator('#root-goal');
        await expect(root).toBeVisible();
        await page.evaluate(
          async ({ endpoint, model, nativeTools }) => {
            await window.horae.saveApiConnection({
              id: 'local-test',
              label: '离线测试',
              provider: 'openai',
              openaiProtocol: 'chat-completions',
              endpoint,
              apiKey: 'local-test-only',
            });
            const catalog = await window.horae.saveModelEntry({
              id: 'local-model',
              label: model,
              model,
              apiConnectionId: 'local-test',
              capabilities: { nativeTools },
            });
            const { revision, ...preferences } = catalog.preferences;
            await window.horae.saveResourcePreferences({
              ...preferences,
              expectedRevision: revision,
              pinnedModelEntryId: 'local-model',
              strategy: 'SINGLE',
              autoReasoning: false,
              limits: { ...preferences.limits, maxSteps: 5 },
            });
          },
          { endpoint, model, nativeTools },
        );
        await page.reload();
        await root.fill(initial);
        const button = (name: string) => page.getByRole('button', { name, exact: true });
        await button('发送并开始').click();
        if (followup) {
          await expect
            .poll(
              () =>
                page.evaluate(async () => {
                  const taskId = (await window.horae.getSnapshot()).tasks[0]?.task.id;
                  return (
                    taskId &&
                    (await window.horae.getUserTask({ taskId, latest: true }))?.run?.reason
                  );
                }),
              { timeout: 30_000 },
            )
            .toBe('DELIVERED');
          expect(calls).toBe(0);
          const input = page.locator('#followup-message');
          await input.fill(goal);
          await input.press('Enter');
        }
        await expect.poll(() => calls, { timeout: 30_000 }).toBe(1);
        // Seed the legacy state before the first answer settles.
        const taskId = await page.evaluate(async () => {
          const id = (await window.horae.getSnapshot()).tasks[0]!.task.id;
          const { revision } = await window.horae.getPermissionState({ taskId: id });
          await window.horae.setPermission({
            taskId: id,
            expectedRevision: revision,
            sandbox: 'read-only',
            approval: 'never',
          });
          return id;
        });
        const read = () =>
          page.evaluate((taskId) => window.horae.getUserTask({ taskId, latest: true }), taskId);
        const policy = () =>
          page.evaluate((taskId) => window.horae.getPermissionState({ taskId }), taskId);
        ready();
        if (nativeTools) checkNativeQuestion(requests[0]!);
        const card = page.getByRole('region', { name: '项目编辑权限', exact: true });
        await expect(card).toBeVisible({ timeout: 20_000 });
        await expect(card).not.toContainText('MODEL_LABEL_MUST_NOT_AUTHORIZE');
        await expect(card).not.toContainText('Review project access');
        expect((await read())?.workspace).toBeNull();
        await captureDesktopPage(app, page, 'permission-request', 'ask-for-project');
        await button('暂不处理').click();
        await expect(card).toHaveCount(0);
        const previous = (await read())!;
        expect(previous.projectGrant).toBeNull();
        expect(calls).toBe(1);
        if (keepReadOnly) {
          await button('继续任务').click();
          await expect.poll(() => calls, { timeout: 20_000 }).toBe(2);
          checkNativeContinuation(requests[1]!);
          // The read-only decision ends this attempt. An honest blocker is
          // visible but cannot be a verified file delivery or a second ask.
          await expect
            .poll(async () => (await read())?.run?.reason, { timeout: 20_000 })
            .toBe('FILE_DELIVERY_UNVERIFIED');
          const stillPrivate = (await read())!;
          expect(stillPrivate.messages.at(-1)?.excerpt).toContain('未获得写入权限');
          expect(stillPrivate.workspace).toBeNull();
          expect(stillPrivate.projectGrant).toBeNull();
          expect(stillPrivate.view.task.authorizationVersion).toBe(
            previous.view.task.authorizationVersion,
          );
          expect(existsSync(target)).toBe(false);
          await expect(card).toHaveCount(0);
          await button('添加上下文').click();
          await page.getByRole('menuitem', { name: /文件与工作副本/ }).click();
          await expect(button('选择并导入项目 ↗')).toBeEnabled();
          expect(calls).toBe(2);
          return;
        }
        await page.reload();
        await expect(card).toBeVisible({ timeout: 20_000 });
        await app.evaluate(({ dialog }, path) => {
          dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
        }, project.path);
        await button('查看项目与权限').click();
        await button('选择并导入项目 ↗').click();
        await expect(button('绑定此只读快照')).toBeEnabled();
        expect((await read())?.projectGrant).toBeNull();
        await button('绑定此只读快照').click();
        await expect.poll(async () => (await read())?.projectGrant?.state).toBe('ACTIVE');
        await expect(card).toHaveCount(0);
        expect((await read())?.workspace).toBeNull();
        expect(await policy()).toMatchObject({ sandbox: 'read-only', approval: 'never' });
        await button('只读模式下逐次询问').click();
        await expect.poll(policy).toMatchObject({ sandbox: 'read-only', approval: 'ask' });
        await button('启用项目编辑').click();
        await expect.poll(async () => (await read())?.workspace?.state).toBe('ACTIVE');
        const enabled = (await read())!;
        expect(enabled.workspace!.rootPath).toBe(project.path);
        revision = enabled.workspace!.revisionHash;
        expect(existsSync(target)).toBe(false);
        expect(calls).toBe(1);
        await button('关闭工作面板').click();
        await button('继续任务').click();
        await expect.poll(() => calls, { timeout: 20_000 }).toBe(2);
        if (nativeTools) {
          // Binding a project changes the authorization boundary. Old native
          // tool calls and their receipts must stay out of the new session.
          expect(enabled.view.task.authorizationVersion).toBeGreaterThan(
            previous.view.task.authorizationVersion,
          );
          expect(requests[1]!.tools?.some((tool) => tool.function.name === 'workspace_edit')).toBe(
            true,
          );
          expect(
            requests[1]!.messages.filter((m) => m.role === 'tool' || m.tool_calls?.length),
          ).toHaveLength(0);
        }
        if (followup) {
          const raw = requests[1]!.messages.findLast((m) => m.role === 'user')!.content;
          const text =
            typeof raw === 'string'
              ? raw
              : (raw as { text: string }[]).map((p) => p.text ?? '').join('');
          const pkt = nativeTools
            ? JSON.parse(text)
            : JSON.parse(text.split('BEGIN_TASK_PACKET\n')[1]!.split('\nEND_TASK_PACKET')[0]!);
          expect(
            (pkt.currentPacket ? JSON.parse(pkt.currentPacket) : pkt).deliveryProgress,
          ).toEqual({
            targets: [{ path: file, state: 'unverified' }],
            exclusivePaths: true,
            exactContentRequired: true,
          });
        }
        const approval = page.getByRole('region', { name: '待批准操作', exact: true });
        await expect(approval).toBeVisible({ timeout: 20_000 });
        await expect(approval).toContainText(project.path);
        await expect(approval).toContainText(file);
        await expect(approval).toContainText('授权仅限这一次');
        await expect(approval.getByRole('button', { name: '拒绝', exact: true })).toBeEnabled();
        const transcript = page.getByRole('region', { name: '主对话消息', exact: true });
        await expect(transcript).toContainText('等待确认 ' + file);
        await expect(transcript).not.toContainText('已排队');
        await expect(button('恢复任务')).toHaveCount(0);
        const draft = page.getByLabel('后续补充消息', { exact: true });
        await draft.press('Enter');
        await draft.fill('这一条可以稍后排队。');
        await expect(button('下个边界应用并推进')).toBeEnabled();
        await draft.fill('');
        await expect(button('恢复任务')).toHaveCount(0);
        await expect(approval).toBeVisible();
        expect(calls).toBe(2);
        expect(existsSync(target)).toBe(false);
        await captureDesktopPage(app, page, 'permission-request', 'confirm-one-edit');
        await approval.getByRole('button', { name: '允许这次操作', exact: true }).click();
        await expect
          .poll(async () => (await read())?.run?.reason, { timeout: 25_000 })
          .toBe('DELIVERED');
        expect(readFileSync(target, 'utf8')).toBe(content);
        expect(await policy()).toMatchObject({ sandbox: 'read-only', approval: 'ask' });
        expect((await read())!.root.goal).toBe(initial);
        expect((await read())!.messages.filter((m) => m.role === 'user')).toHaveLength(
          followup ? 1 : 0,
        );
        expect(calls).toBe(3);
        if (nativeTools) {
          expect(requests[2]!.messages.filter((m) => m.role === 'tool').at(-1)?.tool_call_id).toBe(
            editCallId,
          );
          await expect(transcript).not.toContainText('horae_request_workspace');
          await expect(transcript).not.toContainText('REQUESTED');
        }
      } finally {
        ready();
        try {
          if (app) await shutdownProjectDesktop(app);
        } finally {
          server.closeAllConnections();
          await new Promise<void>((done) => server.close(() => done()));
          project.close();
        }
      }
    },
  );
}
