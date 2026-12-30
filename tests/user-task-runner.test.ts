import { seedHistoricalTask } from './helpers/desktop-resources.js';
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCallProfile } from '../packages/contracts/src/pricing.js';
import { openStore } from '../packages/storage/src/index.js';
import type { ModelResultFacts } from '../packages/kernel/src/engine.js';
import type { Operation, Task } from '../packages/contracts/src/index.js';
import { KernelClient } from '../dist/packages/kernel/src/index.js';
import { DesktopService } from '../dist/packages/control/src/service.js';
import { runUserTask } from '../dist/packages/kernel/src/user-runner.js';
import type { TaskView } from '../packages/kernel/src/index.js';
import type { UserTaskView, WorkProposal } from '../packages/contracts/src/user-task.js';
import type { SecretProtector } from '../packages/control/src/vault.js';

const roots: string[] = [],
  clients: KernelClient[] = [],
  services: DesktopService[] = [];
const SECRET = 'offline-user-task-key';
const children: ChildProcess[] = [];
async function kill(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  child.kill('SIGKILL');
  await exited;
}
function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((yes) => {
    resolve = yes;
  });
  return { promise, resolve };
}
function protector(): SecretProtector {
  const key = randomBytes(32);
  return {
    async protectSecret(bytes) {
      const iv = randomBytes(12),
        cipher = createCipheriv('aes-256-gcm', key, iv);
      const body = Buffer.concat([cipher.update(bytes), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), body]);
    },
    async unprotectSecret(bytes) {
      const value = Buffer.from(bytes),
        cipher = createDecipheriv('aes-256-gcm', key, value.subarray(0, 12));
      cipher.setAuthTag(value.subarray(12, 28));
      return Buffer.concat([cipher.update(value.subarray(28)), cipher.final()]);
    },
  };
}
function proposal(kind: WorkProposal['kind'] = 'progress', message = 'Public deliverable') {
  return {
    version: 1,
    kind,
    message,
    frontier: { summary: message, nextSteps: ['Check the next subproblem'], unresolved: [] },
  };
}
function response(value: unknown, terminal = true): Response {
  const events = [
    {
      type: 'response.output_text.delta',
      delta: typeof value === 'string' ? value : JSON.stringify(value),
    },
    ...(terminal
      ? [
          {
            type: 'response.completed',
            response: {
              status: 'completed',
              model: 'test-model',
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
      : []),
  ];
  return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''), {
    headers: { 'content-type': 'text/event-stream' },
  });
}
function price() {
  const rate = (numerator: number) => ({ numerator, denominator: 1 });
  return {
    id: 'user-test-price',
    revision: 1,
    provider: 'openai',
    model: 'test-model',
    usageProfile: 'openai-responses-text-v1',
    currency: 'USD',
    unit: 'microUSD',
    requestShape: 'text-single-standard-no-tools-v1',
    rates: {
      input: rate(2_000_000),
      cachedInput: rate(0),
      output: rate(6_000_000),
      cacheWriteShort: rate(0),
      cacheWriteLong: rate(0),
    },
    fixedRequestMicroUsd: 0,
    inputTokenCeiling: 100,
    outputTokenCeiling: 32,
    provenance: { kind: 'user-configured', reference: 'Explicit offline synthetic test prices' },
  };
}
async function setup(
  fetch: typeof globalThis.fetch = async () => response(proposal('candidate')),
  native = true,
  nativeTools = false,
  callAccounting = false,
) {
  const dataDir = fs.mkdtempSync(join(tmpdir(), 'horae-user-runner-'));
  roots.push(dataDir);
  const client = await KernelClient.open(dataDir);
  clients.push(client);
  const protect = protector();
  const service = new DesktopService(
    client,
    dataDir,
    () => {},
    native ? protect : undefined,
    native,
    { modelFetch: fetch, modelRequestTimeoutMs: 3000 },
  );
  services.push(service);
  const connection = (await service.handle('desktop.saveConnection', {
    id: 'user-model',
    provider: 'openai',
    model: 'test-model',
    label: 'Offline user task',
    ...(native ? { apiKey: SECRET } : {}),
  })) as { id: string; revision: number };
  const input = {
    mode: 'research',
    goal: 'Compare the two explicit hypotheses using only supplied evidence.',
    hardConstraints: [{ id: 'no-invention', text: 'Never invent measurements.' }],
    acceptanceCriteria: [
      { id: 'audit', text: 'List the available evidence and remaining uncertainty.' },
    ],
    connectionId: connection.id,
    connectionRevision: connection.revision,
    budgetMicroUsd: 10_000,
    maxOutputTokens: 32,
    priceProfile: callAccounting
      ? createCallProfile({
          id: 'chat-calls',
          provider: 'openai',
          model: 'test-model',
          maxOutputTokens: 32,
        })
      : nativeTools
        ? {
            ...price(),
            requestShape: 'native-client-tools-v1',
            inputTokenCeiling: 200000,
            rates: Object.fromEntries(
              Object.keys(price().rates).map((key) => [key, { numerator: 0, denominator: 1 }]),
            ),
            fixedRequestMicroUsd: 1,
          }
        : price(),
  };
  const view = (await seedHistoricalTask(client, input, 'create-user')) as TaskView;
  return { dataDir, client, service, protect, connection, input, view };
}
async function get(service: DesktopService, taskId: string): Promise<UserTaskView> {
  return (await service.handle('desktop.userTask', { taskId })) as UserTaskView;
}
async function start(service: DesktopService, view: TaskView, maxSteps = 1) {
  return (await service.handle('desktop.startUserTask', {
    taskId: view.task.id,
    expectedRevision: view.task.revision,
    maxSteps,
  })) as TaskView;
}
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(children.splice(0).map(kill));
  await Promise.all(services.splice(0).map((service) => service.drain()));
  await Promise.all(clients.splice(0).map((client) => client.close()));
  for (const root of roots.splice(0)) {
    if (
      dirname(resolve(root)) !== resolve(tmpdir()) ||
      !basename(root).startsWith('horae-user-runner-')
    )
      throw new Error('UNSAFE_TEST_CLEANUP');
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

describe('actor-issued user task turns through native SDK and durable control', () => {
  it('continues an issued native tool batch with paired denial receipts and preserved reasoning items', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const { service, view } = await setup(
      async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        if (bodies.length > 1)
          return response(proposal('candidate', 'The project grant is required.'));
        const output = [
          { type: 'reasoning', id: 'rs-1', summary: [], encrypted_content: 'opaque-original' },
          ...['call-A', 'call-B'].map((call_id, index) => ({
            type: 'function_call',
            id: `fc-${index}`,
            call_id,
            name: 'horae_tool',
            arguments: JSON.stringify({
              call: {
                name: 'project.read',
                arguments: { path: `file-${index}.txt`, offsetBytes: 0, maxBytes: 1024 },
              },
            }),
          })),
        ];
        return new Response(
          `data: ${JSON.stringify({ type: 'response.completed', response: { status: 'completed', model: 'test-model', service_tier: 'default', output, usage: { input_tokens: 4, output_tokens: 2, total_tokens: 6, input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 } } } })}\n\n`,
          { headers: { 'content-type': 'text/event-stream' } },
        );
      },
      true,
      true,
    );
    await start(service, view, 3);
    await service.drain();
    const current = await get(service, view.task.id);
    expect(
      bodies,
      JSON.stringify({
        run: current.run,
        task: current.view.task,
        operations: current.view.operations,
      }),
    ).toHaveLength(2);
    const replay = bodies[1]!.input as Array<Record<string, unknown>>;
    expect(replay).toContainEqual({
      type: 'reasoning',
      id: 'rs-1',
      summary: [],
      encrypted_content: 'opaque-original',
    });
    expect(replay.filter((v) => v.type === 'function_call_output').map((v) => v.call_id)).toEqual([
      'call-A',
      'call-B',
    ]);
    for (const result of replay.filter((v) => v.type === 'function_call_output'))
      expect(JSON.parse(String(result.output))).toMatchObject({
        status: 'TOOL_NOT_ADVERTISED',
        code: 'TOOL_POLICY_DENIED',
        tool: 'project.read',
      });
    expect(current.run?.reason).toBe('DELIVERED');
    expect(current.view.budget.spent).toBe(2);
  });
  it('delivers a plain native answer and ends the run without another request', async () => {
    let calls = 0;
    const { service, view } = await setup(
      async () => {
        calls++;
        return response('你好，我能帮你做什么？');
      },
      true,
      true,
    );
    await start(service, view, 5);
    await service.drain();
    const current = await get(service, view.task.id);
    expect(calls).toBe(1);
    expect(current.view.task.status).toBe('READY');
    expect(current.run).toMatchObject({ state: 'STOPPED', reason: 'DELIVERED' });
    expect(current.messages.at(-1)).toMatchObject({
      role: 'assistant',
      kind: 'answer',
      excerpt: '你好，我能帮你做什么？',
    });
    expect(current.reviews).toHaveLength(0);
  });

  it('enforces per-turn reservation before the next HTTP request', async () => {
    let calls = 0;
    const { service, client, input } = await setup(async () =>
      response(proposal('progress', `step ${++calls}`)),
    );
    const view = (await seedHistoricalTask(client, {
      ...input,
      budgetMicroUsd: 412,
    })) as TaskView;
    await start(service, view, 5);
    await service.drain();
    const current = await get(service, view.task.id);
    expect(calls).toBe(2);
    expect(current.view.budget.spent).toBe(40);
    expect(current.view.task.status).toBe('BUDGET_EXHAUSTED');
    expect(current.run?.reason).toBe('BUDGET_EXHAUSTED');
  });

  it('executes 200 authorized SDK turns with pinned constraints, bounded views, and no restart replay', async () => {
    let calls = 0;
    const requests: string[] = [];
    const { service, client, dataDir, protect, view, input } = await setup(async (_url, init) => {
      requests.push(String(init?.body));
      return response(proposal('progress', `distinct step ${++calls}`));
    });
    const authorization = {
      taskId: view.task.id,
      expectedRevision: view.task.revision,
      maxSteps: 200,
    };
    await service.handle('desktop.startUserTask', authorization, 'long-authorization');
    await service.drain();
    const current = await get(service, view.task.id);
    expect(calls).toBe(200);
    for (const request of requests) {
      expect(request).toContain(input.goal);
      expect(request).toContain('Never invent measurements.');
    }
    expect(current.totalTurns).toBe(200);
    expect(current.run).toMatchObject({
      maxSteps: 200,
      stepsAllocated: 200,
      state: 'STOPPED',
      reason: 'STEP_LIMIT',
    });
    expect(current.turns).toHaveLength(20);
    expect(current.messages).toHaveLength(20);
    expect(current.hasMore).toBe(true);
    expect(current.view.budget.spent).toBe(4000);
    const ledger = await client.view(view.task.id);
    expect(ledger.operations).toHaveLength(200);
    expect(new Set(ledger.operations.map((operation) => operation.id)).size).toBe(200);
    expect(
      ledger.operations.every(
        (operation) => operation.status === 'SUCCEEDED' && operation.actualCost === 20,
      ),
    ).toBe(true);
    const page = (await service.handle('desktop.userTask', {
      taskId: view.task.id,
      afterSequence: 180,
    })) as UserTaskView;
    expect(page.messages).toHaveLength(20);
    expect(page.hasMore).toBe(false);
    const snapshot = (await service.handle('desktop.snapshot', undefined)) as { tasks: TaskView[] };
    expect(snapshot.tasks[0]?.operations).toHaveLength(20);
    expect(snapshot.tasks[0]?.budget.spent).toBe(4000);
    const events = await service.handle('desktop.events', view.task.id);
    const sizes = {
      snapshot: Buffer.byteLength(JSON.stringify(snapshot)),
      userTask: Buffer.byteLength(JSON.stringify(current)),
      events: Buffer.byteLength(JSON.stringify(events)),
    };
    console.info('200-turn protocol JSON bytes', sizes);
    for (const bytes of Object.values(sizes)) expect(bytes).toBeLessThan(4 * 1024 * 1024 - 65536);
    await client.close();
    const reopened = await KernelClient.open(dataDir);
    clients.push(reopened);
    const restored = new DesktopService(reopened, dataDir, () => {}, protect, true, {
      modelFetch: async () => {
        calls++;
        return response(proposal());
      },
    });
    services.push(restored);
    await restored.handle('desktop.startUserTask', authorization, 'long-authorization');
    await restored.handle('desktop.reconcileUserTask', { taskId: view.task.id });
    await restored.drain();
    expect(calls).toBe(200);
    expect((await get(restored, view.task.id)).view.budget.spent).toBe(4000);
  }, 120000);

  it('cancels an active request and leaves uncertain billing visible during explicit stop', async () => {
    const entered = deferred();
    let calls = 0;
    const { service, view } = await setup(async (_url, init) => {
      calls++;
      entered.resolve();
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    });
    await start(service, view, 5);
    await entered.promise;
    await service.handle('desktop.cancelTask', view.task.id);
    await service.drain();
    const current = await get(service, view.task.id);
    expect(calls).toBe(1);
    expect(current.view.task.status).toBe('CANCELLED');
    expect(current.run?.state).toBe('STOPPED');
    expect(current.view.budget.unknown).toBeGreaterThan(0);
    await expect(service.stopActive()).rejects.toThrow('STOP_UNCONFIRMED');
    expect((await get(service, view.task.id)).view.task.status).toBe('CANCELLED');
    expect(calls).toBe(1);
  });

  it('pins root constraints across fresh requests, settles each turn, and delivers without a review gate', async () => {
    const requests: string[] = [];
    const { service, client, view, input } = await setup(async (_url, init) => {
      requests.push(String(init?.body));
      return response(
        proposal(
          requests.length === 3 ? 'candidate' : 'progress',
          `Public step ${requests.length}`,
        ),
      );
    });
    await start(service, view, 5);
    await service.drain();
    let current = await get(service, view.task.id);
    expect(requests).toHaveLength(3);
    for (const request of requests) {
      expect(request).toContain(input.goal);
      expect(request).toContain('Never invent measurements.');
    }
    expect(new Set(current.turns.map((turn) => turn.operationId)).size).toBe(3);
    expect(current.view.budget.spent).toBe(60);
    expect(current.view.task.status).toBe('READY');
    expect(current.run).toMatchObject({
      maxSteps: 5,
      stepsAllocated: 3,
      state: 'STOPPED',
      reason: 'DELIVERED',
    });
    expect(current.view.evidence).toHaveLength(0);
    expect(current.reviews).toHaveLength(0);
    expect(current.state.candidate).toBeNull();
    expect(current.messages.filter((message) => message.role === 'assistant').at(-1)?.kind).toBe(
      'answer',
    );
    expect(
      (await client.events(view.task.id)).some((event) =>
        JSON.stringify(event).includes('HumanReviewRecorded'),
      ),
    ).toBe(false);
    expect(JSON.stringify(current)).not.toContain(SECRET);
  });

  it('default single step and replayed authorization never add an extra request', async () => {
    let calls = 0;
    const { service, view } = await setup(async () =>
      response(proposal('progress', `step ${++calls}`)),
    );
    const input = { taskId: view.task.id, expectedRevision: view.task.revision, maxSteps: 1 };
    await service.handle('desktop.startUserTask', input, 'one-step');
    await service.drain();
    await service.handle('desktop.startUserTask', input, 'one-step');
    await service.drain();
    const current = await get(service, view.task.id);
    expect(calls).toBe(1);
    expect(current.run).toMatchObject({
      stepsAllocated: 1,
      state: 'STOPPED',
      reason: 'STEP_LIMIT',
    });
    expect(current.view.task.status).toBe('READY');
  });

  it('preserves a stopped chat and its diagnosis when the desktop backend exits', async () => {
    const { client, service, view } = await setup(
      async () => new Response(null, { status: 401 }),
      true,
      false,
      true,
    );
    await start(service, view);
    await service.drain();
    const before = await get(service, view.task.id);
    expect(before.view.task.status).toBe('READY');
    await service.stopActive();
    const after = await client.request<UserTaskView>('control.userTask', { taskId: view.task.id });
    expect(after.view.task).toEqual(before.view.task);
    expect(after.run).toEqual(before.run);
    expect(after.messages).toEqual(before.messages);
  });

  it('recovers a sealed legacy 401 during two boots with one failed message and one local model call', async () => {
    const fetch = vi.fn(async () => new Response(null, { status: 401 }));
    const { dataDir, client, service, view } = await setup(fetch, true, false, true);
    await start(service, view);
    await service.drain();
    const fresh = await get(service, view.task.id);
    const id = fresh.turns[0]!.operationId;
    expect(fresh.messages.at(-1)?.failure?.status).toBe(401);
    await client.close();
    const store = openStore(dataDir);
    try {
      store.transaction(() => {
        const saved = store.getRecord<ModelResultFacts>('model-result', id)!;
        const op = store.getRecord<Operation>('operation', id)!;
        const task = store.getRecord<Task>('task', view.task.id)!;
        delete saved.failure;
        delete saved.requestRejected;
        store.putRecord('model-result', id, {
          ...saved,
          billing: {
            status: 'UNKNOWN',
            reason: 'USAGE_MISSING',
            costMicroUsd: null,
            profileHash: saved.billing.profileHash,
          },
        });
        store.putRecord('operation', id, {
          ...op,
          status: 'UNKNOWN',
          effectOutcome: 'UNKNOWN',
          actualCost: null,
        });
        store.putRecord('task', task.id, {
          ...task,
          status: 'BLOCKED',
          stopReason: 'UNKNOWN_EFFECT_OR_BILL',
          spent: task.spent - 1,
        });
        store.putRecord('user-run', fresh.run!.id, {
          ...fresh.run,
          reason: 'UNKNOWN_EFFECT_OR_BILL',
        });
      });
    } finally {
      store.close();
    }
    for (let boot = 0; boot < 2; boot++) {
      const restored = await KernelClient.open(dataDir);
      try {
        const result = await restored.request<UserTaskView>('control.userTask', {
          taskId: view.task.id,
        });
        expect(result.view.task).toMatchObject({ status: 'READY', spent: 1 });
        expect(result.view.budget.unknown).toBe(0);
        expect(result.messages.filter((m) => m.kind === 'invalid')).toHaveLength(1);
        expect(result.messages.at(-1)?.failure?.status).toBe(401);
        expect(result.run?.reason).toBe('MODEL_REQUEST_REJECTED');
      } finally {
        await restored.close();
      }
    }
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([401, 429])(
    'settles a remote HTTP %i rejection and permits a fresh call on the same binding',
    async (status) => {
      let attempts = 0;
      const { client, service, input, view } = await setup(
        async () => (++attempts === 1 ? new Response(null, { status }) : response('连接已恢复。')),
        true,
        false,
        true,
      );
      await start(service, view);
      await service.drain();
      const rejected = await get(service, view.task.id);
      expect(rejected.run?.reason).toBe('MODEL_REQUEST_REJECTED');
      expect(rejected.messages.at(-1)?.failure?.status).toBe(status);
      expect(rejected.view.budget).toMatchObject({ reserved: 0, unknown: 0 });
      const next = await seedHistoricalTask(client, input);
      await start(service, next);
      await service.drain();
      const recovered = await get(service, next.task.id);
      expect(recovered.run?.reason).toBe('DELIVERED');
      expect(recovered.messages.at(-1)?.excerpt).toBe('连接已恢复。');
      expect(attempts).toBe(2);
    },
  );

  it.each([402, 403])(
    'keeps HTTP %i billing unresolved and only flags a payment refusal for 402',
    async (status) => {
      let requests = 0;
      const privateDetail = 'internal-provider-error-text';
      const { service, view } = await setup(async () => {
        requests++;
        return Response.json({ error: { message: privateDetail } }, { status });
      });
      await start(service, view, 4);
      await service.drain();
      const current = await get(service, view.task.id);
      expect(requests).toBe(1);
      expect(current.view.task.stopReason).toBe('UNKNOWN_EFFECT_OR_BILL');
      expect(current.run?.state).toBe('STOPPED');
      expect(current.view.budget.unknown).toBeGreaterThan(0);
      expect(current.paymentRequired).toBe(status === 402 ? true : undefined);
      expect(current.messages.at(-1)).toMatchObject({
        kind: 'invalid',
        failure: { status },
        excerpt: expect.stringContaining('HTTP ' + status),
      });
      expect(JSON.stringify(current)).not.toContain(privateDetail);
    },
  );

  it.each([['partial', () => response(proposal(), false), 1, 'UNKNOWN_EFFECT_OR_BILL']] as const)(
    'stops %s output without granting candidate or next-step authority',
    async (_name, produce, count, reason) => {
      let calls = 0;
      const { service, view } = await setup(async () => {
        calls++;
        return produce();
      });
      await start(service, view, 10);
      await service.drain();
      const current = await get(service, view.task.id);
      expect(calls).toBe(count);
      expect(current.state.candidate).toBeNull();
      expect(current.run?.reason).toBe(reason);
      expect(current.messages.at(-1)).toMatchObject({
        kind: 'invalid',
        excerpt: expect.stringContaining('Public deliverable'),
      });
      expect(current.messages.at(-1)?.excerpt).not.toContain('frontier');
      expect(current.view.evidence).toHaveLength(0);
      if (reason === 'UNKNOWN_EFFECT_OR_BILL') {
        await expect(start(service, current.view, 1)).rejects.toThrow();
        await service.handle('desktop.reconcileUserTask', { taskId: view.task.id });
        expect(calls).toBe(1);
      }
    },
  );

  it('degrades unparsable output into one delivered answer without granting authority', async () => {
    let calls = 0;
    const { service, view } = await setup(async () => {
      calls++;
      return response({ PASS: true });
    });
    await start(service, view, 4);
    await service.drain();
    const current = await get(service, view.task.id);
    /*
     * Malformed output is a real reply, not a reason to keep asking: it is
     * delivered once and the run ends. Authority is still never granted.
     */
    expect(calls).toBe(1);
    expect(current.run?.reason).toBe('DELIVERED');
    expect(current.view.task.status).toBe('READY');
    expect(current.state.candidate).toBeNull();
    expect(current.view.evidence).toHaveLength(0);
  });

  it('retains long UTF-8 answers past the live preview limit', async () => {
    const text = '中文流式正文'.repeat(4000);
    const { service, view } = await setup(async () => response(text));
    await start(service, view);
    await service.drain();
    const current = await get(service, view.task.id);
    const message = current.messages.at(-1)!;
    expect(current.run?.reason).toBe('DELIVERED');
    expect(message).toMatchObject({ kind: 'answer', truncated: true });
    expect(
      ((await service.handle('desktop.artifact', message.artifactHash)) as { content: string })
        .content,
    ).toBe(text);
  });

  it('stops after twelve identical proposals rather than three', async () => {
    let calls = 0;
    const { service, view } = await setup(async () => {
      calls++;
      return response(proposal());
    });
    await start(service, view, 13);
    await service.drain();
    const current = await get(service, view.task.id);
    expect(calls).toBe(12);
    expect(current.run?.reason).toBe('REPEATED_PROPOSAL');
    expect(current.state.candidate).toBeNull();
    expect(current.view.evidence).toHaveLength(0);
  });

  it('pauses at the dispatched boundary without aborting, then resumes the same finite quota', async () => {
    const entered = deferred(),
      finish = deferred();
    let calls = 0;
    let aborted = false;
    const { service, view } = await setup(async (_url, init) => {
      calls++;
      if (calls === 1) {
        init?.signal?.addEventListener('abort', () => {
          aborted = true;
        });
        entered.resolve();
        await finish.promise;
      }
      return response(proposal('progress', `step ${calls}`));
    });
    await start(service, view, 2);
    await entered.promise;
    let current = await get(service, view.task.id);
    await service.handle('desktop.pauseUserTask', {
      taskId: view.task.id,
      expectedRevision: current.view.task.revision,
    });
    expect((await get(service, view.task.id)).run?.state).toBe('PAUSING');
    finish.resolve();
    await service.drain();
    current = await get(service, view.task.id);
    expect(aborted).toBe(false);
    expect(calls).toBe(1);
    expect(current.run?.state).toBe('PAUSED');
    const runId = current.run!.id;
    await service.handle('desktop.resumeUserTask', {
      taskId: view.task.id,
      expectedRevision: current.view.task.revision,
      runId,
    });
    await service.drain();
    current = await get(service, view.task.id);
    expect(calls).toBe(2);
    expect(current.run).toMatchObject({
      id: runId,
      stepsAllocated: 2,
      maxSteps: 2,
      state: 'STOPPED',
      reason: 'STEP_LIMIT',
    });
  });

  it('supplement commits before abort, and an old result cannot advance the new input', async () => {
    const entered = deferred(),
      aborted = deferred();
    let calls = 0;
    const { service, view } = await setup(async (_url, init) => {
      calls++;
      entered.resolve();
      return await new Promise<Response>((_resolve, reject) =>
        init?.signal?.addEventListener(
          'abort',
          () => {
            aborted.resolve();
            reject(new Error('aborted'));
          },
          { once: true },
        ),
      );
    });
    await start(service, view, 3);
    await entered.promise;
    let current = await get(service, view.task.id);
    const input = {
      taskId: view.task.id,
      expectedRevision: current.view.task.revision,
      message: 'Use only dataset A.',
    };
    await service.handle('desktop.appendUserMessage', input, 'append-once');
    await aborted.promise;
    await service.drain();
    await service.handle('desktop.appendUserMessage', input, 'append-once');
    current = await get(service, view.task.id);
    expect(calls).toBe(1);
    expect(current.view.task.inputVersion).toBe(2);
    expect(current.view.task.status).not.toBe('CANCELLED');
    expect(current.state.candidate).toBeNull();
    expect(current.state.frontier).toBeNull();
    expect(current.messages.filter((message) => message.role === 'user')).toHaveLength(1);
    expect(current.run?.state).toBe('STOPPED');
    expect(current.view.budget.unknown).toBeGreaterThan(0);
  });

  it('preserves an admitted turn across restart and requires explicit resume before its single release', async () => {
    let calls = 0;
    const { service, client, dataDir, view, protect } = await setup(async () => {
      calls++;
      return response(proposal('candidate'));
    });
    await client.request('control.userStart', {
      id: 'direct-start',
      hash: 'a'.repeat(64),
      input: { taskId: view.task.id, expectedRevision: view.task.revision, maxSteps: 1 },
    });
    let current = await get(service, view.task.id);
    const issued = await client.request<{ turn: { operationId: string } }>('user.nextTurn', {
      id: randomUUID(),
      taskId: view.task.id,
      ownerEpoch: current.view.task.ownerEpoch,
      runId: current.run!.id,
    });
    await client.close();
    const reopened = await KernelClient.open(dataDir);
    clients.push(reopened);
    const restored = new DesktopService(reopened, dataDir, () => {}, protect, true, {
      modelFetch: async () => {
        calls++;
        return response(proposal('candidate'));
      },
    });
    services.push(restored);
    current = await get(restored, view.task.id);
    expect(calls).toBe(0);
    expect(current.run).toMatchObject({ state: 'PAUSED', stepsAllocated: 1 });
    await restored.handle('desktop.resumeUserTask', {
      taskId: view.task.id,
      expectedRevision: current.view.task.revision,
      runId: current.run!.id,
    });
    await restored.drain();
    current = await get(restored, view.task.id);
    expect(calls).toBe(1);
    expect(current.turns).toHaveLength(1);
    expect(current.turns[0]?.operationId).toBe(issued.turn.operationId);
    expect(current.view.task.status).toBe('READY');
  });

  it('local reconciliation never checks the current credential or dispatches an old release again', async () => {
    let calls = 0;
    const { service, client, dataDir, view } = await setup(async () => {
      calls++;
      return response(proposal('candidate'));
    });
    await client.request('control.userStart', {
      id: 'direct-start',
      hash: 'b'.repeat(64),
      input: { taskId: view.task.id, expectedRevision: view.task.revision, maxSteps: 1 },
    });
    const current = await get(service, view.task.id);
    await expect(
      runUserTask(client, dataDir, view.task.id, current.run!.id, {
        credential: () => SECRET,
        fetch: async () => {
          calls++;
          return response(proposal('candidate'));
        },
        barrier: async (phase) => {
          if (phase === 'after-stream-seal') throw new Error('executor interrupted');
        },
      }),
    ).rejects.toThrow('executor interrupted');
    await service.handle('desktop.deleteConnection', 'user-model');
    await service.handle('desktop.reconcileUserTask', { taskId: view.task.id });
    const restored = await get(service, view.task.id);
    expect(calls).toBe(1);
    expect(restored.view.task.status).toBe('READY');
    expect(restored.view.budget.spent).toBe(20);
    expect(restored.view.evidence).toHaveLength(0);
  });

  it('stdio supports metadata and supplements but cannot authorize model execution', async () => {
    let calls = 0;
    const { service, view } = await setup(async () => {
      calls++;
      return response(proposal());
    }, false);
    await expect(start(service, view, 1)).rejects.toThrow('NATIVE_MODEL_BOUNDARY_REQUIRED');
    expect((await get(service, view.task.id)).run).toBeNull();
    expect(calls).toBe(0);
  });

  it('survives a killed process between durable release and HTTP without replay or new authorization', async () => {
    const { client, service, dataDir, view, protect } = await setup();
    await client.request('control.userStart', {
      id: 'kill-start',
      hash: 'c'.repeat(64),
      input: { taskId: view.task.id, expectedRevision: view.task.revision, maxSteps: 2 },
    });
    await service.drain();
    await client.close();
    const script = join(dataDir, 'user-crash.mjs');
    fs.writeFileSync(
      script,
      `
      import {KernelClient} from ${JSON.stringify(pathToFileURL(resolve('dist/packages/kernel/src/index.js')).href)};
      import {runUserTask} from ${JSON.stringify(pathToFileURL(resolve('dist/packages/kernel/src/user-runner.js')).href)};
      import fs from 'node:fs';import {join} from 'node:path';
      const [dataDir,taskId]=process.argv.slice(2);
      const client=await KernelClient.open(dataDir,{leaseMs:300});
      let current=await client.request('control.userTask',{taskId});
      await client.request('control.userResume',{id:'child-resume',hash:'d'.repeat(64),input:{taskId,expectedRevision:current.view.task.revision,runId:current.run.id}});
      await runUserTask(client,dataDir,taskId,current.run.id,{credential:()=>${JSON.stringify(SECRET)},
        fetch:async()=>{fs.writeFileSync(join(dataDir,'http-sent'),'unexpected');throw new Error('offline HTTP must not be reached');},
        barrier:async phase=>{if(phase==='after-release'){process.stdout.write('RELEASED\\n');await new Promise(()=>{});}}
      });
    `,
    );
    const child = spawn(process.execPath, [script, dataDir, view.task.id], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.push(child);
    await new Promise<void>((resolve, reject) => {
      let output = '',
        errors = '';
      const timer = setTimeout(() => reject(new Error(`child deadline: ${errors}`)), 5000);
      child.stdout!.on('data', (bytes: Buffer) => {
        output += bytes.toString();
        if (output.includes('RELEASED\n')) {
          clearTimeout(timer);
          resolve();
        }
      });
      child.stderr!.on('data', (bytes: Buffer) => {
        errors += bytes.toString();
      });
      child.once('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`child exited ${code}: ${errors}`));
      });
    });
    await kill(child);
    await delay(450);
    const reopened = await KernelClient.open(dataDir);
    clients.push(reopened);
    let calls = 0;
    const restored = new DesktopService(reopened, dataDir, () => {}, protect, true, {
      modelFetch: async () => {
        calls++;
        return response(proposal());
      },
    });
    services.push(restored);
    let current = await get(restored, view.task.id);
    expect(current.run).toMatchObject({ state: 'PAUSED', stepsAllocated: 1 });
    expect(current.view.operations[0]?.status).toBe('UNKNOWN');
    await restored.handle('desktop.reconcileUserTask', { taskId: view.task.id });
    current = await get(restored, view.task.id);
    await expect(
      restored.handle('desktop.resumeUserTask', {
        taskId: view.task.id,
        expectedRevision: current.view.task.revision,
        runId: current.run!.id,
      }),
    ).rejects.toThrow();
    expect(current.view.budget.unknown).toBeGreaterThan(0);
    expect(calls).toBe(0);
    expect(fs.existsSync(join(dataDir, 'http-sent'))).toBe(false);
    expect(current.totalTurns).toBe(1);
  });
});
