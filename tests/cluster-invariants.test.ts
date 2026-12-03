import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ClusterSupervisor } from '../packages/control/src/cluster-supervisor.js';
import { runClusterScope } from '../packages/kernel/src/cluster-runner.js';
import type { KernelClient } from '../packages/kernel/src/index.js';
import { Engine } from '../packages/kernel/src/engine.js';
import { ObjectAuthority } from '../packages/kernel/src/object-state.js';
import { planningRecordRetentionPolicy } from '../packages/kernel/src/retention-execution-planning.js';
import type { ObjectRef } from '../packages/contracts/src/objects.js';
import { openStore, ArtifactStore, type Store } from '../packages/storage/src/index.js';
import { canonicalJson } from '../packages/contracts/src/index.js';
import type {
  ClusterAction,
  ClusterNextResult,
  UserClusterView,
} from '../packages/contracts/src/cluster.js';
import type { WorkProposal } from '../packages/contracts/src/user-task.js';
import { estimateReservation } from '../packages/providers/src/billing.js';

const envs: Array<{ dir: string; store: Store }> = [];
afterEach(() => {
  for (const e of envs.splice(0)) {
    e.store.close();
    if (
      dirname(resolve(e.dir)) !== resolve(tmpdir()) ||
      !basename(e.dir).startsWith('horae-cluster-invariants-')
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
function setup(budget = 200, workspace = false, strategy: 'ULTRA' | 'DELEGATED' = 'ULTRA') {
  const dir = mkdtempSync(join(tmpdir(), 'horae-cluster-invariants-')),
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
        id: 'reader',
        label: 'Read-only local role',
        model: {
          connectionId: 'model',
          connectionRevision: 1,
          priceProfile: profile(),
          maxOutputTokens: 1000,
        },
        allowedTools: workspace ? ['workspace.read'] : [],
        writePaths: [],
        canSpawn: true,
      },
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
    maxTurnsPerScope: 8,
    reason: 'Explicit offline test cluster',
  });
  engine.userStart({ taskId, expectedRevision: engine.view(taskId).task.revision, maxSteps: 20 });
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
  n: ClusterNextResult,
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

describe('independent cluster authority and intervention failure sequences', () => {
  it('counts the main line and workers in the same admission slots without spending or advancing a blocked root turn', () => {
    const e = setup(70);
    spawn(e);
    spawn(e, 'worker-b');
    spawn(e, 'worker-c');
    const a = next(e);
    next(e, 'worker-b');
    let u = e.engine.userGet({ taskId: e.taskId })!;
    const before = e.engine.view(e.taskId),
      ordinal = u.state.nextTurnOrdinal;
    const blocked = e.engine.userNextTurn({
      id: randomUUID(),
      taskId: e.taskId,
      ownerEpoch: u.view.task.ownerEpoch,
      runId: u.run!.id,
    });
    expect(blocked.turn).toBeNull();
    expect(e.engine.userGet({ taskId: e.taskId })!.state.nextTurnOrdinal).toBe(ordinal);
    expect(e.engine.view(e.taskId).budget).toEqual(before.budget);
    settle(e, a);
    u = e.engine.userGet({ taskId: e.taskId })!;
    const root = e.engine.userNextTurn({
      id: randomUUID(),
      taskId: e.taskId,
      ownerEpoch: u.view.task.ownerEpoch,
      runId: u.run!.id,
    });
    expect(root.execution).not.toBeNull();
    expect(query(e).activeCalls).toBe(2);
    expect(next(e, 'worker-c').reason).toBe('BACKPRESSURE');
    expect(e.engine.view(e.taskId).budget).toMatchObject({
      spent: 10,
      reserved: 20,
      unknown: 0,
      available: 40,
    });
  });
  it('does not treat a still-bound snapshot file hash as read permission after capability narrowing', () => {
    const e = setup(300, true),
      initial = e.engine.userGet({ taskId: e.taskId })!;
    const revision = JSON.parse(e.artifacts.read(initial.workspace!.revisionHash).toString('utf8')),
      manifest = JSON.parse(e.artifacts.read(revision.project.manifestHash).toString('utf8')),
      fileHash = manifest.entries[0].artifactHash;
    e.engine.command({
      id: randomUUID(),
      protocolVersion: 1,
      type: 'task.authorize',
      payload: {
        taskId: e.taskId,
        ownerEpoch: initial.view.task.ownerEpoch,
        expectedRevision: initial.view.task.revision,
        allowedCapabilities: initial.view.task.allowedCapabilities.filter(
          (name) => !['project.read', 'workspace.read', 'knowledge.read'].includes(name),
        ),
      },
    });
    const current = e.engine.userGet({ taskId: e.taskId })!;
    expect(current.projectGrant!.state).toBe('ACTIVE');
    expect(current.workspace!.state).toBe('ACTIVE');
    e.engine.userClusterConfigure({
      taskId: e.taskId,
      expectedRevision: current.view.task.revision,
      strategy: 'ULTRA',
      roles: [
        {
          id: 'reader',
          label: 'No read capability',
          model: {
            connectionId: 'model',
            connectionRevision: 1,
            priceProfile: profile(),
            maxOutputTokens: 1000,
          },
          allowedTools: [],
          writePaths: [],
          canSpawn: false,
        },
      ],
      maxActive: 2,
      maxDepth: 1,
      maxTurnsPerScope: 2,
      reason: 'Respect narrowed root read capabilities.',
    });
    expect(() =>
      action(e, {
        kind: 'spawn',
        scopeId: 'read-denied',
        roleId: 'reader',
        packet: {
          goal: 'No hash capability bypass.',
          criterionIds: ['complete'],
          acceptance: ['No revoked read'],
          facts: [],
          obligations: [],
          artifactHashes: [fileHash],
        },
        dependencies: [],
      }),
    ).toThrow(/undisclosed|denied/i);
  });
  it('does not forward an undisclosed complete proposal across a later authorization revocation into a newly configured worker', () => {
    const e = setup(300, true);
    spawn(e);
    const oldHash = settle(
      e,
      next(e),
      proposal('candidate', 'An old complete proposal from a previously authorized project scope.'),
    );
    let u = e.engine.userGet({ taskId: e.taskId })!;
    e.engine.userRevokeWorkspace({
      taskId: e.taskId,
      expectedRevision: u.view.task.revision,
      workspaceId: u.workspace!.id,
      expectedAuthorizationVersion: u.view.task.authorizationVersion,
    });
    e.engine.userClusterConfigure({
      taskId: e.taskId,
      expectedRevision: e.engine.view(e.taskId).task.revision,
      strategy: 'ULTRA',
      roles: [
        {
          id: 'reader',
          label: 'New authorization scope',
          model: {
            connectionId: 'model',
            connectionRevision: 1,
            priceProfile: profile(),
            maxOutputTokens: 1000,
          },
          allowedTools: [],
          writePaths: [],
          canSpawn: false,
        },
      ],
      maxActive: 2,
      maxDepth: 1,
      maxTurnsPerScope: 2,
      reason: 'New explicitly authorized configuration after revocation.',
    });
    expect(() =>
      action(e, {
        kind: 'spawn',
        scopeId: 'new-reader',
        roleId: 'reader',
        packet: {
          goal: 'Do not redisclose revoked original.',
          criterionIds: ['complete'],
          acceptance: ['Keep revoked originals closed'],
          facts: [],
          obligations: [],
          artifactHashes: [oldHash],
        },
        dependencies: [],
      }),
    ).toThrow(/undisclosed|denied/i);
    expect(query(e).scopes).toEqual([]);
  });
  const localClient = (e: Env) =>
    ({
      onEvents: () => () => {},
      view: async () => e.engine.view(e.taskId),
      request: async (method: string, raw: unknown) => {
        if (method === 'control.userCluster') return e.engine.userCluster(raw);
        if (method === 'control.userTask') return e.engine.userGet(raw);
        if (method === 'cluster.next') return e.engine.clusterNext(raw);
        if (method === 'control.userClusterAction')
          return e.engine.userClusterAction((raw as { input: unknown }).input);
        if (method === 'model.release') return e.engine.modelRelease(raw);
        throw new Error('UNEXPECTED_INDEPENDENT_TEST_ROUTE:' + method);
      },
    }) as unknown as KernelClient;
  it('supervision wakes only the already-authorized main run for an intervention event', async () => {
    const e = setup();
    spawn(e);
    action(e, {
      kind: 'wait',
      scopeIds: ['worker-a'],
      mode: 'all',
      afterSequence: query(e).eventSequence,
    });
    settle(e, next(e), { ...proposal('progress'), kind: 'needs_input' });
    const current = e.engine.userGet({ taskId: e.taskId })!,
      resume = vi.fn(),
      credential = vi.fn(async () => {
        throw new Error('Must not execute a waiting scope');
      });
    const supervisor = new ClusterSupervisor(localClient(e), e.dir, {
      execution: () => ({ credential }),
      rootRunning: () => false,
      resumeRoot: resume,
      changed: () => {},
    });
    supervisor.start(e.taskId);
    await supervisor.drain();
    expect(resume).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ task: expect.objectContaining({ id: e.taskId }) }),
      current.run!.id,
    );
    expect(credential).not.toHaveBeenCalled();
    expect(query(e).unresolvedScopeIds).toEqual(['worker-a']);
  });
  it('never releases new scope work after the supervisor shutdown admission gate', async () => {
    const e = setup();
    spawn(e);
    const credential = vi.fn(async () => {
      throw new Error('No new release');
    });
    const supervisor = new ClusterSupervisor(localClient(e), e.dir, {
      execution: () => ({ credential }),
      rootRunning: () => false,
      resumeRoot: vi.fn(),
      changed: () => {},
    });
    supervisor.stopAdmitting();
    supervisor.start(e.taskId);
    await supervisor.drain();
    expect(credential).not.toHaveBeenCalled();
    expect(e.engine.view(e.taskId).operations).toHaveLength(0);
    expect(query(e).scopes[0]!.state).toBe('READY');
  });
  it('coalesces only identical local scope identities when tasks and plans contain colons', async () => {
    const e = setup(),
      client = localClient(e);
    const query = vi.spyOn(client, 'request').mockResolvedValue({ plan: null, scopes: [] });
    const options = {
      credential: async () => {
        throw new Error('No execution needed');
      },
    };
    const first = runClusterScope(client, e.dir, 'project:ui', 'plan', 'review', 1, options);
    const replay = runClusterScope(client, e.dir, 'project:ui', 'plan', 'review', 1, options);
    const second = runClusterScope(client, e.dir, 'project', 'ui:plan', 'review', 1, options);
    await Promise.all([first, replay, second]);
    expect(first).toBe(replay);
    expect(query.mock.calls).toEqual([
      ['control.userCluster', { taskId: 'project:ui' }],
      ['control.userCluster', { taskId: 'project' }],
    ]);
  });
  it('retains the actual dependency grant and refreshes it for the current consumer generation', () => {
    const e = setup();
    expect(() => spawn(e, 'root')).toThrow(
      expect.objectContaining({ code: 'CLUSTER_SCOPE_RESERVED' }),
    );
    spawn(e, 'producer');
    spawn(e, 'consumer', ['producer']);
    settle(e, next(e, 'producer'));
    expect(next(e, 'consumer').execution).not.toBeNull();
    const task = e.engine.view(e.taskId).task;
    const consumer = query(e).scopes.find((scope) => scope.id === 'consumer')!;
    const [grant] = e.store.recordsForTask<{
      taskId: string;
      producerScopeId: string;
      consumerScopeId: string;
      candidateHash: string;
      planId?: string;
      scopeEpoch?: number;
      authorizationVersion: number;
      object: ObjectRef;
    }>('scope-object-grant', e.taskId);
    expect(grant?.candidateHash).toEqual(grant?.object.version);
    const key = 'consumer:' + grant!.object.id,
      objects = new ObjectAuthority(e.store, e.artifacts);
    const { planId, scopeEpoch, ...legacy } = grant!;
    expect(planningRecordRetentionPolicy('scope-object-grant', key, legacy)?.edges).toContainEqual({
      hash: grant!.candidateHash,
      format: 'work-proposal',
      path: 'candidateHash',
    });
    expect({ planId, scopeEpoch }).toEqual({ planId: consumer.planId, scopeEpoch: consumer.epoch });
    expect(objects.get(task, 'consumer', grant!.object.id, grant!.object.version)).toEqual(
      grant!.object,
    );
    e.store.putRecord('cluster-scope', consumer.id, { ...consumer, epoch: consumer.epoch + 1 });
    expect(() => objects.get(task, 'consumer', grant!.object.id, grant!.object.version)).toThrow(
      expect.objectContaining({ code: 'OBJECT_ACCESS_DENIED' }),
    );
    // An old row has no generation. Its still-selected dependency can independently establish access.
    e.store.putRecord('scope-object-grant', key, legacy);
    expect(objects.get(task, 'consumer', grant!.object.id, grant!.object.version)).toEqual(
      grant!.object,
    );
    e.store.putRecord('cluster-scope', consumer.id, {
      ...consumer,
      dependencies: [],
      dependencyEdges: [],
    });
    expect(() => objects.get(task, 'consumer', grant!.object.id, grant!.object.version)).toThrow(
      expect.objectContaining({ code: 'OBJECT_ACCESS_DENIED' }),
    );
  });
  it('pauses a credential-boundary failure exactly once and does not reinterpret ordinary root resume as permission to retry it', async () => {
    const e = setup();
    spawn(e);
    const client = localClient(e),
      credential = vi.fn(async () => {
        throw new Error('Injected local credential failure');
      });
    let q = query(e);
    await runClusterScope(client, e.dir, e.taskId, q.plan!.id, 'worker-a', q.scopes[0]!.epoch, {
      credential,
    });
    q = query(e);
    expect(q.scopes[0]!).toMatchObject({
      state: 'PAUSED',
      reason: 'SCOPE_INTERRUPT:CREDENTIAL_UNAVAILABLE',
      epoch: 2,
      candidate: null,
    });
    const u = e.engine.userGet({ taskId: e.taskId })!;
    e.engine.userPause({ taskId: e.taskId, expectedRevision: u.view.task.revision });
    const paused = e.engine.userGet({ taskId: e.taskId })!;
    e.engine.userResume({
      taskId: e.taskId,
      expectedRevision: paused.view.task.revision,
      runId: paused.run!.id,
    });
    q = query(e);
    await runClusterScope(client, e.dir, e.taskId, q.plan!.id, 'worker-a', q.scopes[0]!.epoch, {
      credential,
    });
    expect(credential).toHaveBeenCalledTimes(1);
    expect(query(e).scopes[0]!.reason).toBe('SCOPE_INTERRUPT:CREDENTIAL_UNAVAILABLE');
    expect(e.engine.view(e.taskId).budget).toMatchObject({ spent: 0, reserved: 0, unknown: 0 });
  });
  it('wakes the main line for needs_input without resolving the worker or accepting the task', () => {
    const e = setup();
    spawn(e);
    action(e, {
      kind: 'wait',
      scopeIds: ['worker-a'],
      mode: 'all',
      afterSequence: query(e).eventSequence,
    });
    expect(query(e).rootReady).toBe(false);
    settle(e, next(e), {
      ...proposal('progress', 'A missing assumption needs the main line.'),
      kind: 'needs_input',
    });
    expect(query(e).scopes[0]!.state).toBe('WAITING');
    expect(query(e).rootReady).toBe(true);
    expect(query(e).unresolvedScopeIds).toContain('worker-a');
    expect(e.engine.userGet({ taskId: e.taskId })!.state.candidate).toBeNull();
  });
  it('wakes an all-wait when a dependency blocks another scope instead of silently ending supervision', () => {
    const e = setup();
    spawn(e);
    spawn(e, 'worker-b', ['worker-a']);
    action(e, {
      kind: 'wait',
      scopeIds: ['worker-a', 'worker-b'],
      mode: 'all',
      afterSequence: query(e).eventSequence,
    });
    settle(e, next(e), { ...proposal(), kind: 'review' } as WorkProposal);
    expect(next(e, 'worker-b').reason).toBe('DEPENDENCY_FAILED:worker-a');
    expect(query(e).scopes.find((s) => s.id === 'worker-b')!.state).toBe('BLOCKED');
    expect(query(e).rootReady).toBe(true);
    expect(query(e).unresolvedScopeIds).toContain('worker-b');
  });
  it('shares reservations and UNKNOWN charges with every scope while protecting the root integration tail', () => {
    const e = setup(70);
    spawn(e);
    spawn(e, 'worker-b');
    spawn(e, 'worker-c');
    const a = next(e),
      b = next(e, 'worker-b');
    settle(e, a, proposal(), true);
    expect(e.engine.view(e.taskId).budget).toMatchObject({
      unknown: 10,
      reserved: 10,
      spent: 0,
      available: 50,
    });
    expect(next(e, 'worker-c').reason).toBe('BACKPRESSURE');
    settle(e, b);
    const c = next(e, 'worker-c');
    expect(c.execution).not.toBeNull();
    expect(e.engine.view(e.taskId).budget).toMatchObject({
      unknown: 10,
      reserved: 10,
      spent: 10,
      available: 40,
    });
    expect(query(e).scopes.find((s) => s.id === 'worker-a')!.candidate).toBeNull();
  });
  it('prevents a worker from creating an undelegated file, even with an otherwise enabled edit tool', () => {
    const e = setup(200, true);
    spawn(e);
    const original = e.engine.userGet({ taskId: e.taskId })!.workspace!.revisionHash,
      n = next(e);
    settle(e, n, {
      ...proposal('progress'),
      kind: 'tool',
      tool: {
        name: 'workspace.edit',
        arguments: {
          expectedRevisionHash: original,
          edits: [
            { op: 'create', path: 'outside/escape.ts', expectedHash: null, content: 'undelegated' },
          ],
        },
      },
    });
    expect(query(e).scopes[0]!).toMatchObject({
      state: 'BLOCKED',
      reason: 'CLUSTER_WRITE_DENIED',
      workspaceRevisionHash: original,
    });
    expect(e.engine.userGet({ taskId: e.taskId })!.workspace!.revisionHash).toBe(original);
  });
  it('narrows child tools and write capabilities rather than inheriting a broader approved role', () => {
    const e = setup(200, true);
    action(e, {
      kind: 'spawn',
      scopeId: 'read-parent',
      roleId: 'reader',
      packet: {
        goal: 'Read only.',
        criterionIds: ['complete'],
        acceptance: ['Return observations'],
        facts: [],
        obligations: [],
        artifactHashes: [],
      },
      dependencies: [],
    });
    const parent = query(e).scopes[0]!;
    expect(parent.allowedTools).toEqual(['workspace.read']);
    expect(() =>
      action(
        e,
        {
          kind: 'spawn',
          scopeId: 'wide-child',
          roleId: 'worker',
          packet: {
            goal: 'Cannot widen.',
            criterionIds: ['complete'],
            acceptance: ['No writes'],
            facts: [],
            obligations: [],
            artifactHashes: [],
          },
          dependencies: [],
        },
        parent.id,
      ),
    ).toThrow(/exceed parent/);
    expect(query(e).scopes).toHaveLength(1);
  });
  it('denies unrelated candidate reads and control while allowing an explicit dependency read', () => {
    const e = setup();
    spawn(e);
    spawn(e, 'worker-b');
    settle(e, next(e));
    expect(() =>
      action(
        e,
        { kind: 'status', scopeIds: ['worker-a'], offsetBytes: 0, maxBytes: 4096 },
        'worker-b',
      ),
    ).toThrow(/dependency or containment/);
    expect(() =>
      action(
        e,
        { kind: 'cancel', target: 'worker-a', reason: 'Cannot control a sibling.' },
        'worker-b',
      ),
    ).toThrow(/unrelated/);
    spawn(e, 'worker-c', ['worker-a']);
    expect(() =>
      action(
        e,
        { kind: 'status', scopeIds: ['worker-a'], offsetBytes: 0, maxBytes: 4096 },
        'worker-c',
      ),
    ).not.toThrow();
  });
  it('rejects a conflicting second branch merge against the current root head and retains both candidate sources', () => {
    const e = setup(300, true);
    spawn(e);
    spawn(e, 'worker-b');
    const original = e.engine.userGet({ taskId: e.taskId })!.workspace!;
    const revision = JSON.parse(e.artifacts.read(original.revisionHash).toString('utf8')),
      manifest = JSON.parse(e.artifacts.read(revision.project.manifestHash).toString('utf8'));
    for (const [scopeId, value] of [
      ['worker-a', 2],
      ['worker-b', 3],
    ] as const) {
      settle(e, next(e, scopeId), {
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
                content: `export const value = ${value};\n`,
              },
            ],
          },
        },
      });
      settle(e, next(e, scopeId));
    }
    let current = query(e),
      a = current.scopes.find((s) => s.id === 'worker-a')!,
      b = current.scopes.find((s) => s.id === 'worker-b')!;
    action(e, {
      kind: 'merge',
      scopeId: a.id,
      candidateArtifactHash: a.candidate!.artifactHash,
      disposition: 'INCLUDE',
      reason: 'Include the first bounded proposal.',
    });
    const afterFirst = e.engine.userGet({ taskId: e.taskId })!.workspace!.revisionHash;
    expect(() =>
      action(e, {
        kind: 'merge',
        scopeId: b.id,
        candidateArtifactHash: b.candidate!.artifactHash,
        disposition: 'INCLUDE',
        reason: 'Must not overwrite an intervening root edit.',
      }),
    ).toThrow(/changed|conflict/i);
    expect(e.engine.userGet({ taskId: e.taskId })!.workspace!.revisionHash).toBe(afterFirst);
    expect(query(e).scopes.find((s) => s.id === b.id)!.candidate!.artifactHash).toBe(
      b.candidate!.artifactHash,
    );
  });
  it('cancels the full admitted scope tree with a missing config original and never recreates reservations', () => {
    const e = setup();
    spawn(e);
    spawn(e, 'worker-b');
    next(e);
    next(e, 'worker-b');
    unlinkSync(e.artifacts.pathFor(query(e).plan!.configArtifactHash));
    const u = e.engine.userGet({ taskId: e.taskId })!;
    e.engine.userStop({
      taskId: e.taskId,
      expectedRunId: u.run!.id,
      expectedOwnerEpoch: u.view.task.ownerEpoch,
      action: 'CANCEL',
    });
    expect(query(e).scopes.every((s) => s.state === 'CANCELLED')).toBe(true);
    expect(e.engine.view(e.taskId).budget).toMatchObject({ reserved: 0, unknown: 0, spent: 0 });
    expect(next(e).execution).toBeNull();
    expect(e.engine.view(e.taskId).operations).toHaveLength(2);
  });
});
