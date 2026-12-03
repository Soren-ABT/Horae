import { describe, expect, it, vi } from 'vitest';
import { DesktopService } from '../packages/control/src/service.js';

// Scheduling-only fault fixtures: no business transition, model call, vault,
// storage or worker is simulated as successful. The real actor flow has its own
// control-reasoning tests. These snapshots expose only fields read by the pump.
type SchedulingView = {
  unit: { taskId: string; workUnitId: string; sourceRunId: string; epoch: number; state: string };
  run: { id: string; state: string };
  view: {
    task: {
      id: string;
      inputVersion: number;
      contractVersion: number;
      authorizationVersion: number;
      ownerEpoch: number;
      status: string;
    };
  };
};
type Wake = { result: SchedulingView; purpose: 'unit' | 'root' };
type SchedulingSurface = {
  stopping: boolean;
  jobs: Map<string, Promise<unknown>>;
  aborts: Map<
    string,
    {
      controller: AbortController;
      runId: string;
      modelTurns: Map<
        string,
        { operationId: string; workUnitId?: string; epoch?: number; abort?: () => void }
      >;
    }
  >;
  reasoningWakeups: Map<string, Map<string, Wake>>;
  reasoningPumps: Map<string, Promise<void>>;
  client: {
    request: (
      kind: string,
      input: { taskId: string; workUnitId: string },
    ) => Promise<SchedulingView>;
  };
  changed: () => void;
  scheduleUserTask: (view: SchedulingView['view'], modelAllowed: boolean, runId: string) => void;
  queueReasoningWake: (view: SchedulingView, purpose: Wake['purpose']) => void;
  pumpReasoning: (taskId: string) => Promise<void>;
  afterReasoningMutation: (method: string, input: unknown, view: SchedulingView) => Promise<void>;
};
const taskId = 'task';
const snapshot = (workUnitId: string, sourceRunId: string): SchedulingView => ({
  unit: { taskId, workUnitId, sourceRunId, epoch: 1, state: 'QUEUED' },
  run: { id: sourceRunId, state: 'ACTIVE' },
  view: {
    task: {
      id: taskId,
      inputVersion: 1,
      contractVersion: 1,
      authorizationVersion: 1,
      ownerEpoch: 1,
      status: 'READY',
    },
  },
});
function setup() {
  const original = snapshot('unit-a', 'run-a'),
    next = snapshot('unit-b', 'run-b');
  const cancelled = structuredClone(original);
  cancelled.unit.epoch = 2;
  cancelled.unit.state = 'CANCELLED';
  cancelled.run.state = 'STOPPED';
  const current = new Map([
    [original.unit.workUnitId, cancelled],
    [next.unit.workUnitId, next],
  ]);
  const request = vi.fn(async (_kind: string, input: { taskId: string; workUnitId: string }) => {
    const result = current.get(input.workUnitId);
    if (!result) throw new Error('UNIT_NOT_FOUND');
    return structuredClone(result);
  });
  const schedule = vi.fn();
  const service = Object.assign(Object.create(DesktopService.prototype) as SchedulingSurface, {
    stopping: false,
    jobs: new Map<string, Promise<unknown>>([[taskId, Promise.resolve()]]),
    aborts: new Map(),
    reasoningWakeups: new Map(),
    reasoningPumps: new Map(),
    client: { request },
    changed: vi.fn(),
    scheduleUserTask: schedule,
  });
  async function releaseBusyJob() {
    service.jobs.delete(taskId);
    for (
      let count = 0;
      count < 10 && (service.reasoningWakeups.size || service.reasoningPumps.size);
      count++
    ) {
      await service.pumpReasoning(taskId);
    }
    expect(service.reasoningWakeups.size).toBe(0);
    expect(service.reasoningPumps.size).toBe(0);
  }
  return { service, request, schedule, original, next, cancelled, current, releaseBusyJob };
}

describe('reasoning wakeup identities during host job retirement', () => {
  it('keeps the newer unit wake when an old start acknowledgement is replayed last', async () => {
    const s = setup();
    s.service.queueReasoningWake(s.next, 'unit');
    await s.service.afterReasoningMutation('desktop.startUserReasoning', {}, s.original);
    expect(s.request).not.toHaveBeenCalled();
    await s.releaseBusyJob();
    expect(s.schedule).toHaveBeenCalledExactlyOnceWith(s.next.view, true, s.next.run.id);
    expect(s.request.mock.calls.map(([, input]) => input.workUnitId)).toEqual(['unit-b', 'unit-a']);
  });
  it('drains an obsolete first wake without losing the current unit queued behind it', async () => {
    const s = setup();
    s.service.queueReasoningWake(s.original, 'unit');
    s.service.queueReasoningWake(s.next, 'unit');
    await s.releaseBusyJob();
    expect(s.schedule).toHaveBeenCalledExactlyOnceWith(s.next.view, true, s.next.run.id);
    expect(s.request.mock.calls.map(([, input]) => input.workUnitId)).toEqual(['unit-a', 'unit-b']);
  });
  it.each(['PAUSE', 'CANCEL'])(
    'does not let a historical %s acknowledgement delete or abort a newer frame',
    async (action) => {
      const s = setup(),
        controller = new AbortController();
      s.service.aborts.set(taskId, {
        controller,
        runId: s.next.run.id,
        modelTurns: new Map([
          ['operation-b', { operationId: 'operation-b', workUnitId: 'unit-b', epoch: 1 }],
        ]),
      });
      s.service.queueReasoningWake(s.next, 'unit');
      s.service.queueReasoningWake(s.original, 'unit');
      await s.service.afterReasoningMutation(
        'desktop.controlUserReasoning',
        {
          taskId,
          workUnitId: 'unit-a',
          expectedRevision: 1,
          expectedEpoch: 1,
          action,
        },
        s.cancelled,
      );
      expect(controller.signal.aborted).toBe(false);
      await s.releaseBusyJob();
      expect(s.schedule).toHaveBeenCalledExactlyOnceWith(s.next.view, true, s.next.run.id);
    },
  );
  it('aborts only the exact cancelled SDK frame and coalesces identical wake identities', async () => {
    const s = setup(),
      controller = new AbortController();
    s.service.aborts.set(taskId, {
      controller,
      runId: s.original.run.id,
      modelTurns: new Map([
        ['operation-a', { operationId: 'operation-a', workUnitId: 'unit-a', epoch: 1 }],
      ]),
    });
    s.service.queueReasoningWake(s.next, 'unit');
    s.service.queueReasoningWake(s.next, 'unit');
    await s.service.afterReasoningMutation(
      'desktop.controlUserReasoning',
      {
        taskId,
        workUnitId: 'unit-a',
        expectedRevision: 1,
        expectedEpoch: 1,
        action: 'CANCEL',
      },
      s.cancelled,
    );
    expect(controller.signal.aborted).toBe(true);
    await s.releaseBusyJob();
    expect(s.schedule).toHaveBeenCalledExactlyOnceWith(s.next.view, true, s.next.run.id);
  });
  it('cancels both seats from the old generation and preserves the commander operation', async () => {
    const s = setup(),
      a = vi.fn(),
      b = vi.fn(),
      commander = vi.fn();
    s.service.aborts.set(taskId, {
      runId: s.original.run.id,
      controller: new AbortController(),
      modelTurns: new Map([
        ['seat-a', { operationId: 'seat-a', workUnitId: 'unit-a', epoch: 1, abort: a }],
        ['seat-b', { operationId: 'seat-b', workUnitId: 'unit-a', epoch: 1, abort: b }],
        ['root', { operationId: 'root', abort: commander }],
      ]),
    });
    await s.service.afterReasoningMutation(
      'desktop.controlUserReasoning',
      {
        taskId,
        workUnitId: 'unit-a',
        expectedRevision: 1,
        expectedEpoch: 1,
        action: 'CANCEL',
      },
      s.cancelled,
    );
    expect(a).toHaveBeenCalledOnce();
    expect(b).toHaveBeenCalledOnce();
    expect(commander).not.toHaveBeenCalled();
  });
  it('does not use a historical start response to resume a paused durable run', async () => {
    const s = setup(),
      paused = structuredClone(s.original);
    paused.run.state = 'PAUSED';
    paused.unit.state = 'PAUSED';
    s.current.set('unit-a', paused);
    await s.service.afterReasoningMutation('desktop.startUserReasoning', {}, s.original);
    await s.releaseBusyJob();
    expect(s.schedule).not.toHaveBeenCalled();
  });
});
