import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, expect, it, vi } from 'vitest';
import { Engine } from '../packages/kernel/src/engine.js';
import { userReadArtifacts } from '../packages/kernel/src/user-task-read-presentation.js';
import { Store, ArtifactStore } from '../packages/storage/src/index.js';
import type { Operation } from '../packages/contracts/src/index.js';
import { seedScale, ACTIVE_TASK } from '../tools/lifecycle-scale/seed.mjs';

const open: { directory: string; store: Store; artifacts: ArtifactStore }[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const f of open.splice(0)) {
    f.artifacts.close();
    f.store.close();
    if (
      dirname(resolve(f.directory)) !== resolve(tmpdir()) ||
      !basename(f.directory).startsWith('horae-p07-equivalence-')
    )
      throw Error('UNSAFE_TEST_CLEANUP');
    rmSync(f.directory, { recursive: true, force: true });
  }
});
async function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'horae-p07-equivalence-'));
  seedScale(directory, 'local-history', 127);
  const store = new Store(directory),
    artifacts = new ArtifactStore(directory);
  open.push({ directory, store, artifacts });
  const owner = {
    id: 'p07-comparison',
    epoch: store.claimOwner('p07-comparison', Date.now(), 60000),
  };
  const modulePath = pathToFileURL(
    resolve(
      'research/lifecycle-architecture-audit-20261110/p05-p08-baseline-build/dist/packages/kernel/src/engine.js',
    ),
  ).href;
  const archived = (await import(/* @vite-ignore */ modulePath)) as { Engine: typeof Engine };
  return {
    directory,
    store,
    artifacts,
    engine: new Engine(store, artifacts, owner),
    old: new archived.Engine(store, artifacts, owner),
  };
}
function currentChatCapabilities(old: NonNullable<ReturnType<Engine['userGet']>>) {
  const { configureCollaboration, ...actions } = old.allowedActions as typeof old.allowedActions & {
    configureCollaboration: boolean;
  };
  return {
    ...old,
    allowedActions: { ...actions, configureCluster: configureCollaboration, review: false },
    modelAvailability: { primary: 'AVAILABLE' },
  };
}
function equivalent(f: Awaited<ReturnType<typeof fixture>>) {
  expect(f.engine.view(ACTIVE_TASK)).toEqual(f.old.view(ACTIVE_TASK));
  expect(f.engine.selectedTaskView(ACTIVE_TASK)).toEqual(f.old.selectedTaskView(ACTIVE_TASK));
  for (const page of [
    { latest: true, limit: 20 },
    { afterSequence: 100, limit: 9 },
    { beforeSequence: 110, limit: 7 },
  ])
    expect(f.engine.userGet({ taskId: ACTIVE_TASK, ...page })).toEqual(
      currentChatCapabilities(f.old.userGet({ taskId: ACTIVE_TASK, ...page })!),
    );
}

it('matches the frozen full-ledger reader on the exact same historical database and all message directions', async () => {
  const f = await fixture();
  equivalent(f);
  const records = vi.spyOn(f.store, 'recordsForTask'),
    events = vi.spyOn(f.store, 'events'),
    reads = vi.spyOn(f.store, 'getRecord');
  f.engine.userGet({ taskId: ACTIVE_TASK, latest: true });
  expect(records.mock.calls.filter(([kind]) => ['operation', 'user-turn'].includes(kind))).toEqual(
    [],
  );
  expect(events).not.toHaveBeenCalled();
  expect(reads.mock.calls.filter(([kind]) => kind === 'model-result')).toEqual([]);
});

it('keeps old UNKNOWN reservations and late billing violations outside the visible twenty, including rollback', async () => {
  const f = await fixture();
  const operation = f.store
    .recordsForTask<Operation>('operation', ACTIVE_TASK)
    .find((o) => o.id.endsWith('-operation-1'))!;
  expect(operation).toBeTruthy();
  f.store.putRecord('operation', operation.id, {
    ...operation,
    status: 'UNKNOWN',
    actualCost: null,
  });
  equivalent(f);
  const value = f.engine.userGet({ taskId: ACTIVE_TASK })!;
  expect(value.view.operations.some((o) => o.id === operation.id)).toBe(false);
  expect(value.allowedActions).toMatchObject({ start: false, migrate: false, reconcile: true });
  expect(value.view.budget.unknown).toBe(operation.reserve);
  f.store.putRecord('operation', operation.id, operation);
  const result = f.store.getRecord<{ billing: object }>('model-result', operation.id)!;
  const violate = () =>
    f.store.putRecord('model-result', operation.id, {
      ...result,
      billing: { ...result.billing, exceedsDeclaredTokenCeiling: true },
    });
  expect(() =>
    f.store.transaction(() => {
      violate();
      equivalent(f);
      expect(f.engine.userGet({ taskId: ACTIVE_TASK })!.allowedActions.start).toBe(false);
      throw Error('ROLLBACK');
    }),
  ).toThrow('ROLLBACK');
  equivalent(f);
  expect(f.engine.userGet({ taskId: ACTIVE_TASK })!.allowedActions.start).toBe(true);
  violate();
  equivalent(f);
  expect(f.engine.userGet({ taskId: ACTIVE_TASK })!.allowedActions.start).toBe(false);
});

it('retains evidence check sequence, repeated check ordering and unindexed historical receipts', async () => {
  const f = await fixture();
  for (const id of ['z-checked-first', 'a-checked-second', 'm-unchecked'])
    f.store.putRecord('evidence', id, { id, taskId: ACTIVE_TASK, status: 'FAIL' });
  const check = (receiptId: string) =>
    f.store.appendEvent({
      taskId: ACTIVE_TASK,
      type: 'EvidenceChecked',
      payload: { detail: { receiptId } },
    });
  check('z-checked-first');
  check('a-checked-second');
  check('z-checked-first');
  equivalent(f);
  expect(f.engine.view(ACTIVE_TASK).evidence.map((r) => r.id)).toEqual([
    'm-unchecked',
    'a-checked-second',
    'z-checked-first',
  ]);
});

it('reuses verified small CAS bodies within a reply, bounds retained bytes and verifies again on the next reply', async () => {
  const f = await fixture();
  const latest = currentChatCapabilities(f.old.userGet({ taskId: ACTIVE_TASK, latest: true })!);
  const hash = latest.messages[0]!.artifactHash;
  const read = vi.spyOn(f.artifacts, 'read');
  expect(f.engine.userGet({ taskId: ACTIVE_TASK, latest: true })).toEqual(latest);
  expect(read.mock.calls.filter(([id]) => id === hash)).toHaveLength(1);
  expect(f.engine.userGet({ taskId: ACTIVE_TASK, latest: true })).toEqual(latest);
  expect(read.mock.calls.filter(([id]) => id === hash)).toHaveLength(2);
  const large = vi.fn(() => Buffer.alloc(256 * 1024 + 1));
  const projection = userReadArtifacts({ read: large });
  projection.read('large');
  projection.read('large');
  expect(large).toHaveBeenCalledTimes(2);
});

it('uses debt, status, violation and operation identity indexes instead of re-extracting all historical bodies', async () => {
  const f = await fixture();
  const prepare = vi.spyOn(f.store.db, 'prepare');
  f.engine.userGet({ taskId: ACTIVE_TASK, latest: true });
  const queries = [...new Set(prepare.mock.calls.map(([sql]) => sql))].filter((sql) =>
    /INDEXED BY records_(operation|model_token)/.test(sql),
  );
  prepare.mockRestore();
  const plans = queries.map((sql) => ({
    sql,
    plan: f.store.db
      .prepare(`EXPLAIN QUERY PLAN ${sql}`)
      .all(...Array((sql.match(/\?/g) ?? []).length).fill(ACTIVE_TASK)),
  }));
  const text = JSON.stringify(plans);
  for (const index of [
    'records_operation_unsettled',
    'records_operation_unresolved',
    'records_operation_cost_bound',
    'records_model_token_ceiling',
    'records_operation_task_identity',
  ])
    expect(text).toMatch(new RegExp(`SEARCH[^"}]*${index}`));
});
