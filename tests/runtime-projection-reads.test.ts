import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ArtifactStore, openStore, type Store } from '../packages/storage/src/index.js';
import {
  installRuntimeReadIndexes,
  rebuildRuntimeSemanticCalls,
} from '../packages/storage/src/runtime-read-indexes.js';
import { RuntimeAuthority } from '../packages/kernel/src/runtime-state.js';
import { RuntimeProjectionReads } from '../packages/kernel/src/runtime-projection-reads.js';
import { ExecutionAuthority } from '../packages/kernel/src/execution-state.js';

const fixtures: Array<{ directory: string; store: Store; artifacts: ArtifactStore }> = [];
function setup() {
  const directory = mkdtempSync(join(tmpdir(), 'horae-runtime-reads-'));
  const store = openStore(directory),
    artifacts = new ArtifactStore(directory);
  store.transaction(() => installRuntimeReadIndexes(store.db));
  const fixture = { directory, store, artifacts };
  fixtures.push(fixture);
  return {
    ...fixture,
    runtime: new RuntimeAuthority(store, artifacts),
    reads: new RuntimeProjectionReads(store),
  };
}
afterEach(() => {
  vi.restoreAllMocks();
  for (const f of fixtures.splice(0)) {
    f.artifacts.close();
    f.store.close();
    expect(dirname(resolve(f.directory))).toBe(resolve(tmpdir()));
    expect(basename(f.directory).startsWith('horae-runtime-reads-')).toBe(true);
    rmSync(f.directory, { recursive: true, force: true });
  }
});
function seed(store: Store, runtime: RuntimeAuthority) {
  runtime.create('selected', 'SINGLE');
  const state = store.getRecord<any>('single-runtime', 'selected');
  state.runId = 'current';
  store.putRecord('single-runtime', 'selected', state);
  store.putRecord('task', 'selected', { id: 'selected', budgetUnit: 'microUSD' });
  store.transaction(() => {
    for (let n = 0; n < 300; n++) {
      const id = String(n).padStart(3, '0'),
        taskId = n < 17 ? 'selected' : 'unrelated',
        runId = n < 16 ? 'current' : 'past';
      store.putRecord('context-job', 'job-' + id, {
        id: 'job-' + id,
        consumer: { taskId, runId, scopeId: null },
        state: n % 2 ? 'COMPLETE' : 'MODEL_RUNNING',
        calls: n + 1,
        auxiliaryCalls: n % 3,
        readBytes: n * 5,
        reads: [1, 2],
        reason: null,
        proposalHash: null,
      });
      store.putRecord('operation', 'op-' + id, {
        id: 'op-' + id,
        taskId,
        actualCost: n + 1,
        status: n % 2 ? 'SUCCEEDED' : 'UNKNOWN',
      });
      store.putRecord('model-execution', 'op-' + id, { taskId, contextJobId: 'job-' + id });
      store.putRecord('context-reading', 'read-' + id, {
        id: 'read-' + id,
        taskId,
        runId,
        documentId: 'doc-' + id,
        scopeId: null,
        consumer: 'context',
        deliveredBytes: n,
        totalBytes: 1000,
        coverageComplete: false,
        analysisReportedComplete: false,
        allPagesHaveText: false,
      });
      store.putRecord('context-reading-plan', 'plan-' + id, {
        id: 'plan-' + id,
        consumer: { taskId, runId, scopeId: null },
        documentId: 'doc-' + id,
        state: 'ACTIVE',
        units: [{ delivered: true, status: 'UNRESOLVED' }],
        reason: null,
      });
      store.putRecord('context-semantic-index', 'index-' + id, {
        id: 'index-' + id,
        calls: n < 14 ? ['op-000', 'op-299', 'op-299', 'missing'] : ['op-299'],
        status: 'READY',
        blocks: n,
        indexedBytes: 100,
        elapsedMs: n,
      });
    }
  });
}
describe('current-run runtime projection and complete execution inventory', () => {
  it('drives the operation join from current jobs despite ten thousand past operations', () => {
    const { store, runtime, reads } = setup();
    seed(store, runtime);
    store.transaction(() => {
      for (let n = 0; n < 10000; n++)
        store.putRecord('operation', `past-${n}`, {
          id: `past-${n}`,
          taskId: 'selected',
          actualCost: 1,
        });
    });
    const prepare = vi.spyOn(store.db, 'prepare');
    expect(reads.operations('selected', 'current')).toHaveLength(16);
    const sql = prepare.mock.calls.find(([sql]) => sql.includes('SELECT DISTINCT o.id,o.json'))![0];
    prepare.mockRestore();
    const plan = store.db
      .prepare(`EXPLAIN QUERY PLAN ${sql}`)
      .all('selected', 'current', 'selected');
    const text = JSON.stringify(plan);
    for (const index of [
      'records_context_job_consumer_run',
      'records_model_context_job',
      'records_operation_task_identity',
    ])
      expect(text).toMatch(new RegExp(`SEARCH.*${index}`));
    expect(text).not.toMatch(/SCAN [jeo](?: |")/);
  });
  it('keeps JSON operation identity for membership and record-key identity for shared-index billing', () => {
    const { store, reads } = setup();
    store.putRecord('context-job', 'job-record', {
      id: 'logical-job',
      consumer: { taskId: 'selected', runId: 'current' },
    });
    store.putRecord('model-execution', 'logical-operation', { contextJobId: 'logical-job' });
    const operation = { id: 'logical-operation', taskId: 'selected', actualCost: 7 };
    store.putRecord('operation', 'operation-record', operation);
    expect(reads.operations('selected', 'current')).toEqual([operation]);
    const costs = reads.costs(
      [operation as any],
      [
        {
          id: 'index',
          status: 'COMPLETE',
          blocks: 1,
          indexedBytes: 1,
          calls: ['logical-operation', 'operation-record'],
        },
      ],
    );
    expect(costs.get('logical-operation') ?? 0).toBe(0);
    expect(costs.get('operation-record')).toBe(7);
  });
  it('preserves full cost/accounting and id tails while avoiding unrelated materialization and N+1 execution reads', () => {
    const { store, runtime, reads } = setup();
    seed(store, runtime);
    const jobs = store
      .listRecords<any>('context-job')
      .filter((j) => j.consumer.taskId === 'selected' && j.consumer.runId === 'current');
    const ids = new Set(jobs.map((j) => j.id));
    const operations = store
      .listRecords<any>('operation')
      .filter(
        (o) =>
          o.taskId === 'selected' &&
          ids.has(store.getRecord<any>('model-execution', o.id)?.contextJobId ?? ''),
      );
    const oldReading = store
      .listRecords<any>('context-reading')
      .filter((r) => r.taskId === 'selected' && r.runId === 'current')
      .slice(-12);
    const oldIndexes = store
      .listRecords<any>('context-semantic-index')
      .filter((index) => index.calls.some((id: string) => operations.some((o) => o.id === id)))
      .slice(-8);
    const oldSpent = oldIndexes.map((index) =>
      index.calls.reduce(
        (sum: number, id: string) => sum + (store.getRecord<any>('operation', id)?.actualCost ?? 0),
        0,
      ),
    );
    const get = vi.spyOn(store, 'getRecord');
    vi.spyOn(store, 'listRecords').mockImplementation(() => {
      throw new Error('Global JSON materialization is forbidden');
    });
    const projection = runtime.projection('selected')!;
    expect(reads.jobs('selected', 'current')).toEqual(jobs);
    expect(reads.operations('selected', 'current')).toEqual(operations);
    expect(projection.contextManagement).toMatchObject({
      calls: jobs.reduce((n, j) => n + j.calls + j.auxiliaryCalls, 0),
      spent: 136,
      unit: 'microUSD',
    });
    expect(projection.contextManagement!.jobs.map((j) => j.id)).toEqual(
      jobs.slice(-12).map((j) => j.id),
    );
    expect(projection.reading!.map((r) => r.id)).toEqual(oldReading.map((r) => r.id));
    expect(projection.readingPlans).toHaveLength(16);
    expect(projection.semanticIndexes!.map((index) => index.id)).toEqual(
      oldIndexes.map((index) => index.id),
    );
    expect(projection.semanticIndexes!.map((index) => index.spent)).toEqual(oldSpent);
    expect(oldSpent).toEqual(Array(8).fill(601));
    expect(get.mock.calls.filter(([kind]) => kind === 'model-execution')).toHaveLength(0);
    expect(get.mock.calls.filter(([kind]) => kind === 'operation')).toHaveLength(0);
    const plan = store.db
      .prepare(
        "EXPLAIN QUERY PLAN SELECT json FROM records INDEXED BY records_context_job_consumer_run WHERE kind='context-job' AND json_extract(json,'$.consumer.taskId')=? AND json_extract(json,'$.consumer.runId') IS ? ORDER BY id",
      )
      .all('selected', 'current');
    expect(JSON.stringify(plan)).toMatch(/SEARCH.*records_context_job_consumer_run/);
  });
  it('keeps every pending execution and the original createdAt/locale id ordering', () => {
    const { store, artifacts } = setup();
    const jobs = [
      { id: 'z', taskId: 'selected', state: 'UNKNOWN', createdAt: '2026-01-02' },
      { id: 'a', taskId: 'selected', state: 'CLEANED', createdAt: '2026-01-01' },
      { id: '中', taskId: 'selected', state: 'RUNNING', createdAt: '2026-01-02' },
    ];
    store.transaction(() => {
      for (const job of jobs) store.putRecord('execution-job', job.id, job);
      for (let n = 0; n < 300; n++)
        store.putRecord('execution-job', 'other-' + n, {
          id: 'other-' + n,
          taskId: 'other',
          state: 'UNKNOWN',
          createdAt: '2026-01-01',
        });
    });
    vi.spyOn(store, 'listRecords').mockImplementation(() => {
      throw new Error('No global execution read');
    });
    const authority = new ExecutionAuthority(store, artifacts);
    const expected = [...jobs].sort(
      (a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
    );
    expect(authority.jobs('selected')).toEqual(expected);
    expect(authority.pending('selected')).toEqual(expected.filter((j) => j.state !== 'CLEANED'));
  });
  it('maintains reverse semantic edges across raw SQL id/kind changes, duplicate calls, failed writes, and rebuild', () => {
    const { store } = setup();
    const edges = () =>
      store.db
        .prepare(
          'SELECT index_record_id,operation_id FROM runtime_semantic_calls ORDER BY index_record_id,operation_id',
        )
        .all();
    store.db
      .prepare("INSERT INTO records(kind,id,json) VALUES('context-semantic-index',?,?)")
      .run('record-key', JSON.stringify({ id: 'json-id', calls: ['a', 'a', 'b'] }));
    expect(edges()).toEqual([
      { index_record_id: 'record-key', operation_id: 'a' },
      { index_record_id: 'record-key', operation_id: 'b' },
    ]);
    store.db
      .prepare(
        "UPDATE records SET id='renamed',json=? WHERE kind='context-semantic-index' AND id='record-key'",
      )
      .run(JSON.stringify({ id: 'other-json-id', calls: ['c'] }));
    expect(edges()).toEqual([{ index_record_id: 'renamed', operation_id: 'c' }]);
    store.db.exec(
      "CREATE TRIGGER fail_runtime_edge BEFORE INSERT ON runtime_semantic_calls WHEN NEW.operation_id='explode' BEGIN SELECT RAISE(ABORT,'injected derived edge failure'); END;",
    );
    expect(() =>
      store.transaction(() =>
        store.putRecord('context-semantic-index', 'renamed', { calls: ['d', 'explode'] }),
      ),
    ).toThrow(/derived edge failure/);
    expect(edges()).toEqual([{ index_record_id: 'renamed', operation_id: 'c' }]);
    expect(store.getRecord<any>('context-semantic-index', 'renamed').calls).toEqual(['c']);
    store.db.exec(
      "UPDATE records SET kind='other-kind' WHERE kind='context-semantic-index' AND id='renamed'",
    );
    expect(edges()).toEqual([]);
    store.db.exec(
      "UPDATE records SET kind='context-semantic-index' WHERE kind='other-kind' AND id='renamed'",
    );
    expect(edges()).toEqual([{ index_record_id: 'renamed', operation_id: 'c' }]);
    store.transaction(() => {
      store.db.exec('DELETE FROM runtime_semantic_calls');
      rebuildRuntimeSemanticCalls(store.db);
    });
    expect(edges()).toEqual([{ index_record_id: 'renamed', operation_id: 'c' }]);
    store.db.exec("DELETE FROM records WHERE kind='context-semantic-index' AND id='renamed'");
    expect(edges()).toEqual([]);
  });
  it('backfills an existing schema-7 ledger and rolls the installation back if the enclosing transaction fails', () => {
    const { store } = setup();
    store.db.exec(
      'DROP TRIGGER runtime_semantic_calls_insert; DROP TRIGGER runtime_semantic_calls_update; DROP TRIGGER runtime_semantic_calls_delete; DROP TABLE runtime_semantic_calls;',
    );
    store.putRecord('context-semantic-index', 'old-index', { calls: ['old-op'] });
    expect(() =>
      store.transaction(() => {
        installRuntimeReadIndexes(store.db);
        throw new Error('after backfill');
      }),
    ).toThrow('after backfill');
    expect(
      store.db.prepare("SELECT name FROM sqlite_master WHERE name='runtime_semantic_calls'").get(),
    ).toBeUndefined();
    store.transaction(() => installRuntimeReadIndexes(store.db));
    expect(store.db.prepare('SELECT * FROM runtime_semantic_calls').all()).toEqual([
      { index_record_id: 'old-index', operation_id: 'old-op' },
    ]);
    expect(store.db.pragma('user_version', { simple: true })).toBe(7);
  });
});
