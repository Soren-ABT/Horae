import { describe, expect, it, vi } from 'vitest';
import { PanelReadOwner } from '../apps/desktop/src/renderer/panel-read-owner.js';

describe('selected panel read lifetime', () => {
  it('publishes an eight-second read despite five-second invalidations, with one request in flight', async () => {
    vi.useFakeTimers();
    const owner = new PanelReadOwner<number>();
    let started = 0,
      active = 0,
      maximum = 0;
    const values: number[] = [];
    const read = async () => {
      const id = ++started;
      maximum = Math.max(maximum, ++active);
      await new Promise((resolve) => setTimeout(resolve, 8_000));
      active--;
      return id;
    };
    const refresh = () =>
      owner.select(
        'task-A:changes',
        read,
        (value) => values.push(value),
        () => {},
      );
    const timer = setInterval(() => void refresh(), 5_000);
    try {
      void refresh();
      await vi.advanceTimersByTimeAsync(8_000);
      expect(values).toEqual([1]);
      await vi.advanceTimersByTimeAsync(8_000);
      expect(values).toEqual([1, 2]);
      expect(maximum).toBe(1);
      clearInterval(timer);
      owner.dispose();
      await vi.advanceTimersByTimeAsync(8_000);
      expect(values).toEqual([1, 2]);
      expect(active).toBe(0);
    } finally {
      clearInterval(timer);
      owner.dispose();
      vi.useRealTimers();
    }
  });

  it('ignores a previous file or task and suppresses failures after unmount', async () => {
    const owner = new PanelReadOwner<string>(),
      values: string[] = [],
      failures: unknown[] = [];
    let resolveA!: (value: string) => void,
      resolveB!: (value: string) => void,
      rejectC!: (error: Error) => void;
    const old = owner.select(
      'task-A:revision-A:file-A',
      () =>
        new Promise<string>((resolve) => {
          resolveA = resolve;
        }),
      (value) => values.push(value),
      (error) => failures.push(error),
    );
    await Promise.resolve();
    const next = owner.select(
      'task-B:revision-B:file-B',
      () =>
        new Promise<string>((resolve) => {
          resolveB = resolve;
        }),
      (value) => values.push(value),
      (error) => failures.push(error),
    );
    await Promise.resolve();
    resolveA('old task bytes');
    await old;
    expect(values).toEqual([]);
    resolveB('selected task bytes');
    await next;
    expect(values).toEqual(['selected task bytes']);
    const closed = owner.select(
      'task-B:revision-B:file-C',
      () =>
        new Promise<string>((_resolve, reject) => {
          rejectC = reject;
        }),
      (value) => values.push(value),
      (error) => failures.push(error),
    );
    await Promise.resolve();
    owner.dispose();
    rejectC(new Error('late file read failure'));
    await closed;
    expect(values).toEqual(['selected task bytes']);
    expect(failures).toEqual([]);
  });
});
