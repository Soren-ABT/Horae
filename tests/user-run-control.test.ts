import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  UserMessageRecord,
  UserRunRecord,
  UserTaskState,
} from '../packages/contracts/src/user-task.js';
import { readSessionRunEvents, readSessionRunResult } from '../packages/kernel/src/session-read.js';
import {
  createScheduledTask,
  runScheduledTaskNow,
  markScheduledRunRunning,
  readScheduledRun,
} from '../packages/kernel/src/scheduled-task-state.js';
import { branchFixture, proposal } from './helpers/backend-branches.js';

const fixtures: ReturnType<typeof branchFixture>[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  fixtures.splice(0).forEach((e) => e.close());
});
function fixture() {
  const e = branchFixture();
  fixtures.push(e);
  return e;
}
function snapshot(e: ReturnType<typeof fixture>) {
  return {
    records: e.store.db.prepare('SELECT * FROM records ORDER BY kind,id').all(),
    receipts: e.store.db.prepare('SELECT * FROM receipts ORDER BY id').all(),
    events: e.store.db.prepare('SELECT * FROM events ORDER BY seq').all(),
    metadata: e.store.db.prepare('SELECT * FROM metadata ORDER BY key').all(),
  };
}
function stop(e: ReturnType<typeof fixture>, action: 'INTERRUPT' | 'PAUSE' | 'CANCEL') {
  const current = e.current();
  return e.engine.userStop({
    taskId: e.taskId,
    expectedOwnerEpoch: current.view.task.ownerEpoch,
    expectedRunId: current.run!.id,
    expectedRevision: current.view.task.revision,
    action,
  });
}
function failEvent(e: ReturnType<typeof fixture>, type: string) {
  const append = e.store.appendEvent.bind(e.store);
  return vi.spyOn(e.store, 'appendEvent').mockImplementation((event) => {
    if (event.type === type) throw new Error('RUN_CONTROL_EVENT_FAILED');
    return append(event);
  });
}

function scheduleCurrentRun(e: ReturnType<typeof fixture>, startedAt: Date) {
  const schedule = createScheduledTask(
    e.store,
    {
      title: 'Run authority fixture',
      instruction: 'Read the sources',
      recurrence: { kind: 'interval', everyMinutes: 5 },
      timeZone: 'UTC',
      template: {
        mode: 'general',
        permissionProfile: 'RESTRICTED',
        maxStepsPerRun: 8,
        timeoutMs: 60_000,
      },
      capabilityHash: 'b'.repeat(64),
      notifyPolicy: 'ALL',
      newConversationPerRun: true,
      runOnDevice: true,
      intensity: 'MEDIUM',
      maxRuns: null,
      origin: {},
    },
    startedAt,
  );
  const queued = runScheduledTaskNow(
    e.store,
    { id: schedule.id, requestId: 'run-fixture' },
    startedAt,
  );
  return markScheduledRunRunning(
    e.store,
    { scheduledRunId: queued.id, taskId: e.taskId, runId: e.current().run!.id },
    startedAt,
  );
}

describe('run control authority after domain extraction', () => {
  it('uses timing only from the receipt, physical turn and model result for this run', () => {
    const e = fixture();
    e.start();
    const turn = e.issue().turn!;
    const ref = { taskId: e.taskId, runId: turn.runId };
    const timing = () => readSessionRunResult(e.store, e.artifacts, ref).timing!;
    const initial = timing();
    const submissionId = 'submission-clock';
    e.store.putRecord('user-inbox-outbox', submissionId, {
      ...ref,
      submissionId,
      sequence: 1,
      status: 'APPLIED',
    });
    const receipt = {
      ...ref,
      submissionId,
      status: 'APPLIED',
      sequence: 1,
      applied: { runId: turn.runId },
      enqueuedAt: new Date(11).toISOString(),
    };
    e.store.putRecord('user-inbox', submissionId, { receipt });
    expect(timing().acceptedAt).toBe(11);
    for (const change of [
      { taskId: 'other-task' },
      { submissionId: 'different-key' },
      { applied: { runId: 'other-run' } },
    ]) {
      e.store.putRecord('user-inbox', submissionId, { receipt: { ...receipt, ...change } });
      expect.soft(timing().acceptedAt).toBe(initial.runAuthorizedAt);
    }
    const stream = {
      requestStartedAt: 20,
      providerFirstEventAt: 25,
      firstEffectiveOutputAt: 30,
      firstAnswerTextAt: 35,
    };
    const result = { operationId: turn.operationId, taskId: e.taskId, timing: stream };
    e.store.putRecord('model-result', turn.operationId, result);
    expect(timing()).toMatchObject(stream);
    for (const change of [{ taskId: 'other-task' }, { operationId: 'other-operation' }]) {
      e.store.putRecord('model-result', turn.operationId, { ...result, ...change });
      expect.soft(timing().requestStartedAt).toBeNull();
    }
    e.store.putRecord('user-turn', 'unrelated-storage-key', {
      ...turn,
      ordinal: 0,
      startedAt: new Date(1).toISOString(),
    });
    expect(timing().firstTurnAdmittedAt).toBe(initial.firstTurnAdmittedAt);
  });

  it('keeps a step-limited run stopped when a queued tool belongs to another task or record key', () => {
    const e = fixture();
    e.start();
    const turn = e.issue().turn!;
    const run = e.current().run!;
    e.store.putRecord('user-run', run.id, { ...run, state: 'STOPPED', reason: 'STEP_LIMIT' });
    const outcome = () =>
      readSessionRunResult(e.store, e.artifacts, { taskId: e.taskId, runId: run.id }).run.outcome;
    const settled = outcome();
    expect(settled).not.toBe('RUNNING');
    const tool = { id: 'work', taskId: e.taskId, sourceTurnId: turn.id, state: 'QUEUED' };
    for (const change of [{ taskId: 'other-task' }, { id: 'other-key' }]) {
      e.store.putRecord('user-tool-request', tool.id, { ...tool, ...change });
      expect.soft(outcome()).toBe(settled);
    }
    e.store.putRecord('user-tool-request', tool.id, tool);
    expect(outcome()).toBe('RUNNING');
  });

  it('projects only the public message recorded for the issued turn and operation', () => {
    const e = fixture();
    e.start();
    const issued = e.issue();
    e.settle(issued, proposal('candidate', 'First authorized answer'));
    const ref = { taskId: e.taskId, runId: issued.turn!.runId };
    const original = readSessionRunResult(e.store, e.artifacts, ref).lastMessage!;
    const msg = e.store.getRecord<UserMessageRecord>('user-message', original.id)!;
    const after = e.store.lastTaskEventSequence(e.taskId);
    for (const [id, storedId, operationId] of [
      ['message-alias', 'another-id', msg.operationId!],
      ['wrong-operation', 'wrong-operation', 'unrelated-operation'],
    ] as const) {
      e.store.putRecord('user-message', id, {
        ...msg,
        id: storedId,
        sequence: msg.sequence + 20,
        operationId,
      });
      e.store.appendEvent({
        taskId: e.taskId,
        type: 'UserProposalRecorded',
        payload: {
          detail: { turnId: msg.turnId, operationId: msg.operationId, messageId: id },
        },
      });
    }
    e.store.appendEvent({
      taskId: e.taskId,
      type: 'UserProposalRecorded',
      payload: {
        detail: { turnId: 'other-turn', operationId: 'other-operation', messageId: msg.id },
      },
    });
    expect.soft(readSessionRunResult(e.store, e.artifacts, ref).lastMessage).toEqual(original);
    expect(readSessionRunEvents(e.store, e.artifacts, { ...ref, after }).events).toEqual([]);
  });
  it.each(['owner', 'record key'] as const)(
    'preserves both tasks when the current run has the wrong %s',
    (mismatch) => {
      const e = fixture();
      const peerId = 'peer-run-control';
      e.engine.userCreate(peerId, e.input);
      e.start();
      e.start(peerId);
      const state = e.store.getRecord<UserTaskState>('user-state', e.taskId)!;
      const peer = e.current(peerId).run!;
      if (mismatch === 'owner')
        e.store.putRecord('user-state', e.taskId, { ...state, runId: peer.id });
      else e.store.putRecord('user-run', state.runId!, { ...e.current().run!, id: peer.id });
      const before = snapshot(e);
      const task = e.engine.view(e.taskId).task;
      expect(() =>
        e.engine.userPause({ taskId: task.id, expectedRevision: task.revision }),
      ).toThrowError(expect.objectContaining({ code: 'RUN_NOT_FOUND' }));
      expect(() =>
        e.engine.userStop({
          taskId: task.id,
          expectedOwnerEpoch: task.ownerEpoch,
          expectedRevision: task.revision,
          expectedRunId: mismatch === 'owner' ? peer.id : state.runId,
          action: 'INTERRUPT',
        }),
      ).toThrowError(expect.objectContaining({ code: 'RUN_NOT_FOUND' }));
      expect(() => e.current()).toThrowError(expect.objectContaining({ code: 'RUN_NOT_FOUND' }));
      expect(snapshot(e)).toEqual(before);
      expect(e.current(peerId).run).toEqual(peer);
    },
  );

  it('refuses a model effect at the exact persisted schedule deadline and reconciles once', () => {
    const e = fixture();
    e.start();
    const issued = e.issue();
    const operationId = issued.execution!.operationId;
    const scheduled = scheduleCurrentRun(e, new Date(Date.now() - 61_000));
    expect(
      e.engine.modelRelease({
        id: 'release-after-schedule-deadline',
        taskId: e.taskId,
        ownerEpoch: e.current().view.task.ownerEpoch,
        operationId,
      }).released,
    ).toBe(false);
    expect(e.current().run).toMatchObject({
      id: scheduled.runId,
      state: 'STOPPED',
      reason: 'SCHEDULED_TIMEOUT',
    });
    expect(e.store.getRecord('operation', operationId)).toMatchObject({
      status: 'CANCELLED',
      actualCost: 0,
    });
    expect(e.engine.scheduledReconcile()).toMatchObject([
      { id: scheduled.id, status: 'FAILED', errorCode: 'SCHEDULED_TIMEOUT' },
    ]);
    expect(e.current().run?.scheduledDeadline).toBeUndefined();
    expect(e.engine.scheduledReconcile()).toEqual([]);
  });

  it('reconciles a recovered schedule without hiding an unresolved provider charge', () => {
    const e = fixture();
    e.start();
    const scheduled = scheduleCurrentRun(e, new Date());
    const issued = e.issue();
    const operationId = issued.execution!.operationId;
    e.engine.modelRelease({
      id: 'release-before-restart',
      taskId: e.taskId,
      ownerEpoch: e.current().view.task.ownerEpoch,
      operationId,
    });
    expect(e.engine.scheduledReconcile()).toEqual([]);
    e.engine.recoverUserRuns();
    expect(e.current().run).toMatchObject({
      id: scheduled.runId,
      state: 'PAUSED',
      reason: 'PROCESS_RESTART',
    });
    expect(e.engine.scheduledReconcile()).toMatchObject([
      { id: scheduled.id, status: 'FAILED', errorCode: 'UNKNOWN_EFFECT_OR_BILL' },
    ]);
    expect(readScheduledRun(e.store, scheduled.id)?.finishedAt).toBeTruthy();
    expect(e.store.getRecord('operation', operationId)).toMatchObject({ status: 'UNKNOWN' });
  });
  it('rolls back run authorization, state and accounting when its commit event fails', () => {
    const e = fixture();
    const before = snapshot(e);
    const fault = failEvent(e, 'UserRunAuthorized');
    expect(() => e.start()).toThrow('RUN_CONTROL_EVENT_FAILED');
    expect(snapshot(e)).toEqual(before);
    fault.mockRestore();
    e.start();
    expect(e.current().run).toMatchObject({ state: 'ACTIVE', stepsAllocated: 0 });
    expect(e.store.listRecords('user-run')).toHaveLength(1);
    expect(e.engine.view(e.taskId).budget).toEqual(e.current().view.budget);
  });

  it('rolls back pause and resume together with task events, then resumes the original admitted operation', () => {
    const e = fixture();
    e.start();
    const issued = e.issue();
    const operationId = issued.execution!.operationId;
    const originalRunId = e.current().run!.id;
    const beforePause = snapshot(e);
    const pauseFault = failEvent(e, 'UserRunPauseRequested');
    expect(() =>
      e.engine.userPause({ taskId: e.taskId, expectedRevision: e.current().view.task.revision }),
    ).toThrow('RUN_CONTROL_EVENT_FAILED');
    expect(snapshot(e)).toEqual(beforePause);
    pauseFault.mockRestore();
    stop(e, 'PAUSE');
    expect(e.current().run!.state).toBe('PAUSED');
    const beforeResume = snapshot(e);
    const resumeFault = failEvent(e, 'UserRunResumed');
    const resume = () =>
      e.engine.userResume({
        taskId: e.taskId,
        runId: originalRunId,
        expectedRevision: e.current().view.task.revision,
      });
    expect(resume).toThrow('RUN_CONTROL_EVENT_FAILED');
    expect(snapshot(e)).toEqual(beforeResume);
    resumeFault.mockRestore();
    resume();
    expect(e.current().run).toMatchObject({
      id: originalRunId,
      state: 'ACTIVE',
      runtimeOwnerEpoch: e.owner.epoch,
    });
    expect(e.issue().execution!.operationId).toBe(operationId);
    expect(e.engine.view(e.taskId).operations).toHaveLength(1);
  });

  it('rolls back the whole interrupt cancellation, then cancels only the admitted attempt without an effect', () => {
    const e = fixture();
    e.start();
    const issued = e.issue();
    const operationId = issued.execution!.operationId;
    const before = snapshot(e);
    const fault = failEvent(e, 'UserRunInterruptRequested');
    expect(() => stop(e, 'INTERRUPT')).toThrow('RUN_CONTROL_EVENT_FAILED');
    expect(snapshot(e)).toEqual(before);
    fault.mockRestore();
    stop(e, 'INTERRUPT');
    expect(e.current().run).toMatchObject({ state: 'STOPPED', reason: 'USER_INTERRUPTED' });
    expect(e.store.getRecord('operation', operationId)).toMatchObject({
      status: 'CANCELLED',
      actualCost: 0,
    });
    expect(e.store.getRecord('outbox', operationId)).toMatchObject({ status: 'CANCELLED' });
    expect(e.store.listRecords<any>('user-turn')).toEqual([
      expect.objectContaining({ operationId, status: 'SUPERSEDED' }),
    ]);
    expect(e.engine.view(e.taskId).budget.reserved).toBe(0);
    expect(e.engine.view(e.taskId).budget.spent).toBe(0);
  });

  it('keeps a dispatched effect under PAUSING and preserves its identity until observed settlement', () => {
    const e = fixture();
    e.start();
    const issued = e.issue();
    const operationId = issued.execution!.operationId;
    e.engine.modelRelease({
      id: 'release-before-pause',
      taskId: e.taskId,
      ownerEpoch: e.current().view.task.ownerEpoch,
      operationId,
    });
    const runId = e.current().run!.id;
    stop(e, 'PAUSE');
    expect(e.current().run!.state).toBe('PAUSING');
    expect(e.store.getRecord('operation', operationId)).toMatchObject({
      status: 'DISPATCHED',
      actualCost: null,
    });
    e.finish(issued, proposal('progress'));
    expect(e.current().run).toMatchObject({ id: runId, state: 'PAUSED' });
    expect(e.store.getRecord('operation', operationId)).toMatchObject({
      status: 'SUCCEEDED',
      actualCost: 10,
    });
    expect(e.engine.view(e.taskId).operations).toHaveLength(1);
  });

  it('rejects a stale stop target and an unknown effect without changing run, records or budget', () => {
    const e = fixture();
    e.start();
    const current = e.current();
    const before = snapshot(e);
    expect(() =>
      e.engine.userStop({
        taskId: e.taskId,
        expectedOwnerEpoch: current.view.task.ownerEpoch + 1,
        expectedRunId: current.run!.id,
        action: 'INTERRUPT',
      }),
    ).toThrow(expect.objectContaining({ code: 'STALE_STOP_TARGET' }));
    expect(snapshot(e)).toEqual(before);
    const issued = e.issue();
    e.engine.modelRelease({
      id: 'release-before-unknown',
      taskId: e.taskId,
      ownerEpoch: e.current().view.task.ownerEpoch,
      operationId: issued.execution!.operationId,
    });
    const operation = e.store.getRecord<any>('operation', issued.execution!.operationId)!;
    operation.status = 'UNKNOWN';
    e.store.putRecord('operation', operation.id, operation);
    const run = e.store.getRecord<UserRunRecord>('user-run', current.run!.id)!;
    run.state = 'PAUSED';
    e.store.putRecord('user-run', run.id, run);
    const unknown = snapshot(e);
    expect(() =>
      e.engine.userResume({
        taskId: e.taskId,
        runId: run.id,
        expectedRevision: e.current().view.task.revision,
      }),
    ).toThrow(expect.objectContaining({ code: 'UNRESOLVED_OPERATION' }));
    expect(snapshot(e)).toEqual(unknown);
  });
});
