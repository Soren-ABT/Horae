import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { canonicalJson, type Task } from '../packages/contracts/src/index.js';
import type {
  ClusterAction,
  ClusterNextResult,
  ClusterTurn,
} from '../packages/contracts/src/cluster.js';
import type { WorkProposal } from '../packages/contracts/src/user-task.js';
import { branchFixture } from './helpers/backend-branches.js';
import { estimateReservation } from '../packages/providers/src/billing.js';

const fixtures: ReturnType<typeof branchFixture>[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const f of fixtures.splice(0)) f.close();
});
function fixture() {
  const f = branchFixture(2000);
  fixtures.push(f);
  const root = f.engine.userGet({ taskId: f.taskId })!.root;
  f.engine.userClusterConfigure({
    taskId: f.taskId,
    expectedRevision: f.engine.view(f.taskId).task.revision,
    strategy: 'ULTRA',
    roles: [
      {
        id: 'worker',
        label: 'Bounded worker',
        model: {
          connectionId: root.modelBinding.connectionId,
          connectionRevision: root.modelBinding.connectionRevision,
          priceProfile: root.priceProfile,
          maxOutputTokens: root.maxOutputTokens,
        },
        allowedTools: [],
        writePaths: [],
        canSpawn: true,
      },
    ],
    maxActive: 2,
    maxDepth: 2,
    maxTurnsPerScope: 4,
    reason: 'Offline orchestration fault fixture',
  });
  f.start(f.taskId, 8);
  const query = () => f.engine.userCluster({ taskId: f.taskId });
  const task = () => f.engine.view(f.taskId).task;
  const input = (action: ClusterAction, scopeId = 'root', id = randomUUID()) => {
    const current = query();
    return {
      id,
      taskId: f.taskId,
      planId: current.plan!.id,
      ownerEpoch: task().ownerEpoch,
      scopeId,
      scopeEpoch:
        scopeId === 'root'
          ? current.plan!.revision
          : current.scopes.find((s) => s.id === scopeId)!.epoch,
      action,
    };
  };
  const packet = {
    goal: 'Bounded isolated work',
    criterionIds: root.acceptanceCriteria.map((c) => c.id),
    acceptance: ['Return a checkable local candidate'],
    facts: [],
    obligations: [],
    artifactHashes: [] as string[],
  };
  const spawnInput = (scopeId = 'worker-a') =>
    input({ kind: 'spawn', scopeId, roleId: 'worker', packet, dependencies: [] });
  const nextInput = (scopeId = 'worker-a', id = randomUUID()) => ({
    id,
    taskId: f.taskId,
    planId: query().plan!.id,
    ownerEpoch: task().ownerEpoch,
    scopeId,
    scopeEpoch: query().scopes.find((s) => s.id === scopeId)!.epoch,
  });
  const snapshot = () => ({
    records: f.store.db.prepare('SELECT * FROM records ORDER BY kind,id').all(),
    receipts: f.store.db.prepare('SELECT * FROM receipts ORDER BY id').all(),
    events: f.store.db.prepare('SELECT * FROM events ORDER BY seq').all(),
  });
  const release = (next: ClusterNextResult) =>
    f.engine.modelRelease({
      id: randomUUID(),
      taskId: f.taskId,
      ownerEpoch: task().ownerEpoch,
      operationId: next.execution!.operationId,
    });
  const result = (
    next: ClusterNextResult,
    proposal: WorkProposal = {
      version: 1,
      kind: 'candidate',
      message: 'Local evidence, no root acceptance',
      frontier: { summary: 'Result', nextSteps: [], unresolved: [] },
    },
  ) => {
    const execution = next.execution!,
      candidate = f.artifacts.put(canonicalJson(proposal)),
      stream = f.artifacts.put('Offline stable model evidence');
    f.engine.modelResult(
      {
        id: randomUUID(),
        taskId: f.taskId,
        ownerEpoch: task().ownerEpoch,
        operationId: execution.operationId,
        streamArtifactHash: stream.hash,
        candidateArtifactHash: candidate.hash,
      },
      {
        reason: 'complete',
        terminal: true,
        hasErrors: false,
        candidateArtifactHash: candidate.hash,
        responseArtifactHash: candidate.hash,
        streamArtifactHash: stream.hash,
        billing: {
          status: 'KNOWN',
          costMicroUsd: 10,
          source: 'reported-usage-price-estimate',
          profileHash: estimateReservation(execution.priceProfile).profileHash,
          unit: 'microUSD',
          tokens: {
            input: '1',
            output: '1',
            cachedInput: '0',
            cacheWriteShort: '0',
            cacheWriteLong: '0',
          },
          exceedsDeclaredTokenCeiling: false,
        },
      },
    );
    return candidate.hash;
  };
  return { ...f, query, task, input, packet, spawnInput, nextInput, snapshot, release, result };
}

describe('team orchestration transaction and ownership phases', () => {
  it('rolls dispatch grants, scope, mailbox and action identity back with its final event, then replays the original action', () => {
    const f = fixture(),
      input = f.spawnInput(),
      before = f.snapshot(),
      append = f.store.appendEvent.bind(f.store);
    const fault = vi.spyOn(f.store, 'appendEvent').mockImplementation((event) => {
      if (event.type === 'ClusterActionCommitted') throw new Error('team action fault');
      return append(event);
    });
    expect(() => f.engine.userClusterAction(input)).toThrow('team action fault');
    expect(f.snapshot()).toEqual(before);
    fault.mockRestore();
    const created = f.engine.userClusterAction(input);
    expect(created.scopes).toHaveLength(1);
    expect(created.scopes[0]).toMatchObject({ id: 'worker-a', epoch: 1, state: 'READY' });
    const after = f.snapshot();
    expect(f.engine.userClusterAction(input).scopes).toHaveLength(1);
    expect(f.snapshot()).toEqual(after);
    expect(f.store.getRecord('cluster-action', input.id)).toBeTruthy();
  });
  it('rolls model admission, counters, budget and receipt back after scheduler failure, then keeps one admission on lost-ACK retry', () => {
    const f = fixture();
    f.engine.userClusterAction(f.spawnInput());
    const input = f.nextInput(),
      before = f.snapshot(),
      append = f.store.appendEvent.bind(f.store);
    const fault = vi.spyOn(f.store, 'appendEvent').mockImplementation((event) => {
      if (event.type === 'RuntimeSchedulerDecision') throw new Error('team scheduler fault');
      return append(event);
    });
    expect(() => f.engine.clusterNext(input)).toThrow('team scheduler fault');
    expect(f.snapshot()).toEqual(before);
    fault.mockRestore();
    const next = f.engine.clusterNext(input),
      after = f.snapshot();
    expect(next.execution).toBeTruthy();
    expect(f.query().scopes[0]!.turnsAllocated).toBe(1);
    expect(f.engine.clusterNext(input).execution!.operationId).toBe(next.execution!.operationId);
    expect(f.snapshot()).toEqual(after);
    expect(f.store.listRecords('cluster-turn')).toHaveLength(1);
  });
  it('archives a late old-epoch result while preserving the interrupted scope and original dispatched identity', () => {
    const f = fixture();
    f.engine.userClusterAction(f.spawnInput());
    const next = f.engine.clusterNext(f.nextInput());
    f.release(next);
    f.engine.userClusterAction(
      f.input({ kind: 'interrupt', target: 'worker-a', reason: 'Stop this old epoch' }),
    );
    const stopped = f.query().scopes[0]!;
    expect(stopped).toMatchObject({ state: 'PAUSED' });
    expect(stopped.epoch).toBeGreaterThan(next.turn!.scopeEpoch);
    const operation = f.store.getRecord<{ status: string }>(
      'operation',
      next.execution!.operationId,
    )!;
    expect(operation.status).toBe('DISPATCHED');
    const paused = f.engine.clusterNext(f.nextInput());
    expect(paused.execution).toBeNull();
    const hash = f.result(next);
    f.engine.clusterObserve({ taskId: f.taskId, operationId: next.execution!.operationId });
    const current = f.query().scopes[0]!;
    expect(current.epoch).toBe(stopped.epoch);
    expect(current.state).toBe('PAUSED');
    expect(current.candidate).toBeNull();
    expect(f.store.getRecord<ClusterTurn>('cluster-turn', next.turn!.id)).toMatchObject({
      observed: true,
      responseArtifactHash: hash,
    });
    expect(f.store.listRecords('cluster-turn')).toHaveLength(1);
  });
  it('recovers a dispatched turn as UNKNOWN without issuing it again or consuming its held bill', () => {
    const f = fixture();
    f.engine.userClusterAction(f.spawnInput());
    const next = f.engine.clusterNext(f.nextInput());
    f.release(next);
    const before = f.engine.view(f.taskId).budget;
    f.engine.recoverUserRuns();
    const operation = f.store.getRecord<{ status: string; effectOutcome: string }>(
      'operation',
      next.execution!.operationId,
    )!;
    expect(operation).toMatchObject({ status: 'UNKNOWN', effectOutcome: 'UNKNOWN' });
    expect(f.query().plan!.state).toBe('PAUSED');
    expect(f.query().scopes[0]).toMatchObject({ state: 'PAUSED', reason: 'PROCESS_RESTART' });
    const held = f.engine.view(f.taskId).budget;
    expect(held.spent).toBe(before.spent);
    expect(held.unknown).toBe(before.reserved);
    expect(f.engine.clusterNext(f.nextInput()).execution).toBeNull();
    const after = f.snapshot();
    f.engine.clusterObserve({ taskId: f.taskId, operationId: next.execution!.operationId });
    expect(f.snapshot()).toEqual(after);
    expect(f.store.listRecords('cluster-turn')).toHaveLength(1);
    expect(f.store.getRecord<ClusterTurn>('cluster-turn', next.turn!.id)!.observed).toBe(false);
  });
  it('rejects a stale root owner before dispatch writes and gives stale scope admission no new turn', () => {
    const f = fixture(),
      input = f.spawnInput(),
      before = f.snapshot();
    expect(() =>
      f.engine.userClusterAction({ ...input, ownerEpoch: input.ownerEpoch + 1 }),
    ).toThrow(expect.objectContaining({ code: 'STALE_OWNER' }));
    expect(f.snapshot()).toEqual(before);
    f.engine.userClusterAction(input);
    const next = f.nextInput(),
      spawned = f.snapshot();
    expect(f.engine.clusterNext({ ...next, scopeEpoch: next.scopeEpoch + 1 })).toMatchObject({
      execution: null,
      reason: 'STALE_SCOPE',
    });
    const after = f.snapshot();
    expect(after.records).toEqual(spawned.records);
    expect(after.events).toEqual(spawned.events);
    expect(after.receipts).toHaveLength(spawned.receipts.length + 1);
    expect(f.store.getReceipt(`model:${next.id}`)?.result).toMatchObject({ reason: 'STALE_SCOPE' });
  });
  it('rolls candidate validation, observation and mailbox together on final-event failure and retries the same settled operation', () => {
    const f = fixture();
    f.engine.userClusterAction(f.spawnInput());
    const next = f.engine.clusterNext(f.nextInput());
    f.release(next);
    const artifactHash = f.result(next);
    const before = f.snapshot(),
      append = f.store.appendEvent.bind(f.store);
    const fault = vi.spyOn(f.store, 'appendEvent').mockImplementation((event) => {
      if (event.type === 'ClusterProposalRecorded') throw new Error('team candidate fault');
      return append(event);
    });
    expect(() =>
      f.engine.clusterObserve({ taskId: f.taskId, operationId: next.execution!.operationId }),
    ).toThrow('team candidate fault');
    expect(f.snapshot()).toEqual(before);
    fault.mockRestore();
    f.engine.clusterObserve({ taskId: f.taskId, operationId: next.execution!.operationId });
    expect(f.query().scopes[0]).toMatchObject({
      state: 'CANDIDATE',
      candidate: { artifactHash, scopeEpoch: next.turn!.scopeEpoch },
    });
    const after = f.snapshot();
    f.engine.clusterObserve({ taskId: f.taskId, operationId: next.execution!.operationId });
    expect(f.snapshot()).toEqual(after);
    expect(f.task().status).not.toBe('ACCEPTED');
  });
  it('rejects child dispatch of undisclosed source bytes without publishing grants or a child scope', () => {
    const f = fixture();
    f.engine.userClusterAction(f.spawnInput());
    const foreign = f.artifacts.put('Undisclosed root-private bytes');
    const input = f.input(
      {
        kind: 'spawn',
        scopeId: 'forbidden-child',
        roleId: 'worker',
        packet: { ...f.packet, artifactHashes: [foreign.hash] },
        dependencies: [],
      },
      'worker-a',
    );
    const before = f.snapshot();
    expect(() => f.engine.userClusterAction(input)).toThrow(
      expect.objectContaining({ code: 'CLUSTER_ARTIFACT_DENIED' }),
    );
    expect(f.snapshot()).toEqual(before);
    expect(f.query().scopes.map((s) => s.id)).toEqual(['worker-a']);
  });
});
