import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { Task } from '../packages/contracts/src/index.js';
import {
  applyTaskPlan,
  getTaskPlan,
  taskPlanAllowsEffects,
  taskPlanContext,
} from '../packages/kernel/src/task-plan-state.js';
import {
  executionEventRetentionPolicy,
  executionRecordRetentionPolicy,
  executionReceiptValueRetentionPolicy,
} from '../packages/kernel/src/retention-execution.js';
import { Store } from '../packages/storage/src/index.js';

it('binds effects to the approved plan revision and exact run while keeping todo identity', () => {
  const directory = mkdtempSync(join(tmpdir(), 'horae-task-plan-'));
  const store = new Store(directory);
  try {
    const task = {
      id: 'planner',
      revision: 1,
      status: 'READY',
      inputVersion: 1,
      contractVersion: 1,
      authorizationVersion: 1,
    } as Task;
    store.putRecord('task', task.id, task);
    store.putRecord('user-state', task.id, { runId: null });
    const start = vi.fn(() => {
      store.putRecord('user-state', task.id, { runId: 'authorized-plan-run' });
      store.putRecord('user-run', 'authorized-plan-run', {
        id: 'authorized-plan-run',
        taskId: task.id,
        state: 'ACTIVE',
      });
    });
    const authority = {
      taskId: task.id,
      expectedInputVersion: 1,
      expectedContractVersion: 1,
      expectedAuthorizationVersion: 1,
    };
    const command = (input: Record<string, unknown>) =>
      store.transaction(() => applyTaskPlan(store, start, { ...authority, ...input }));
    expect(taskPlanAllowsEffects(store, task)).toBe(true);
    const draft = command({
      action: 'EDIT',
      expectedVersion: 0,
      summary: 'Find facts',
      items: ['Collect'],
    });
    expect(taskPlanAllowsEffects(store, task)).toBe(false);
    expect(() =>
      command({
        action: 'START',
        expectedVersion: draft.version,
        expectedRevision: 1,
        maxSteps: 2,
      }),
    ).toThrow(/批准/);
    expect(start).not.toHaveBeenCalled();
    const first = command({
      action: 'APPROVE',
      expectedVersion: draft.version,
      expectedRevision: 1,
    });
    expect(taskPlanAllowsEffects(store, task)).toBe(false);
    const updated = command({
      action: 'EDIT',
      expectedVersion: first.version,
      summary: 'Find new facts',
      items: ['Check', 'Collect'],
    });
    expect(updated.items[1]?.id).toBe(draft.items[0]?.id);
    expect(updated.approvedRevision).toBeNull();
    expect(() =>
      command({
        action: 'START',
        expectedVersion: updated.version,
        expectedRevision: 1,
        maxSteps: 2,
      }),
    ).toThrow(/更新/);
    const ready = command({
      action: 'APPROVE',
      expectedVersion: updated.version,
      expectedRevision: 2,
    });
    expect(taskPlanContext(store, task)).toMatchObject({ phase: 'PLANNING', revision: 2 });
    const active = command({
      action: 'START',
      expectedVersion: ready.version,
      expectedRevision: 2,
      maxSteps: 2,
    });
    expect(active.runId).toBe('authorized-plan-run');
    expect(start).toHaveBeenCalledOnce();
    expect(taskPlanContext(store, task)).toMatchObject({ phase: 'EXECUTING', revision: 2 });
    const progress = command({
      action: 'SET_ITEM',
      expectedVersion: active.version,
      expectedRevision: 2,
      itemId: updated.items[1]!.id,
      status: 'DONE',
    });
    expect(getTaskPlan(store, { taskId: task.id })).toEqual(progress);
    expect(progress.items[1]?.status).toBe('DONE');
    expect(executionRecordRetentionPolicy('task-plan', task.id, progress)).toBeDefined();
    expect(executionReceiptValueRetentionPolicy(progress)).toBeDefined();
    for (const event of store.events(task.id))
      expect(executionEventRetentionPolicy(event.type, event.payload)).toBeDefined();
    expect(taskPlanAllowsEffects(store, { ...task, authorizationVersion: 2 })).toBe(false);
    store.putRecord('user-state', task.id, { runId: 'unrelated-run' });
    expect(taskPlanAllowsEffects(store, task)).toBe(false);
  } finally {
    store.close();
    const target = realpathSync(directory);
    if (
      dirname(target) !== realpathSync(tmpdir()) ||
      !basename(target).startsWith('horae-task-plan-')
    )
      throw new Error('UNSAFE_TEST_CLEANUP');
    rmSync(target, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
