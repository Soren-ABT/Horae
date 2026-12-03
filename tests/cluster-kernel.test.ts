import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, unlinkSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Engine } from '../packages/kernel/src/engine.js';
import { openStore, ArtifactStore, type Store } from '../packages/storage/src/index.js';
import { canonicalJson } from '../packages/contracts/src/index.js';
import type {
  ClusterAction,
  ClusterNextResult,
  UserClusterView,
} from '../packages/contracts/src/cluster.js';
import type { WorkProposal } from '../packages/contracts/src/user-task.js';
import { estimateReservation } from '../packages/providers/src/billing.js';
import { ApprovalAuthority } from '../packages/kernel/src/approval-state.js';
import { CandidateAuthority } from '../packages/kernel/src/candidate-state.js';

const envs: Array<{ dir: string; store: Store }> = [];
afterEach(() => {
  for (const e of envs.splice(0)) {
    e.store.close();
    if (
      dirname(resolve(e.dir)) !== resolve(tmpdir()) ||
      !basename(e.dir).startsWith('horae-cluster-core-')
    )
      throw new Error('UNSAFE_TEST_CLEANUP');
    rmSync(e.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
function profile() {
  const rate = { numerator: 0, denominator: 1 };
  return {
    id: 'fixed-price',
    revision: 1,
    provider: 'openai',
    model: 'offline-model',
    usageProfile: 'openai-responses-text-v1',
    currency: 'USD',
    unit: 'microUSD',
    requestShape: 'text-single-standard-no-tools-v1',
    rates: {
      input: rate,
      cachedInput: rate,
      output: rate,
      cacheWriteShort: rate,
      cacheWriteLong: rate,
    },
    fixedRequestMicroUsd: 10,
    inputTokenCeiling: 100000,
    outputTokenCeiling: 1000,
    provenance: {
      kind: 'user-configured',
      reference: 'Offline actor fixture, no network or billable model',
    },
  };
}
function setup(
  budget = 200,
  workspace = false,
  strategy: 'ULTRA' | 'DELEGATED' = 'ULTRA',
  maxRootSteps = 20,
  maxScopeTurns = 8,
) {
  const dir = mkdtempSync(join(tmpdir(), 'horae-cluster-core-')),
    store = openStore(dir),
    artifacts = new ArtifactStore(dir),
    ownerId = randomUUID(),
    ownerEpoch = store.claimOwner(ownerId, Date.now(), 60000),
    engine = new Engine(store, artifacts, { id: ownerId, epoch: ownerEpoch }),
    taskId = randomUUID();
  const env = { dir, store, artifacts, engine, taskId };
  envs.push(env);
  store.putRecord('connection', 'model', {
    id: 'model',
    label: 'Offline fixture',
    provider: 'openai',
    model: 'offline-model',
    revision: 1,
    credentialRef: randomUUID(),
    verification: 'UNTESTED',
    deleted: false,
  });
  if (workspace) {
    const file = artifacts.put('export const value = 1;\n'),
      createdAt = new Date().toISOString(),
      manifest = artifacts.put(
        canonicalJson({
          version: 1,
          kind: 'project-snapshot',
          policyVersion: 'project-readonly-v1',
          createdAt,
          consistency: 'per-file-capture',
          entries: [{ path: 'src/main.ts', artifactHash: file.hash, size: file.size }],
          totalBytes: file.size,
          excludedCount: 0,
          partial: false,
          exclusions: [],
        }),
      );
    engine.projectRegister({
      id: 'project',
      label: 'Offline immutable source',
      manifestHash: manifest.hash,
      createdAt,
      fileCount: 1,
      totalBytes: file.size,
      excludedCount: 0,
      partial: false,
      policyVersion: 'project-readonly-v1',
    });
  }
  engine.userCreate(taskId, {
    mode: 'coding',
    goal: 'Integrate independently scoped work under a shared budget.',
    hardConstraints: [
      { id: 'bounds', text: 'Do not change undelegated files or self-accept results.' },
    ],
    acceptanceCriteria: [{ id: 'complete', text: 'Deliver integrated current-version work.' }],
    connectionId: 'model',
    connectionRevision: 1,
    budgetMicroUsd: budget,
    maxOutputTokens: 1000,
    priceProfile: profile(),
    ...(workspace ? { projectSnapshotId: 'project' } : {}),
  });
  if (workspace)
    engine.userEnableWorkspace({ taskId, expectedRevision: engine.view(taskId).task.revision });
  engine.userClusterConfigure({
    taskId,
    expectedRevision: engine.view(taskId).task.revision,
    strategy,
    roles: [
      {
        id: 'worker',
        label: 'Local worker',
        model: {
          connectionId: 'model',
          connectionRevision: 1,
          priceProfile: profile(),
          maxOutputTokens: 1000,
        },
        allowedTools: workspace ? ['workspace.read', 'workspace.edit'] : [],
        writePaths: workspace ? ['src'] : [],
        canSpawn: true,
      },
    ],
    maxActive: 2,
    maxDepth: 2,
    maxTurnsPerScope: maxScopeTurns,
    reason: 'Explicit offline test cluster',
  });
  engine.userStart({
    taskId,
    expectedRevision: engine.view(taskId).task.revision,
    maxSteps: maxRootSteps,
  });
  return env;
}
type Env = ReturnType<typeof setup>;
const query = (e: Env) => e.engine.userCluster({ taskId: e.taskId });
function action(e: Env, a: ClusterAction, scopeId = 'root', id = randomUUID()): UserClusterView {
  const q = query(e);
  return e.engine.userClusterAction({
    id,
    taskId: e.taskId,
    planId: q.plan!.id,
    ownerEpoch: e.engine.view(e.taskId).task.ownerEpoch,
    scopeId,
    scopeEpoch:
      scopeId === 'root' ? q.plan!.revision : q.scopes.find((s) => s.id === scopeId)!.epoch,
    action: a,
  });
}
function spawn(e: Env, id = 'worker-a', dependencies: string[] = []) {
  return action(e, {
    kind: 'spawn',
    scopeId: id,
    roleId: 'worker',
    packet: {
      goal: 'Solve a bounded local part.',
      criterionIds: ['complete'],
      acceptance: ['Return checkable work.'],
      facts: [],
      obligations: [],
      artifactHashes: [],
    },
    dependencies,
  });
}
function next(e: Env, id = 'worker-a') {
  const q = query(e),
    s = q.scopes.find((s) => s.id === id)!;
  return e.engine.clusterNext({
    id: randomUUID(),
    taskId: e.taskId,
    planId: q.plan!.id,
    ownerEpoch: e.engine.view(e.taskId).task.ownerEpoch,
    scopeId: id,
    scopeEpoch: s.epoch,
  });
}
function proposal(
  kind: 'progress' | 'candidate' = 'candidate',
  message = 'A bounded, unverified local result.',
): WorkProposal {
  return {
    version: 1,
    kind,
    message,
    frontier: { summary: message, nextSteps: [], unresolved: [] },
  };
}
function settle(
  e: Env,
  n: Pick<ClusterNextResult, 'execution'>,
  p: WorkProposal = proposal(),
  unknown = false,
  observe = true,
) {
  const execution = n.execution!;
  expect(execution).not.toBeNull();
  e.engine.modelRelease({
    id: randomUUID(),
    taskId: e.taskId,
    ownerEpoch: e.engine.view(e.taskId).task.ownerEpoch,
    operationId: execution.operationId,
  });
  const candidate = e.artifacts.put(canonicalJson(p)),
    stream = e.artifacts.put('Offline native model-result evidence fixture'),
    price = estimateReservation(execution.priceProfile);
  e.engine.modelResult(
    {
      id: randomUUID(),
      taskId: e.taskId,
      ownerEpoch: e.engine.view(e.taskId).task.ownerEpoch,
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
      billing: unknown
        ? {
            status: 'UNKNOWN',
            costMicroUsd: null,
            reason: 'MISSING_OR_INVALID_USAGE',
            profileHash: price.profileHash,
          }
        : {
            status: 'KNOWN',
            costMicroUsd: 10,
            source: 'reported-usage-price-estimate',
            profileHash: price.profileHash,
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
  if (observe) e.engine.clusterObserve({ taskId: e.taskId, operationId: execution.operationId });
  return candidate.hash;
}

function configureAgain(e: Env) {
  return e.engine.userClusterConfigure({
    taskId: e.taskId,
    expectedRevision: e.engine.view(e.taskId).task.revision,
    strategy: 'ULTRA',
    roles: [
      {
        id: 'worker',
        label: 'Local worker',
        model: {
          connectionId: 'model',
          connectionRevision: 1,
          priceProfile: profile(),
          maxOutputTokens: 1000,
        },
        allowedTools: [],
        writePaths: [],
        canSpawn: true,
      },
    ],
    maxActive: 2,
    maxDepth: 2,
    maxTurnsPerScope: 8,
    reason: 'Terminal-state reconfiguration must never revive execution.',
  });
}
function authoritySnapshot(e: Env) {
  return canonicalJson({
    task: e.engine.view(e.taskId).task,
    state: e.engine.userGet({ taskId: e.taskId })!.state,
    plans: e.store.listRecords('cluster-plan'),
    budget: e.engine.view(e.taskId).budget,
    events: e.store.events(e.taskId),
    artifactCount: readdirSync(e.artifacts.directory).length,
  });
}
function errorCode(run: () => unknown) {
  try {
    run();
    return null;
  } catch (error) {
    return (error as { code?: string }).code ?? String(error);
  }
}
function acceptRoot(e: Env) {
  const u = e.engine.userGet({ taskId: e.taskId })!,
    issued = e.engine.userNextTurn({
      id: randomUUID(),
      taskId: e.taskId,
      ownerEpoch: u.view.task.ownerEpoch,
      runId: u.run!.id,
    });
  settle(
    e,
    issued,
    proposal(
      'candidate',
      'Explicit current-version candidate awaiting independent user acceptance.',
    ),
    false,
    false,
  );
  const delivered = e.engine.userGet({ taskId: e.taskId })!;
  // Chat delivery no longer parks a candidate for human review, but ACCEPTED
  // remains a terminal task state. Reach it through the retained compatibility
  // APIs: select the delivered candidate index entry, then record the review.
  const candidate = new CandidateAuthority(e.store, e.artifacts)
    .versions(e.taskId)
    .find((c) => c.scopeId === null)!;
  const selected = e.engine.userSelectCandidate({
    taskId: e.taskId,
    expectedRevision: delivered.view.task.revision,
    candidateId: candidate.id,
    artifactHash: candidate.artifactHash,
    reason: 'Select the delivered candidate for the legacy terminal-state fixture.',
  });
  return e.engine.userReview({
    taskId: e.taskId,
    expectedRevision: selected.task.revision,
    turnId: candidate.turnId,
    artifactHash: candidate.artifactHash,
    decision: 'APPROVE',
  });
}

describe('durable executable cluster actor', () => {
  it('rejects terminal cluster configuration before any authority or artifact change for CANCELLED', () => {
    const e = setup(),
      u = e.engine.userGet({ taskId: e.taskId })!;
    e.engine.userStop({
      taskId: e.taskId,
      expectedRunId: u.run!.id,
      expectedOwnerEpoch: u.view.task.ownerEpoch,
      action: 'CANCEL',
    });
    expect(e.engine.view(e.taskId).task.status).toBe('CANCELLED');
    const before = authoritySnapshot(e);
    expect(errorCode(() => configureAgain(e))).toBe('TASK_STOPPED');
    expect(authoritySnapshot(e)).toBe(before);
  });
  it('rejects terminal cluster configuration before any authority or artifact change for ACCEPTED', () => {
    const e = setup();
    expect(acceptRoot(e).task.status).toBe('ACCEPTED');
    const before = authoritySnapshot(e);
    expect(errorCode(() => configureAgain(e))).toBe('TASK_STOPPED');
    expect(authoritySnapshot(e)).toBe(before);
    expect(
      errorCode(() =>
        e.engine.userClusterDisable({
          taskId: e.taskId,
          expectedRevision: e.engine.view(e.taskId).task.revision,
          reason: 'An accepted delivery must retain its acceptance authority.',
        }),
      ),
    ).toBe('TASK_STOPPED');
    expect(authoritySnapshot(e)).toBe(before);
  });
  it('keeps terminal cancellation and narrowing available without changing identity or releasing an UNKNOWN bill', () => {
    const e = setup();
    spawn(e);
    const n = next(e),
      u = e.engine.userGet({ taskId: e.taskId })!;
    e.engine.modelRelease({
      id: randomUUID(),
      taskId: e.taskId,
      ownerEpoch: u.view.task.ownerEpoch,
      operationId: n.execution!.operationId,
    });
    e.engine.userStop({
      taskId: e.taskId,
      expectedRunId: u.run!.id,
      expectedOwnerEpoch: u.view.task.ownerEpoch,
      action: 'CANCEL',
    });
    const before = e.engine.view(e.taskId),
      state = e.engine.userGet({ taskId: e.taskId })!.state;
    expect(before.task.status).toBe('CANCELLED');
    expect(before.budget.unknown).toBe(10);
    unlinkSync(e.artifacts.pathFor(query(e).plan!.configArtifactHash));
    const disabled = e.engine.userClusterDisable({
      taskId: e.taskId,
      expectedRevision: before.task.revision,
      reason: 'Narrow a cancelled policy without forgiving its unresolved provider bill.',
    });
    expect(disabled.task.status).toBe('CANCELLED');
    expect(disabled.task.contractVersion).toBe(before.task.contractVersion);
    expect(disabled.task.ownerEpoch).toBe(before.task.ownerEpoch);
    expect(disabled.budget).toEqual(before.budget);
    expect(e.engine.userGet({ taskId: e.taskId })!.state).toEqual(state);
    expect(query(e).plan!.state).toBe('DISABLED');
    expect(errorCode(() => configureAgain(e))).toBe('TASK_STOPPED');
    expect(
      errorCode(() =>
        e.engine.userStart({
          taskId: e.taskId,
          expectedRevision: disabled.task.revision,
          maxSteps: 1,
        }),
      ),
    ).toBe('TASK_STOPPED');
    expect(
      e.engine.view(e.taskId).operations.find((op) => op.id === n.execution!.operationId)!.status,
    ).toBe('UNKNOWN');
  });
  it.each([undefined, 0])(
    'does not wake a worker wait with an acknowledged FOLLOW_UP when cursor is %s',
    (afterSequence) => {
      const e = setup();
      spawn(e);
      const follow = {
        kind: 'send' as const,
        messageId: 'consumed-worker-followup',
        to: 'worker-a',
        messageType: 'FOLLOW_UP' as const,
        message: 'Preserve the already consumed local correction.',
      };
      action(e, follow);
      settle(e, next(e), proposal('progress', 'The follow-up has been consumed.'));
      const old = query(e).messages.find((m) => m.type === 'FOLLOW_UP')!;
      expect(old.status).toBe('APPLIED');
      action(
        e,
        {
          kind: 'spawn',
          scopeId: 'child-b',
          roleId: 'worker',
          packet: {
            goal: 'A child that has not completed yet.',
            criterionIds: ['complete'],
            acceptance: ['Return a bounded result.'],
            facts: [],
            obligations: [],
            artifactHashes: [],
          },
          dependencies: [],
        },
        'worker-a',
      );
      const q = query(e),
        scope = q.scopes.find((s) => s.id === 'worker-a')!;
      e.engine.userClusterAction({
        id: randomUUID(),
        taskId: e.taskId,
        planId: q.plan!.id,
        ownerEpoch: e.engine.view(e.taskId).task.ownerEpoch,
        scopeId: scope.id,
        scopeEpoch: scope.epoch,
        action: {
          kind: 'wait',
          scopeIds: ['child-b'],
          mode: 'all',
          ...(afterSequence === undefined ? {} : { afterSequence }),
        },
      });
      const operations = e.engine.view(e.taskId).operations.length;
      for (let attempt = 0; attempt < 3; attempt++) {
        const blocked = next(e);
        expect(blocked.reason).toBe('WAITING');
        expect(blocked.execution).toBeNull();
      }
      expect(query(e).scopes.find((s) => s.id === 'worker-a')!.turnsAllocated).toBe(1);
      expect(e.engine.view(e.taskId).operations).toHaveLength(operations);
      expect(e.engine.view(e.taskId).budget).toMatchObject({ spent: 10, reserved: 0, unknown: 0 });
      action(e, follow);
      expect(next(e).reason).toBe('WAITING');
      action(e, {
        kind: 'send',
        messageId: 'new-worker-correction',
        to: 'worker-a',
        messageType: 'CORRECTION',
        message: 'A new intervention that requires attention.',
      });
      const resumed = next(e);
      expect(resumed.execution).not.toBeNull();
      expect(resumed.execution!.request.prompt).toContain(
        'A new intervention that requires attention.',
      );
      expect(query(e).scopes.find((s) => s.id === 'child-b')!).toMatchObject({
        state: 'READY',
        candidate: null,
      });
      expect(e.engine.userGet({ taskId: e.taskId })!.state.candidate).toBeNull();
      settle(e, resumed, proposal('progress', 'The fresh correction was consumed once.'));
      action(e, { kind: 'wait', scopeIds: ['child-b'], mode: 'all', afterSequence: 0 }, 'worker-a');
      expect(next(e).reason).toBe('WAITING');
      expect(e.engine.view(e.taskId).budget).toMatchObject({ spent: 20, reserved: 0, unknown: 0 });
    },
  );
  it.each([undefined, 0])(
    'does not wake the root wait with an acknowledged intervention when cursor is %s',
    (afterSequence) => {
      const e = setup();
      spawn(e);
      const follow = {
        kind: 'send' as const,
        messageId: 'consumed-root-followup',
        to: 'root',
        messageType: 'FOLLOW_UP' as const,
        message: 'An already consumed coordinator intervention.',
      };
      action(e, follow, 'worker-a');
      const u = e.engine.userGet({ taskId: e.taskId })!,
        issued = e.engine.userNextTurn({
          id: randomUUID(),
          taskId: e.taskId,
          ownerEpoch: u.view.task.ownerEpoch,
          runId: u.run!.id,
        });
      settle(e, issued, proposal('progress', 'The root intervention was processed.'), false, false);
      expect(query(e).messages.find((m) => m.type === 'FOLLOW_UP')!.status).toBe('APPLIED');
      const q = query(e);
      e.engine.userClusterAction({
        id: randomUUID(),
        taskId: e.taskId,
        planId: q.plan!.id,
        ownerEpoch: e.engine.view(e.taskId).task.ownerEpoch,
        scopeId: 'root',
        scopeEpoch: q.plan!.revision,
        action: {
          kind: 'wait',
          scopeIds: ['worker-a'],
          mode: 'all',
          ...(afterSequence === undefined ? {} : { afterSequence }),
        },
      });
      expect(query(e).rootReady).toBe(false);
      for (let attempt = 0; attempt < 3; attempt++)
        expect(
          e.engine.userNextTurn({
            id: randomUUID(),
            taskId: e.taskId,
            ownerEpoch: e.engine.view(e.taskId).task.ownerEpoch,
            runId: u.run!.id,
          }).execution,
        ).toBeNull();
      expect(e.engine.view(e.taskId).operations).toHaveLength(1);
      expect(e.engine.view(e.taskId).budget).toMatchObject({ spent: 10, reserved: 0, unknown: 0 });
      action(e, follow, 'worker-a');
      expect(query(e).rootReady).toBe(false);
      action(
        e,
        {
          kind: 'send',
          messageId: 'new-root-correction',
          to: 'root',
          messageType: 'CORRECTION',
          message: 'A fresh coordinator intervention.',
        },
        'worker-a',
      );
      expect(query(e).rootReady).toBe(true);
      const resumed = e.engine.userNextTurn({
        id: randomUUID(),
        taskId: e.taskId,
        ownerEpoch: e.engine.view(e.taskId).task.ownerEpoch,
        runId: u.run!.id,
      });
      expect(resumed.execution).not.toBeNull();
      expect(resumed.execution!.request.prompt).toContain('A fresh coordinator intervention.');
      expect(query(e).scopes[0]!).toMatchObject({ state: 'READY', candidate: null });
      expect(e.engine.userGet({ taskId: e.taskId })!.state.candidate).toBeNull();
      settle(
        e,
        resumed,
        proposal('progress', 'The fresh root correction was consumed once.'),
        false,
        false,
      );
      expect(query(e).plan!.rootWaiting).toBeNull();
      action(e, { kind: 'wait', scopeIds: ['worker-a'], mode: 'all', afterSequence: 0 });
      expect(query(e).rootReady).toBe(false);
      action(
        e,
        {
          kind: 'send',
          messageId: 'new-root-correction',
          to: 'root',
          messageType: 'CORRECTION',
          message: 'A fresh coordinator intervention.',
        },
        'worker-a',
      );
      expect(query(e).rootReady).toBe(false);
      expect(e.engine.view(e.taskId).budget).toMatchObject({ spent: 20, reserved: 0, unknown: 0 });
    },
  );
  it('returns only unreleased worker allocations at a root step boundary and resumes with a fresh turn identity', () => {
    const e = setup(200, false, 'ULTRA', 1, 1);
    spawn(e);
    const held = next(e),
      u = e.engine.userGet({ taskId: e.taskId })!,
      root = e.engine.userNextTurn({
        id: randomUUID(),
        taskId: e.taskId,
        ownerEpoch: u.view.task.ownerEpoch,
        runId: u.run!.id,
      });
    expect(root.execution).not.toBeNull();
    settle(e, root, proposal('progress'), false, false);
    expect(e.engine.userGet({ taskId: e.taskId })!.run).toMatchObject({
      state: 'STOPPED',
      reason: 'STEP_LIMIT',
      stepsAllocated: 1,
    });
    expect(
      e.engine.view(e.taskId).operations.find((o) => o.id === held.execution!.operationId),
    ).toMatchObject({ status: 'CANCELLED', actualCost: 0 });
    expect(e.store.getRecord('cluster-operation', held.execution!.operationId)).toMatchObject({
      status: 'SUPERSEDED',
    });
    expect(query(e).scopes[0]!).toMatchObject({
      state: 'READY',
      epoch: 1,
      turnsAllocated: 1,
      turnsYieldedBeforeRelease: 1,
      maxTurns: 1,
    });
    expect(e.engine.view(e.taskId).budget).toMatchObject({ spent: 10, reserved: 0, unknown: 0 });
    e.engine.userStart({
      taskId: e.taskId,
      expectedRevision: e.engine.view(e.taskId).task.revision,
      maxSteps: 1,
    });
    const fresh = next(e);
    expect(fresh.execution!.operationId).not.toBe(held.execution!.operationId);
    expect(fresh.turn!.ordinal).toBe(2);
    expect(
      e.engine.modelRelease({
        id: randomUUID(),
        taskId: e.taskId,
        ownerEpoch: e.engine.view(e.taskId).task.ownerEpoch,
        operationId: held.execution!.operationId,
      }).released,
    ).toBe(false);
    expect(e.engine.view(e.taskId).budget.reserved).toBe(10);
  });
  it('does not cancel a dispatched worker when the root reaches its step boundary', () => {
    const e = setup(200, false, 'ULTRA', 1, 1);
    spawn(e);
    const running = next(e);
    e.engine.modelRelease({
      id: randomUUID(),
      taskId: e.taskId,
      ownerEpoch: e.engine.view(e.taskId).task.ownerEpoch,
      operationId: running.execution!.operationId,
    });
    const u = e.engine.userGet({ taskId: e.taskId })!,
      root = e.engine.userNextTurn({
        id: randomUUID(),
        taskId: e.taskId,
        ownerEpoch: u.view.task.ownerEpoch,
        runId: u.run!.id,
      });
    settle(e, root, proposal('progress'), false, false);
    expect(
      e.engine.view(e.taskId).operations.find((o) => o.id === running.execution!.operationId),
    ).toMatchObject({ status: 'DISPATCHED', actualCost: null });
    expect(query(e).scopes[0]!).toMatchObject({
      state: 'RUNNING',
      epoch: 1,
      turnsYieldedBeforeRelease: 0,
    });
    expect(e.engine.view(e.taskId).budget).toMatchObject({ spent: 10, reserved: 10, unknown: 0 });
  });
  it('applies queued input after returning an unreleased worker reservation instead of deadlocking the inbox barrier', () => {
    const e = setup();
    spawn(e);
    spawn(e, 'worker-b');
    const held = next(e),
      heldPeer = next(e, 'worker-b'),
      u = e.engine.userGet({ taskId: e.taskId })!;
    const queued = e.engine.userSubmitMessage({
      submissionId: randomUUID(),
      taskId: e.taskId,
      message: 'Preserve the root and continue the queued requirement.',
      intent: 'QUEUE',
      expectedInputVersion: u.view.task.inputVersion,
      expectedContractVersion: u.view.task.contractVersion,
      expectedAuthorizationVersion: u.view.task.authorizationVersion,
      expectedOwnerEpoch: u.view.task.ownerEpoch,
      expectedRunId: u.run!.id,
      runPolicy: { maxSteps: 2 },
    });
    expect(queued.receipt.status).toBe('QUEUED');
    expect(e.engine.userInboxYield({ taskId: e.taskId, expectedRunId: u.run!.id }).yielded).toBe(
      true,
    );
    expect(e.engine.view(e.taskId).operations).toHaveLength(2);
    expect(
      e.engine.view(e.taskId).operations.find((o) => o.id === held.execution!.operationId)!.status,
    ).toBe('CANCELLED');
    expect(
      e.engine.view(e.taskId).operations.find((o) => o.id === heldPeer.execution!.operationId)!
        .status,
    ).toBe('CANCELLED');
    expect(e.engine.view(e.taskId).budget.reserved).toBe(0);
    const applied = e.engine.userInboxApply({ taskId: e.taskId });
    expect(applied!.receipt.status).toBe('APPLIED');
    expect(applied!.receipt.applied!.runId).not.toBe(u.run!.id);
    expect(e.engine.userGet({ taskId: e.taskId })!.run).toMatchObject({
      state: 'ACTIVE',
      maxSteps: 2,
      stepsAllocated: 0,
    });
    expect(e.engine.view(e.taskId).budget).toMatchObject({ spent: 0, reserved: 0, unknown: 0 });
  });
  it('makes the inbox governance tick a no-op without a queued message, at a different run, or before the main turn boundary', () => {
    const e = setup(),
      u = e.engine.userGet({ taskId: e.taskId })!;
    expect(e.engine.userInboxYield({ taskId: e.taskId, expectedRunId: u.run!.id }).yielded).toBe(
      false,
    );
    expect(e.engine.view(e.taskId).operations).toHaveLength(0);
    const root = e.engine.userNextTurn({
      id: randomUUID(),
      taskId: e.taskId,
      ownerEpoch: u.view.task.ownerEpoch,
      runId: u.run!.id,
    });
    e.engine.userSubmitMessage({
      submissionId: randomUUID(),
      taskId: e.taskId,
      message: 'Queue only after the original root request boundary.',
      intent: 'QUEUE',
      expectedInputVersion: u.view.task.inputVersion,
      expectedContractVersion: u.view.task.contractVersion,
      expectedAuthorizationVersion: u.view.task.authorizationVersion,
      expectedOwnerEpoch: u.view.task.ownerEpoch,
      expectedRunId: u.run!.id,
    });
    expect(
      e.engine.userInboxYield({ taskId: e.taskId, expectedRunId: 'different-run' }).yielded,
    ).toBe(false);
    expect(e.engine.userInboxYield({ taskId: e.taskId, expectedRunId: u.run!.id }).yielded).toBe(
      false,
    );
    expect(e.engine.view(e.taskId).operations).toHaveLength(1);
    expect(e.engine.view(e.taskId).operations[0]!.id).toBe(root.execution!.operationId);
    expect(e.engine.userGet({ taskId: e.taskId })!.run!.state).toBe('ACTIVE');
    e.engine.userPause({
      taskId: e.taskId,
      expectedRevision: e.engine.view(e.taskId).task.revision,
    });
    expect(e.engine.userInboxYield({ taskId: e.taskId, expectedRunId: u.run!.id }).yielded).toBe(
      false,
    );
    expect(e.engine.userGet({ taskId: e.taskId })!.run!.state).toBe('PAUSED');
  });
  it('yields queued-input governance without aborting dispatched calls or releasing their later UNKNOWN bill', () => {
    const e = setup();
    spawn(e);
    spawn(e, 'prepared');
    const running = next(e),
      prepared = next(e, 'prepared'),
      u = e.engine.userGet({ taskId: e.taskId })!;
    e.engine.modelRelease({
      id: randomUUID(),
      taskId: e.taskId,
      ownerEpoch: u.view.task.ownerEpoch,
      operationId: running.execution!.operationId,
    });
    e.engine.userSubmitMessage({
      submissionId: randomUUID(),
      taskId: e.taskId,
      message: 'Apply after all already-released effects settle.',
      intent: 'QUEUE',
      expectedInputVersion: u.view.task.inputVersion,
      expectedContractVersion: u.view.task.contractVersion,
      expectedAuthorizationVersion: u.view.task.authorizationVersion,
      expectedOwnerEpoch: u.view.task.ownerEpoch,
      expectedRunId: u.run!.id,
      runPolicy: { maxSteps: 2 },
    });
    expect(e.engine.userInboxYield({ taskId: e.taskId, expectedRunId: u.run!.id }).yielded).toBe(
      true,
    );
    expect(
      e.engine.view(e.taskId).operations.find((o) => o.id === prepared.execution!.operationId)!
        .status,
    ).toBe('CANCELLED');
    expect(
      e.engine.view(e.taskId).operations.find((o) => o.id === running.execution!.operationId)!
        .status,
    ).toBe('DISPATCHED');
    expect(e.engine.userInboxApply({ taskId: e.taskId })).toBeNull();
    expect(e.engine.view(e.taskId).budget).toMatchObject({ spent: 0, reserved: 10, unknown: 0 });
    e.engine.modelUnknown({
      id: randomUUID(),
      taskId: e.taskId,
      ownerEpoch: e.engine.view(e.taskId).task.ownerEpoch,
      operationId: running.execution!.operationId,
      reasonCode: 'STREAM_INTERRUPTED',
    });
    expect(e.engine.view(e.taskId).budget).toMatchObject({ spent: 0, reserved: 0, unknown: 10 });
    expect(e.engine.userInboxApply({ taskId: e.taskId })).toBeNull();
    expect(e.engine.userInboxYield({ taskId: e.taskId, expectedRunId: u.run!.id }).yielded).toBe(
      false,
    );
  });
  it('holds ASK writes durably, then applies only the approved original effect without another model turn', () => {
    const e = setup(200, true),
      authority = new ApprovalAuthority(e.store, { task: (id) => e.engine.view(id).task });
    authority.ensure(e.taskId, 'ASK');
    spawn(e);
    const original = query(e).scopes[0]!.workspaceRevisionHash!,
      n = next(e),
      call = {
        name: 'workspace.edit' as const,
        arguments: {
          expectedRevisionHash: original,
          edits: [
            {
              op: 'create' as const,
              path: 'src/approved.ts',
              expectedHash: null,
              content: 'export const approved = true;\n',
            },
          ],
        },
      };
    settle(e, n, { ...proposal('progress'), kind: 'tool', tool: call });
    const pending = authority.list({ taskId: e.taskId }).requests[0]!;
    expect(pending.status).toBe('PENDING');
    expect(query(e).scopes[0]!).toMatchObject({
      state: 'WAITING',
      reason: 'APPROVAL_REQUIRED',
      workspaceRevisionHash: original,
    });
    expect(next(e).reason).toBe('APPROVAL_PENDING');
    expect(e.engine.view(e.taskId).operations).toHaveLength(1);
    const approved = authority.decide({
      taskId: e.taskId,
      approvalId: pending.id,
      expectedPolicyRevision: 1,
      decision: 'APPROVE',
      reason: 'Reviewed this exact isolated file creation.',
    });
    e.engine.clusterApprovalDecided(approved.request);
    expect(query(e).scopes[0]!.state).toBe('READY');
    expect(next(e).reason).toBe('TOOL_APPLIED');
    expect(query(e).scopes[0]!.workspaceRevisionHash).not.toBe(original);
    expect(e.engine.view(e.taskId).operations).toHaveLength(1);
    expect(authority.list({ taskId: e.taskId }).requests[0]!.status).toBe('RELEASED');
    expect(e.engine.view(e.taskId).budget.spent).toBe(10);
  });
  it('keeps a denied ASK write as a blocked no-effect obligation instead of creating a fresh source or candidate', () => {
    const e = setup(200, true),
      authority = new ApprovalAuthority(e.store, { task: (id) => e.engine.view(id).task });
    authority.ensure(e.taskId, 'ASK');
    spawn(e);
    const original = query(e).scopes[0]!.workspaceRevisionHash!,
      n = next(e);
    settle(e, n, {
      ...proposal('progress'),
      kind: 'tool',
      tool: {
        name: 'workspace.edit',
        arguments: {
          expectedRevisionHash: original,
          edits: [
            { op: 'create', path: 'src/denied.ts', expectedHash: null, content: 'Never publish.' },
          ],
        },
      },
    });
    const pending = authority.list({ taskId: e.taskId }).requests[0]!,
      denied = authority.decide({
        taskId: e.taskId,
        approvalId: pending.id,
        expectedPolicyRevision: 1,
        decision: 'DENY',
        reason: 'This exact change is unwanted.',
      });
    e.engine.clusterApprovalDecided(denied.request);
    expect(query(e).scopes[0]!).toMatchObject({
      state: 'BLOCKED',
      reason: 'APPROVAL_DENIED',
      workspaceRevisionHash: original,
      candidate: null,
    });
    expect(e.engine.view(e.taskId).operations).toHaveLength(1);
    expect(authority.list({ taskId: e.taskId }).requests[0]!.status).toBe('DENIED');
  });
  it('consumes stale ASK obligations after a policy change without reusing the old permission', () => {
    const e = setup(200, true),
      authority = new ApprovalAuthority(e.store, { task: (id) => e.engine.view(id).task });
    authority.ensure(e.taskId, 'ASK');
    spawn(e);
    const original = query(e).scopes[0]!.workspaceRevisionHash!,
      n = next(e);
    settle(e, n, {
      ...proposal('progress'),
      kind: 'tool',
      tool: {
        name: 'workspace.edit',
        arguments: {
          expectedRevisionHash: original,
          edits: [
            {
              op: 'create',
              path: 'src/stale.ts',
              expectedHash: null,
              content: 'No effect without a fresh decision.',
            },
          ],
        },
      },
    });
    authority.configure({
      taskId: e.taskId,
      expectedRevision: e.engine.view(e.taskId).task.revision,
      expectedPolicyRevision: 1,
      mode: 'AUTO',
    });
    const stale = authority.list({ taskId: e.taskId }).requests[0]!;
    expect(stale.status).toBe('STALE');
    e.engine.clusterApprovalDecided(stale);
    const scope = query(e).scopes[0]!;
    expect(scope).toMatchObject({
      state: 'BLOCKED',
      reason: 'APPROVAL_STALE',
      pendingToolRequestId: null,
      workspaceRevisionHash: original,
      candidate: null,
    });
    expect(e.engine.view(e.taskId).operations).toHaveLength(1);
  });
  it('admits two scopes concurrently into the one root ledger and retains a root integration tail', () => {
    const e = setup(60);
    spawn(e);
    spawn(e, 'worker-b');
    spawn(e, 'worker-c');
    const a = next(e),
      b = next(e, 'worker-b');
    expect(a.execution).not.toBeNull();
    expect(b.execution).not.toBeNull();
    expect(e.engine.view(e.taskId).budget).toMatchObject({ reserved: 20, available: 40 });
    expect(query(e)).toMatchObject({ minimumRootCalls: 4, protectedRootMicroUsd: 40 });
    expect(next(e, 'worker-c').reason).toBe('BACKPRESSURE');
    settle(e, a);
    settle(e, b);
    expect(query(e).scopes[0]!.usage?.spent).toBe(10);
    expect(next(e, 'worker-c').reason).toBe('BUDGET_PROTECTED');
    expect(e.engine.view(e.taskId).budget).toMatchObject({
      spent: 20,
      reserved: 0,
      unknown: 0,
      available: 40,
    });
  });
  it('persists targeted messages once, acknowledges consumption separately, and yields a parent wait slot', () => {
    const e = setup();
    spawn(e);
    action(e, { kind: 'wait', scopeIds: ['worker-a'], mode: 'all', afterSequence: 0 });
    expect(query(e).rootReady).toBe(false);
    const a = {
        kind: 'send' as const,
        messageId: 'follow-up',
        to: 'worker-a',
        messageType: 'FOLLOW_UP' as const,
        message: 'Check the edge case.',
      },
      id = randomUUID();
    action(e, a, 'root', id);
    action(e, a, 'root', id);
    expect(query(e).messages.filter((m) => m.type === 'FOLLOW_UP')).toHaveLength(1);
    const n = next(e);
    expect(n.execution!.request.prompt).toContain('Check the edge case.');
    expect(query(e).messages.find((m) => m.type === 'FOLLOW_UP')!.status).toBe('RECEIVED');
    settle(e, n);
    expect(query(e).messages.find((m) => m.type === 'FOLLOW_UP')!.status).toBe('APPLIED');
    expect(query(e).rootReady).toBe(true);
    const hash = query(e).scopes[0]!.candidate!.artifactHash;
    expect(query(e).unresolvedScopeIds).toEqual(['worker-a']);
    action(e, {
      kind: 'merge',
      scopeId: 'worker-a',
      candidateArtifactHash: hash,
      disposition: 'INCLUDE',
      reason: 'Preserved for independent integration review.',
    });
    expect(query(e).unresolvedScopeIds).toEqual([]);
    expect(e.engine.userGet({ taskId: e.taskId })!.state.candidate).toBeNull();
  });
  it('protects every outstanding fan-out decision and the final integration call rather than one static tail', () => {
    const e = setup(150);
    for (let index = 0; index < 10; index++) spawn(e, 'fan-' + index);
    expect(query(e)).toMatchObject({ minimumRootCalls: 11, protectedRootMicroUsd: 110 });
    expect(e.engine.view(e.taskId).budget.reserved).toBe(0);
    for (let index = 0; index < 4; index++) settle(e, next(e, 'fan-' + index));
    expect(e.engine.view(e.taskId).budget).toMatchObject({
      spent: 40,
      reserved: 0,
      unknown: 0,
      available: 110,
    });
    expect(next(e, 'fan-4').reason).toBe('BUDGET_PROTECTED');
    expect(e.engine.view(e.taskId).budget.available).toBe(110);
    expect(query(e).unresolvedScopeIds).toHaveLength(10);
  });
  it('decreases the protected tail only after explicit per-scope adjudication, without creating a new budget', () => {
    const e = setup(80);
    for (let index = 0; index < 3; index++) spawn(e, 'decision-' + index);
    for (let index = 0; index < 3; index++) settle(e, next(e, 'decision-' + index));
    spawn(e, 'waiting');
    expect(query(e)).toMatchObject({ minimumRootCalls: 5, protectedRootMicroUsd: 50 });
    expect(next(e, 'waiting').reason).toBe('BUDGET_PROTECTED');
    const adjudicate = (id: string) =>
      action(e, {
        kind: 'merge',
        scopeId: id,
        candidateArtifactHash: query(e).scopes.find((s) => s.id === id)!.candidate!.artifactHash,
        disposition: 'REJECT',
        reason: 'Explicitly considered this candidate and rejected its contribution.',
      });
    adjudicate('decision-0');
    expect(query(e)).toMatchObject({ minimumRootCalls: 4, protectedRootMicroUsd: 40 });
    expect(e.engine.view(e.taskId).budget).toMatchObject({
      limit: 80,
      spent: 30,
      reserved: 0,
      available: 50,
    });
    action(e, {
      kind: 'handoff',
      target: 'waiting',
      roleId: 'worker',
      checkpoint: 'Retry only after an explicit root decision released enough existing budget.',
    });
    const issued = next(e, 'waiting');
    expect(issued.execution).not.toBeNull();
    expect(e.engine.view(e.taskId).budget).toMatchObject({
      spent: 30,
      reserved: 10,
      available: 40,
    });
    settle(e, issued);
    adjudicate('decision-1');
    expect(query(e)).toMatchObject({ minimumRootCalls: 3, protectedRootMicroUsd: 30 });
    adjudicate('decision-2');
    expect(query(e)).toMatchObject({ minimumRootCalls: 2, protectedRootMicroUsd: 20 });
    adjudicate('waiting');
    expect(query(e)).toMatchObject({ minimumRootCalls: 1, protectedRootMicroUsd: 10 });
    expect(e.engine.view(e.taskId).budget).toMatchObject({
      limit: 80,
      spent: 40,
      reserved: 0,
      unknown: 0,
      available: 40,
    });
  });
  it('retains UNKNOWN reservations in addition to the dynamic root tail and refuses spending the same remainder twice', () => {
    const e = setup(40);
    spawn(e);
    spawn(e, 'unknown-peer');
    const issued = next(e);
    settle(e, issued, proposal(), true);
    expect(e.engine.view(e.taskId).budget).toMatchObject({
      spent: 0,
      reserved: 0,
      unknown: 10,
      available: 30,
    });
    expect(query(e)).toMatchObject({ minimumRootCalls: 3, protectedRootMicroUsd: 30 });
    expect(next(e, 'unknown-peer').reason).toBe('BUDGET_PROTECTED');
    expect(query(e).scopes.find((s) => s.id === 'worker-a')!.candidate).toBeNull();
    expect(e.engine.view(e.taskId).budget.unknown).toBe(10);
    action(e, {
      kind: 'cancel',
      target: 'worker-a',
      reason:
        'Explicitly stop the unresolved branch; its provider bill still needs reconciliation.',
    });
    expect(query(e)).toMatchObject({ minimumRootCalls: 2, protectedRootMicroUsd: 20 });
    expect(e.engine.view(e.taskId).budget).toMatchObject({ unknown: 10, available: 30 });
  });
  it('holds UNKNOWN billing and never accepts a plausible proposal from an unresolved call', () => {
    const e = setup();
    spawn(e);
    const n = next(e);
    settle(e, n, proposal(), true);
    expect(query(e).scopes[0]!.candidate).toBeNull();
    expect(e.engine.view(e.taskId).budget.unknown).toBe(10);
    expect(next(e).reason).toBe('UNRESOLVED_OPERATION');
  });
  it('observes an already settled turn after a crash boundary without allocating or charging again', () => {
    const e = setup();
    spawn(e);
    const n = next(e);
    settle(e, n, proposal(), false, false);
    const observed = next(e);
    expect(observed.reason).toBe('OBSERVE_REQUIRED');
    expect(observed.execution!.operationId).toBe(n.execution!.operationId);
    expect(e.engine.view(e.taskId).operations).toHaveLength(1);
    e.engine.clusterObserve({ taskId: e.taskId, operationId: n.execution!.operationId });
    expect(query(e).scopes[0]!.state).toBe('CANDIDATE');
  });
  it('archives a late native result after scope interruption without restoring commit rights', () => {
    const e = setup();
    spawn(e);
    const n = next(e),
      execution = n.execution!;
    e.engine.modelRelease({
      id: randomUUID(),
      taskId: e.taskId,
      ownerEpoch: e.engine.view(e.taskId).task.ownerEpoch,
      operationId: execution.operationId,
    });
    action(e, { kind: 'interrupt', target: 'worker-a', reason: 'Change the local approach.' });
    const p = e.artifacts.put(canonicalJson(proposal())),
      stream = e.artifacts.put('late native fixture'),
      profile = estimateReservation(execution.priceProfile);
    e.engine.modelResult(
      {
        id: randomUUID(),
        taskId: e.taskId,
        ownerEpoch: e.engine.view(e.taskId).task.ownerEpoch,
        operationId: execution.operationId,
        streamArtifactHash: stream.hash,
        candidateArtifactHash: p.hash,
      },
      {
        reason: 'complete',
        terminal: true,
        hasErrors: false,
        candidateArtifactHash: p.hash,
        streamArtifactHash: stream.hash,
        billing: {
          status: 'KNOWN',
          costMicroUsd: 10,
          source: 'reported-usage-price-estimate',
          profileHash: profile.profileHash,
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
    e.engine.clusterObserve({ taskId: e.taskId, operationId: execution.operationId });
    expect(query(e).scopes[0]!).toMatchObject({ state: 'PAUSED', epoch: 2, candidate: null });
    expect(e.engine.view(e.taskId).budget.spent).toBe(10);
  });
  it('isolates branch edits and merges with exact root hashes instead of mutating the root head', () => {
    const e = setup(200, true);
    spawn(e);
    const original = e.engine.userGet({ taskId: e.taskId })!.workspace!,
      revision = JSON.parse(e.artifacts.read(original.revisionHash).toString('utf8')),
      manifest = JSON.parse(e.artifacts.read(revision.project.manifestHash).toString('utf8'));
    const n = next(e);
    settle(e, n, {
      ...proposal('progress'),
      kind: 'tool',
      tool: {
        name: 'workspace.edit',
        arguments: {
          expectedRevisionHash: original.revisionHash,
          edits: [
            {
              op: 'write',
              path: 'src/main.ts',
              expectedHash: manifest.entries[0].artifactHash,
              content: 'export const value = 2;\n',
            },
          ],
        },
      },
    });
    const scope = query(e).scopes[0]!;
    expect(scope.workspaceRevisionHash).not.toBe(original.revisionHash);
    expect(e.engine.userGet({ taskId: e.taskId })!.workspace!.revisionHash).toBe(
      original.revisionHash,
    );
    const done = next(e);
    const hash = settle(e, done);
    action(e, {
      kind: 'merge',
      scopeId: scope.id,
      candidateArtifactHash: hash,
      disposition: 'INCLUDE',
      reason: 'Apply non-conflicting change; independent root review remains.',
    });
    expect(e.engine.userGet({ taskId: e.taskId })!.workspace!.revisionHash).toBe(
      scope.workspaceRevisionHash,
    );
    expect(e.engine.userGet({ taskId: e.taskId })!.workspace!.review).toBeNull();
  });
  it('keeps narrowing controls usable when config originals disappear and pauses the entire tree atomically', () => {
    const e = setup();
    spawn(e);
    const n = next(e);
    unlinkSync(e.artifacts.pathFor(query(e).plan!.configArtifactHash));
    expect(() =>
      action(e, {
        kind: 'cancel',
        target: 'worker-a',
        reason: 'Stop safely despite a damaged display original.',
      }),
    ).not.toThrow();
    expect(query(e).scopes[0]!.state).toBe('CANCELLED');
    expect(e.engine.view(e.taskId).budget.reserved).toBe(0);
    const user = e.engine.userGet({ taskId: e.taskId })!;
    e.engine.userStop({
      taskId: e.taskId,
      expectedRunId: user.run!.id,
      expectedOwnerEpoch: user.view.task.ownerEpoch,
      action: 'PAUSE',
    });
    expect(query(e).plan!.state).toBe('PAUSED');
    expect(() =>
      e.engine.modelRelease({
        id: randomUUID(),
        taskId: e.taskId,
        operationId: n.execution!.operationId,
        ownerEpoch: e.engine.view(e.taskId).task.ownerEpoch,
      }),
    ).not.toThrow();
  });
  it('rejects cyclic ancestry dependencies, undelegated writes and invalid graph reads', () => {
    const e = setup();
    spawn(e);
    expect(() =>
      action(
        e,
        {
          kind: 'spawn',
          scopeId: 'child',
          roleId: 'worker',
          packet: {
            goal: 'local',
            criterionIds: ['complete'],
            acceptance: ['finite'],
            facts: [],
            obligations: [],
            artifactHashes: [],
          },
          dependencies: ['worker-a'],
        },
        'worker-a',
      ),
    ).toThrow(/parent or ancestor/);
    spawn(e, 'worker-b');
    expect(() =>
      action(
        e,
        { kind: 'status', scopeIds: ['worker-b'], offsetBytes: 0, maxBytes: 4096 },
        'worker-a',
      ),
    ).toThrow(/dependency or containment/);
  });
  it('creates a fresh input generation with the frozen role pool and archives old scopes', () => {
    const e = setup();
    spawn(e);
    const old = query(e).plan!,
      oldRole = old.roles[0]!.slot;
    e.engine.userAppend({
      taskId: e.taskId,
      expectedRevision: e.engine.view(e.taskId).task.revision,
      message: 'Retain all constraints and also examine the boundary case.',
    });
    const fresh = query(e).plan!;
    expect(fresh.id).not.toBe(old.id);
    expect(fresh.roles[0]!.slot).toEqual(oldRole);
    expect(fresh.state).toBe('PAUSED');
    expect(query(e).scopes).toHaveLength(0);
    expect(e.engine.userCluster({ taskId: e.taskId, planId: old.id }).scopes[0]!.state).toBe(
      'CANCELLED',
    );
    e.engine.userStart({
      taskId: e.taskId,
      expectedRevision: e.engine.view(e.taskId).task.revision,
      maxSteps: 20,
    });
    spawn(e, 'new-worker');
    const n = next(e, 'new-worker');
    expect(n.execution!.request.prompt).toContain('examine the boundary case');
    expect(e.engine.view(e.taskId).budget.spent).toBe(0);
  });
  it('does not re-release an admitted call after process recovery; explicit resume gets a new logical turn', () => {
    const e = setup();
    spawn(e);
    const first = next(e);
    e.engine.recoverUserRuns();
    expect(query(e).plan!.state).toBe('PAUSED');
    expect(e.engine.view(e.taskId).budget.reserved).toBe(0);
    expect(next(e).execution).toBeNull();
    const u = e.engine.userGet({ taskId: e.taskId })!;
    e.engine.userResume({
      taskId: e.taskId,
      expectedRevision: u.view.task.revision,
      runId: u.run!.id,
    });
    const second = next(e);
    expect(second.execution!.operationId).not.toBe(first.execution!.operationId);
    expect(
      e.engine.view(e.taskId).operations.find((o) => o.id === first.execution!.operationId)!.status,
    ).toBe('CANCELLED');
  });
  it('wakes a waiting coordinator for needs-input and budget interventions without declaring dependencies complete', () => {
    const e = setup(30);
    spawn(e);
    action(e, {
      kind: 'wait',
      scopeIds: ['worker-a'],
      mode: 'all',
      afterSequence: query(e).eventSequence,
    });
    const n = next(e);
    settle(e, n, {
      ...proposal('progress'),
      kind: 'needs_input',
      message: 'An assumption needs user confirmation.',
    });
    expect(query(e).rootReady).toBe(true);
    expect(query(e).unresolvedScopeIds).toEqual(['worker-a']);
    const other = setup(10);
    spawn(other);
    action(other, {
      kind: 'wait',
      scopeIds: ['worker-a'],
      mode: 'all',
      afterSequence: query(other).eventSequence,
    });
    expect(next(other).reason).toBe('BUDGET_PROTECTED');
    expect(query(other).rootReady).toBe(true);
    expect(query(other).messages.some((m) => m.type === 'BLOCKED')).toBe(true);
  });
  it('requires current nested project guidance before an isolated worker edit can have an effect', () => {
    const e = setup(200, true),
      workspace = e.engine.userGet({ taskId: e.taskId })!.workspace!,
      rootRevision = JSON.parse(e.artifacts.read(workspace.revisionHash).toString('utf8')),
      manifest = JSON.parse(e.artifacts.read(rootRevision.project.manifestHash).toString('utf8'));
    const guidance = e.artifacts.put('Scoped convention: keep exported constants explicit.\n');
    const edit = importedEdit(e, workspace.revisionHash, [
      { op: 'create', path: 'src/nested/AGENTS.md', expectedHash: null, content: guidanceText() },
    ]);
    workspace.revisionHash = edit;
    e.store.putRecord('user-workspace', e.taskId, workspace);
    spawn(e);
    const scope = query(e).scopes[0]!,
      initial = next(e),
      call = {
        name: 'workspace.edit' as const,
        arguments: {
          expectedRevisionHash: scope.workspaceRevisionHash!,
          edits: [
            {
              op: 'create' as const,
              path: 'src/nested/new.ts',
              expectedHash: null,
              content: 'export const nested = 1;\n',
            },
          ],
        },
      };
    expect(initial.execution!.request.prompt).not.toContain(guidanceText().trim());
    settle(e, initial, { ...proposal('progress'), kind: 'tool', tool: call });
    expect(query(e).scopes[0]!.workspaceRevisionHash).toBe(scope.workspaceRevisionHash);
    const follow = next(e);
    expect(follow.execution!.request.prompt).toContain(guidanceText().trim());
    settle(e, follow, { ...proposal('progress'), kind: 'tool', tool: call });
    expect(query(e).scopes[0]!.workspaceRevisionHash).not.toBe(scope.workspaceRevisionHash);
    void manifest;
    void guidance;
  });
});

import { executeWorkspaceTool } from '../packages/workspaces/src/index.js';
function guidanceText() {
  return 'Scoped convention: keep exported constants explicit.\n';
}
function importedEdit(e: Env, revision: string, edits: unknown[]) {
  const result = executeWorkspaceTool(e.dir, revision, {
    name: 'workspace.edit',
    arguments: { expectedRevisionHash: revision, edits },
  });
  if (result.status !== 'OK' || result.payload.kind !== 'edit')
    throw new Error('FIXTURE_EDIT_FAILED');
  return result.payload.nextRevisionHash;
}
