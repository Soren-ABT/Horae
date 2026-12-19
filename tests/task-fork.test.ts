import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { branchFixture, proposal } from './helpers/backend-branches.js';
import { canonicalJson } from '../packages/contracts/src/index.js';
import type { UserMessageRecord, UserTaskState } from '../packages/contracts/src/user-task.js';
import { NavigationAuthority } from '../packages/kernel/src/navigation-state.js';

const fixtures: ReturnType<typeof branchFixture>[] = [];
function setup() {
  const e = branchFixture();
  fixtures.push(e);
  return e;
}
afterEach(() => fixtures.splice(0).forEach((e) => e.close()));
function fork(e: ReturnType<typeof setup>, extra = {}) {
  return e.engine.userFork({
    requestId: randomUUID(),
    taskId: e.taskId,
    forkTaskId: randomUUID(),
    expectedRevision: e.engine.view(e.taskId).task.revision,
    throughSequence: e.current().messages.at(-1)?.sequence ?? 0,
    budgetLimit: 100,
    ...extra,
  });
}

describe('independent read-only conversation forks', () => {
  it('keeps an existing conversation readable when its legacy model configuration needs repair', () => {
    const e = setup();
    const { fork: child } = fork(e);
    expect(e.current(child.taskId).modelAvailability?.primary).toBe('AVAILABLE');
    e.store.putRecord('connection', 'model', { id: 'model', revision: 1, model: 42 });
    const old = e.current(child.taskId);
    expect(old.root.goal).toBe(e.current().root.goal);
    expect(old.modelAvailability?.primary).toBe('CONNECTION_CHANGED');
  });
  it('copies an exact public prefix, records its source hash and leaves the parent byte-for-byte unchanged', () => {
    const e = setup();
    e.start();
    e.settle(e.issue(), proposal());
    const parent = canonicalJson(e.current()),
      events = canonicalJson(e.store.events(e.taskId));
    const result = fork(e),
      child = e.current(result.view.task.id);
    expect(canonicalJson(e.current())).toBe(parent);
    expect(canonicalJson(e.store.events(e.taskId))).toBe(events);
    expect(child.messages.map((m) => m.artifactHash)).toEqual(
      e.current().messages.map((m) => m.artifactHash),
    );
    expect(result.fork.inheritance).toBe('public-history-and-readonly-sources-v1');
    expect(
      JSON.parse(e.artifacts.read(result.fork.sourceArtifactHash).toString('utf8')).messages,
    ).toHaveLength(1);
    expect(child.run).toBeNull();
    expect(child.state.candidate).toBeNull();
    expect(child.reviews).toEqual([]);
    expect(child.view.evidence).toEqual([]);
  });
  it('has an independent budget and continues normally after the parent is cancelled', () => {
    const e = setup();
    e.start();
    const pending = e.issue();
    const budget = e.engine.view(e.taskId).budget;
    const result = fork(e, { throughSequence: 0 });
    expect(e.engine.view(e.taskId).budget).toEqual(budget);
    expect(
      e.engine.view(e.taskId).operations.find((op) => op.id === pending.execution!.operationId)
        ?.status,
    ).toBe('ADMITTED');
    e.cancel();
    expect(e.engine.view(result.view.task.id).task.status).toBe('READY');
    e.start(result.view.task.id);
    e.settle(e.issue(result.view.task.id), proposal('candidate', 'Fork-only result'));
    expect(e.engine.view(e.taskId).budget.spent).toBe(0);
    expect(e.engine.view(result.view.task.id).budget.spent).toBe(10);
    expect(e.current().state.candidate).toBeNull();
    expect(e.current().view.evidence).toEqual([]);
    expect(e.current().messages.some((m) => m.excerpt.includes('Fork-only'))).toBe(false);
  });
  it('does not copy write, execution, browser, approval or verification authority', () => {
    const e = setup(),
      result = fork(e);
    expect(e.engine.view(result.view.task.id).task.allowedCapabilities).toEqual(['model.generate']);
    for (const kind of [
      'user-workspace',
      'user-execution-grant',
      'host-exec-grant',
      'net-grant',
      'research-dossier',
      'native-session',
      'context-memory',
      'user-collaboration',
    ])
      expect(e.store.getRecord(kind, result.view.task.id)).toBeUndefined();
    expect(e.current(result.view.task.id).root.acceptancePolicy).toBe('delivery');
  });
  it('excludes private reasoning/internal messages and later public messages at the boundary', () => {
    const e = setup();
    const state = e.store.getRecord<UserTaskState>('user-state', e.taskId)!;
    const add = (sequence: number, internal = false, reasoningWorkUnitId?: string) => {
      const id = randomUUID(),
        hash = e.artifacts.put('message-' + sequence).hash;
      e.store.putRecord('user-message', id, {
        id,
        taskId: e.taskId,
        sequence,
        role: 'assistant',
        inputVersion: 1,
        contractVersion: 1,
        artifactHash: hash,
        operationId: null,
        turnId: null,
        kind: 'answer',
        internal,
        ...(reasoningWorkUnitId ? { reasoningWorkUnitId } : {}),
      } satisfies UserMessageRecord);
    };
    add(1);
    add(2, true);
    add(3, false, 'private-reasoning');
    add(4);
    state.nextMessageSequence = 5;
    e.store.putRecord('user-state', e.taskId, state);
    const result = fork(e, { throughSequence: 1 });
    expect(e.current(result.view.task.id).messages.map((m) => m.excerpt)).toEqual(['message-1']);
    expect(() => fork(e, { throughSequence: 2 })).toThrow(/public message boundary/);
  });
  it('replays the same request without creating another branch and rejects identity conflicts', () => {
    const e = setup(),
      request = {
        requestId: 'fork-retry',
        taskId: e.taskId,
        forkTaskId: 'new-fork',
        expectedRevision: e.engine.view(e.taskId).task.revision,
        throughSequence: 0,
        budgetLimit: 100,
      };
    const first = e.engine.userFork(request);
    e.start();
    expect(e.engine.userFork(request)).toEqual(first);
    expect(e.store.listRecords('task-fork')).toHaveLength(1);
    expect(() => e.engine.userFork({ ...request, budgetLimit: 200 })).toThrow(/another payload/);
  });
  it('copies the exact public prefix in sequence order even when private rows sort first', () => {
    const e = setup(),
      artifactHash = e.artifacts.put('public original').hash;
    const put = (id: string, sequence: number, internal = false) =>
      e.store.putRecord('user-message', id, {
        id,
        taskId: e.taskId,
        sequence,
        internal,
        role: 'assistant',
        artifactHash,
        inputVersion: 1,
        contractVersion: 1,
        operationId: null,
        turnId: null,
        kind: 'answer',
      } satisfies UserMessageRecord);
    e.store.transaction(() => {
      for (let i = 0; i < 2003; i++) put('a-private-' + i, i + 2, true);
      put('z-first', 1);
      put('z-second', 2005);
    });
    const first = fork(e, { throughSequence: 1 });
    expect(e.current(first.fork.taskId).messages.map((m) => m.sequence)).toEqual([1]);
    const request = {
      requestId: 'latest-history',
      taskId: e.taskId,
      forkTaskId: 'fork-latest',
      boundary: 'latest',
    };
    const latest = e.engine.userFork(request);
    expect(latest.fork.throughSequence).toBe(2005);
    expect(latest.view.budget.limit).toBe(e.current().view.budget.limit);
    expect(e.current(latest.fork.taskId).messages.map((m) => m.sequence)).toEqual([1, 2]);
    put('z-after', 2006);
    expect(e.engine.userFork(request)).toEqual(latest);
    expect(() => e.engine.userFork({ ...request, budgetLimit: 80 })).toThrow(/another payload/);
    expect(fork(e, { throughSequence: 2005 }).fork.throughSequence).toBe(2005);
  });
  it('rolls back an invalid boundary or stale revision without leaving a partial child', () => {
    const e = setup();
    expect(() => fork(e, { forkTaskId: 'invalid-child', throughSequence: 99 })).toThrow(
      /public message boundary/,
    );
    expect(e.store.getRecord('task', 'invalid-child')).toBeUndefined();
    expect(e.store.getRecord('user-root', 'invalid-child')).toBeUndefined();
    const revision = e.engine.view(e.taskId).task.revision;
    e.start();
    expect(() => fork(e, { expectedRevision: revision })).toThrow(/Task changed/);
    expect(e.store.listRecords('task-fork')).toHaveLength(0);
  });
  it('appears as an independently organized conversation in navigation', () => {
    const e = setup(),
      result = fork(e, { title: 'Independent fork' });
    const navigation = new NavigationAuthority(e.store, e.artifacts);
    expect(
      navigation
        .list({ includeArchived: true })
        .conversations.find((c) => c.taskId === result.view.task.id)?.title,
    ).toBe('Independent fork');
  });
});
