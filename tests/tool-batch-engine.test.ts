import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Engine } from '../packages/kernel/src/engine.js';
import { ApprovalAuthority } from '../packages/kernel/src/approval-state.js';
import { openStore, ArtifactStore, type Store } from '../packages/storage/src/index.js';
import { canonicalJson } from '../packages/contracts/src/index.js';
import { executeWorkspaceTool } from '../packages/workspaces/src/index.js';
import { estimateReservation } from '../packages/providers/src/billing.js';
import { toolDefinition } from '../packages/kernel/src/tool-registry.js';
import type {
  UserNextTurnResult,
  UserToolBatchPlan,
  UserToolNextResult,
  UserToolRequest,
  WorkProposal,
} from '../packages/contracts/src/user-task.js';
import { UserToolReceiptSchema } from '../packages/contracts/src/user-task.js';

/**
 * H-02 at the release loop.
 *
 * A recorded batch of four reads is planned as one lane, released one member at
 * a time by id, and every release keeps its own reservation. A batch head that
 * changes state is never widened into a lane, and a lane that has already been
 * released cannot be re-planned: the plan is over recorded requests only.
 */

const envs: Array<{ directory: string; store: Store }> = [];
afterEach(() => {
  for (const env of envs.splice(0)) {
    env.store.close();
    if (
      dirname(resolve(env.directory)) !== resolve(tmpdir()) ||
      !basename(env.directory).startsWith('horae-tool-batch-')
    )
      throw new Error('UNSAFE_TEST_CLEANUP');
    rmSync(env.directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

function setup() {
  const directory = mkdtempSync(join(tmpdir(), 'horae-tool-batch-')),
    store = openStore(directory),
    artifacts = new ArtifactStore(directory),
    ownerId = randomUUID(),
    epoch = store.claimOwner(ownerId, Date.now(), 60000);
  const env = {
    directory,
    store,
    artifacts,
    engine: new Engine(store, artifacts, { id: ownerId, epoch }),
    taskId: randomUUID(),
  };
  envs.push(env);
  store.putRecord('connection', 'model', {
    id: 'model',
    label: 'Offline metadata',
    provider: 'openai',
    model: 'offline-model',
    revision: 1,
    credentialRef: randomUUID(),
    verification: 'UNTESTED',
    deleted: false,
  });
  const rate = { numerator: 0, denominator: 1 };
  const file = artifacts.put('export const value = 1;\n// batch fixture\n'),
    createdAt = new Date().toISOString(),
    manifest = artifacts.put(
      canonicalJson({
        version: 1,
        kind: 'project-snapshot',
        policyVersion: 'project-readonly-v1',
        createdAt,
        consistency: 'per-file-capture',
        entries: [{ path: 'main.ts', artifactHash: file.hash, size: file.size }],
        totalBytes: file.size,
        excludedCount: 0,
        partial: false,
        exclusions: [],
      }),
    );
  env.engine.projectRegister({
    id: 'project',
    label: 'Explicit scoped source',
    manifestHash: manifest.hash,
    createdAt,
    fileCount: 1,
    totalBytes: file.size,
    excludedCount: 0,
    partial: false,
    policyVersion: 'project-readonly-v1',
  });
  env.engine.userCreate(env.taskId, {
    projectSnapshotId: 'project',
    mode: 'general',
    goal: 'Read the frozen working copy in one batch.',
    connectionId: 'model',
    connectionRevision: 1,
    budgetMicroUsd: 100,
    maxOutputTokens: 100,
    priceProfile: {
      id: 'offline-price',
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
      inputTokenCeiling: 10000,
      outputTokenCeiling: 100,
      provenance: { kind: 'user-configured', reference: 'Explicit offline test fixed fee' },
    },
  });
  env.engine.userEnableWorkspace({
    taskId: env.taskId,
    expectedRevision: env.engine.view(env.taskId).task.revision,
  });
  return env;
}
type Env = ReturnType<typeof setup>;

const current = (env: Env) => env.engine.userGet({ taskId: env.taskId })!;
const start = (env: Env, maxSteps = 2) =>
  env.engine.userStart({
    taskId: env.taskId,
    expectedRevision: current(env).view.task.revision,
    maxSteps,
  });
const issue = (env: Env): UserNextTurnResult =>
  env.engine.userNextTurn({
    id: randomUUID(),
    taskId: env.taskId,
    ownerEpoch: current(env).view.task.ownerEpoch,
    runId: current(env).run!.id,
  });
const plan = (env: Env): UserToolBatchPlan =>
  env.engine.userToolBatch({
    id: randomUUID(),
    taskId: env.taskId,
    ownerEpoch: current(env).view.task.ownerEpoch,
  });
const read = () => ({
  name: 'workspace.read' as const,
  arguments: { path: 'main.ts', offsetBytes: 0, maxBytes: 64 },
});
const edit = (env: Env) => ({
  name: 'workspace.edit' as const,
  arguments: {
    expectedRevisionHash: current(env).workspace!.revisionHash,
    edits: [
      {
        op: 'write' as const,
        path: 'main.ts',
        expectedHash: createHash('sha256')
          .update('export const value = 1;\n// batch fixture\n')
          .digest('hex'),
        content: 'export const value = 2;\n',
      },
    ],
  },
});
const requests = (env: Env): UserToolRequest[] =>
  env.store.listTaskRecords<UserToolRequest>('user-tool-request', env.taskId, 100);
const release = (env: Env, requestId?: string): UserToolNextResult =>
  env.engine.userToolNext({
    id: randomUUID(),
    taskId: env.taskId,
    ownerEpoch: current(env).view.task.ownerEpoch,
    ...(requestId ? { requestId } : {}),
  });

function settle(env: Env, issued: UserNextTurnResult, body: WorkProposal) {
  const execution = issued.execution!;
  env.engine.modelRelease({
    id: randomUUID(),
    taskId: env.taskId,
    ownerEpoch: current(env).view.task.ownerEpoch,
    operationId: execution.operationId,
  });
  const candidate = env.artifacts.put(canonicalJson(body)),
    stream = env.artifacts.put('Offline fixture evidence'),
    price = estimateReservation(execution.priceProfile);
  env.engine.modelResult(
    {
      id: randomUUID(),
      taskId: env.taskId,
      ownerEpoch: current(env).view.task.ownerEpoch,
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
}

function toolBatchProposal(
  env: Env,
  count: number,
  head: WorkProposal['tool'] = read(),
): WorkProposal {
  const workspace = current(env).workspace!;
  const calls = Array.from({ length: count }, (_, index) =>
    index === 0
      ? head
      : {
          name: 'workspace.read' as const,
          arguments: { path: 'main.ts', offsetBytes: index * 8, maxBytes: 64 },
        },
  );
  return {
    version: 1,
    kind: 'tool',
    message: `Read the frozen working copy ${count} times in one batch.`,
    frontier: { summary: 'Read the frozen revision', nextSteps: [], unresolved: [] },
    tool: calls[0]!,
    ...(calls.length > 1 ? { toolBatch: calls.slice(1) } : {}),
  } as WorkProposal;
}

function settleWorkspace(env: Env, target: UserToolRequest) {
  if (target.call.name !== 'workspace.read' && target.call.name !== 'workspace.edit')
    throw new Error('Expected a workspace read or edit');
  const created = current(env).workspace!;
  const result = executeWorkspaceTool(env.directory, created.revisionHash, target.call);
  const resultArtifact = env.artifacts.put(canonicalJson(result));
  const receipt = env.artifacts.put(
    canonicalJson(
      UserToolReceiptSchema.parse({
        version: 1,
        requestId: target.id,
        attemptId: target.attemptId,
        argsHash: target.argsHash,
        snapshotId: target.snapshotId,
        manifestHash: target.manifestHash,
        resultArtifactHash: resultArtifact.hash,
        executorVersion: 'workspace-v1',
        workspaceId: created.id,
        revisionHash: created.revisionHash,
      }),
    ),
  );
  env.engine.userToolResult({
    id: randomUUID(),
    taskId: env.taskId,
    ownerEpoch: current(env).view.task.ownerEpoch,
    requestId: target.id,
    receiptArtifactHash: receipt.hash,
  });
}

describe('tool batch at the release loop', () => {
  it('plans a recorded batch of four reads as one lane', () => {
    const env = setup();
    start(env);
    settle(env, issue(env), toolBatchProposal(env, 4));
    expect(requests(env).map((request) => request.state)).toEqual([
      'QUEUED',
      'QUEUED',
      'QUEUED',
      'QUEUED',
    ]);
    const lane = plan(env);
    expect(lane.lane).toBe('PARALLEL_READS');
    expect(lane.reason).toBe('READ_HEAD');
    expect(lane.sourceOperationId).toBe(requests(env)[0]!.sourceOperationId);
    expect(lane.members.map((member) => member.batchIndex)).toEqual([0, 1, 2, 3]);
    expect(lane.members.every((member) => member.name === 'workspace.read')).toBe(true);
    expect(lane.members.every((member) => member.concurrency === 'read')).toBe(true);
    expect(lane.members[0]!.timeoutMs).toBe(toolDefinition('workspace.read')!.timeoutMs);
    expect(lane.held).toEqual([]);
  });

  it('releases exactly the targeted member and reserves per call', () => {
    const env = setup();
    start(env);
    settle(env, issue(env), toolBatchProposal(env, 4));
    const lane = plan(env);
    // Out of order on purpose: targeting is by id, never by position.
    const third = release(env, lane.members[2]!.requestId);
    expect(third.released).toBe(true);
    expect(third.request!.id).toBe(lane.members[2]!.requestId);
    expect(third.request!.batchIndex).toBe(2);
    expect(third.request!.state).toBe('DISPATCHED');
    expect(third.descriptor).toMatchObject({
      requestId: lane.members[2]!.requestId,
      workspace: { revisionHash: current(env).workspace!.revisionHash },
    });
    for (const index of [0, 1, 3]) {
      expect(release(env, lane.members[index]!.requestId).request!.batchIndex).toBe(index);
    }
    const states = requests(env).map((request) => request.state);
    expect(states).toEqual(['DISPATCHED', 'DISPATCHED', 'DISPATCHED', 'DISPATCHED']);
    const budget = env.store.getRecord<{ callsAllocated: number; resultBytesReserved: number }>(
      'user-tool-budget',
      env.taskId,
    )!;
    // One reservation per call, not one per batch.
    expect(budget.callsAllocated).toBe(4);
    expect(budget.resultBytesReserved).toBeGreaterThan(0);
    // The lane is now empty: the plan never renames an already released call.
    expect(plan(env).members).toEqual([]);
    expect(plan(env).reason).toBe('NO_QUEUED_BATCH');
    // A released call cannot be released twice.
    expect(release(env, lane.members[0]!.requestId).released).toBe(false);
  });

  it('settles one call without touching its siblings', () => {
    const env = setup();
    start(env);
    settle(env, issue(env), toolBatchProposal(env, 4));
    const lane = plan(env);
    for (const member of lane.members) expect(release(env, member.requestId).released).toBe(true);
    const target = requests(env).find((request) => request.batchIndex === 3)!;
    settleWorkspace(env, target);
    const settled = requests(env);
    expect(settled.filter((request) => request.state === 'SUCCEEDED')).toHaveLength(1);
    expect(settled.find((request) => request.id === target.id)!.state).toBe('SUCCEEDED');
    expect(settled.filter((request) => request.state === 'DISPATCHED')).toHaveLength(3);
    const budget = env.store.getRecord<{ callsAllocated: number; resultBytesReserved: number }>(
      'user-tool-budget',
      env.taskId,
    )!;
    expect(budget.callsAllocated).toBe(4);
    expect(budget.resultBytesReserved).toBeGreaterThan(0);
  });

  it('holds a write and later reads until the leading read settles, including by id', () => {
    const env = setup();
    start(env);
    settle(env, issue(env), {
      ...toolBatchProposal(env, 1),
      toolBatch: [edit(env), read()],
    });
    const first = plan(env);
    expect(first.members.map((member) => member.batchIndex)).toEqual([0]);
    expect(release(env, first.held[0]!.requestId).released).toBe(false);
    expect(release(env, first.held[1]!.requestId).released).toBe(false);
    const leading = release(env);
    expect(leading.released).toBe(true);
    expect(leading.request?.batchIndex).toBe(0);
    expect(plan(env).members).toEqual([]);
    expect(release(env).released).toBe(false);
    expect(release(env, first.held[0]!.requestId).released).toBe(false);
    expect(release(env, first.held[1]!.requestId).released).toBe(false);
    expect(requests(env).filter((request) => request.state === 'QUEUED')).toHaveLength(2);
    expect(env.store.getRecord('user-tool-budget', env.taskId)).toMatchObject({
      callsAllocated: 1,
    });
    settleWorkspace(env, leading.request!);
    expect(plan(env).members.map((member) => member.batchIndex)).toEqual([1]);
    expect(release(env, first.held[0]!.requestId).released).toBe(true);
  });

  it('never skips a local actor settlement to start a later read', () => {
    const env = setup();
    env.engine.runtimeBind(env.taskId, 'SINGLE', 'offline-test-resources');
    start(env);
    settle(env, issue(env), {
      ...toolBatchProposal(env, 1),
      toolBatch: [{ name: 'objects.list', arguments: { limit: 1 } }, read()],
    });
    const first = plan(env);
    expect(first.held.map((item) => item.reason)).toEqual(['ACTOR_LOCAL', 'ACTOR_LOCAL']);
    const leading = release(env);
    expect(leading.released).toBe(true);
    expect(release(env, first.held[1]!.requestId).released).toBe(false);
    expect(plan(env).members).toEqual([]);
    settleWorkspace(env, leading.request!);
    expect(plan(env).reason).toBe('ACTOR_LOCAL_HEAD');
    expect(release(env, first.held[1]!.requestId).released).toBe(false);
    expect(release(env).request?.state).toBe('SUCCEEDED');
    expect(release(env, first.held[1]!.requestId).released).toBe(true);
  });

  it('counts dispatched reads toward the cap across plans and stale targeted releases', () => {
    const env = setup();
    start(env);
    settle(env, issue(env), toolBatchProposal(env, 6));
    const first = plan(env);
    expect(first.members).toHaveLength(4);
    expect(release(env, first.held[0]!.requestId).released).toBe(false);
    for (const [i, member] of first.members.entries()) {
      expect(release(env, member.requestId).released).toBe(true);
      expect(plan(env).members).toEqual(first.members.slice(i + 1));
      expect(plan(env).held).toEqual(first.held);
    }
    expect(release(env).released).toBe(false);
    expect(release(env, first.held[1]!.requestId).released).toBe(false);
    expect(env.store.getRecord('user-tool-budget', env.taskId)).toMatchObject({
      callsAllocated: 4,
    });
    settleWorkspace(
      env,
      requests(env).find((request) => request.batchIndex === 0)!,
    );
    expect(plan(env).members.map((member) => member.batchIndex)).toEqual([4]);
    expect(release(env, first.held[0]!.requestId).released).toBe(true);
    expect(release(env, first.held[1]!.requestId).released).toBe(false);
  });

  it('requires recovery of interrupted reads before admitting queued work', () => {
    const env = setup();
    start(env);
    settle(env, issue(env), toolBatchProposal(env, 2));
    const first = plan(env);
    const request = release(env, first.members[0]!.requestId).request!;
    env.store.putRecord('user-tool-request', request.id, {
      ...request,
      state: 'RECOVERY_REQUIRED',
      reason: 'PROCESS_RESTART',
    });
    expect(plan(env).members).toEqual([]);
    expect(release(env).released).toBe(false);
    expect(release(env, first.members[1]!.requestId).released).toBe(false);
    const recovered = env.engine.userToolNext(
      {
        id: randomUUID(),
        taskId: env.taskId,
        ownerEpoch: current(env).view.task.ownerEpoch,
        requestId: request.id,
      },
      true,
    );
    expect(recovered.released).toBe(true);
    expect(recovered.request?.id).toBe(request.id);
  });

  it('keeps an approved write first until the exact approval is consumed', () => {
    const env = setup();
    env.engine.userSetPermission({
      taskId: env.taskId,
      expectedRevision: 0,
      sandbox: 'read-only',
      approval: 'ask',
      confirmed: false,
    });
    new ApprovalAuthority(env.store, { task: (id) => env.engine.view(id).task }).ensure(
      env.taskId,
      'ASK',
    );
    start(env);
    settle(env, issue(env), toolBatchProposal(env, 2, edit(env)));
    const lane = plan(env);
    const writeId = lane.members[0]!.requestId;
    const readId = lane.held[0]!.requestId;
    expect(release(env, writeId).released).toBe(false);
    const approval = env.engine.userApprovalList({ taskId: env.taskId });
    expect(approval.pendingCount).toBe(1);
    expect(release(env, readId).released).toBe(false);
    env.engine.userApprovalDecide({
      taskId: env.taskId,
      approvalId: approval.requests[0]!.id,
      expectedPolicyRevision: approval.policy.revision,
      decision: 'APPROVE',
      reason: 'Approve only the proposed edit.',
    });
    expect(release(env, readId).released).toBe(false);
    const released = release(env, writeId);
    expect(released).toMatchObject({ released: true, request: { id: writeId } });
    expect(release(env, readId).released).toBe(false);
    settleWorkspace(env, released.request!);
    expect(release(env, readId)).toMatchObject({
      released: false,
      request: { id: readId, state: 'STALE', attempt: 0 },
    });
    expect(env.engine.userApprovalList({ taskId: env.taskId }).pendingCount).toBe(0);
  });

  it.each(['sourceTurnId', 'sourceOperationId'] as const)(
    'does not share slots with a dispatched read from a different %s',
    (field) => {
      const env = setup();
      start(env);
      settle(env, issue(env), toolBatchProposal(env, 2));
      const lane = plan(env);
      const first = release(env).request!;
      env.store.putRecord('user-tool-request', first.id, { ...first, [field]: randomUUID() });
      expect(plan(env).members).toEqual([]);
      expect(release(env, lane.members[1]!.requestId).released).toBe(false);
    },
  );

  it('never widens a batch whose head is an effect', () => {
    const env = setup();
    start(env);
    const workspace = current(env).workspace!;
    settle(env, issue(env), toolBatchProposal(env, 3, edit(env)));
    const lane = plan(env);
    expect(lane.lane).toBe('SERIAL');
    expect(lane.reason).toBe('WRITE_HEAD');
    expect(lane.members.map((member) => member.name)).toEqual(['workspace.edit']);
    expect(lane.members[0]!.serialKey).toBe(`workspace:${workspace.id}:main.ts`);
    expect(lane.held.map((held) => [held.name, held.reason])).toEqual([
      ['workspace.read', 'AWAITS_EFFECT'],
      ['workspace.read', 'AWAITS_EFFECT'],
    ]);
    expect(release(env, lane.held[1]!.requestId).released).toBe(false);
    // Releasing the effect alone leaves the reads held until it settles.
    const released = release(env, lane.members[0]!.requestId);
    expect(released.released).toBe(true);
    expect(released.request!.batchIndex).toBe(0);
    expect(plan(env).members).toEqual([]);
    expect(plan(env).held).toEqual(lane.held);
    expect(release(env).released).toBe(false);
    expect(release(env, lane.held[0]!.requestId).released).toBe(false);
  });

  it('retires only later frozen workspace calls on a successful edit and keeps the project snapshot readable', () => {
    const env = setup();
    start(env);
    const revision = current(env).workspace!.revisionHash;
    settle(env, issue(env), {
      ...toolBatchProposal(env, 1, edit(env)),
      toolBatch: [read(), edit(env), { name: 'project.read', arguments: read().arguments }],
    });
    const issued = release(env);
    expect(issued.released).toBe(true);
    settleWorkspace(env, issued.request!);
    expect(current(env).workspace!.revisionHash).not.toBe(revision);
    const pending = requests(env).sort((a, b) => a.batchIndex! - b.batchIndex!);
    expect(pending.map((r) => r.state)).toEqual(['SUCCEEDED', 'STALE', 'STALE', 'QUEUED']);
    for (const stale of pending.slice(1, 3)) {
      expect(stale).toMatchObject({
        revisionHash: revision,
        attempt: 0,
        attemptId: null,
        receiptArtifactHash: null,
        reason: 'BATCH_WORKSPACE_CHANGED_NOT_EXECUTED',
      });
      expect(release(env, stale.id).released).toBe(false);
    }
    expect(current(env).toolBudget).toMatchObject({
      callsAllocated: 1,
      resultBytesReserved: 0,
      scannedBytesReserved: 0,
    });
    expect(release(env)).toMatchObject({ released: true, request: { id: pending[3]!.id } });
  });

  it('preserves queued siblings on a failed edit when the frozen head is unchanged', () => {
    const env = setup();
    start(env);
    const head = edit(env);
    const revision = head.arguments.expectedRevisionHash;
    head.arguments.edits[0]!.expectedHash = '0'.repeat(64);
    settle(env, issue(env), toolBatchProposal(env, 2, head));
    const issued = release(env);
    expect(issued.released).toBe(true);
    settleWorkspace(env, issued.request!);
    expect(current(env).workspace!.revisionHash).toBe(revision);
    expect(requests(env).find((r) => r.id === issued.request!.id)?.state).toBe('FAILED');
    expect(release(env)).toMatchObject({
      released: true,
      request: { batchIndex: 1, revisionHash: revision },
    });
  });
});
