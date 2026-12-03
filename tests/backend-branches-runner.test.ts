import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { branchFixture, addBranchProject, delegate, proposal } from './helpers/backend-branches.js';
import type { KernelClient as Client, TaskView } from '../packages/kernel/src/index.js';
import type { UserTaskView } from '../packages/contracts/src/user-task.js';
import type { SubagentRecord } from '../packages/contracts/src/subagent.js';
import type { ForkUserTaskResult } from '../packages/contracts/src/task-branch.js';
import { nativeToolWireName } from '../packages/providers/src/native-conversation.js';

// Normal pnpm test builds dist; the sandbox verification uses a writable build directory.
const base = resolve(process.env.HORAE_TEST_BUILD_DIR ?? 'dist');
const { KernelClient } = (await import(
  pathToFileURL(resolve(base, 'packages/kernel/src/index.js')).href
)) as typeof import('../packages/kernel/src/index.js');
const { runUserTask } = (await import(
  pathToFileURL(resolve(base, 'packages/kernel/src/user-runner.js')).href
)) as typeof import('../packages/kernel/src/user-runner.js');
const { DesktopService } = (await import(
  pathToFileURL(resolve(base, 'packages/control/src/service.js')).href
)) as typeof import('../packages/control/src/service.js');
const envs: Array<{
  fixture: ReturnType<typeof branchFixture>;
  client: Client;
  service?: InstanceType<typeof DesktopService>;
}> = [];
afterEach(async () => {
  for (const env of envs.splice(0)) {
    await env.service?.drain();
    await env.client.close();
    env.fixture.close();
  }
});

function response(value: unknown) {
  const events = [
    { type: 'response.output_text.delta', delta: JSON.stringify(value) },
    {
      type: 'response.completed',
      response: {
        status: 'completed',
        model: 'offline-model',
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
  ];
  return new Response(events.map((event) => 'data: ' + JSON.stringify(event) + '\n\n').join(''), {
    headers: { 'content-type': 'text/event-stream' },
  });
}
function packet(init?: RequestInit): Record<string, any> {
  const body = JSON.parse(String(init?.body));
  return JSON.parse(
    String(body.input).split('\nBEGIN_TASK_PACKET\n')[1]!.split('\nEND_TASK_PACKET')[0]!,
  );
}
async function setup(project = false, native = false) {
  const fixture = branchFixture(500, native);
  if (project) addBranchProject(fixture);
  fixture.start();
  fixture.store.releaseOwner(fixture.owner.id, fixture.owner.epoch);
  fixture.store.close();
  const client = await KernelClient.open(fixture.directory);
  const env = { fixture, client };
  envs.push(env);
  return env;
}
const user = (client: Client, taskId: string) =>
  client.request<UserTaskView>('control.userTask', { taskId });
async function resume(client: Client, taskId: string) {
  const current = await user(client, taskId),
    input = { taskId, expectedRevision: current.view.task.revision, runId: current.run!.id };
  await client.request('control.userResume', { id: randomUUID(), hash: 'a'.repeat(64), input });
  return (await user(client, taskId)).run!.id;
}

describe('backend branches through the real state worker and offline provider adapter', () => {
  it('supports a provider-native function call and returns the settled delegate result to the same native session', async () => {
    const { fixture: e, client } = await setup(false, true),
      runId = await resume(client, e.taskId);
    let rootCalls = 0,
      childCalls = 0;
    const fetch: typeof globalThis.fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body)),
        p = JSON.parse(body.input.filter((item: any) => item.role === 'user').at(-1).content);
      let output: unknown[];
      if (p.taskId === e.taskId && ++rootCalls === 1) {
        const name = nativeToolWireName('agent.delegate');
        expect(body.tools).toEqual(expect.arrayContaining([expect.objectContaining({ name })]));
        output = [
          {
            type: 'function_call',
            id: 'native-delegate-fn',
            call_id: 'native-delegate-call',
            name,
            arguments: JSON.stringify(delegate().tool!.arguments),
          },
        ];
      } else {
        if (p.taskId !== e.taskId) childCalls++;
        else
          expect(
            body.input.some(
              (item: any) =>
                item.type === 'function_call_output' &&
                item.call_id === 'native-delegate-call' &&
                item.output.includes('untrusted-subagent-observation'),
            ),
          ).toBe(true);
        output = [
          {
            type: 'message',
            id: randomUUID(),
            role: 'assistant',
            content: [
              {
                type: 'output_text',
                text: p.taskId === e.taskId ? 'Root native delivery' : 'Read-only delegate answer',
              },
            ],
          },
        ];
      }
      const event = {
        type: 'response.completed',
        response: {
          status: 'completed',
          model: 'offline-model',
          service_tier: 'default',
          output,
          usage: {
            input_tokens: 4,
            output_tokens: 2,
            total_tokens: 6,
            input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
          },
        },
      };
      return new Response('data: ' + JSON.stringify(event) + '\n\n', {
        headers: { 'content-type': 'text/event-stream' },
      });
    };
    await runUserTask(client, e.directory, e.taskId, runId, {
      credential: () => 'private-branch-fixture-key-not-in-body',
      fetch,
      skipMemoryMaintenance: true,
    });
    const delegates = await client.request<SubagentRecord[]>('subagent.list', { taskId: e.taskId });
    expect(delegates).toHaveLength(1);
    expect(delegates[0]!.state).toBe('SUCCEEDED');
    expect([rootCalls, childCalls]).toEqual([2, 1]);
    expect((await client.view(e.taskId)).budget).toMatchObject({
      spent: 30,
      reserved: 0,
      unknown: 0,
    });
  });
  it('runs root → delegate → authorized project read → child answer → root answer and charges only actual bills', async () => {
    const { fixture: e, client } = await setup(true);
    const runId = await resume(client, e.taskId);
    const seen: Array<Record<string, any>> = [];
    let rootCalls = 0,
      childCalls = 0;
    const fetch: typeof globalThis.fetch = async (_url, init) => {
      const p = packet(init);
      seen.push(p);
      if (p.taskId === e.taskId) {
        rootCalls++;
        if (rootCalls === 1) return response(delegate(100));
        const observed = p.projectToolObservations.find((o: any) => o.name === 'agent.delegate');
        expect(JSON.parse(observed.content).assurance).toBe('untrusted-subagent-observation');
        return response(proposal('candidate', 'Root-only final delivery'));
      }
      childCalls++;
      expect(
        p.availableToolCallSchema.oneOf.map((v: any) => v.properties.name.const),
      ).not.toContain('agent.delegate');
      if (childCalls === 1)
        return response({
          ...proposal('tool'),
          tool: {
            name: 'project.read',
            arguments: { path: 'facts.txt', offsetBytes: 0, maxBytes: 128 },
          },
        });
      expect(JSON.stringify(p.projectToolObservations)).toContain('source-token');
      return response(proposal('candidate', 'Child observed the source-token.'));
    };
    await runUserTask(client, e.directory, e.taskId, runId, {
      credential: () => 'offline-fixture-key',
      fetch,
      skipMemoryMaintenance: true,
    });
    const records = await client.request<SubagentRecord[]>('subagent.list', { taskId: e.taskId });
    expect(records, JSON.stringify({ seen, final: await user(client, e.taskId) })).toHaveLength(1);
    expect(records[0]!.state).toBe('SUCCEEDED');
    expect([rootCalls, childCalls]).toEqual([2, 2]);
    const final = await user(client, e.taskId);
    expect(final.view.budget).toMatchObject({ spent: 40, reserved: 0, unknown: 0 });
    expect(final.run).toMatchObject({ state: 'STOPPED', reason: 'DELIVERED' });
    expect(final.view.evidence).toEqual([]);
    expect(final.messages.some((m) => m.excerpt.includes('Child observed'))).toBe(false);
    expect(seen.map((p) => p.taskId)).toEqual([
      e.taskId,
      records[0]!.childTaskId,
      records[0]!.childTaskId,
      e.taskId,
    ]);
  });
  it('aborts an in-flight child after parent cancellation and preserves unknown billing', async () => {
    const { fixture: e, client } = await setup();
    const runId = await resume(client, e.taskId);
    let entered!: () => void;
    const childEntered = new Promise<void>((yes) => {
      entered = yes;
    });
    let childAborted = false;
    const fetch: typeof globalThis.fetch = async (_url, init) => {
      const p = packet(init);
      if (p.taskId === e.taskId) return response(delegate(100));
      entered();
      return await new Promise<Response>((_yes, no) => {
        const abort = () => {
          childAborted = true;
          no(new Error('offline-child-aborted'));
        };
        init?.signal?.addEventListener('abort', abort, { once: true });
        if (init?.signal?.aborted) abort();
      });
    };
    const work = runUserTask(client, e.directory, e.taskId, runId, {
      credential: () => 'private-branch-fixture-key-not-in-body',
      fetch,
      skipMemoryMaintenance: true,
    });
    await Promise.race([
      childEntered,
      work.then(() => {
        throw new Error('Root stopped before child dispatch');
      }),
    ]);
    const view = await client.view(e.taskId);
    await client.command({
      id: randomUUID(),
      protocolVersion: 1,
      type: 'task.cancel',
      payload: {
        taskId: e.taskId,
        ownerEpoch: view.task.ownerEpoch,
        expectedRevision: view.task.revision,
      },
    });
    await work;
    expect(childAborted).toBe(true);
    expect((await client.view(e.taskId)).budget).toMatchObject({ spent: 10, unknown: 100 });
    expect(
      (await client.request<SubagentRecord[]>('subagent.list', { taskId: e.taskId }))[0],
    ).toMatchObject({ state: 'UNKNOWN', settledAt: null });
  });
  it('exposes a retry-safe independent fork through the control service and executes it after cancelling its parent', async () => {
    const { fixture: e, client } = await setup();
    const service = new DesktopService(client, e.directory, () => {}, undefined, false, {
      modelFetch: async () => response(proposal()),
      modelRequestTimeoutMs: 3000,
    });
    envs.at(-1)!.service = service;
    const parent = await client.view(e.taskId),
      request = {
        requestId: 'control-fork',
        taskId: e.taskId,
        forkTaskId: 'independent-fork',
        expectedRevision: parent.task.revision,
        throughSequence: 0,
        budgetLimit: 100,
      };
    const first = (await service.handle('desktop.forkUserTask', request)) as ForkUserTaskResult;
    expect(await service.handle('desktop.forkUserTask', request)).toEqual(first);
    const now = await client.view(e.taskId);
    await client.command({
      id: randomUUID(),
      protocolVersion: 1,
      type: 'task.cancel',
      payload: {
        taskId: e.taskId,
        ownerEpoch: now.task.ownerEpoch,
        expectedRevision: now.task.revision,
      },
    });
    const input = {
      taskId: first.view.task.id,
      expectedRevision: first.view.task.revision,
      maxSteps: 2,
    };
    await client.request('control.userStart', { id: randomUUID(), hash: 'b'.repeat(64), input });
    const child = await user(client, first.view.task.id);
    await runUserTask(client, e.directory, first.view.task.id, child.run!.id, {
      credential: () => 'private-branch-fixture-key-not-in-body',
      fetch: async () => response(proposal()),
      skipMemoryMaintenance: true,
    });
    expect((await client.view(first.view.task.id)).budget.spent).toBe(10);
    expect((await client.view(e.taskId)).budget.spent).toBe(0);
    expect(await service.handle('desktop.listUserSubagents', { taskId: e.taskId })).toEqual([]);
  });
  it('enforces the delegate deadline without cancelling its parent or pretending the in-flight bill is known', async () => {
    const { fixture: e, client } = await setup(),
      runId = await resume(client, e.taskId);
    let stopped = false;
    const fetch: typeof globalThis.fetch = async (_url, init) => {
      const p = packet(init);
      if (p.taskId === e.taskId) {
        const task = delegate();
        task.tool!.arguments = { ...task.tool!.arguments, timeoutMs: 200 };
        return response(task);
      }
      return await new Promise<Response>((_yes, no) => {
        const stop = () => {
          stopped = true;
          no(new Error('deadline-abort'));
        };
        init?.signal?.addEventListener('abort', stop, { once: true });
        if (init?.signal?.aborted) stop();
      });
    };
    await runUserTask(client, e.directory, e.taskId, runId, {
      credential: () => 'private-branch-fixture-key-not-in-body',
      fetch,
      skipMemoryMaintenance: true,
    });
    const records = await client.request<SubagentRecord[]>('subagent.list', { taskId: e.taskId });
    expect(stopped).toBe(true);
    expect(records[0]).toMatchObject({
      state: 'UNKNOWN',
      reason: 'DELEGATE_TIMEOUT',
      settledAt: null,
    });
    expect((await client.view(e.taskId)).task.status).not.toBe('CANCELLED');
    expect((await client.view(e.taskId)).budget.unknown).toBe(100);
  });
});
