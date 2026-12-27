import { expect, it, vi } from 'vitest';
import { priorExecutionRequests } from '../packages/kernel/src/coding-verification.js';
import { resultMessage } from '../packages/kernel/src/user-result-message.js';
import type {
  UserResultContext,
  UserResultPort,
} from '../packages/kernel/src/user-result-types.js';
import { branchFixture } from './helpers/backend-branches.js';
import { orderedTaskTools } from '../packages/kernel/src/task-read-ledger.js';

const scope = {
  workspaceId: 'ws',
  revisionHash: 'a'.repeat(64),
  inputVersion: 1,
  contractVersion: 1,
  authorizationVersion: 2,
};

it('keeps only earlier settled root executions from the exact task, operation, workspace and grant', () => {
  const env = branchFixture();
  try {
    const { store, taskId } = env;
    const head = { taskId, ...scope };
    const record = (
      id: string,
      ordinal: number,
      patch: Record<string, unknown> = {},
      source: Record<string, unknown> = {},
    ) => {
      const t = {
        ...head,
        id: 's' + id,
        operationId: 'op' + id,
        ordinal,
        status: 'SETTLED',
        ...source,
      };
      store.putRecord('user-turn', t.id, t);
      store.putRecord('user-tool-request', id, {
        id,
        ...head,
        sourceTurnId: t.id,
        sourceOperationId: t.operationId,
        call: { name: 'workspace.run' },
        state: 'SUCCEEDED',
        ...patch,
      });
    };
    record('old', 1);
    record('second', 2, { batchIndex: 1 });
    record('first', 2);
    record('scoped', 3);
    store.putRecord('cluster-tool-scope', 'scoped', { scopeId: 'worker' });
    record('foreign-turn', 3, {}, { taskId: 'foreign' });
    record('source-unsettled', 3, {}, { status: 'DISPATCHED' });
    record('source-old', 3, {}, { inputVersion: 0 });
    record('source-contract', 3, {}, { contractVersion: 0 });
    record('numeric-source', 3, { sourceTurnId: 12 }, { id: '12' });
    record('foreign-request', 3, { id: 'old' });
    const runId = 'earlier-run';
    const consumer = { taskId, runId, scopeId: null, workUnitId: null };
    for (const [i, attribution] of [
      { ...consumer, taskId: 'other' },
      { ...consumer, runId: 'foreign' },
      { ...consumer, scopeId: 'worker' },
      { ...consumer, workUnitId: 'unit' },
      {},
    ].entries())
      record('detached-' + i, 3, { consumer: attribution }, { runId });
    record('wrong-runtime', 3, { originRuntime: { taskId: 'other' } });
    for (const field of [
      'reasoning',
      'reasoningAdvisory',
      'collaboration',
      'duringDialogue',
      'dialogueReportWorkUnitId',
      'legacyDialogueReportWorkUnitId',
    ])
      record('internal-' + field, 3, {}, { [field]: 'private' });
    const proof = {
      executionJobId: 'job',
      consumer,
      sourceProposalHash: 'a'.repeat(64),
      capabilityManifestHash: 'b'.repeat(64),
    };
    const turn = {
      runId,
      proposalKind: 'tool',
      responseArtifactHash: proof.sourceProposalHash,
      capabilityManifestHash: proof.capabilityManifestHash,
    };
    for (const [index, mismatch] of [
      { responseArtifactHash: 'f'.repeat(64) },
      { capabilityManifestHash: 'e'.repeat(64) },
      { proposalKind: 'candidate' },
      { proposalKind: null },
      { ordinal: 0 },
      { ordinal: 1.5 },
    ].entries())
      record('wrong-issue-' + index, 3, proof, { ...turn, ...mismatch });
    record('no-issue', 3, { executionJobId: 'job' });
    for (const [i, diff] of [
      { taskId: 'foreign' },
      { revisionHash: '0'.repeat(64) },
      { inputVersion: 2 },
      { authorizationVersion: 1 },
      { contractVersion: 9 },
      { workspaceId: 'foreign' },
      { sourceOperationId: 'wrong' },
      { call: { name: 'workspace.log' } },
    ].entries())
      record('other' + i, 4, diff);
    record('now', 5);
    record('future', 6);
    const selected = () => priorExecutionRequests(store, head, 5).map((r) => r.id);
    expect(selected()).toEqual(['old', 'first', 'second']);
    expect(() =>
      store.transaction(() => {
        record('temporary', 3, proof, turn);
        expect(selected()).toEqual(['old', 'first', 'second', 'temporary']);
        throw Error('rollback');
      }),
    ).toThrow('rollback');
    expect(selected()).toEqual(['old', 'first', 'second']);
    const { workspaceId: _workspace, ...withoutWorkspace } = head;
    store.db.exec('DROP INDEX records_execution_revision');
    expect(selected()).toEqual(['old', 'first', 'second']);
    expect(priorExecutionRequests(store, withoutWorkspace, 5)).toEqual([]);
  } finally {
    env.artifacts.close();
    env.close();
  }
});

it('projects just the relevant commands even behind 997 unrelated large edits', () => {
  const env = branchFixture();
  try {
    const { taskId, store } = env;
    const head = { taskId, ...scope };
    const indices = new Set([0, 247, 530]);
    const content = 'x'.repeat(4096);
    store.transaction(() => {
      store.putRecords(
        Array.from({ length: 1000 }, (_, i) => ({
          kind: 'user-turn',
          id: 's' + i,
          value: {
            id: 's' + i,
            taskId,
            inputVersion: 1,
            contractVersion: 1,
            status: 'SETTLED',
            ordinal: i + 1,
            operationId: 'op' + i,
          },
        })),
      );
      store.putRecords(
        Array.from({ length: 1000 }, (_, i) => ({
          kind: 'user-tool-request',
          id: 'r' + i,
          value: {
            ...head,
            id: 'r' + i,
            sourceTurnId: 's' + i,
            sourceOperationId: 'op' + i,
            call: indices.has(i)
              ? { name: 'workspace.run', arguments: { argv: ['check', String(i)] } }
              : {
                  name: 'workspace.edit',
                  arguments: { edits: [{ op: 'write', path: 'old', content }] },
                },
            state: 'SUCCEEDED',
          },
        })),
      );
    });
    const all = orderedTaskTools(store, taskId);
    const spy = vi.spyOn(JSON, 'parse');
    try {
      const rows = priorExecutionRequests(store, head, 1001);
      expect(spy.mock.calls.filter(([s]) => s.includes('"sourceTurnId"'))).toHaveLength(3);
      expect(rows).toEqual(all.filter((r) => r.call.name === 'workspace.run'));
    } finally {
      spy.mockRestore();
    }
  } finally {
    env.artifacts.close();
    env.close();
  }
});

it('seeks one source turn per execution on the production store with and without the optional index', () => {
  const env = branchFixture();
  try {
    const { store, taskId } = env;
    const head = { taskId, ...scope };
    const plan = () => {
      const prepare = vi.spyOn(store.db, 'prepare');
      let sql: string;
      try {
        priorExecutionRequests(store, head, 500);
        sql = prepare.mock.calls[0]![0];
      } finally {
        prepare.mockRestore();
      }
      const rows = store.db.prepare('EXPLAIN QUERY PLAN ' + sql).all({
        task: head.taskId,
        ordinal: 500,
        input: head.inputVersion,
        contract: head.contractVersion,
        workspace: head.workspaceId,
        revision: head.revisionHash,
        authorization: head.authorizationVersion,
      }) as { detail: string }[];
      const details = rows.map((r) => r.detail);
      expect(details).toContainEqual(expect.stringMatching(/SEARCH t .*\bkind=\?.*\bid=\?/));
      return details;
    };
    expect(plan()).toContainEqual(expect.stringContaining('records_execution_revision'));
    store.db.exec('DROP INDEX records_execution_revision');
    expect(plan()).toContainEqual(expect.stringMatching(/SEARCH r .*<expr>=\?/));
  } finally {
    env.artifacts.close();
    env.close();
  }
});

it('qualifies only a displayed interrupted answer and never mutates or reveals a rejected stream', () => {
  const env = branchFixture();
  try {
    const raw = 'Current notes. All tests pass.';
    const hash = env.artifacts.put(raw).hash;
    const ctx = {
      task: { id: env.taskId, mode: 'coding', allowedCapabilities: [] },
      turn: { ordinal: 2 },
      run: {},
      responseText: '',
      parsed: null,
      facts: { partialResponseArtifactHash: hash, reason: 'truncated' },
    } as unknown as UserResultContext;
    const host = { workspace: () => null } as unknown as UserResultPort;
    const render = () => resultMessage(ctx, host, env.store, env.artifacts);
    const text = render();
    expect(text).toContain('上限');
    expect(text).toContain('Current notes.');
    expect(text).toContain('unverified');
    expect(text).not.toContain('All tests pass.');
    expect(ctx.verification).toEqual({ status: 'NO_EXECUTION', requests: [] });
    expect(env.artifacts.read(hash).toString()).toBe(raw);
    ctx.facts.nativeWriteTruncated = true;
    expect(render()).not.toContain('Current notes.');
  } finally {
    env.artifacts.close();
    env.close();
  }
});
