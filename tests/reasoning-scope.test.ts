import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Engine } from '../packages/kernel/src/engine.js';
import { ReasoningAuthority, type ReasoningHost } from '../packages/kernel/src/reasoning-state.js';
import { ArtifactStore, openStore, type Store } from '../packages/storage/src/index.js';
import { canonicalJson, type Task } from '../packages/contracts/src/index.js';
import { createCallProfile } from '../packages/contracts/src/pricing.js';
import {
  WorkProposalSchema,
  type UserRunRecord,
  type UserTaskRoot,
  type UserTaskState,
  type UserTurnRecord,
  type WorkProposal,
} from '../packages/contracts/src/user-task.js';
import type { ReasoningConsumer } from '../packages/contracts/src/reasoning-assist.js';
import type { CollaborationSlot } from '../packages/contracts/src/collaboration.js';

const environments: Array<{ directory: string; store: Store }> = [];
afterEach(() => {
  for (const e of environments.splice(0)) {
    e.store.close();
    if (
      dirname(resolve(e.directory)) !== resolve(tmpdir()) ||
      !basename(e.directory).startsWith('horae-scope-reasoning-')
    )
      throw new Error('UNSAFE_CLEANUP');
    rmSync(e.directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
function setup(pool = true) {
  const directory = mkdtempSync(join(tmpdir(), 'horae-scope-reasoning-'));
  const store = openStore(directory),
    artifacts = new ArtifactStore(directory),
    ownerId = randomUUID();
  const owner = { id: ownerId, epoch: store.claimOwner(ownerId, Date.now(), 60000) };
  const engine = new Engine(store, artifacts, owner),
    taskId = randomUUID();
  environments.push({ directory, store });
  store.putRecord('connection', 'offline', {
    id: 'offline',
    label: 'offline fixture',
    provider: 'openai',
    model: 'offline',
    revision: 1,
    credentialRef: randomUUID(),
    verification: 'UNTESTED',
    deleted: false,
  });
  engine.userCreate(taskId, {
    mode: 'general',
    goal: 'Preserve separate consumer work.',
    hardConstraints: [],
    connectionId: 'offline',
    connectionRevision: 1,
    maxOutputTokens: 1000,
    priceProfile: createCallProfile({
      id: 'count',
      provider: 'openai',
      model: 'offline',
      maxOutputTokens: 1000,
    }),
    budgetMicroUsd: 30,
  });
  engine.userStart({ taskId, expectedRevision: engine.view(taskId).task.revision, maxSteps: 20 });
  const root = store.getRecord<UserTaskRoot>('user-root', taskId)!;
  const slot: CollaborationSlot = {
    modelBinding: root.modelBinding,
    priceProfile: root.priceProfile,
    maxOutputTokens: root.maxOutputTokens,
  };
  const scopes = new Map(
    ['root', 'a', 'b'].map((scopeId) => [
      scopeId,
      { scopeId, epoch: 1, premiseVersion: 'a'.repeat(64) },
    ]),
  );
  const waits = new Map<string, string>();
  const routes: string[] = [];
  const host: ReasoningHost = {
    ownerEpoch: owner.epoch,
    task: (id) => store.getRecord<Task>('task', id)!,
    root: () => root,
    state: (id) => store.getRecord<UserTaskState>('user-state', id)!,
    view: (id) => engine.view(id),
    run: (id) => store.getRecord<UserRunRecord>('user-run', id)!,
    revisionHash: () => null,
    tailBudget: () => 1,
    tailCalls: () => 1,
    freezeSlot: () => slot,
    authorize: () => host.run(host.state(taskId).runId!),
    save: (task, type, payload) => {
      store.appendEvent({ taskId: task.id, type, payload });
    },
    ultra: () => true,
    consumer: (_id, scopeId) => {
      const consumer = scopes.get(scopeId);
      return consumer ? { consumer, slot, active: true } : null;
    },
    consumerWait: (_id, consumer, unitId, expectedUnitId) => {
      if (canonicalJson(scopes.get(consumer.scopeId)) !== canonicalJson(consumer)) return;
      if (unitId) waits.set(consumer.scopeId, unitId);
      else if (waits.get(consumer.scopeId) === expectedUnitId) waits.delete(consumer.scopeId);
    },
    poolSlot: (_id, _scopeId, workUnitId) => {
      routes.push(workUnitId);
      return pool ? slot : null;
    },
  };
  const authority = new ReasoningAuthority(store, artifacts, host);
  const start = (scopeId: string) =>
    authority.start({
      taskId,
      workUnitId: randomUUID(),
      expectedRevision: host.task(taskId).revision,
      expectedOwnerEpoch: host.task(taskId).ownerEpoch,
      expectedRunId: host.state(taskId).runId,
      consumer: scopes.get(scopeId),
      question: 'Check one premise.',
      maxCalls: 1,
    });
  const source = (scopeId = 'a') => {
    const task = host.task(taskId),
      operationId = randomUUID(),
      turnId = randomUUID();
    const proposal: WorkProposal = {
      version: 1,
      kind: 'request_reasoning',
      message: 'Check a bounded premise.',
      frontier: { summary: 'Unresolved lemma.', nextSteps: [], unresolved: ['lemma'] },
      requestReasoning: {
        question: 'Is the boundary condition sufficient?',
        reason: 'One unresolved premise.',
        premiseVersion: scopes.get(scopeId)!.premiseVersion,
      },
    };
    const artifact = artifacts.put(canonicalJson(proposal));
    store.putRecord('cluster-turn', turnId, {
      id: turnId,
      taskId,
      scopeId,
      scopeEpoch: 1,
      inputVersion: task.inputVersion,
      contractVersion: task.contractVersion,
      operationId,
      status: 'SETTLED',
      responseArtifactHash: artifact.hash,
    });
    store.putRecord('operation', operationId, {
      id: operationId,
      taskId,
      status: 'SUCCEEDED',
      actualCost: 1,
      reserve: 1,
      authorizationVersion: task.authorizationVersion,
      ownerEpoch: task.ownerEpoch,
    });
    store.putRecord('model-result', operationId, { billing: { status: 'UNPRICED' } });
    return { turnId, operationId, proposal };
  };
  return { taskId, store, artifacts, host, authority, scopes, waits, routes, start, source };
}

describe('scope reasoning ownership', () => {
  it('holds only its consumer and accounts for both independently selected work units', () => {
    const e = setup(),
      a = e.start('a'),
      b = e.start('b');
    expect(e.authority.selected(e.taskId)).toBeNull();
    expect(e.authority.blocks(e.taskId)).toBe(false);
    expect(e.authority.selected(e.taskId, 'a')?.workUnitId).toBe(a.unit.workUnitId);
    expect(e.authority.selected(e.taskId, 'b')?.workUnitId).toBe(b.unit.workUnitId);
    expect(e.authority.futureReservation(e.taskId)).toBe(2);
    expect(e.waits.size).toBe(2);
    expect(() => e.start('a')).toThrow(/current work unit/);
  });
  it('rejects stale consumer premises before assigning a model or waiting', () => {
    const e = setup(),
      consumer = { ...e.scopes.get('a')!, epoch: 2 };
    expect(() =>
      e.authority.start({
        taskId: e.taskId,
        workUnitId: randomUUID(),
        expectedRevision: e.host.task(e.taskId).revision,
        expectedOwnerEpoch: e.host.task(e.taskId).ownerEpoch,
        expectedRunId: e.host.state(e.taskId).runId,
        consumer,
        question: 'Check.',
      }),
    ).toThrow(/consumer scope/);
    expect(e.waits.size).toBe(0);
  });
  it('invalidates one changed consumer without cancelling its sibling', () => {
    const e = setup(),
      a = e.start('a'),
      b = e.start('b');
    e.scopes.set('a', { ...e.scopes.get('a')!, premiseVersion: 'b'.repeat(64) });
    e.authority.sync(e.host.task(e.taskId));
    expect(e.authority.get({ taskId: e.taskId, workUnitId: a.unit.workUnitId }).unit.state).toBe(
      'STALE',
    );
    expect(e.authority.get({ taskId: e.taskId, workUnitId: b.unit.workUnitId }).unit.state).toBe(
      'QUEUED',
    );
  });
  it('cancels and clears only the original consumer wait', () => {
    const e = setup(),
      a = e.start('a');
    e.start('b');
    e.authority.control({
      taskId: e.taskId,
      workUnitId: a.unit.workUnitId,
      expectedRevision: a.unit.revision,
      expectedEpoch: a.unit.epoch,
      action: 'CANCEL',
    });
    expect(e.waits.has('a')).toBe(false);
    expect(e.waits.has('b')).toBe(true);
  });
  it('rejects immutable config consumer tampering', () => {
    const e = setup(),
      a = e.start('a');
    expect(() => e.authority.context({ ...a.unit, consumer: e.scopes.get('b') })).toThrow(
      /immutable config/,
    );
  });
});

describe('bounded Ultra reasoning requests', () => {
  it('uses AUTO by default but an empty pool produces no work unit', () => {
    const e = setup(false),
      source = e.source();
    expect(e.authority.auto().policy(e.taskId).mode).toBe('AUTO');
    expect(e.authority.auto().request(e.taskId, 'a', 1, source.turnId, source.proposal)).toEqual({
      started: false,
      reason: 'REASONING_POOL_EMPTY',
    });
    expect(e.authority.list({ taskId: e.taskId }).total).toBe(0);
    expect(e.waits.size).toBe(0);
  });
  it('persists one request, binds selection by work unit and suppresses replay', () => {
    const e = setup(),
      source = e.source(),
      auto = e.authority.auto();
    const first = auto.request(e.taskId, 'a', 1, source.turnId, source.proposal);
    expect(first.started).toBe(true);
    expect(auto.request(e.taskId, 'a', 1, source.turnId, source.proposal)).toEqual(first);
    expect(e.routes).toEqual([first.workUnitId]);
    const u = e.authority.selected(e.taskId, 'a')!;
    expect(u.maxCalls).toBe(1);
    expect(u.budgetMicroUsd).toBe(2);
    expect(u.consumer).toEqual(e.scopes.get('a'));
    expect(e.authority.selected(e.taskId)).toBeNull();
  });
  it('enforces one AUTO episode across the same shared run', () => {
    const e = setup(),
      a = e.source(),
      b = e.source('b'),
      auto = e.authority.auto();
    expect(auto.request(e.taskId, 'a', 1, a.turnId, a.proposal).started).toBe(true);
    expect(auto.request(e.taskId, 'b', 1, b.turnId, b.proposal).reason).toBe('RUN_AUTO_LIMIT');
  });
  it('rejects a fabricated or modified model request', () => {
    const e = setup(),
      source = e.source();
    source.proposal.requestReasoning!.question = 'A different question.';
    expect(
      e.authority.auto().request(e.taskId, 'a', 1, source.turnId, source.proposal).reason,
    ).toBe('REASONING_SOURCE_INVALID');
    expect(e.routes).toEqual([]);
  });
  it('rejects unknown source effects without another model allocation', () => {
    const e = setup(),
      source = e.source();
    e.store.putRecord('model-result', source.operationId, { billing: { status: 'UNKNOWN' } });
    expect(
      e.authority.auto().request(e.taskId, 'a', 1, source.turnId, source.proposal).reason,
    ).toBe('REASONING_SOURCE_INVALID');
    expect(e.routes).toEqual([]);
  });
  it('returns advice only to its original consumer and expires it when premises change', () => {
    const e = setup(),
      source = e.source(),
      auto = e.authority.auto();
    const started = auto.request(e.taskId, 'a', 1, source.turnId, source.proposal),
      u = e.authority.selected(e.taskId, 'a')!;
    const candidateHash = e.artifacts.put('Synthetic advisory fixture, no model execution.').hash;
    const candidate = {
      ...source.proposal,
      kind: 'candidate' as const,
      requestReasoning: undefined,
    };
    auto.publish(u, { id: 'advisory-turn' } as UserTurnRecord, candidate, candidateHash);
    expect(auto.pending(e.taskId)).toBeNull();
    expect(auto.pending(e.taskId, 'b')).toBeNull();
    expect(auto.pending(e.taskId, 'a')?.workUnitId).toBe(started.workUnitId);
    e.scopes.set('a', { ...e.scopes.get('a')!, epoch: 2 });
    auto.sync(e.host.task(e.taskId));
    expect(auto.pending(e.taskId, 'a')).toBeNull();
    expect(auto.advisories(e.taskId)[0]?.status).toBe('STALE');
  });
  it('changing policy cancels scoped automatic work', () => {
    const e = setup(),
      source = e.source(),
      auto = e.authority.auto();
    auto.request(e.taskId, 'a', 1, source.turnId, source.proposal);
    auto.configure({
      taskId: e.taskId,
      expectedRevision: e.host.task(e.taskId).revision,
      mode: 'OFF',
      reason: 'Disable automatic reasoning.',
    });
    expect(e.authority.selected(e.taskId, 'a')?.state).toBe('CANCELLED');
    expect(e.waits.size).toBe(0);
  });
  it('repeating an old cancellation cannot clear a newer work unit wait', () => {
    const e = setup(),
      source = e.source(),
      auto = e.authority.auto();
    auto.request(e.taskId, 'a', 1, source.turnId, source.proposal);
    const old = e.authority.selected(e.taskId, 'a')!;
    e.authority.control({
      taskId: e.taskId,
      workUnitId: old.workUnitId,
      expectedRevision: old.revision,
      expectedEpoch: old.epoch,
      action: 'CANCEL',
    });
    const cancelled = e.authority.get({ taskId: e.taskId, workUnitId: old.workUnitId }).unit;
    const next = e.start('a');
    e.authority.control({
      taskId: e.taskId,
      workUnitId: cancelled.workUnitId,
      expectedRevision: cancelled.revision,
      expectedEpoch: cancelled.epoch,
      action: 'CANCEL',
    });
    expect(e.waits.get('a')).toBe(next.unit.workUnitId);
  });
  it('requires a bounded request and rejects advisory-triggered recursion', () => {
    const e = setup(),
      source = e.source();
    expect(
      WorkProposalSchema.safeParse({ ...source.proposal, requestReasoning: undefined }).success,
    ).toBe(false);
    expect(
      WorkProposalSchema.safeParse({
        ...source.proposal,
        reasoningDisposition: {
          workUnitId: 'unit',
          workUnitEpoch: 1,
          reportArtifactHash: 'a'.repeat(64),
          decision: 'RETAIN',
          reason: 'keep',
        },
      }).success,
    ).toBe(false);
  });
});
