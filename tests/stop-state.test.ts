import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openStore, type Store } from '../packages/storage/src/index.js';
import { readStopState } from '../packages/kernel/src/stop-state.js';

const opened: Store[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const store of opened.splice(0)) {
    const directory = resolve(store.dataDir);
    store.close();
    if (
      dirname(directory) !== resolve(tmpdir()) ||
      !basename(directory).startsWith('horae-stop-read-')
    )
      throw new Error('UNSAFE_TEST_CLEANUP');
    rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
function fixture() {
  const store = openStore(mkdtempSync(join(tmpdir(), 'horae-stop-read-')));
  opened.push(store);
  const id = randomUUID();
  return { store, owner: { id, epoch: store.claimOwner(id, Date.now(), 60_000) } };
}

describe('shutdown inventory reads', () => {
  it('preserves full unresolved identities, ordering and missing-state execution debts', () => {
    const { store, owner } = fixture();
    store.transaction(() => {
      for (const id of ['b', 'a'])
        store.putRecord('task', id, { id, status: 'READY', frontier: {} });
      for (const [id, status] of [
        ['p-a', 'UNKNOWN'],
        ['p-b', 'ADMITTED'],
        ['p-c', 'DISPATCHED'],
        ['p-d', 'SUCCEEDED'],
        ['p-e', 'FAILED'],
      ])
        store.putRecord('operation', id!, { id, status });
      for (const [id, state] of [
        ['j-a', 'CLEANED'],
        ['j-b', 'UNKNOWN'],
        ['j-c', 'RUNNING'],
        ['j-d', null],
        ['j-e', undefined],
        ['j-f', 'future-state'],
      ])
        store.putRecord('execution-job', id as string, { id, state });
    });
    const network = vi.fn(() => {
      expect(store.db.inTransaction).toBe(true);
      return ['net-original'];
    });
    expect(readStopState(store, owner, network)).toEqual({
      tasks: [
        { id: 'a', status: 'READY' },
        { id: 'b', status: 'READY' },
      ],
      unresolvedOperationIds: [
        'p-a',
        'p-b',
        'p-c',
        'j-b',
        'j-c',
        'j-d',
        'j-e',
        'j-f',
        'net-original',
      ],
    });
    expect(network).toHaveBeenCalledTimes(1);
  });

  it('recognizes a stopped chat with a saved message and keeps active executions in the shutdown inventory', () => {
    const { store, owner } = fixture();
    store.putRecord('task', 'chat', { id: 'chat', status: 'BLOCKED' });
    store.putRecord('user-state', 'chat', { runId: 'r' });
    store.putRecord('user-run', 'r', { state: 'STOPPED' });
    store.putRecord('user-inbox', 'draft', { receipt: { taskId: 'chat', status: 'QUEUED' } });
    const inventory = () => readStopState(store, owner, () => []);
    expect(inventory().tasks[0]?.idleUserChat).toBe(true);
    store.putRecord('user-run', 'r', { state: 'PAUSED' });
    expect(inventory().tasks[0]?.idleUserChat).toBe(true);
    store.putRecord('user-run', 'r', { state: 'ACTIVE' });
    expect(inventory().tasks[0]?.idleUserChat).toBeUndefined();
    store.putRecord('user-run', 'r', { state: 'STOPPED' });
    store.putRecord('operation', 'op', { id: 'op', taskId: 'chat', status: 'DISPATCHED' });
    expect(inventory().tasks[0]?.idleUserChat).toBeUndefined();
    expect(inventory().unresolvedOperationIds).toEqual(['op']);
    store.putRecord('operation', 'op', { id: 'op', taskId: 'chat', status: 'UNKNOWN' });
    expect(inventory().tasks[0]?.idleUserChat).toBe(true);
    expect(inventory().unresolvedOperationIds).toEqual(['op']);
  });

  it('uses partial indexes and iterates metadata without loading completed operation histories', () => {
    const { store, owner } = fixture();
    store.transaction(() => {
      for (let index = 0; index < 2000; index++) {
        store.putRecord('operation', `old-${index}`, { id: `old-${index}`, status: 'SUCCEEDED' });
        store.putRecord('execution-job', `old-${index}`, { id: `old-${index}`, state: 'CLEANED' });
      }
      store.putRecord('operation', 'pending', { id: 'pending', status: 'UNKNOWN' });
      store.putRecord('execution-job', 'running', { id: 'running', state: 'RUNNING' });
    });
    vi.spyOn(store, 'listRecords').mockImplementation(() => {
      throw new Error('FULL_RECORD_ARRAY');
    });
    const prepare = store.db.prepare.bind(store.db);
    const queries: string[] = [];
    vi.spyOn(store.db, 'prepare').mockImplementation((sql: string) => {
      if (sql.startsWith('SELECT json FROM records')) queries.push(sql);
      return prepare(sql);
    });
    expect(readStopState(store, owner, () => []).unresolvedOperationIds).toEqual([
      'pending',
      'running',
    ]);
    const plans = queries
      .filter((sql) => !sql.includes("kind='task'"))
      .map((sql) => JSON.stringify(prepare(`EXPLAIN QUERY PLAN ${sql}`).all()));
    expect(plans).toHaveLength(2);
    expect(plans[0]).toContain('records_stop_operations');
    expect(plans[1]).toContain('records_stop_executions');
    expect(plans.join(' ')).not.toContain('TEMP B-TREE');
  });

  it('reflects state transitions and rolls index membership back with the authoritative records', () => {
    const { store, owner } = fixture();
    store.putRecord('operation', 'op', { id: 'op', status: 'UNKNOWN' });
    expect(() =>
      store.transaction(() => {
        store.putRecord('operation', 'op', { id: 'op', status: 'SUCCEEDED' });
        store.putRecord('execution-job', 'job', { id: 'job', state: 'RUNNING' });
        throw new Error('ROLLBACK');
      }),
    ).toThrow('ROLLBACK');
    expect(readStopState(store, owner, () => []).unresolvedOperationIds).toEqual(['op']);
    store.putRecord('operation', 'op', { id: 'op', status: 'SUCCEEDED' });
    expect(readStopState(store, owner, () => []).unresolvedOperationIds).toEqual([]);
  });

  it('checks the writer fence before querying released network state', () => {
    const { store, owner } = fixture();
    const network = vi.fn(() => []);
    expect(() => readStopState(store, { ...owner, epoch: owner.epoch + 1 }, network)).toThrow();
    expect(network).not.toHaveBeenCalled();
    expect(store.db.inTransaction).toBe(false);
  });
});
