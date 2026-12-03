import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { addBranchProject, branchFixture, proposal } from './helpers/backend-branches.js';
import { USER_TASK_LIMITS } from '../packages/contracts/src/user-task.js';

const fixtures: ReturnType<typeof branchFixture>[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  fixtures.splice(0).forEach((fixture) => fixture.close());
});
function queued() {
  const e = branchFixture();
  fixtures.push(e);
  addBranchProject(e);
  e.start();
  const turn = e.issue();
  e.settle(turn, {
    ...proposal('tool', 'Read the original frozen source.'),
    tool: { name: 'project.read', arguments: { path: 'facts.txt', offsetBytes: 0, maxBytes: 128 } },
  });
  return e;
}
function snapshot(e: ReturnType<typeof queued>) {
  return {
    records: e.store.db.prepare('SELECT * FROM records ORDER BY kind,id').all(),
    receipts: e.store.db.prepare('SELECT * FROM receipts ORDER BY id').all(),
    events: e.store.db.prepare('SELECT * FROM events ORDER BY seq').all(),
  };
}
function releaseInput(e: ReturnType<typeof queued>) {
  return {
    id: randomUUID(),
    taskId: e.taskId,
    ownerEpoch: e.engine.view(e.taskId).task.ownerEpoch,
  };
}

describe('tool admission transaction and exact runtime scope', () => {
  it('rolls back attempt/budget/run writes when release publication fails, then reuses the original transaction identity once', () => {
    const e = queued(),
      input = releaseInput(e);
    const before = snapshot(e);
    const append = e.store.appendEvent.bind(e.store);
    const failure = vi.spyOn(e.store, 'appendEvent').mockImplementation((event) => {
      if (event.type === 'UserToolReleased') throw new Error('ADMISSION_PUBLICATION_FAILED');
      return append(event);
    });
    expect(() => e.engine.userToolNext(input)).toThrow('ADMISSION_PUBLICATION_FAILED');
    expect(snapshot(e)).toEqual(before);
    failure.mockRestore();
    const first = e.engine.userToolNext(input);
    expect(first.released).toBe(true);
    expect(first.request).toMatchObject({ state: 'DISPATCHED', attempt: 1 });
    const committed = snapshot(e);
    const retry = e.engine.userToolNext(input);
    expect(retry).toMatchObject({
      released: false,
      descriptor: null,
      request: { id: first.request!.id, attemptId: first.request!.attemptId, attempt: 1 },
    });
    expect(snapshot(e)).toEqual(committed);
  });
  it('rejects a forged scoped release before changing request, budget or receipt', () => {
    const e = queued();
    const request = e.engine.userToolPending({ taskId: e.taskId })[0]!;
    const before = snapshot(e);
    expect(() =>
      e.engine.userToolNext({
        ...releaseInput(e),
        scope: { planId: 'another-plan', scopeId: 'worker', scopeEpoch: 1, requestId: request.id },
      }),
    ).toThrow(expect.objectContaining({ code: 'CLUSTER_TOOL_SCOPE_DENIED' }));
    expect(snapshot(e)).toEqual(before);
  });
  it('denies exhausted calls without allocating an attempt or disturbing prior recovery debt', () => {
    const e = queued();
    e.store.putRecord('user-tool-budget', e.taskId, {
      callsAllocated: USER_TASK_LIMITS.toolCalls,
      resultBytesUsed: 7,
      resultBytesReserved: 9,
      scannedBytesUsed: 11,
      scannedBytesReserved: 13,
    });
    const result = e.engine.userToolNext(releaseInput(e));
    expect(result).toMatchObject({
      released: false,
      descriptor: null,
      request: { state: 'FAILED', reason: 'TOOL_QUOTA_EXHAUSTED', attempt: 0 },
    });
    expect(e.store.getRecord('user-tool-budget', e.taskId)).toEqual({
      callsAllocated: USER_TASK_LIMITS.toolCalls,
      resultBytesUsed: 7,
      resultBytesReserved: 9,
      scannedBytesUsed: 11,
      scannedBytesReserved: 13,
    });
    expect(e.current().run).toMatchObject({ state: 'STOPPED', reason: 'TOOL_QUOTA_EXHAUSTED' });
    expect(e.engine.view(e.taskId).task).toMatchObject({
      status: 'BLOCKED',
      stopReason: 'TOOL_QUOTA_EXHAUSTED',
    });
  });
});
