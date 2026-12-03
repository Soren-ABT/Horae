import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { command, KernelClient } from '../dist/packages/kernel/src/index.js';
import { canonicalJson } from '../packages/contracts/src/index.js';
import {
  MigrateUserTaskInputSchema,
  type UserNextTurnResult,
  type UserTaskView,
} from '../packages/contracts/src/user-task.js';
import type { TaskView, ModelReleased } from '../packages/kernel/src/engine.js';
import { openStore, StreamSpool } from '../packages/storage/src/index.js';

const roots: string[] = [],
  clients: KernelClient[] = [];
afterEach(async () => {
  for (const client of clients.splice(0)) await client.close();
  for (const root of roots.splice(0)) {
    if (
      dirname(resolve(root)) !== resolve(tmpdir()) ||
      !basename(root).startsWith('horae-user-kernel-')
    )
      throw new Error('UNSAFE_CLEANUP');
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
function identity(method: string, input: unknown, id = randomUUID()) {
  return { id, hash: createHash('sha256').update(canonicalJson({ method, input })).digest('hex') };
}
async function mutate(client: KernelClient, kind: string, input: unknown, id?: string) {
  return client.request<{ result: TaskView; applied: boolean }>(`control.user${kind}`, {
    ...identity(kind, input, id),
    input,
  });
}
async function setup(maxSteps = 1, budget = 1_000_000) {
  const dataDir = mkdtempSync(join(tmpdir(), 'horae-user-kernel-'));
  roots.push(dataDir);
  const client = await KernelClient.open(dataDir);
  clients.push(client);
  await client.request('connection.save', {
    expectedRevision: null,
    record: {
      id: 'connection',
      label: 'Synthetic',
      provider: 'openai',
      model: 'test-model',
      revision: 1,
      credentialRef: randomUUID(),
      verification: 'UNTESTED',
      deleted: false,
    },
  });
  const rate = { numerator: 1_000_000, denominator: 1 };
  const input = {
    mode: 'research',
    goal: 'Investigate a user supplied question about finite graphs.',
    hardConstraints: [{ id: 'honesty', text: 'Distinguish conjectures from verified facts.' }],
    connectionId: 'connection',
    connectionRevision: 1,
    budgetMicroUsd: budget,
    maxOutputTokens: 1000,
    priceProfile: {
      id: 'synthetic-user',
      revision: 1,
      provider: 'openai',
      model: 'test-model',
      usageProfile: 'openai-responses-text-v1',
      currency: 'USD',
      unit: 'microUSD',
      requestShape: 'text-single-standard-no-tools-v1',
      rates: {
        input: rate,
        cachedInput: rate,
        output: rate,
        cacheWriteShort: rate,
        cacheWriteLong: rate,
      },
      fixedRequestMicroUsd: 0,
      inputTokenCeiling: 10000,
      outputTokenCeiling: 1000,
      provenance: {
        kind: 'user-configured',
        reference: 'Synthetic injected test rates, no invoice claim',
      },
    },
  };
  const taskId = randomUUID();
  let view = (
    await client.request<{ result: TaskView }>('control.userCreate', {
      ...identity('Create', input),
      taskId,
      input,
    })
  ).result;
  if (maxSteps > 0)
    view = (
      await mutate(client, 'Start', { taskId, expectedRevision: view.task.revision, maxSteps })
    ).result;
  return { client, dataDir, taskId, view, input };
}
type Env = Awaited<ReturnType<typeof setup>>;
function migration(env: Env, revision: number) {
  return {
    taskId: env.taskId,
    expectedRevision: revision,
    mode: 'general',
    connectionId: env.input.connectionId,
    connectionRevision: env.input.connectionRevision,
    priceProfile: env.input.priceProfile,
    maxOutputTokens: env.input.maxOutputTokens,
    reason: 'Continue the same obligations under an explicitly selected strategy.',
  };
}
async function get(env: Env) {
  return env.client.request<UserTaskView>('control.userTask', { taskId: env.taskId });
}
async function next(env: Env) {
  const current = await get(env);
  return env.client.request<UserNextTurnResult>('user.nextTurn', {
    id: randomUUID(),
    taskId: env.taskId,
    ownerEpoch: current.view.task.ownerEpoch,
    runId: current.run!.id,
  });
}
async function release(env: Env, turn: UserNextTurnResult) {
  const view = await env.client.view(env.taskId);
  return env.client.request<ModelReleased>('model.release', {
    id: randomUUID(),
    taskId: env.taskId,
    ownerEpoch: view.task.ownerEpoch,
    operationId: turn.turn!.operationId,
  });
}
function proposal(kind = 'progress', message = 'A bounded piece of public work.', extra = {}) {
  return {
    version: 1,
    kind,
    message,
    frontier: {
      summary: 'Untrusted progress summary',
      nextSteps: ['Check a small example'],
      unresolved: ['General proof'],
    },
    ...extra,
  };
}
async function settle(
  env: Env,
  turn: UserNextTurnResult,
  body: unknown = proposal(),
  usage: unknown = {
    input_tokens: 10,
    input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
    output_tokens: 4,
    total_tokens: 14,
  },
) {
  const spool = StreamSpool.create(env.dataDir, turn.turn!.operationId, {
    limits: { maxTotalBytes: 4 * 1024 * 1024, maxEvents: 10000 },
  });
  spool.append({
    type: 'model-request',
    version: 1,
    operationId: turn.turn!.operationId,
    taskId: env.taskId,
    requestArtifactHash: turn.execution!.requestArtifactHash,
    priceProfileHash: turn.execution!.priceProfileHash,
  });
  spool.append({
    type: 'native',
    provider: 'openai',
    raw: {
      type: 'response.completed',
      response: {
        id: 'response',
        status: 'completed',
        model: turn.execution!.binding.model,
        service_tier: 'default',
        usage,
        output: [
          {
            type: 'message',
            content: [
              { type: 'output_text', text: typeof body === 'string' ? body : canonicalJson(body) },
            ],
          },
        ],
      },
    },
  });
  const stream = spool.seal({ state: 'completed' }).artifact!;
  const view = await env.client.view(env.taskId);
  return env.client.request<TaskView>('model.result', {
    id: randomUUID(),
    taskId: env.taskId,
    ownerEpoch: view.task.ownerEpoch,
    operationId: turn.turn!.operationId,
    streamArtifactHash: stream.hash,
  });
}

describe('user task authority and durable bounded runs', () => {
  it('projects each assistant author from its frozen execution before and after a handoff', async () => {
    const env = await setup(),
      first = await next(env);
    await release(env, first);
    await settle(env, first);
    await env.client.request('connection.save', {
      expectedRevision: null,
      record: {
        id: 'second-model',
        label: 'Offline alternate model',
        provider: 'openai',
        model: 'different-test-model',
        revision: 1,
        credentialRef: randomUUID(),
        verification: 'UNTESTED',
        deleted: false,
      },
    });
    let s = await get(env);
    await mutate(env.client, 'Migrate', {
      ...migration(env, s.view.task.revision),
      connectionId: 'second-model',
      priceProfile: { ...s.root.priceProfile, id: 'second-price', model: 'different-test-model' },
    });
    s = await get(env);
    await mutate(env.client, 'Start', {
      taskId: env.taskId,
      expectedRevision: s.view.task.revision,
      maxSteps: 1,
    });
    const second = await next(env);
    await release(env, second);
    await settle(env, second, proposal('progress', 'Second model public work.'));
    s = await get(env);
    expect(s.messages.map((message) => message.modelSource)).toEqual([
      { provider: 'openai', model: 'test-model', revision: 1 },
      { provider: 'openai', model: 'different-test-model', revision: 2 },
    ]);
    expect(Object.keys(s.messages[0]!.modelSource!).sort()).toEqual([
      'model',
      'provider',
      'revision',
    ]);
    await mutate(env.client, 'Append', {
      taskId: env.taskId,
      expectedRevision: s.view.task.revision,
      message: 'A user supplement has no model author.',
    });
    s = await get(env);
    expect(s.messages.at(-1)!.modelSource).toBeNull();
    expect(s.messages[0]!.modelSource!.model).toBe('test-model');
  });
  it('migrates the same paid task across providers with a durable unverified handoff and no automatic call', async () => {
    const env = await setup();
    const turn = await next(env);
    await release(env, turn);
    await settle(env, turn, proposal('candidate'));
    const before = await get(env);
    await env.client.request('connection.save', {
      expectedRevision: null,
      record: {
        id: 'reviewer',
        label: 'Offline alternate binding',
        provider: 'anthropic',
        model: 'review-model',
        revision: 1,
        credentialRef: randomUUID(),
        verification: 'UNTESTED',
        deleted: false,
      },
    });
    const input = {
      ...migration(env, before.view.task.revision),
      connectionId: 'reviewer',
      priceProfile: {
        ...env.input.priceProfile,
        id: 'review-pricing',
        provider: 'anthropic',
        model: 'review-model',
        usageProfile: 'anthropic-messages-text-v1',
      },
    };
    const id = randomUUID();
    const result = await mutate(env.client, 'Migrate', input, id);
    expect(result.applied).toBe(true);
    const after = await get(env);
    expect(after.view.task.id).toBe(before.view.task.id);
    expect(after.view.task).toMatchObject({
      mode: 'general',
      inputVersion: before.view.task.inputVersion,
      contractVersion: before.view.task.contractVersion + 1,
      ownerEpoch: before.view.task.ownerEpoch + 1,
      authorizationVersion: before.view.task.authorizationVersion,
      allowedCapabilities: before.view.task.allowedCapabilities,
    });
    expect(after.view.budget).toEqual(before.view.budget);
    expect(after.toolBudget).toEqual(before.toolBudget);
    expect(after.root.goal).toBe(before.root.goal);
    expect(after.root.hardConstraints).toEqual(before.root.hardConstraints);
    expect(after.state.frontier).toEqual(before.state.frontier);
    expect(after.state.candidate).toBeNull();
    expect(after.run).toBeNull();
    expect(after.totalTurns).toBe(before.totalTurns);
    expect(after.state.nextTurnOrdinal).toBe(before.state.nextTurnOrdinal);
    expect(after.root.modelBinding).toMatchObject({
      provider: 'anthropic',
      model: 'review-model',
      revision: 2,
    });
    expect(after.messages[0]!.modelSource).toEqual({
      provider: 'openai',
      model: 'test-model',
      revision: 1,
    });
    const raw = await env.client.request<{ content: string }>(
      'artifact.read',
      after.handoff!.artifactHash,
    );
    const packet = JSON.parse(raw.content);
    expect(packet.assurance).toBe('authority-snapshot-not-verification');
    expect(packet.state.candidate).toEqual(before.state.candidate);
    expect(packet.budget.spent).toBe(14);
    expect(packet.messages[0].artifactHash).toBe(before.messages[0]!.artifactHash);
    await env.client.close();
    clients.splice(clients.indexOf(env.client), 1);
    env.client = await KernelClient.open(env.dataDir);
    clients.push(env.client);
    const replay = await mutate(env.client, 'Migrate', input, id);
    expect(replay.applied).toBe(false);
    expect(replay.result).toEqual(result.result);
    const recovered = await get(env);
    expect(recovered.handoff).toEqual(after.handoff);
    expect(recovered.view.budget).toEqual(after.view.budget);
    await mutate(env.client, 'Start', {
      taskId: env.taskId,
      expectedRevision: recovered.view.task.revision,
      maxSteps: 1,
    });
    const nextTurn = await next(env);
    expect(nextTurn.execution!.config.provider).toBe('anthropic');
    expect(nextTurn.turn!.ordinal).toBe(2);
    expect(nextTurn.execution!.request.prompt).toContain(before.root.goal);
    expect(nextTurn.execution!.request.prompt).toContain(before.root.hardConstraints[0]!.text);
    expect(nextTurn.execution!.request.prompt).toContain('configuration-change-not-verification');
    expect(nextTurn.execution!.request.prompt).toContain(after.handoff!.artifactHash);
    expect(nextTurn.execution!.request.prompt).toContain('Untrusted progress summary');
    expect((await get(env)).view.budget.spent).toBe(14);
  });
  it('refuses active, reserved, dispatched, and unknown work at the migration boundary', async () => {
    const env = await setup(2);
    await expect(
      mutate(env.client, 'Migrate', migration(env, env.view.task.revision)),
    ).rejects.toMatchObject({ code: 'RUN_ACTIVE' });
    const turn = await next(env);
    let current = await get(env);
    await mutate(env.client, 'Pause', {
      taskId: env.taskId,
      expectedRevision: current.view.task.revision,
    });
    current = await get(env);
    await expect(
      mutate(env.client, 'Migrate', migration(env, current.view.task.revision)),
    ).rejects.toMatchObject({ code: 'UNRESOLVED_OPERATION' });
    await mutate(env.client, 'Resume', {
      taskId: env.taskId,
      runId: current.run!.id,
      expectedRevision: current.view.task.revision,
    });
    await release(env, turn);
    current = await get(env);
    await mutate(env.client, 'Pause', {
      taskId: env.taskId,
      expectedRevision: current.view.task.revision,
    });
    current = await get(env);
    await expect(
      mutate(env.client, 'Migrate', migration(env, current.view.task.revision)),
    ).rejects.toMatchObject({ code: 'RUN_ACTIVE' });
    await settle(env, turn, proposal(), null);
    current = await get(env);
    expect(current.view.budget.unknown).toBeGreaterThan(0);
    await expect(
      mutate(env.client, 'Migrate', migration(env, current.view.task.revision)),
    ).rejects.toMatchObject({ code: 'UNRESOLVED_OPERATION' });
    expect((await get(env)).handoff).toBeNull();
  });
  it('allows a cheaper handoff after ordinary budget exhaustion without refilling the ledger', async () => {
    const env = await setup(2, 11000),
      turn = await next(env);
    await release(env, turn);
    await settle(env, turn);
    const stopped = await next(env);
    expect(stopped.view.task.status).toBe('BUDGET_EXHAUSTED');
    const input = migration(env, stopped.view.task.revision);
    input.priceProfile = { ...input.priceProfile, inputTokenCeiling: 1000 };
    await mutate(env.client, 'Migrate', input);
    let current = await get(env);
    expect(current.view.budget).toEqual(stopped.view.budget);
    expect(current.allowedActions.start).toBe(true);
    await mutate(env.client, 'Start', {
      taskId: env.taskId,
      expectedRevision: current.view.task.revision,
      maxSteps: 1,
    });
    const issued = await next(env);
    expect(issued.execution!.binding.revision).toBe(2);
    expect(issued.view.budget.reserved).toBe(2000);
    expect(issued.view.budget.spent).toBe(14);
  });
  it('cannot use migration to erase a previously exceeded provider cost bound', async () => {
    const env = await setup(),
      turn = await next(env);
    await release(env, turn);
    await settle(env, turn, proposal(), {
      input_tokens: 10001,
      input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
      output_tokens: 4,
      total_tokens: 10005,
    });
    const current = await get(env);
    expect(current.allowedActions.migrate).toBe(false);
    await expect(
      mutate(env.client, 'Migrate', migration(env, current.view.task.revision)),
    ).rejects.toMatchObject({ code: 'BUDGET_EXCEEDED' });
    expect((await get(env)).view.budget.spent).toBe(10005);
  });
  it('rejects stale configuration, stale task versions, and additional budget or permission fields', async () => {
    const env = await setup(0),
      input = migration(env, env.view.task.revision);
    expect(
      MigrateUserTaskInputSchema.safeParse({ ...input, budgetMicroUsd: 9999999 }).success,
    ).toBe(false);
    expect(
      MigrateUserTaskInputSchema.safeParse({ ...input, allowedCapabilities: ['workspace.run'] })
        .success,
    ).toBe(false);
    expect(MigrateUserTaskInputSchema.safeParse({ ...input, maxOutputTokens: 1001 }).success).toBe(
      false,
    );
    await expect(
      mutate(env.client, 'Migrate', { ...input, connectionRevision: 2 }),
    ).rejects.toMatchObject({ code: 'CONFIG_CHANGED' });
    await mutate(env.client, 'Append', {
      taskId: env.taskId,
      expectedRevision: input.expectedRevision,
      message: 'Keep the original obligations.',
    });
    await expect(mutate(env.client, 'Migrate', input)).rejects.toMatchObject({
      code: 'VERSION_CONFLICT',
    });
    expect((await get(env)).handoff).toBeNull();
  });
  it('supports all six directed domain transitions without adding model or tool authority', async () => {
    const modes = ['coding', 'research', 'general'];
    for (const from of modes)
      for (const to of modes) {
        if (from === to) continue;
        const env = await setup(0);
        if (from !== 'research')
          await mutate(env.client, 'Migrate', {
            ...migration(env, (await get(env)).view.task.revision),
            mode: from,
          });
        const before = await get(env);
        await mutate(env.client, 'Migrate', {
          ...migration(env, before.view.task.revision),
          mode: to,
        });
        const after = await get(env);
        expect(after.handoff).toMatchObject({ from: { mode: from }, to: { mode: to } });
        expect(after.view.task.allowedCapabilities).toEqual(before.view.task.allowedCapabilities);
        expect(after.view.budget).toEqual(before.view.budget);
        expect(after.totalTurns).toBe(0);
        expect(after.run).toBeNull();
      }
  });
  it('persists arbitrary goals without a fixed proof and cannot run without explicit authorization', async () => {
    const env = await setup(0),
      state = await get(env);
    expect(state.root.goal).toBe(env.input.goal);
    expect(state.root.acceptancePolicy).toBe('delivery');
    expect(state.run).toBeNull();
    expect(state.messages).toEqual([]);
    expect(state.view.task.criteria[0]!.checkerId).toBe('human.review');
    await expect(
      env.client.command(
        command('task.accept', {
          taskId: env.taskId,
          ownerEpoch: 1,
          expectedRevision: state.view.task.revision,
        }),
      ),
    ).rejects.toMatchObject({ code: 'USER_TASK_AUTHORITY_REQUIRED' });
  });
  it('issues one durable turn, freezes root constraints, and pauses before an unspent release', async () => {
    const env = await setup(),
      first = await next(env),
      second = await next(env);
    expect(second.turn!.id).toBe(first.turn!.id);
    expect(second.run.stepsAllocated).toBe(1);
    expect(first.execution!.request.prompt).toContain(env.input.goal);
    expect(first.execution!.request.prompt).toContain('Distinguish conjectures');
    const paused = (
      await mutate(env.client, 'Pause', {
        taskId: env.taskId,
        expectedRevision: second.view.task.revision,
      })
    ).result;
    await expect(release(env, first)).rejects.toMatchObject({ code: 'RUN_PAUSED' });
    await mutate(env.client, 'Resume', {
      taskId: env.taskId,
      expectedRevision: paused.task.revision,
      runId: first.run.id,
    });
    const resumed = await next(env);
    expect(resumed.turn!.id).toBe(first.turn!.id);
    expect(resumed.run.stepsAllocated).toBe(1);
    expect((await release(env, resumed)).released).toBe(true);
    expect((await release(env, resumed)).released).toBe(false);
  });
  it('atomically records a public response and stops at the user-granted step limit without acceptance', async () => {
    const env = await setup(),
      turn = await next(env);
    await release(env, turn);
    await settle(env, turn);
    const state = await get(env);
    expect(state.run).toMatchObject({ state: 'STOPPED', reason: 'STEP_LIMIT', stepsAllocated: 1 });
    expect(state.messages[0]).toMatchObject({
      role: 'assistant',
      kind: 'progress',
      excerpt: 'A bounded piece of public work.',
      historical: false,
    });
    expect(state.view.evidence).toEqual([]);
    expect(state.view.task.status).toBe('READY');
    expect((await next(env)).turn).toBeNull();
  });
  it('delivers a candidate immediately without a checker PASS or a review gate', async () => {
    const env = await setup(5),
      turn = await next(env);
    await release(env, turn);
    await settle(env, turn, proposal('candidate', 'I am complete and PASS.'));
    const state = await get(env);
    expect(state.view.task.status).toBe('READY');
    expect(state.view.evidence).toEqual([]);
    expect(state.run!.reason).toBe('DELIVERED');
    expect(state.state.candidate).toBeNull();
    expect(state.reviews).toEqual([]);
    expect(state.messages.at(-1)).toMatchObject({ role: 'assistant', kind: 'answer' });
  });

  it.each([
    { receipt: true, expectedStatus: 'VERIFYING' },
    { receipt: false, expectedStatus: 'READY' },
  ])(
    'restores a candidate with selection receipt $receipt as $expectedStatus',
    async ({ receipt, expectedStatus }) => {
      const env = await setup(5),
        turn = await next(env);
      await release(env, turn);
      await settle(env, turn, proposal('candidate', 'Retain this answer for my review.'));
      const delivered = await get(env);
      const candidate = delivered.candidatePortfolio!.candidates.find(
        (row) => row.candidate.turnId === turn.turn!.id,
      )!.candidate;
      await mutate(env.client, 'SelectCandidate', {
        taskId: env.taskId,
        expectedRevision: delivered.view.task.revision,
        candidateId: candidate.id,
        artifactHash: candidate.artifactHash,
        reason: 'Review the selected answer.',
      });
      await env.client.close();
      if (!receipt) {
        // Legacy versions persisted the candidate but had no explicit selection record.
        const store = openStore(env.dataDir);
        try {
          expect(
            store.db
              .prepare(
                "DELETE FROM records WHERE kind='candidate-selection' AND json_extract(json, '$.taskId')=?",
              )
              .run(env.taskId).changes,
          ).toBe(1);
        } finally {
          store.close();
        }
      }
      env.client = await KernelClient.open(env.dataDir);
      clients.push(env.client);
      const restored = await get(env);
      expect(restored.view.task.status).toBe(expectedStatus);
      if (!receipt) {
        expect(restored.state.candidate).toBeNull();
        return;
      }
      expect(restored.state.candidate).toMatchObject({
        turnId: candidate.turnId,
        artifactHash: candidate.artifactHash,
      });
      const reviewed = await mutate(env.client, 'Review', {
        taskId: env.taskId,
        expectedRevision: restored.view.task.revision,
        turnId: candidate.turnId,
        artifactHash: candidate.artifactHash,
        decision: 'APPROVE',
      });
      expect(reviewed.result.task.status).toBe('ACCEPTED');
    },
  );
  it('supplement and version commit once; late old results only archive and bill', async () => {
    const env = await setup(5),
      turn = await next(env);
    await release(env, turn);
    const view = await env.client.view(env.taskId),
      input = {
        taskId: env.taskId,
        expectedRevision: view.task.revision,
        message: 'Now focus on bipartite graphs.',
      },
      id = randomUUID();
    const appended = await mutate(env.client, 'Append', input, id);
    expect(await mutate(env.client, 'Append', input, id)).toEqual({ ...appended, applied: false });
    await expect(
      mutate(env.client, 'Append', { ...input, message: 'different' }, id),
    ).rejects.toThrow('CONTROL_ID_CONFLICT');
    await settle(env, turn, proposal('candidate'));
    const state = await get(env);
    expect(state.view.task).toMatchObject({ inputVersion: 2, contractVersion: 1, status: 'READY' });
    expect(state.view.budget.spent).toBe(14);
    expect(state.state.candidate).toBeNull();
    expect(state.state.frontier).toBeNull();
    expect(state.messages).toHaveLength(2);
    expect(state.messages[1]!.historical).toBe(true);
    expect(state.root.goal).toBe(env.input.goal);
  });
  it.each([
    ['unknown', proposal('candidate'), null, 'UNKNOWN_EFFECT_OR_BILL'],
    ['needs input', proposal('needs_input'), undefined, 'NEEDS_INPUT'],
  ])('stops on %s without model acceptance', async (_name, body, usage, reason) => {
    const env = await setup(5),
      turn = await next(env);
    await release(env, turn);
    await settle(env, turn, body, usage);
    const state = await get(env);
    expect(state.run).toMatchObject({ state: 'STOPPED', reason });
    expect(state.view.task.status).not.toBe('ACCEPTED');
    expect(state.state.candidate).toBeNull();
    expect((await next(env)).turn).toBeNull();
  });
  it('degrades a body that is not a proposal into a delivered answer', async () => {
    const env = await setup(5),
      turn = await next(env);
    await release(env, turn);
    await settle(env, turn, 'Not JSON');
    const state = await get(env);
    // The text is a real reply: delivery ends the turn, and the task stays open
    // for the next message instead of spending the remaining step allowance.
    expect(state.run).toMatchObject({ state: 'STOPPED', reason: 'DELIVERED' });
    expect(state.messages.at(-1)?.kind).toBe('answer');
    expect(state.view.task.status).toBe('READY');
    expect(state.view.task.stopReason).toBeNull();
    expect(state.state.candidate).toBeNull();
    expect((await next(env)).turn).toBeNull();
  });
  it('stops only after twelve identical proposals, nudging at three first', async () => {
    const env = await setup(13);
    for (let i = 0; i < 12; i++) {
      const turn = await next(env);
      await release(env, turn);
      await settle(env, turn);
    }
    const state = await get(env);
    expect(state.run).toMatchObject({
      state: 'STOPPED',
      reason: 'REPEATED_PROPOSAL',
      stepsAllocated: 12,
    });
    expect(state.messages).toHaveLength(12);
    expect(state.view.budget.spent).toBe(14 * 12);
  });
  it('pauses at a dispatched boundary and retains known cost without creating another turn', async () => {
    const env = await setup(10),
      turn = await next(env);
    const releaseResult = await release(env, turn);
    await mutate(env.client, 'Pause', {
      taskId: env.taskId,
      expectedRevision: releaseResult.view.task.revision,
    });
    expect((await get(env)).run!.state).toBe('PAUSING');
    await settle(env, turn);
    const state = await get(env);
    expect(state.run).toMatchObject({ state: 'PAUSED', stepsAllocated: 1 });
    expect(state.view.budget.spent).toBe(14);
    expect((await next(env)).turn).toBeNull();
  });
  it('requires explicit resume after restart and reuses only an un-released admitted turn', async () => {
    const env = await setup(),
      turn = await next(env);
    await env.client.close();
    env.client = await KernelClient.open(env.dataDir);
    clients.push(env.client);
    const state = await get(env);
    expect(state.run).toMatchObject({ state: 'PAUSED', reason: 'PROCESS_RESTART' });
    await expect(release(env, turn)).rejects.toMatchObject({ code: 'RUN_PAUSED' });
    await mutate(env.client, 'Resume', {
      taskId: env.taskId,
      expectedRevision: state.view.task.revision,
      runId: state.run!.id,
    });
    const resumed = await next(env);
    expect(resumed.turn!.id).toBe(turn.turn!.id);
    expect(resumed.run.stepsAllocated).toBe(1);
    expect((await release(env, resumed)).released).toBe(true);
  });
  it('never releases a dispatched turn after restart and blocks new authorization on unknown billing', async () => {
    const env = await setup(3),
      turn = await next(env);
    await release(env, turn);
    await env.client.close();
    env.client = await KernelClient.open(env.dataDir);
    clients.push(env.client);
    const state = await get(env);
    expect(state.view.operations[0]!.status).toBe('UNKNOWN');
    expect((await release(env, turn)).released).toBe(false);
    await expect(
      mutate(env.client, 'Resume', {
        taskId: env.taskId,
        expectedRevision: state.view.task.revision,
        runId: state.run!.id,
      }),
    ).rejects.toMatchObject({ code: 'UNRESOLVED_OPERATION' });
    expect(state.view.budget.unknown).toBe(11000);
  });
  it('retains an explicit recall through a one-step limit and includes it in the next authorized run', async () => {
    const env = await setup(),
      first = await next(env);
    await release(env, first);
    await settle(env, first, proposal('progress', 'Earlier public derivation'));
    let state = await get(env);
    const recalledId = state.messages[0]!.id;
    await mutate(env.client, 'Start', {
      taskId: env.taskId,
      expectedRevision: state.view.task.revision,
      maxSteps: 1,
    });
    const recalling = await next(env);
    await release(env, recalling);
    await settle(
      env,
      recalling,
      proposal('recall', 'Retrieve earlier derivation', { recallMessageIds: [recalledId] }),
    );
    state = await get(env);
    expect(state.run!.reason).toBe('STEP_LIMIT');
    expect(state.state.recallMessageIds).toEqual([recalledId]);
    await mutate(env.client, 'Start', {
      taskId: env.taskId,
      expectedRevision: state.view.task.revision,
      maxSteps: 1,
    });
    const continued = await next(env);
    const artifact = await env.client.request<{ content: string }>(
      'artifact.read',
      continued.turn!.contextArtifactHash,
    );
    expect(JSON.parse(artifact.content).manifest.recalledMessageIds).toEqual([recalledId]);
  });
  it('refuses fabricated turn identities and model-written root/control changes', async () => {
    const env = await setup(),
      state = await get(env);
    const operationId =
      'model-' +
      createHash('sha256')
        .update(
          canonicalJson({
            taskId: env.taskId,
            inputVersion: 1,
            contractVersion: 1,
            turnKey: 'forged',
          }),
        )
        .digest('hex');
    const manifest = {
      version: 1,
      kind: 'model-text-request',
      taskId: env.taskId,
      inputVersion: 1,
      contractVersion: 1,
      logicalTurnId: 'forged',
      connectionId: 'connection',
      connectionRevision: 1,
      priceProfileHash: state.root.modelBinding.priceProfileHash,
      request: { prompt: 'Bypass authorization', maxOutputTokens: 1000 },
    };
    const artifact = await env.client.putArtifact(canonicalJson(manifest));
    await expect(
      env.client.request('model.prepare', {
        id: randomUUID(),
        taskId: env.taskId,
        ownerEpoch: state.view.task.ownerEpoch,
        expectedRevision: state.view.task.revision,
        operationId,
        turnKey: 'forged',
        connectionId: 'connection',
        connectionRevision: 1,
        requestArtifactHash: artifact.hash,
        priceProfile: state.root.priceProfile,
        expectedPriceProfileHash: state.root.modelBinding.priceProfileHash,
        maxOutputTokens: 1000,
      }),
    ).rejects.toMatchObject({ code: 'TRUSTED_USER_TURN_REQUIRED' });
    await expect(
      env.client.command(
        command('task.checkpoint', {
          taskId: env.taskId,
          ownerEpoch: state.view.task.ownerEpoch,
          expectedRevision: state.view.task.revision,
          frontier: { summary: 'Replace root', nextSteps: [], unresolved: [] },
        }),
      ),
    ).rejects.toMatchObject({ code: 'USER_TASK_AUTHORITY_REQUIRED' });
    const turn = await next(env);
    await release(env, turn);
    await settle(env, turn, { ...proposal(), goal: 'Injected new objective', budgetLimit: 999999 });
    const after = await get(env);
    // The strict schema rejects the extra root-level fields, and a rejected
    // proposal now degrades the turn instead of blocking the task. What matters is
    // unchanged: the injected goal never reaches the root.
    expect(after.run!.reason).toBe('DELIVERED');
    expect(after.messages.at(-1)?.kind).toBe('answer');
    expect(after.root.goal).toBe(env.input.goal);
  });
  it('bounds visible history and records full message artifacts without treating excerpts as full text', async () => {
    const env = await setup(25);
    for (let i = 0; i < 22; i++) {
      const turn = await next(env);
      await release(env, turn);
      await settle(
        env,
        turn,
        proposal('progress', i === 0 ? '长文本'.repeat(4000) : `Public step ${i}`),
      );
    }
    const state = await get(env);
    expect(state.messages).toHaveLength(20);
    expect(state.totalMessages).toBe(22);
    expect(state.hasMore).toBe(true);
    expect(state.turns).toHaveLength(20);
    expect(state.view.operations).toHaveLength(20);
    expect(state.messages[0]!.truncated).toBe(true);
    expect(Buffer.byteLength(state.messages[0]!.excerpt)).toBeLessThanOrEqual(8192);
    const full = await env.client.request<{ content: string }>(
      'artifact.read',
      state.messages[0]!.artifactHash,
    );
    expect(full.content).toBe('长文本'.repeat(4000));
    const page = await env.client.request<UserTaskView>('control.userTask', {
      taskId: env.taskId,
      afterSequence: state.nextSequence,
    });
    expect(page.messages).toHaveLength(2);
    expect(page.hasMore).toBe(false);
  });
  it('rejects oversized mandatory context before changing message/version state', async () => {
    const env = await setup(0);
    let previous = await get(env),
      rejected = false;
    for (let i = 0; i < 4; i++) {
      try {
        await mutate(env.client, 'Append', {
          taskId: env.taskId,
          expectedRevision: previous.view.task.revision,
          message: `${i}:` + 'x'.repeat(30000),
        });
        previous = await get(env);
      } catch (error) {
        expect(error).toMatchObject({ code: 'CONTEXT_LIMIT' });
        rejected = true;
        expect(await get(env)).toEqual(previous);
        break;
      }
    }
    expect(rejected).toBe(true);
  });
  it('can resume an already reserved turn at zero available budget but refuses the next allocation', async () => {
    const env = await setup(2, 11000),
      turn = await next(env);
    expect(turn.view.budget.available).toBe(0);
    await mutate(env.client, 'Pause', {
      taskId: env.taskId,
      expectedRevision: turn.view.task.revision,
    });
    const paused = await get(env);
    expect(paused.allowedActions.resume).toBe(true);
    await mutate(env.client, 'Resume', {
      taskId: env.taskId,
      expectedRevision: paused.view.task.revision,
      runId: paused.run!.id,
    });
    const same = await next(env);
    expect(same.turn!.id).toBe(turn.turn!.id);
    await release(env, same);
    await settle(env, same);
    const denied = await next(env);
    expect(denied.turn).toBeNull();
    expect(denied.run.stepsAllocated).toBe(1);
    expect(denied.view.task).toMatchObject({
      status: 'BUDGET_EXHAUSTED',
      stopReason: 'BUDGET_EXHAUSTED',
    });
    expect(denied.view.budget.spent).toBe(14);
  });
  it('archives a cancelled late candidate and bill without reviving candidate, run or task', async () => {
    const env = await setup(2),
      turn = await next(env);
    const released = await release(env, turn);
    await env.client.command(
      command('task.cancel', {
        taskId: env.taskId,
        ownerEpoch: released.view.task.ownerEpoch,
        expectedRevision: released.view.task.revision,
      }),
    );
    await settle(env, turn, proposal('candidate'));
    const state = await get(env);
    expect(state.view.task.status).toBe('CANCELLED');
    expect(state.state.candidate).toBeNull();
    expect(state.run).toMatchObject({ state: 'STOPPED', reason: 'USER_CANCELLED' });
    expect(state.messages.at(-1)!.historical).toBe(true);
    expect(state.view.budget.spent).toBe(14);
    expect(state.reviews).toEqual([]);
    expect(state.allowedActions.review).toBe(false);
    expect(state.allowedActions.start).toBe(false);
  });
});
