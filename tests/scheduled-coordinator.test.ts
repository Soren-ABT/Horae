import { describe, expect, it, vi } from 'vitest';
import { ScheduledCoordinator } from '../packages/control/src/scheduled-coordinator.js';
import type { ScheduledRun } from '../packages/contracts/src/scheduled-task.js';

const run = (id: string) => ({ id }) as ScheduledRun;
function deferred() {
  let release!: () => void;
  const work = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { work, release };
}

describe('scheduled launch ownership', () => {
  it('counts launches across passes and never dispatches the same identity twice', async () => {
    const barrier = deferred();
    const dispatch = vi.fn(() => barrier.work);
    const pending = [run('a'), run('b'), run('c')];
    const coordinator = new ScheduledCoordinator({
      scan: async () => pending,
      runningIds: () => [],
      dispatch,
      changed: () => {},
      maxConcurrent: 2,
    });
    await coordinator.wake();
    await coordinator.wake();
    expect(dispatch.mock.calls.map(([value]) => value.id)).toEqual(['a', 'b']);
    coordinator.stopAdmitting();
    let drained = false;
    const draining = coordinator.drain().then(() => {
      drained = true;
    });
    await Promise.resolve();
    expect(drained).toBe(false);
    barrier.release();
    await draining;
    await coordinator.wake();
    expect(dispatch).toHaveBeenCalledTimes(2);
  });

  it('waits for a scan already in flight and closes admission before it returns', async () => {
    const barrier = deferred();
    const dispatch = vi.fn();
    const coordinator = new ScheduledCoordinator({
      scan: async () => {
        await barrier.work;
        return [run('late')];
      },
      runningIds: () => [],
      dispatch,
      changed: () => {},
      maxConcurrent: 2,
    });
    void coordinator.wake();
    coordinator.stopAdmitting();
    let drained = false;
    const draining = coordinator.drain().then(() => {
      drained = true;
    });
    await Promise.resolve();
    expect(drained).toBe(false);
    barrier.release();
    await draining;
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('does not double-count a launch handed over to a running task', async () => {
    const barrier = deferred();
    const running = new Set(['a']);
    const dispatch = vi.fn(async (value: ScheduledRun) => {
      running.add(value.id);
      await barrier.work;
    });
    const coordinator = new ScheduledCoordinator({
      scan: async () => [run('a'), run('b')],
      runningIds: () => running,
      dispatch,
      changed: () => {},
      maxConcurrent: 2,
    });
    await coordinator.wake();
    await coordinator.wake();
    expect(dispatch.mock.calls.map(([value]) => value.id)).toEqual(['b']);
    coordinator.stopAdmitting();
    barrier.release();
    await coordinator.drain();
  });
});
