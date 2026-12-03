import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { canonicalJson } from '../packages/contracts/src/index.js';
import {
  GetUserTaskInputSchema,
  type UserTaskView,
  type UserTaskState,
  type UserMessageRecord,
  type UserNextTurnResult,
} from '../packages/contracts/src/user-task.js';
import type { UserReasoningView } from '../packages/contracts/src/reasoning-assist.js';
import { Engine } from '../packages/kernel/src/engine.js';
import { Store, ArtifactStore } from '../packages/storage/src/index.js';
import { KernelClient } from '../dist/packages/kernel/src/index.js';
import { executePreparedModelTurn } from '../dist/packages/kernel/src/model-runner.js';
import { runUserTask } from '../dist/packages/kernel/src/user-runner.js';

const environments: Array<{ dir: string; store?: Store; client?: KernelClient }> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const env of environments.splice(0)) {
    await env.client?.close();
    if (env.store?.db.open) env.store.close();
    if (
      dirname(resolve(env.dir)) !== resolve(tmpdir()) ||
      !basename(env.dir).startsWith('horae-public-pagination-')
    )
      throw new Error('UNSAFE_TEST_CLEANUP');
    rmSync(env.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
function configuration() {
  const zero = { numerator: 0, denominator: 1 };
  return {
    connectionId: 'offline',
    connectionRevision: 1,
    maxOutputTokens: 1000,
    priceProfile: {
      id: 'offline-price',
      revision: 1,
      provider: 'openai',
      model: 'offline',
      usageProfile: 'openai-responses-text-v1',
      currency: 'USD',
      unit: 'microUSD',
      requestShape: 'text-single-standard-no-tools-v1',
      rates: {
        input: zero,
        cachedInput: zero,
        output: zero,
        cacheWriteShort: zero,
        cacheWriteLong: zero,
      },
      fixedRequestMicroUsd: 10,
      inputTokenCeiling: 100000,
      outputTokenCeiling: 1000,
      provenance: {
        kind: 'user-configured',
        reference: 'Offline SDK pagination regression; no network or provider tariff assertion',
      },
    },
  };
}
function connection() {
  return {
    id: 'offline',
    label: 'Offline only',
    provider: 'openai',
    model: 'offline',
    revision: 1,
    credentialRef: randomUUID(),
    verification: 'UNTESTED',
    deleted: false,
  };
}
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'horae-public-pagination-')),
    store = new Store(dir),
    artifacts = new ArtifactStore(dir);
  environments.push({ dir, store });
  const id = randomUUID(),
    owner = { id, epoch: store.claimOwner(id, Date.now(), 60000) },
    engine = new Engine(store, artifacts, owner);
  store.putRecord('connection', 'offline', connection());
  engine.userCreate('task', {
    ...configuration(),
    mode: 'research',
    goal: 'Preserve the public research goal across a long local reasoning process.',
    budgetMicroUsd: 10000,
  });
  // Persistent metadata fixtures test selection independently of the writer;
  // the actor test below creates the long local tail through the real SDK path.
  const add = (text: string, local = false, kind: UserMessageRecord['kind'] = 'supplement') => {
    const state = store.getRecord<UserTaskState>('user-state', 'task')!;
    const record: UserMessageRecord = {
      id: `message-${state.nextMessageSequence}`,
      taskId: 'task',
      sequence: state.nextMessageSequence++,
      role: 'user',
      kind,
      inputVersion: 1,
      contractVersion: 1,
      operationId: null,
      turnId: null,
      artifactHash: artifacts.put(text).hash,
      ...(local ? { reasoningWorkUnitId: 'unit' } : {}),
    };
    store.putRecord('user-message', record.id, record);
    store.putRecord('user-state', 'task', state);
    return record;
  };
  return {
    dir,
    store,
    artifacts,
    engine,
    add,
    get: (extra = {}) => engine.userGet({ taskId: 'task', ...extra })!,
  };
}
function persisted(store: Store) {
  return canonicalJson({
    records: store.db.prepare('SELECT * FROM records ORDER BY kind,id').all(),
    receipts: store.db.prepare('SELECT * FROM receipts ORDER BY id').all(),
    events: store.db.prepare('SELECT * FROM events ORDER BY seq').all(),
    metadata: store.db.prepare('SELECT * FROM metadata ORDER BY key').all(),
  });
}
function identity(input: unknown) {
  return {
    id: randomUUID(),
    hash: createHash('sha256').update(canonicalJson(input)).digest('hex'),
  };
}
async function mutate<T>(client: KernelClient, suffix: string, input: unknown): Promise<T> {
  return (
    await client.request<{ result: T }>(`control.user${suffix}`, {
      ...identity({ suffix, input }),
      input,
    })
  ).result;
}
function proposal(kind: 'progress' | 'candidate', message: string) {
  return {
    version: 1,
    kind,
    message,
    frontier: { summary: message, nextSteps: [], unresolved: [] },
    ...(kind === 'candidate'
      ? {
          reasoningReport: {
            result: 'RESOLVED_IN_SCOPE',
            claims: [{ id: 'bounded', text: 'A bounded offline local result, not a proof.' }],
            assumptions: ['Offline fixture input'],
            unresolved: [],
          },
        }
      : {}),
  };
}
function response(value: unknown) {
  return new Response(
    [
      { type: 'response.output_text.delta', delta: canonicalJson(value) },
      {
        type: 'response.completed',
        response: {
          status: 'completed',
          model: 'offline',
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
      .map((frame) => `data: ${JSON.stringify(frame)}\n\n`)
      .join(''),
    { headers: { 'content-type': 'text/event-stream' } },
  );
}

describe('public root message pagination', () => {
  it('contract preserves default forward cursors and adds an exclusive latest selector', () => {
    expect(GetUserTaskInputSchema.parse({ taskId: 'task' })).toEqual({
      taskId: 'task',
      afterSequence: 0,
      limit: 20,
      latest: false,
    });
    expect(GetUserTaskInputSchema.parse({ taskId: 'task', latest: true }).latest).toBe(true);
    expect(
      GetUserTaskInputSchema.safeParse({ taskId: 'task', afterSequence: 1, latest: true }).success,
    ).toBe(false);
    expect(
      GetUserTaskInputSchema.safeParse({ taskId: 'task', afterSequence: 100, latest: false })
        .success,
    ).toBe(true);
    expect(
      GetUserTaskInputSchema.safeParse({ taskId: 'task', latest: true, allowedTools: ['shell'] })
        .success,
    ).toBe(false);
  });
  it('source: root-goal-only and local-only histories stay at the start of the public view', () => {
    const env = fixture();
    for (const latest of [false, true])
      expect(env.get({ latest })).toMatchObject({
        messages: [],
        nextSequence: 0,
        hasMore: false,
        messagePage: { afterSequence: 0, atStart: true, hasEarlier: false, latest },
      });
    for (let n = 0; n < 25; n++) env.add(`local ${n}`, true);
    expect(env.get({ latest: true })).toMatchObject({
      messages: [],
      nextSequence: 0,
      totalMessages: 0,
      hasMore: false,
      messagePage: { afterSequence: 0, atStart: true, hasEarlier: false, latest: true },
    });
  });
  it('source: a long local tail does not hide the sole public root message', () => {
    const env = fixture(),
      visible = env.add('public root progress');
    for (let n = 0; n < 25; n++) env.add(`local ${n}`, true);
    expect(env.get({ afterSequence: 6 }).messages).toEqual([]);
    const latest = env.get({ latest: true });
    expect(latest.messages.map((message) => message.id)).toEqual([visible.id]);
    expect(latest).toMatchObject({
      totalMessages: 1,
      nextSequence: visible.sequence,
      hasMore: false,
      messagePage: { afterSequence: 0, atStart: true, hasEarlier: false, latest: true },
    });
  });
  it('source: selects the last twenty public rows after filtering interleaved local sequence gaps', () => {
    const env = fixture(),
      roots: UserMessageRecord[] = [];
    for (let n = 0; n < 35; n++) {
      env.add(`local ${n}`, true);
      roots.push(env.add(`public ${n}`));
    }
    for (let n = 0; n < 21; n++) env.add(`tail ${n}`, true);
    const before = persisted(env.store),
      latest = env.get({ latest: true });
    expect(latest.messages.map((message) => message.id)).toEqual(
      roots.slice(-20).map((message) => message.id),
    );
    expect(latest).toMatchObject({
      totalMessages: 35,
      hasMore: false,
      nextSequence: roots.at(-1)!.sequence,
      messagePage: {
        afterSequence: roots[15]!.sequence - 1,
        atStart: false,
        hasEarlier: true,
        latest: true,
      },
    });
    expect(env.get({ afterSequence: latest.messagePage.afterSequence }).messages).toEqual(
      latest.messages,
    );
    expect(persisted(env.store)).toBe(before);
  });
  it('source: keeps forward pages and exact-search source identities compatible across gaps', () => {
    const env = fixture(),
      roots: UserMessageRecord[] = [];
    for (let n = 0; n < 24; n++) {
      roots.push(env.add(`public ${n}`));
      env.add(`local ${n}`, true);
    }
    const first = env.get(),
      next = env.get({ afterSequence: first.nextSequence });
    expect(first.messages.map((message) => message.id)).toEqual(
      roots.slice(0, 20).map((message) => message.id),
    );
    expect(first).toMatchObject({
      hasMore: true,
      messagePage: { atStart: true, hasEarlier: false, latest: false },
    });
    expect(next.messages.map((message) => message.id)).toEqual(
      roots.slice(20).map((message) => message.id),
    );
    expect(next).toMatchObject({
      hasMore: false,
      messagePage: { atStart: false, hasEarlier: true, latest: false },
    });
    const target = roots[7]!,
      jump = env.get({ afterSequence: target.sequence - 1 });
    expect(jump.messages[0]).toMatchObject({
      id: target.id,
      sequence: target.sequence,
      artifactHash: target.artifactHash,
    });
    expect(jump.messagePage.afterSequence).toBe(target.sequence - 1);
  });
  it('source: a positive cursor before the first public row is still the true public start', () => {
    const env = fixture();
    for (let n = 0; n < 8; n++) env.add(`local ${n}`, true);
    const first = env.add('first public after local work');
    expect(env.get({ afterSequence: first.sequence - 1 })).toMatchObject({
      messagePage: { afterSequence: 8, atStart: true, hasEarlier: false, latest: false },
    });
  });
  it('source: retains root tool, recall, cluster and invalid activity, independent of body-search kinds', () => {
    const env = fixture();
    const kinds: UserMessageRecord['kind'][] = [
      'supplement',
      'progress',
      'needs_input',
      'candidate',
      'review',
      'tool',
      'recall',
      'cluster',
      'invalid',
    ];
    for (const kind of kinds) {
      env.add(`public ${kind}`, false, kind);
      env.add(`local ${kind}`, true, kind);
    }
    expect(env.get({ latest: true }).messages.map((message) => message.kind)).toEqual(kinds);
  });
  it('source: honors limit, stable ascending order and empty late forward cursors without mutations', () => {
    const env = fixture();
    for (let n = 0; n < 12; n++) env.add(`public ${n}`);
    const before = persisted(env.store),
      page = env.get({ latest: true, limit: 3 });
    expect(page.messages.map((message) => message.sequence)).toEqual([10, 11, 12]);
    expect(page).toMatchObject({
      hasMore: false,
      messagePage: { afterSequence: 9, atStart: false, hasEarlier: true, latest: true },
    });
    expect(env.get({ afterSequence: 500 })).toMatchObject({
      messages: [],
      nextSequence: 500,
      messagePage: { afterSequence: 500, atStart: false, hasEarlier: true, latest: false },
    });
    expect(persisted(env.store)).toBe(before);
  });
  it('actor: real SDK root progress plus 21 local progress messages and a checked-wait candidate preserve the public latest page', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'horae-public-pagination-')),
      client = await KernelClient.open(dir);
    environments.push({ dir, client });
    await client.request('connection.save', { expectedRevision: null, record: connection() });
    const input = {
        ...configuration(),
        mode: 'research',
        goal: 'Keep the public root while the local process advances.',
        budgetMicroUsd: 10000,
      },
      taskId = randomUUID();
    await client.request('control.userCreate', { ...identity(input), taskId, input });
    const get = (extra = {}) =>
      client.request<UserTaskView>('control.userTask', { taskId, ...extra });
    let current = await get();
    await mutate(client, 'Start', {
      taskId,
      expectedRevision: current.view.task.revision,
      maxSteps: 64,
    });
    current = await get();
    const runId = current.run!.id;
    const root = await client.request<UserNextTurnResult>('user.nextTurn', {
      id: randomUUID(),
      taskId,
      ownerEpoch: current.view.task.ownerEpoch,
      runId,
    });
    expect(root.turn?.reasoning).toBeUndefined();
    expect(root.execution).not.toBeNull();
    let calls = 0;
    const fetch = vi.fn<typeof globalThis.fetch>(async () => {
      calls++;
      if (calls === 1)
        return response(proposal('progress', 'Visible root progress stays current.'));
      if (calls <= 22)
        return response(
          proposal('progress', `Local progress ${calls - 1} with a new bounded subgoal.`),
        );
      if (calls === 23)
        return response(
          proposal('candidate', 'Local conditional candidate awaits a real user check.'),
        );
      throw new Error('UNEXPECTED_EXTRA_MODEL_CALL');
    });
    const options = { credential: () => 'OFFLINE-FAKE', fetch, requestTimeoutMs: 2000 };
    await executePreparedModelTurn(client, dir, root.execution!, options);
    current = await get();
    const rootMessage = current.messages[0]!,
      rootFrontier = current.state.frontier;
    const workUnitId = randomUUID();
    await mutate<UserReasoningView>(client, 'ReasoningStart', {
      taskId,
      workUnitId,
      expectedRevision: current.view.task.revision,
      expectedRunId: runId,
      expectedOwnerEpoch: current.view.task.ownerEpoch,
      question: 'Work through a long local intermediate derivation without changing the root.',
      target: { kind: 'ROOT' },
      maxCalls: 24,
    });
    await runUserTask(client, dir, taskId, runId, options);
    const unit = await client.request<UserReasoningView>('control.userReasoningGet', {
      taskId,
      workUnitId,
    });
    expect(unit.unit).toMatchObject({ state: 'WAITING', waitReason: 'CHECK', callsAllocated: 22 });
    const latest = await get({ latest: true });
    expect(latest.state.nextMessageSequence).toBe(24);
    expect(latest.messages.map((message) => message.id)).toEqual([rootMessage.id]);
    expect(latest).toMatchObject({
      totalMessages: 1,
      hasMore: false,
      nextSequence: 1,
      messagePage: { afterSequence: 0, atStart: true, hasEarlier: false, latest: true },
      run: { id: runId, state: 'ACTIVE', stepsAllocated: 23 },
      view: { budget: { spent: 230, reserved: 0, unknown: 0 } },
    });
    expect(latest.state.frontier).toEqual(rootFrontier);
    expect(latest.state.candidate).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(23);
    expect((await get({ afterSequence: 3 })).messages).toEqual([]); // Old UI arithmetic reproduces the bad window.
    const exact = await get({ afterSequence: rootMessage.sequence - 1 });
    expect(exact.messages[0]).toMatchObject({
      id: rootMessage.id,
      sequence: rootMessage.sequence,
      artifactHash: rootMessage.artifactHash,
    });
    const before = canonicalJson(await client.view(taskId));
    const events = await client.events(taskId);
    for (let n = 0; n < 3; n++) {
      await get({ latest: true });
      await get({ afterSequence: 0 });
    }
    expect(canonicalJson(await client.view(taskId))).toBe(before);
    expect(await client.events(taskId)).toEqual(events);
    expect(fetch).toHaveBeenCalledTimes(23);
  });
});
