import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Store } from '../packages/storage/src/index.js';
import {
  createSchedule,
  readSchedule,
  tickSchedules,
} from '../packages/kernel/src/schedule-state.js';

const opened = new Set<{ store: Store; directory: string }>();
afterEach(() => {
  for (const handle of opened) {
    handle.store.close();
    rmSync(handle.directory, { recursive: true, force: true });
  }
  opened.clear();
});

function open() {
  const directory = mkdtempSync(join(tmpdir(), 'horae-tick-'));
  const store = new Store(directory);
  opened.add({ store, directory });
  return store;
}

const start = new Date('2026-11-07T00:00:00.000Z');
const due = new Date('2026-11-07T00:06:00.000Z');

describe('schedule tick', () => {
  it('wakes a due schedule whose authorization still matches', () => {
    const store = open();
    createSchedule(
      store,
      { taskId: 'task-a', intervalMinutes: 5, maxRuns: 3, authorizationVersion: 4 },
      start,
    );
    const result = tickSchedules(store, due, () => 4);
    expect(result.wakes).toEqual([
      { taskId: 'task-a', scheduleId: 'schedule-task-a', runsUsed: 1 },
    ]);
    expect(result.paused).toEqual([]);
    expect(readSchedule(store, 'task-a')?.runsUsed).toBe(1);
  });

  it('pauses instead of firing when authorization changed', () => {
    const store = open();
    createSchedule(
      store,
      { taskId: 'task-a', intervalMinutes: 5, maxRuns: 3, authorizationVersion: 4 },
      start,
    );
    const result = tickSchedules(store, due, () => 5);
    expect(result.wakes).toEqual([]);
    expect(result.paused).toEqual(['task-a']);
    expect(readSchedule(store, 'task-a')?.state).toBe('PAUSED');
    expect(readSchedule(store, 'task-a')?.reason).toBe('AUTHORIZATION_CHANGED');
  });

  it('pauses when the task no longer exists and ignores schedules not yet due', () => {
    const store = open();
    createSchedule(
      store,
      { taskId: 'task-gone', intervalMinutes: 5, maxRuns: 2, authorizationVersion: 1 },
      start,
    );
    createSchedule(
      store,
      { taskId: 'task-later', intervalMinutes: 60, maxRuns: 2, authorizationVersion: 1 },
      start,
    );
    const result = tickSchedules(store, due, (taskId) => (taskId === 'task-gone' ? null : 1));
    expect(result.paused).toEqual(['task-gone']);
    expect(result.wakes).toEqual([]);
    expect(readSchedule(store, 'task-later')?.state).toBe('ACTIVE');
  });
});
