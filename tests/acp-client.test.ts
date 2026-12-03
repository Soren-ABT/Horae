import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { expect, test, vi } from 'vitest';
import { AcpApprovals } from '../apps/cli/src/acp-approvals.js';
import type { ApprovalRequest } from '../packages/contracts/src/approval.js';
import type { UserTaskView } from '../packages/contracts/src/user-task.js';
import type { NavigationProject } from '../packages/contracts/src/navigation.js';
import type { PermissionStateView } from '../packages/contracts/src/sandbox.js';
import { nativeToolWireName } from '../packages/providers/src/native-conversation.js';
import { PipeAuthenticator } from '../dist/packages/control/src/pipe-auth.js';
import { dataDirectoryHash, endpointPath } from '../dist/packages/control/src/pipe-server.js';
import { DesktopService } from '../dist/packages/control/src/service.js';
import { NativePipeServer, protectSecret } from '../dist/packages/host/src/index.js';
import { KernelClient } from '../dist/packages/kernel/src/index.js';
import { seedResourcePool } from './helpers/desktop-resources.js';

class StdioClient {
  readonly frames: any[] = [];
  readonly child;
  readonly closed;
  private nextId = 0;
  private stderr = '';

  constructor(cwd: string, dataDir: string, projectId?: string) {
    this.child = spawn(
      process.execPath,
      [
        resolve('dist/apps/cli/src/main.js'),
        'acp',
        '--data-dir',
        dataDir,
        ...(projectId ? ['--project', projectId] : []),
      ],
      { cwd, windowsHide: true },
    );
    this.closed = once(this.child, 'close');
    createInterface({ input: this.child.stdout }).on('line', (line) => {
      this.frames.push(JSON.parse(line));
    });
    this.child.stderr.on('data', (data: Buffer) => {
      this.stderr = (this.stderr + data.toString()).slice(-2048);
    });
  }

  send(method: string, params: unknown, id?: number) {
    this.child.stdin.write(
      JSON.stringify({ jsonrpc: '2.0', method, params, ...(id && { id }) }) + '\n',
    );
  }

  respond(id: string, result: unknown) {
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
  }

  async request(method: string, params: unknown) {
    const id = ++this.nextId;
    this.send(method, params, id);
    const response = await this.wait((frame) => frame.id === id);
    if (response.error) throw new Error(JSON.stringify(response.error));
    return response.result;
  }

  async wait(matches: (frame: any) => boolean, label = 'ACP update') {
    return vi.waitFor(
      () => {
        const frame = this.frames.find(matches);
        expect(
          frame,
          `${label}: ${JSON.stringify(this.frames).slice(-3000)} ${this.stderr}`,
        ).toBeDefined();
        return frame;
      },
      { timeout: 18000, interval: 50 },
    );
  }

  async close() {
    if (!this.child.stdin.destroyed) this.child.stdin.end();
    await this.closed;
  }
}

function gatedReply(number: number, released: Promise<void>, output: unknown[] = []) {
  const encoder = new TextEncoder();
  const frame = (data: unknown) => encoder.encode('data: ' + JSON.stringify(data) + '\n\n');
  let cancelled = false;
  return new Response(
    new ReadableStream({
      start(controller) {
        if (!output.length)
          controller.enqueue(
            frame({ type: 'response.output_text.delta', delta: `公开片段 ${number}` }),
          );
        void released.then(() => {
          if (cancelled) return;
          if (!output.length)
            controller.enqueue(frame({ type: 'response.output_text.delta', delta: ' 已结算' }));
          controller.enqueue(
            frame({
              type: 'response.completed',
              response: {
                status: 'completed',
                model: 'offline-acp',
                output,
                service_tier: 'default',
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
    }),
    { headers: { 'content-type': 'text/event-stream' } },
  );
}

test.skipIf(process.platform !== 'win32')(
  'routes granted model tools back to real ACP client RPCs',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'horae-acp-ide-'));
    const directory = join(root, 'runtime');
    const path = join(root, 'unsaved.txt');
    const key = randomBytes(32);
    let client: StdioClient | undefined;
    let kernel: KernelClient | undefined;
    let service: DesktopService | undefined;
    let server: NativePipeServer | undefined;
    let step = 0;
    try {
      kernel = await KernelClient.open(directory);
      service = new DesktopService(kernel, directory, () => {}, undefined, true, {
        modelFetch: async (_url, init) => {
          const prompt = String(init?.body);
          const serverId = prompt.match(/ide-[a-f0-9-]{36}/u)?.[0];
          expect(serverId).toBeDefined();
          const tools: Array<[string, Record<string, unknown>]> = [
            ['ide_read_text_file', { path }],
            ['ide_write_text_file', { path, content: 'IDE write approved' }],
            ['ide_terminal_create', { command: 'echo', args: ['fixture'], cwd: root }],
            ['ide_terminal_output', { terminalId: 'owned-terminal' }],
          ];
          const turn = ++step;
          if (turn === 2) expect(prompt).toContain('unsaved buffer marker');
          if (turn === 5) expect(prompt).toContain('owned terminal output');
          const tool = tools[turn - 1];
          return gatedReply(
            turn,
            Promise.resolve(),
            tool
              ? [
                  {
                    type: 'function_call',
                    id: 'ide-item-' + turn,
                    call_id: 'ide-call-' + turn,
                    name: nativeToolWireName('mcp.call'),
                    arguments: JSON.stringify({ serverId, tool: tool[0], arguments: tool[1] }),
                  },
                ]
              : [],
          );
        },
      });
      await seedResourcePool(service, {
        id: 'acp-ide',
        model: 'offline-acp',
        nativeTools: true,
        maxSteps: 6,
      });
      const identity = {
        protocolVersion: 1,
        instanceId: randomUUID(),
        dataDirHash: dataDirectoryHash(directory),
        ownerEpoch: (await kernel.info()).ownerEpoch,
      };
      const auth = new PipeAuthenticator(key, identity, (method, params, mutationId) =>
        method === 'ping' ? Promise.resolve(identity) : service!.handle(method, params, mutationId),
      );
      const pipeName = 'horae-acp-ide-' + identity.instanceId;
      server = await NativePipeServer.open({
        name: pipeName,
        onRequest: (bytes) => auth.handle(bytes),
      });
      await writeFile(
        endpointPath(directory),
        JSON.stringify({
          ...identity,
          pipeName,
          encryptedToken: Buffer.from(await protectSecret(key)).toString('base64'),
        }),
      );
      client = new StdioClient(root, directory);
      expect(
        await client.request('initialize', {
          protocolVersion: 1,
          clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: true },
        }),
      ).toMatchObject({
        agentCapabilities: {
          mcpCapabilities: { http: true },
          promptCapabilities: { embeddedContext: true },
        },
      });
      const { sessionId } = await client.request('session/new', { cwd: root, mcpServers: [] });
      const task = client.request('session/prompt', {
        sessionId,
        prompt: [{ type: 'text', text: 'Exercise the IDE tools.' }],
      });
      void task.catch(() => {});
      const read = await client.wait((frame) => frame.method === 'fs/read_text_file');
      expect(read.params).toEqual({ sessionId, path });
      client.respond(read.id, { content: 'unsaved buffer marker' });
      const edit = await client.wait(
        (frame) =>
          frame.method === 'session/request_permission' && frame.params.toolCall.kind === 'edit',
      );
      client.respond(edit.id, { outcome: { outcome: 'selected', optionId: 'allow-once' } });
      const write = await client.wait((frame) => frame.method === 'fs/write_text_file');
      expect(write.params).toEqual({ sessionId, path, content: 'IDE write approved' });
      client.respond(write.id, {});
      const execute = await client.wait(
        (frame) =>
          frame.method === 'session/request_permission' && frame.params.toolCall.kind === 'execute',
      );
      client.respond(execute.id, { outcome: { outcome: 'selected', optionId: 'allow-once' } });
      const create = await client.wait((frame) => frame.method === 'terminal/create');
      expect(create.params).toMatchObject({
        sessionId,
        command: 'echo',
        args: ['fixture'],
        cwd: root,
      });
      client.respond(create.id, { terminalId: 'owned-terminal' });
      const output = await client.wait((frame) => frame.method === 'terminal/output');
      expect(output.params).toEqual({ sessionId, terminalId: 'owned-terminal' });
      client.respond(output.id, {
        output: 'owned terminal output',
        truncated: false,
        exitStatus: { exitCode: 0 },
      });
      expect(await task).toEqual({ stopReason: 'end_turn' });
      expect(step).toBe(5);
    } finally {
      await client?.close();
      await server?.close();
      await service?.drain();
      await kernel?.close();
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 75 });
    }
  },
  50_000,
);

test.skipIf(process.platform !== 'win32')(
  'reconnects, interrupts and approves its exact Horae runs over ACP stdio',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'horae-acp-'));
    const directory = join(root, 'runtime');
    const key = randomBytes(32);
    const clients: StdioClient[] = [];
    const gates = Array.from({ length: 2 }, () => Promise.withResolvers<void>());
    const view = (service: DesktopService, taskId: string) =>
      service.handle('desktop.userTask', { taskId, latest: true }) as Promise<UserTaskView>;
    let calls = 0;
    let projectTaskId = '';
    let kernel: KernelClient | undefined;
    let service: DesktopService | undefined;
    let server: NativePipeServer | undefined;
    try {
      kernel = await KernelClient.open(directory);
      service = new DesktopService(kernel, directory, () => {}, undefined, true, {
        modelFetch: async (_url, init) => {
          const number = ++calls;
          if (number < 3) return gatedReply(number, gates[number - 1]!.promise);
          if (number === 4) {
            const workspace = (await view(service!, projectTaskId)).workspace;
            const name = nativeToolWireName('workspace.edit');
            expect(JSON.parse(String(init?.body)).tools).toContainEqual(
              expect.objectContaining({ name }),
            );
            return gatedReply(number, Promise.resolve(), [
              {
                type: 'function_call',
                id: 'acp-edit-item',
                call_id: 'acp-edit-call',
                name,
                arguments: JSON.stringify({
                  expectedRevisionHash: workspace!.revisionHash,
                  edits: [
                    {
                      op: 'create',
                      path: 'acp-approved.txt',
                      expectedHash: null,
                      content: 'approved\n',
                    },
                  ],
                }),
              },
            ]);
          }
          return gatedReply(number, Promise.resolve());
        },
      });
      const catalog = await seedResourcePool(service, {
        id: 'acp-offline',
        model: 'offline-acp',
        nativeTools: true,
        maxSteps: 2,
      });
      const { revision, ...preferences } = catalog.preferences;
      await service.handle('desktop.saveResourcePreferences', {
        ...preferences,
        expectedRevision: revision,
        workspaceEdits: true,
        approvalMode: 'ASK',
      });
      const identity = {
        protocolVersion: 1,
        instanceId: randomUUID(),
        dataDirHash: dataDirectoryHash(directory),
        ownerEpoch: (await kernel.info()).ownerEpoch,
      };
      const auth = new PipeAuthenticator(key, identity, (method, params, mutationId) =>
        method === 'ping' ? Promise.resolve(identity) : service!.handle(method, params, mutationId),
      );
      const pipeName = 'horae-acp-' + identity.instanceId;
      server = await NativePipeServer.open({
        name: pipeName,
        onRequest: (bytes) => auth.handle(bytes),
      });
      await writeFile(
        endpointPath(directory),
        JSON.stringify({
          ...identity,
          pipeName,
          encryptedToken: Buffer.from(await protectSecret(key)).toString('base64'),
        }),
      );

      const first = new StdioClient(root, directory);
      clients.push(first);
      const initialize = { protocolVersion: 1, _meta: { 'horae.assistantPreview': true } };
      expect(await first.request('initialize', initialize)).toMatchObject({
        protocolVersion: 1,
        agentCapabilities: { loadSession: true },
      });
      const { sessionId } = await first.request('session/new', { cwd: root, mcpServers: [] });
      const prompt = (text: string) => ({ sessionId, prompt: [{ type: 'text', text }] });
      const updateIs = (kind: string, text: string) => (item: any) =>
        item.method === 'session/update' &&
        item.params.sessionId === sessionId &&
        item.params.update.sessionUpdate === kind &&
        item.params.update.content.text === text;
      first.send('session/prompt', prompt('在 ACP 创建并发送'), 42);
      const preview = (number: number) => (item: any) =>
        item.method === '_horae/assistant_preview' &&
        item.params.sessionId === sessionId &&
        item.params.text === `公开片段 ${number}`;
      const early = await first.wait(preview(1), 'first preview');
      expect((await view(service, sessionId)).messages).toEqual([]);
      await first.close();

      const second = new StdioClient(root, directory);
      clients.push(second);
      await second.request('initialize', initialize);
      await second.request('session/load', { sessionId, cwd: root, mcpServers: [] });
      await second.wait(updateIs('user_message_chunk', '在 ACP 创建并发送'));
      const reattached = await second.wait(preview(1), 'resumed preview');
      expect(reattached.params).toMatchObject({
        runId: early.params.runId,
        operationId: early.params.operationId,
      });
      gates[0]!.resolve();
      await second.wait(updateIs('agent_message_chunk', '公开片段 1 已结算'));
      await vi.waitFor(async () =>
        expect((await view(service!, sessionId)).run?.state).toBe('STOPPED'),
      );
      const interrupted = second.request('session/prompt', prompt('这个轮次要取消'));
      const during = await second.wait(preview(2), 'second preview');
      expect(during.params.runId).not.toBe(early.params.runId);
      second.send('session/cancel', { sessionId });
      expect(await interrupted).toEqual({ stopReason: 'cancelled' });
      expect((await view(service, sessionId)).run).toMatchObject({
        id: during.params.runId,
        reason: 'USER_INTERRUPTED',
        state: 'STOPPED',
      });
      expect(second.frames.some(updateIs('agent_message_chunk', '公开片段 2 已结算'))).toBe(false);
      const projectPath = join(root, 'project');
      await mkdir(projectPath);
      await writeFile(join(projectPath, 'README.md'), '# ACP approval fixture\n');
      const snapshot = (await service.handle('desktop.importProjectSnapshot', {
        rootPath: projectPath,
      })) as { id: string };
      const project = (await service.handle('desktop.createNavigationProject', {
        id: 'acp-test-project',
        name: 'ACP approval project',
        roots: [{ id: 'primary', label: 'ACP root', path: projectPath, snapshotId: snapshot.id }],
        primaryRootId: 'primary',
      })) as NavigationProject;
      const third = new StdioClient(projectPath, directory, project.id);
      clients.push(third);
      await third.request('initialize', { protocolVersion: 1 });
      projectTaskId = (await third.request('session/new', { cwd: projectPath, mcpServers: [] }))
        .sessionId;
      expect(
        (
          await third.request('session/prompt', {
            sessionId: projectTaskId,
            prompt: [{ type: 'text', text: '初始化项目会话' }],
          })
        ).stopReason,
      ).toBe('end_turn');
      const state = (await service.handle('desktop.getPermissionState', {
        taskId: projectTaskId,
      })) as PermissionStateView;
      await service.handle('desktop.setPermission', {
        taskId: projectTaskId,
        expectedRevision: state.revision,
        sandbox: 'read-only',
        approval: 'ask',
      });
      const editing = third.request('session/prompt', {
        sessionId: projectTaskId,
        prompt: [{ type: 'text', text: '在工作副本写入验收文件' }],
      });
      const permission = await third.wait(
        (item) => item.method === 'session/request_permission' || item.id === 4,
        'project approval',
      );
      if (permission.method !== 'session/request_permission') {
        const task = await view(service, projectTaskId);
        throw new Error(
          JSON.stringify({ frame: permission, run: task.run, tools: task.toolRequests }),
        );
      }
      expect(permission.params).toMatchObject({
        sessionId: projectTaskId,
        toolCall: {
          title: 'workspace.edit',
          rawInput: {
            arguments: {
              edits: [expect.objectContaining({ path: 'acp-approved.txt' })],
            },
          },
        },
      });
      third.respond(permission.id, { outcome: { outcome: 'selected', optionId: 'allow-once' } });
      expect(['end_turn', 'max_turn_requests']).toContain((await editing).stopReason);
      const approved = await view(service, projectTaskId);
      expect(approved.toolRequests).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            call: expect.objectContaining({ name: 'workspace.edit' }),
            state: 'SUCCEEDED',
          }),
        ]),
      );
      expect((await view(service, sessionId)).run?.id).toBe(during.params.runId);
    } finally {
      for (const gate of gates) gate.resolve();
      for (const client of clients) await client.close();
      await server?.close();
      // Deliberately aborted provider SSE can leave an unresolved billing receipt.
      await service?.stopActive().catch(() => {});
      await service?.drain();
      await kernel?.close();
      await rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
    }
  },
  90_000,
);

test('only resolves an actual approval for the tracked run and exact policy revision', async () => {
  const reply = Promise.withResolvers<unknown>();
  const peer = { request: vi.fn(() => reply.promise) };
  const request = {
    id: 'approval-right',
    status: 'PENDING',
    policyRevision: 7,
    descriptor: { runId: 'run-right', call: { name: 'workspace.edit' } },
  } as ApprovalRequest;
  const port = {
    getUserApprovals: vi.fn(async () => ({
      policy: {
        taskId: 'task',
        mode: 'ASK' as const,
        revision: 7,
        source: 'explicit-user' as const,
        updatedAt: null,
      },
      requests: [
        {
          ...request,
          id: 'approval-wrong',
          descriptor: { ...request.descriptor, runId: 'run-wrong' },
        },
        request,
      ],
      total: 2,
      pendingCount: 2,
      hasMore: false,
      nextAfterSequence: null,
      fullAccess: { available: false as const, reason: 'HOST_BACKEND_UNAVAILABLE' as const },
    })),
    decideUserApproval: vi.fn(),
  };
  const state = new AcpApprovals(peer, port, 'task');
  const signal = new AbortController().signal;
  const run = { id: 'run-right', reason: 'WAITING_APPROVAL' } as NonNullable<UserTaskView['run']>;
  await state.refresh(run, signal, signal);
  expect(peer.request).toHaveBeenCalledWith(
    'session/request_permission',
    expect.objectContaining({
      sessionId: 'task',
      toolCall: expect.objectContaining({ toolCallId: 'approval-right' }),
    }),
    expect.any(AbortSignal),
  );
  reply.resolve({ outcome: { outcome: 'selected', optionId: 'allow-once' } });
  await reply.promise;
  await state.refresh(run, signal, signal);
  expect(port.decideUserApproval).toHaveBeenCalledExactlyOnceWith({
    taskId: 'task',
    approvalId: 'approval-right',
    expectedPolicyRevision: 7,
    decision: 'APPROVE',
    reason: 'ACP client',
  });
  state.close();
});
