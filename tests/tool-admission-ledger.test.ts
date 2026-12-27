import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { orderedTaskTools } from '../packages/kernel/src/task-read-ledger.js';
import type { UserToolRequest } from '../packages/contracts/src/user-task.js';
import { addBranchProject, branchFixture, proposal } from './helpers/backend-branches.js';

function pending(request: UserToolRequest) {
  return ['QUEUED', 'DISPATCHED', 'RECOVERY_REQUIRED'].includes(request.state);
}

it('selects exactly the pending root tools in ledger order, including in-flight changes and rollback', () => {
  const { store, taskId, close } = branchFixture();
  try {
    function put(
      id: string,
      state: UserToolRequest['state'],
      sourceTurnId: string,
      batchIndex?: number,
      task = taskId,
    ) {
      store.putRecord('user-tool-request', id, {
        id,
        taskId: task,
        state,
        sourceTurnId,
        ...(batchIndex === undefined ? {} : { batchIndex }),
      });
    }
    store.putRecord('user-turn', 'turn-a', { taskId, ordinal: 2 });
    store.putRecord('user-turn', 'turn-z', { taskId, ordinal: 1 });
    put('missing-turn', 'RECOVERY_REQUIRED', 'no-turn');
    put('first', 'DISPATCHED', 'turn-z', 1);
    put('second', 'QUEUED', 'turn-z', 1);
    put('third', 'QUEUED', 'turn-a');
    put('fourth', 'QUEUED', 'turn-a', 2);
    put('scoped', 'DISPATCHED', 'turn-a', 1);
    store.putRecord('cluster-tool-scope', 'scoped', { scopeId: 'worker' });
    put('other-task', 'QUEUED', 'turn-a', 1, 'unrelated');
    for (const state of ['SUCCEEDED', 'FAILED', 'STALE', 'CANCELLED'] as const) {
      put(state, state, 'turn-a');
    }
    const read = () => {
      const pendingRows = orderedTaskTools(store, taskId, 'pending');
      expect(pendingRows).toEqual(orderedTaskTools(store, taskId).filter(pending));
      return pendingRows.map((row) => row.id);
    };
    const original = ['missing-turn', 'first', 'second', 'third', 'fourth'];
    expect(read()).toEqual(original);
    expect(() =>
      store.transaction(() => {
        put('first', 'SUCCEEDED', 'turn-z', 1);
        put('fourth', 'CANCELLED', 'turn-a', 2);
        put('sixth', 'RECOVERY_REQUIRED', 'turn-z', 0);
        expect(read()).toEqual(['missing-turn', 'sixth', 'second', 'third']);
        throw Error('ROLLBACK');
      }),
    ).toThrow('ROLLBACK');
    expect(read()).toEqual(original);
    expect(orderedTaskTools(store, taskId)).toHaveLength(9);
  } finally {
    close();
  }
});

it('plans and releases one read among 999 settled large tool records using the existing state index', () => {
  const e = branchFixture();
  const { store, taskId, engine } = e;
  try {
    addBranchProject(e);
    e.start();
    e.settle(e.issue(), {
      ...proposal('tool'),
      tool: {
        name: 'project.read',
        arguments: { path: 'facts.txt', offsetBytes: 0, maxBytes: 128 },
      },
    });
    const [queued] = orderedTaskTools(store, taskId);
    const content = 'x'.repeat(8192);
    store.putRecords(
      Array.from({ length: 999 }, (_, i) => {
        const id = 'archived-' + i;
        return {
          kind: 'user-tool-request',
          id,
          value: {
            ...queued,
            id,
            state: 'SUCCEEDED',
            sourceTurnId: 'past-' + i,
            call: {
              name: 'workspace.edit',
              arguments: { edits: [{ op: 'write', path: 'old', content }] },
            },
          },
        };
      }),
    );
    const all = () => orderedTaskTools(store, taskId);
    const before = () => all().filter(pending);
    const after = () => orderedTaskTools(store, taskId, 'pending');
    expect(all()).toHaveLength(1000);
    expect(before()).toEqual([queued]);
    expect(after()).toHaveLength(1);
    expect(after()).toEqual(before());
    if (process.env.HORAE_TOOL_LEDGER_BENCH === '1') {
      const sample = (read: typeof after) => {
        const start = performance.now();
        const count = read().length;
        const duration = performance.now() - start;
        expect(count).toBe(1);
        return duration;
      };
      const full: number[] = [],
        indexed: number[] = [];
      for (let i = 0; i < 21; i++) {
        if (i % 2) full.push(sample(before));
        indexed.push(sample(after));
        if (!(i % 2)) full.push(sample(before));
      }
      const stats = (values: number[]) => {
        values.sort((a, b) => a - b);
        return { samples: values.length, p50Ms: values[10], p95Ms: values[19] };
      };
      console.log(JSON.stringify({ full: stats(full), indexed: stats(indexed) }));
    }
    const spy = vi.spyOn(store.db, 'prepare');
    const lane = engine.userToolBatch({ id: randomUUID(), taskId, ownerEpoch: e.owner.epoch });
    expect(lane.members.map((m) => m.requestId)).toEqual([queued!.id]);
    expect(e.release().released).toBe(true);
    const queries = spy.mock.calls
      .map(([sql]) => sql)
      .filter((sql) => sql.includes('INDEXED BY records_by_state'));
    spy.mockRestore();
    expect(queries.length).toBeGreaterThanOrEqual(2);
    const plan = store.db.prepare('EXPLAIN QUERY PLAN ' + queries[0]).all(taskId, taskId);
    expect(JSON.stringify(plan)).toMatch(/SEARCH r USING INDEX records_by_state/);
    expect(after()).toEqual(before());
    expect(after()[0]!.state).toBe('DISPATCHED');
  } finally {
    vi.restoreAllMocks();
    e.close();
  }
});
