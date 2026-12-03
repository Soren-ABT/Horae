import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openStore, ArtifactStore, type Store } from '../packages/storage/src/index.js';
import { canonicalJson } from '../packages/contracts/src/index.js';
import { RuntimeAuthority } from '../packages/kernel/src/runtime-state.js';
import { yieldUnreleasedTaskActions } from '../packages/kernel/src/runtime-switch.js';
import { putScopeToolResult, scopeToolWindow } from '../packages/kernel/src/scope-tool-history.js';
import { estimateModelInput } from '../packages/providers/src/input-meter.js';

const envs: Array<{ dir: string; store: Store }> = [];
afterEach(() => {
  for (const e of envs.splice(0)) {
    e.store.close();
    rmSync(e.dir, { recursive: true, force: true });
  }
});
function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'horae-runtime-foundation-'));
  const store = openStore(dir),
    artifacts = new ArtifactStore(dir);
  const runtime = new RuntimeAuthority(store, artifacts);
  envs.push({ dir, store });
  return { dir, store, artifacts, runtime };
}
const hash = (value: unknown) => createHash('sha256').update(canonicalJson(value)).digest('hex');

describe('runtime foundation', () => {
  it('yields only the current task turn and context jobs when architecture changes', () => {
    const { store } = setup();
    store.putRecord('operation', 'admission', {
      id: 'admission',
      taskId: 'one',
      status: 'ADMITTED',
    });
    for (const [id, taskId] of [
      ['a-foreign', 'two'],
      ['z-current', 'one'],
    ] as const) {
      store.putRecord('user-turn', id, {
        id,
        taskId,
        operationId: 'admission',
        runId: taskId,
        status: 'ADMITTED',
      });
      store.putRecord('user-run', taskId, { id: taskId, taskId, stepsAllocated: 1 });
      for (const [suffix, state, operationId] of [
        ['released', 'MODEL_RUNNING', 'admission'],
        ['ready', 'MODEL_READY', null],
        ['pending', 'MODEL_RUNNING', 'another-operation'],
      ]) {
        const jobId = id + '-' + suffix;
        store.putRecord('context-job', jobId, {
          id: jobId,
          consumer: { taskId },
          state,
          operationId,
        });
      }
    }
    const foreignTurn = {
      id: 'foreign-cluster-turn',
      taskId: 'two',
      planId: 'plan-two',
      scopeId: 'foreign-scope',
      scopeEpoch: 1,
      operationId: 'admission',
      status: 'ADMITTED',
      observed: false,
    };
    const foreignScope = {
      id: 'foreign-scope',
      taskId: 'two',
      planId: 'plan-two',
      epoch: 1,
      state: 'RUNNING',
      turnsYieldedBeforeRelease: 0,
      pendingToolRequestId: 'queued-tool',
    };
    store.putRecord('cluster-operation', 'admission', foreignTurn);
    store.putRecord('cluster-turn', foreignTurn.id, foreignTurn);
    store.putRecord('cluster-scope', foreignScope.id, foreignScope);
    store.putRecord('user-tool-request', 'queued-tool', {
      id: 'queued-tool',
      taskId: 'one',
      state: 'QUEUED',
    });
    store.putRecord('cluster-tool-scope', 'queued-tool', { scopeId: foreignScope.id });
    const wholeHistory = vi.spyOn(store, 'listRecords');
    store.transaction(() => yieldUnreleasedTaskActions(store, 'one', () => {}, 'switch'));
    expect.soft(store.getRecord('cluster-scope', foreignScope.id)).toEqual(foreignScope);
    expect.soft(store.getRecord('cluster-turn', foreignTurn.id)).toEqual(foreignTurn);
    expect.soft(store.getRecord('cluster-operation', 'admission')).toEqual(foreignTurn);
    expect(store.getRecord('user-turn', 'a-foreign')).toMatchObject({ status: 'ADMITTED' });
    expect(store.getRecord('user-turn', 'z-current')).toMatchObject({ status: 'SUPERSEDED' });
    expect(store.getRecord('user-run', 'two')).toMatchObject({ stepsAllocated: 1 });
    expect(store.getRecord('user-run', 'one')).toMatchObject({ stepsAllocated: 0 });
    expect(store.getRecord('context-job', 'a-foreign-released')).toMatchObject({
      state: 'MODEL_RUNNING',
    });
    expect(store.getRecord('context-job', 'a-foreign-ready')).toMatchObject({
      state: 'MODEL_READY',
    });
    expect(store.getRecord('context-job', 'z-current-released')).toMatchObject({
      state: 'FALLBACK',
      reason: 'switch',
    });
    expect(store.getRecord('context-job', 'z-current-ready')).toMatchObject({ state: 'FALLBACK' });
    expect(store.getRecord('context-job', 'z-current-pending')).toMatchObject({
      state: 'MODEL_RUNNING',
    });
    expect(wholeHistory).not.toHaveBeenCalled();
  });
  it('attributes a scope receipt to its own turn and replays its original versions after cleanup', () => {
    const { store } = setup();
    const key = { taskId: 'task', planId: 'plan', scopeId: 'worker' };
    const versions = { inputVersion: 7, contractVersion: 4, authorizationVersion: 3 };
    const turn = { ...key, ordinal: 3, ...versions };
    store.putRecord('cluster-scope', key.scopeId, key);
    store.putRecord('cluster-turn', 'a-from-other-task', {
      ...turn,
      taskId: 'other',
      inputVersion: 99,
    });
    store.putRecord('cluster-turn', 'b-from-other-plan', {
      ...turn,
      planId: 'old',
      inputVersion: 98,
    });
    // Old turn records can omit the first epoch.
    store.putRecord('cluster-turn', 'own-turn', turn);
    const result = { scopeId: key.scopeId, turn: 3, artifactHash: hash(3) };
    const list = vi.spyOn(store, 'listRecords');
    store.transaction(() => putScopeToolResult(store, 'result', result));
    expect(list).not.toHaveBeenCalledWith('cluster-turn');
    const original = store.getRecord('cluster-tool-result', 'result');
    expect(original).toMatchObject(versions);
    store.deleteRecord('cluster-turn', 'own-turn');
    store.transaction(() => putScopeToolResult(store, 'result', result));
    expect(store.getRecord('cluster-tool-result', 'result')).toEqual(original);
    expect(() => putScopeToolResult(store, 'result', { ...result, inputVersion: 9 })).toThrow(
      expect.objectContaining({ code: 'TOOL_RESULT_ID_CONFLICT' }),
    );
    store.putRecord('user-tool-request', 'different-owner', { ...versions, taskId: 'other' });
    expect(() =>
      store.transaction(() =>
        putScopeToolResult(store, 'foreign', { ...result, requestId: 'different-owner' }),
      ),
    ).toThrow(expect.objectContaining({ code: 'TOOL_RESULT_SOURCE_MISMATCH' }));
    expect(store.getRecord('cluster-tool-result', 'foreign')).toBeUndefined();
  });
  it('binds an unindexed tool request to its recorded source turn and operation', () => {
    const { store } = setup();
    const versions = { inputVersion: 7, contractVersion: 4, authorizationVersion: 3 };
    const scope = { taskId: 'local-task', planId: 'plan', scopeId: 'worker' };
    const turn = { ...scope, ...versions, id: 'issued', operationId: 'operation', ordinal: 3 };
    const request = {
      id: 'tool',
      ...versions,
      taskId: scope.taskId,
      sourceTurnId: turn.id,
      sourceOperationId: turn.operationId,
    };
    const result = {
      scopeId: scope.scopeId,
      turn: turn.ordinal,
      requestId: request.id,
      artifactHash: hash(3),
    };
    store.putRecord('cluster-scope', scope.scopeId, scope);
    store.putRecord('user-tool-request', request.id, request);
    for (const mismatch of [
      { taskId: 'foreign-task' },
      { id: 'different-turn' },
      { operationId: 'different-operation' },
    ]) {
      store.putRecord('cluster-turn', turn.id, { ...turn, ...mismatch });
      expect
        .soft(() => store.transaction(() => putScopeToolResult(store, 'receipt', result)))
        .toThrow(expect.objectContaining({ code: 'TOOL_RESULT_SOURCE_MISMATCH' }));
      expect.soft(store.getRecord('cluster-tool-result', 'receipt')).toBeUndefined();
      store.deleteRecord('cluster-tool-result', 'receipt');
    }
    store.putRecord('cluster-turn', turn.id, turn);
    store.transaction(() => putScopeToolResult(store, 'receipt', result));
    expect(store.getRecord('cluster-tool-result', 'receipt')).toMatchObject(versions);
  });
  it('selects chronological results, including a new epoch, rather than hash-sorted IDs', () => {
    const { store } = setup();
    for (let turn = 1; turn <= 10; turn++) {
      const id =
        'cluster-tool-' +
        hash({ turnId: `00000000-0000-4000-8000-${String(turn).padStart(12, '0')}` });
      store.putRecord('cluster-tool-result', id, {
        scopeId: 'scope',
        scopeEpoch: 1,
        turn,
        artifactHash: hash(turn),
        call: {
          name: 'project.read',
          arguments: { path: `${turn}.txt`, offset: 0, maxBytes: 100 },
        },
      });
    }
    expect(scopeToolWindow(store, 'scope').recent.map((r) => r.turn)).toEqual([
      3, 4, 5, 6, 7, 8, 9, 10,
    ]);
    expect(scopeToolWindow(store, 'scope').lastCalls[0]?.arguments).toMatchObject({
      path: '10.txt',
    });
    store.putRecord('cluster-tool-result', 'early-hash', {
      scopeId: 'scope',
      scopeEpoch: 2,
      turn: 1,
      artifactHash: hash(11),
    });
    expect(scopeToolWindow(store, 'scope').recent.at(-1)?.scopeEpoch).toBe(2);
    expect(scopeToolWindow(store, 'scope').lastCalls[0]?.arguments).toMatchObject({
      path: '10.txt',
    });
  });
  it('preserves durable event ordering and refuses conflicting duplicate results across restart', () => {
    const e = setup();
    const result = { scopeId: 'scope', scopeEpoch: 1, turn: 1, artifactHash: hash(1) };
    e.store.transaction(() => putScopeToolResult(e.store, 'z', result));
    const sequence = scopeToolWindow(e.store, 'scope').recent[0]!.resultSequence;
    e.store.transaction(() => putScopeToolResult(e.store, 'z', result));
    expect(scopeToolWindow(e.store, 'scope').recent[0]!.resultSequence).toBe(sequence);
    expect(() =>
      e.store.transaction(() =>
        putScopeToolResult(e.store, 'z', { ...result, artifactHash: hash(2) }),
      ),
    ).toThrow('different receipt');
    e.store.transaction(() => putScopeToolResult(e.store, 'a', { ...result, turn: 2 }));
    e.store.close();
    e.store = openStore(e.dir);
    envs[envs.length - 1]!.store = e.store;
    expect(scopeToolWindow(e.store, 'scope').recent.map((r) => r.resultId)).toEqual(['z', 'a']);
  });
  it('does not cut an ambiguous legacy group at the window boundary or invent a last call', () => {
    const { store } = setup();
    for (let n = 0; n < 10; n++)
      store.putRecord('cluster-tool-result', String(n), {
        scopeId: 'scope',
        turn: 1,
        artifactHash: hash(n),
        call: { name: 'project.read', arguments: { path: `${n}.txt`, offset: 0, maxBytes: 100 } },
      });
    expect(scopeToolWindow(store, 'scope').recent).toHaveLength(10);
    expect(scopeToolWindow(store, 'scope').lastCalls).toHaveLength(10);
    expect(scopeToolWindow(store, 'different').recent).toEqual([]);
  });
  it('binds distinct controller states and fences a superseded generation without duplicating the ledger', () => {
    const { store, runtime } = setup();
    runtime.create('single', 'SINGLE', 'snapshot');
    runtime.create('ultra', 'ULTRA', 'snapshot');
    expect(runtime.projection('single')!.state).toHaveProperty('phase', 'READY');
    expect(runtime.projection('ultra')!.state).toHaveProperty('teamPhase', 'READY');
    expect(store.getRecord('single-runtime', 'ultra')).toBeUndefined();
    const old = runtime.ref('single')!;
    runtime.assertCurrent(old, 'single');
    store.putRecord('task-runtime', 'single', { ...runtime.binding('single'), generation: 2 });
    expect(() => runtime.assertCurrent(old, 'single')).toThrow('another runtime generation');
    expect(() => runtime.assertCurrent(undefined, 'single')).toThrow('another runtime generation');
    runtime.assertCurrent(undefined, 'legacy');
  });
  it('publishes no binding if initialization transaction fails and stops work during migration', () => {
    const { store, runtime } = setup();
    expect(() =>
      store.transaction(() => {
        runtime.create('s', 'SINGLE');
        throw new Error('fail');
      }),
    ).toThrow('fail');
    expect(runtime.binding('s')).toBeNull();
    runtime.create('s', 'SINGLE');
    store.putRecord('task-runtime', 's', { ...runtime.binding('s'), migrationId: 'm' });
    expect(() => runtime.assertCurrent(runtime.ref('s'), 's')).toThrow('stopped new work');
    expect(store.db.pragma('user_version', { simple: true })).toBe(7);
  });
  it('meters the native body rather than a placeholder prompt, including tool definitions', () => {
    const native = {
      provider: 'openai' as const,
      body: {
        input: [{ role: 'user', content: 'long input '.repeat(1000) }],
        tools: [{ name: 't', description: 'x'.repeat(1000) }],
      },
    };
    const meter = estimateModelInput({ prompt: 'placeholder', maxOutputTokens: 500, native });
    expect(meter.inputBytes).toBe(Buffer.byteLength(canonicalJson(native.body)));
    expect(meter.inputTokens).toBeGreaterThan(10000);
    expect(meter.outputReserve).toBe(500);
    expect(estimateModelInput({ prompt: '你好', maxOutputTokens: 10 }).inputTokens).toBe(6);
  });
});
