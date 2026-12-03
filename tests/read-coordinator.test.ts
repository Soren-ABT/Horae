import { describe, expect, it, vi } from 'vitest';
import { ReadCoordinator } from '../apps/desktop/src/renderer/read-coordinator.js';

describe('resource read lifecycle', () => {
  it('publishes slow reads under periodic invalidation and coalesces the next attempt', async () => {
    vi.useFakeTimers();
    let inFlight = 0,
      maximum = 0,
      sequence = 0;
    const applied: number[] = [];
    const read = vi.fn(
      () =>
        new Promise<number>((resolve) => {
          inFlight++;
          maximum = Math.max(maximum, inFlight);
          setTimeout(() => {
            inFlight--;
            resolve(++sequence);
          }, 8000);
        }),
    );
    const coordinator = new ReadCoordinator(read, (value) => applied.push(value));
    const timer = setInterval(() => void coordinator.refresh(), 5000);
    try {
      void coordinator.refresh();
      await vi.advanceTimersByTimeAsync(24000);
      expect(applied).toEqual([1, 2, 3]);
      expect(maximum).toBe(1);
      expect(read).toHaveBeenCalledTimes(4);
      coordinator.dispose();
      await vi.advanceTimersByTimeAsync(16000);
      expect(applied).toEqual([1, 2, 3]);
      expect(read).toHaveBeenCalledTimes(4);
    } finally {
      clearInterval(timer);
      coordinator.dispose();
      vi.useRealTimers();
    }
  });

  it('does not commit late results after a resource scope has been disposed', async () => {
    let finish!: (value: string) => void;
    const apply = vi.fn();
    const old = new ReadCoordinator(
      () =>
        new Promise<string>((resolve) => {
          finish = resolve;
        }),
      apply,
    );
    const work = old.refresh();
    await Promise.resolve();
    old.dispose();
    const current = new ReadCoordinator(async () => 'new task', apply);
    await current.refresh();
    finish('old task');
    await work;
    expect(apply.mock.calls).toEqual([['new task']]);
  });

  it('isolates failed resources and can refresh them again', async () => {
    const healthyApply = vi.fn(),
      retriedApply = vi.fn();
    const read = vi
      .fn()
      .mockRejectedValueOnce(new Error('directory unavailable'))
      .mockResolvedValue('recovered');
    const failed = new ReadCoordinator(read, retriedApply);
    const healthy = new ReadCoordinator(async () => 'snapshot', healthyApply);
    await Promise.allSettled([failed.refresh(), healthy.refresh()]);
    expect(healthyApply).toHaveBeenCalledWith('snapshot');
    await failed.refresh();
    expect(retriedApply).toHaveBeenCalledWith('recovered');
  });

  it("does not surface a disposed scope's late failure in the new scope", async () => {
    let reject!: (reason: Error) => void;
    const coordinator = new ReadCoordinator(
      () =>
        new Promise<string>((_resolve, fail) => {
          reject = fail;
        }),
      vi.fn(),
    );
    const work = coordinator.refresh();
    await Promise.resolve();
    coordinator.dispose();
    reject(new Error('old task failed'));
    await expect(work).resolves.toBeUndefined();
  });
});
