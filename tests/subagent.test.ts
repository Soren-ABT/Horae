import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { branchFixture, delegate, proposal } from './helpers/backend-branches.js';
import { NavigationAuthority } from '../packages/kernel/src/navigation-state.js';
import { ActivityAuthority } from '../packages/kernel/src/activity-state.js';
import { userToolArtifactRetention } from '../packages/kernel/src/retention-user-tools.js';
import { canonicalJson } from '../packages/contracts/src/index.js';
import type { SubagentRecord } from '../packages/contracts/src/subagent.js';

const fixtures: ReturnType<typeof branchFixture>[] = [];
function setup(budget = 500) {
  const e = branchFixture(budget);
  fixtures.push(e);
  e.start();
  return e;
}
afterEach(() => fixtures.splice(0).forEach((e) => e.close()));
function launch(e: ReturnType<typeof setup>, budget = 100) {
  e.settle(e.issue(), delegate(budget));
  const issued = e.release();
  expect(issued.released).toBe(true);
  return issued;
}
const reconcile = (e: ReturnType<typeof setup>, record: SubagentRecord) =>
  e.engine.userSubagentSettle({ id: randomUUID(), taskId: e.taskId, subagentId: record.id });
const activity = (e: ReturnType<typeof setup>, record: SubagentRecord) =>
  new ActivityAuthority(e.store, e.artifacts)
    .list({ taskId: e.taskId })
    .entries.find((entry) => entry.id === record.toolRequestId);

describe('one-shot delegates on the parent budget ledger', () => {
  it('rejects an allocation above the parent remainder without creating a child or escrow', () => {
    const e = setup(100),
      released = launch(e, 91);
    expect(released.subagent).toBeUndefined();
    expect(released.request?.reason).toBe('SUBAGENT_BUDGET_EXCEEDED');
    const denied = JSON.parse(
      e.artifacts.read(released.request!.resultArtifactHash!).toString('utf8'),
    );
    expect(userToolArtifactRetention('delegate-tool-result', denied)?.edges).toEqual([]);
    expect(e.engine.userSubagents({ taskId: e.taskId })).toEqual([]);
    expect(e.engine.view(e.taskId).budget).toMatchObject({ spent: 10, reserved: 0, available: 90 });
  });
  it('reserves before execution, settles once from real child model receipts and never accepts the root', () => {
    const e = setup(),
      record = launch(e).subagent!;
    expect(record).toBeDefined();
    const goal = 'Read supplied facts and report uncertainty.';
    expect(e.engine.userSubagents({ taskId: e.taskId })).toMatchObject([{ id: record.id, goal }]);
    expect(e.engine.userSubagent({ taskId: e.taskId, subagentId: record.id })).toMatchObject({
      goal,
    });
    expect(e.engine.view(e.taskId).budget).toMatchObject({
      spent: 10,
      reserved: 100,
      available: 390,
    });
    e.settle(e.issue(record.childTaskId), proposal());
    expect(reconcile(e, record)).toMatchObject({ state: 'SUCCEEDED' });
    expect(reconcile(e, record)).toMatchObject({ state: 'SUCCEEDED' });
    expect(e.engine.view(e.taskId).budget).toMatchObject({
      spent: 20,
      reserved: 0,
      unknown: 0,
      available: 480,
    });
    expect(e.current().state.candidate).toBeNull();
    expect(e.current().view.evidence).toEqual([]);
    expect(e.current().view.task.status).not.toBe('ACCEPTED');
    const text = e.artifacts
      .read(e.engine.userSubagent({ taskId: e.taskId, subagentId: record.id }).resultArtifactHash!)
      .toString('utf8');
    expect(JSON.parse(text).assurance).toBe('untrusted-subagent-observation');
    expect(e.issue().execution).not.toBeNull();
  });
  it('caps child spend and refuses recursive delegation or write/browser authority', () => {
    const e = setup(),
      record = launch(e, 10).subagent!,
      child = e.current(record.childTaskId);
    expect(child.view.task.allowedCapabilities).toEqual(['model.generate']);
    e.settle(e.issue(record.childTaskId), delegate(10));
    expect(e.release(record.childTaskId).released).toBe(false);
    expect(e.issue(record.childTaskId).execution).toBeNull();
    expect(e.engine.view(record.childTaskId).budget.spent).toBe(10);
    expect(() =>
      e.engine.userFork({
        requestId: 'nested',
        taskId: record.childTaskId,
        forkTaskId: 'forbidden',
        expectedRevision: e.engine.view(record.childTaskId).task.revision,
        throughSequence: 0,
        budgetLimit: 100,
      }),
    ).toThrow(/cannot fork/);
  });
  it('cancels a not-yet-dispatched child with its parent and releases unused escrow', () => {
    const e = setup(),
      record = launch(e).subagent!;
    const pending = e.issue(record.childTaskId);
    e.cancel();
    expect(e.engine.view(record.childTaskId).task.status).toBe('CANCELLED');
    expect(
      e.engine
        .view(record.childTaskId)
        .operations.find((op) => op.id === pending.execution!.operationId)?.actualCost,
    ).toBe(0);
    expect(e.engine.userSubagent({ taskId: e.taskId, subagentId: record.id }).state).toBe(
      'CANCELLED',
    );
    expect(e.engine.view(e.taskId).budget).toMatchObject({ spent: 10, reserved: 0, unknown: 0 });
    expect(activity(e, record)?.status).toBe('CANCELLED');
  });
  it('retains unknown cost on cancellation in flight, then reconciles late evidence exactly once', () => {
    const e = setup(),
      record = launch(e).subagent!,
      turn = e.issue(record.childTaskId);
    e.engine.modelRelease({
      id: randomUUID(),
      taskId: record.childTaskId,
      ownerEpoch: e.engine.view(record.childTaskId).task.ownerEpoch,
      operationId: turn.execution!.operationId,
    });
    e.cancel();
    expect(e.engine.view(e.taskId).budget).toMatchObject({ unknown: 100, spent: 10 });
    expect(reconcile(e, record)).toMatchObject({ state: 'UNKNOWN', settledAt: null });
    expect(activity(e, record)).toMatchObject({
      status: 'RUNNING',
      pendingState: 'RECOVERY_REQUIRED',
    });
    e.finish(turn, proposal());
    reconcile(e, record);
    reconcile(e, record);
    expect(e.engine.view(e.taskId).budget).toMatchObject({ spent: 20, unknown: 0, reserved: 0 });
    expect(e.current().state.candidate).toBeNull();
  });
  it('detects orphans on restart and never repeats their model dispatch', () => {
    const e = setup(),
      record = launch(e).subagent!;
    e.engine.recoverUserRuns();
    expect(e.engine.userSubagent({ taskId: e.taskId, subagentId: record.id })).toMatchObject({
      state: 'ORPHANED',
      reason: 'PROCESS_RESTART',
    });
    expect(e.issue(record.childTaskId).execution).toBeNull();
    expect(e.engine.view(e.taskId).budget.reserved).toBe(0);
    expect(activity(e, record)?.status).toBe('FAILED');
  });
  it('hides internal children from both navigation list and title search', () => {
    const e = setup(),
      record = launch(e).subagent!,
      navigation = new NavigationAuthority(e.store, e.artifacts);
    expect(
      navigation.list({ includeArchived: true }).conversations.map((c) => c.taskId),
    ).not.toContain(record.childTaskId);
    expect(
      canonicalJson(navigation.query({ realm: 'conversations', query: '', limit: 50 })),
    ).not.toContain(record.childTaskId);
  });
  it('blocks forged external settlement of the escrow', () => {
    const e = setup(),
      record = launch(e).subagent!,
      parent = e.engine.view(e.taskId).task;
    expect(() =>
      e.engine.command({
        id: randomUUID(),
        protocolVersion: 1,
        type: 'operation.settle',
        payload: {
          taskId: e.taskId,
          ownerEpoch: parent.ownerEpoch,
          operationId: record.operationId,
          outcome: 'SUCCEEDED',
          actualCost: 0,
        },
      }),
    ).toThrow(/child ledger/);
    expect(e.engine.view(e.taskId).budget.reserved).toBe(100);
  });
});
