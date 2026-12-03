import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Store } from '../packages/storage/src/index.js';
import {
  advanceSchedule,
  createSchedule,
  dueSchedules,
  readSchedule,
  transitionSchedule,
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
  const directory = mkdtempSync(join(tmpdir(), 'horae-schedule-'));
  const store = new Store(directory);
  opened.add({ store, directory });
  return store;
}

const start = new Date('2026-11-07T00:00:00.000Z');
const codeOf = (run: () => unknown): string => {
  try {
    run();
  } catch (error) {
    return (error as { code?: string }).code ?? 'NO_CODE';
  }
  return 'NO_ERROR';
};

describe('schedule state', () => {
  it('creates an active schedule due after its interval', () => {
    const store = open();
    const schedule = createSchedule(
      store,
      { taskId: 'task-s', intervalMinutes: 30, maxRuns: 3, authorizationVersion: 2 },
      start,
    );
    expect(schedule.state).toBe('ACTIVE');
    expect(schedule.nextAt).toBe('2026-11-07T00:30:00.000Z');
    expect(readSchedule(store, 'task-s')?.maxRuns).toBe(3);
  });

  it('refuses a second active schedule for the same task', () => {
    const store = open();
    createSchedule(
      store,
      { taskId: 'task-s', intervalMinutes: 30, maxRuns: 3, authorizationVersion: 2 },
      start,
    );
    expect(
      codeOf(() =>
        createSchedule(
          store,
          { taskId: 'task-s', intervalMinutes: 30, maxRuns: 3, authorizationVersion: 2 },
          start,
        ),
      ),
    ).toBe('SCHEDULE_EXISTS');
  });

  it('reports due schedules only when the authorization still matches', () => {
    const store = open();
    createSchedule(
      store,
      { taskId: 'task-s', intervalMinutes: 5, maxRuns: 2, authorizationVersion: 2 },
      start,
    );
    const early = new Date('2026-11-07T00:04:00.000Z');
    const late = new Date('2026-11-07T00:06:00.000Z');
    expect(dueSchedules(store, early, 2)).toHaveLength(0);
    expect(dueSchedules(store, late, 2)).toHaveLength(1);
    expect(dueSchedules(store, late, 3)).toHaveLength(0);
  });

  it('exhausts itself after the run allowance', () => {
    const store = open();
    createSchedule(
      store,
      { taskId: 'task-s', intervalMinutes: 5, maxRuns: 2, authorizationVersion: 2 },
      start,
    );
    const first = advanceSchedule(store, 'task-s', new Date('2026-11-07T00:05:00.000Z'));
    expect(first.runsUsed).toBe(1);
    expect(first.state).toBe('ACTIVE');
    const second = advanceSchedule(store, 'task-s', new Date('2026-11-07T00:10:00.000Z'));
    expect(second.runsUsed).toBe(2);
    expect(second.state).toBe('EXHAUSTED');
    expect(second.reason).toBe('RUN_LIMIT_REACHED');
    expect(
      codeOf(() => advanceSchedule(store, 'task-s', new Date('2026-11-07T00:15:00.000Z'))),
    ).toBe('SCHEDULE_NOT_ACTIVE');
  });

  it('cancels and reports a missing schedule', () => {
    const store = open();
    createSchedule(
      store,
      { taskId: 'task-s', intervalMinutes: 5, maxRuns: 2, authorizationVersion: 2 },
      start,
    );
    const cancelled = transitionSchedule(
      store,
      'task-s',
      'CANCELLED',
      'USER_CANCELLED',
      new Date('2026-11-07T00:01:00.000Z'),
    );
    expect(cancelled.state).toBe('CANCELLED');
    expect(codeOf(() => transitionSchedule(store, 'task-x', 'PAUSED', null, start))).toBe(
      'SCHEDULE_NOT_FOUND',
    );
  });
});
