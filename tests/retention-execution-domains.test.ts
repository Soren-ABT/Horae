import { randomUUID } from 'node:crypto';
import { unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { canonicalJson } from '../packages/contracts/src/index.js';
import type { ClusterAction, ClusterNextResult } from '../packages/contracts/src/cluster.js';
import { estimateReservation } from '../packages/providers/src/billing.js';
import { planArtifactRetention } from '../packages/kernel/src/artifact-retention.js';
import { scopeToolArtifactRetentionPolicy } from '../packages/kernel/src/retention-execution-scope-tools.js';
import { clusterMessageArtifactRetentionPolicy } from '../packages/kernel/src/retention-execution-cluster-messages.js';
import { HarnessPolicyAuthority } from '../packages/kernel/src/harness-policy.js';
import { WorkPlanAuthority } from '../packages/kernel/src/work-plan.js';
import { BASELINE_POLICY } from '../packages/contracts/src/runtime-learning.js';
import { branchFixture, proposal } from './helpers/backend-branches.js';

const fixtures: ReturnType<typeof branchFixture>[] = [];
afterEach(() => fixtures.splice(0).forEach((fixture) => fixture.close()));
function deliveredUltra(withDependency = false) {
  const f = branchFixture(2000);
  fixtures.push(f);
  const root = f.current().root;
  f.engine.userClusterConfigure({
    taskId: f.taskId,
    expectedRevision: f.current().view.task.revision,
    strategy: 'ULTRA',
    roles: [
      {
        id: 'reader',
        label: 'Reader',
        model: {
          connectionId: root.modelBinding.connectionId,
          connectionRevision: root.modelBinding.connectionRevision,
          priceProfile: root.priceProfile,
          maxOutputTokens: root.maxOutputTokens,
        },
        allowedTools: [],
        writePaths: [],
        canSpawn: false,
      },
    ],
    maxActive: 2,
    maxDepth: 1,
    reason: 'Retention closure fixture',
  });
  f.start();
  const query = () => f.engine.userCluster({ taskId: f.taskId });
  const action = (command: ClusterAction) =>
    f.engine.userClusterAction({
      id: randomUUID(),
      taskId: f.taskId,
      planId: query().plan!.id,
      ownerEpoch: f.current().view.task.ownerEpoch,
      scopeId: 'root',
      scopeEpoch: query().plan!.revision,
      action: command,
    });
  const scopeIds = withDependency ? ['reader-scope', 'review-scope'] : ['reader-scope'];
  for (const scopeId of scopeIds) {
    action({
      kind: 'spawn',
      scopeId,
      roleId: 'reader',
      dependencies: scopeId === 'reader-scope' ? [] : ['reader-scope'],
      packet: {
        goal: 'Inspect immutable facts',
        criterionIds: root.acceptanceCriteria.map((criterion) => criterion.id),
        acceptance: ['Retain uncertainty'],
        facts: [],
        obligations: [],
        artifactHashes: [],
      },
    });
  }
  for (const scopeId of scopeIds) {
    const next: ClusterNextResult = f.engine.clusterNext({
      id: randomUUID(),
      taskId: f.taskId,
      planId: query().plan!.id,
      ownerEpoch: f.current().view.task.ownerEpoch,
      scopeId,
      scopeEpoch: query().scopes.find((s) => s.id === scopeId)!.epoch,
    });
    const execution = next.execution!,
      candidate = f.artifacts.put(
        canonicalJson({ ...proposal(), message: 'Checked by ' + scopeId }),
      ),
      stream = f.artifacts.put('Offline scope evidence');
    f.engine.modelRelease({
      id: randomUUID(),
      taskId: f.taskId,
      ownerEpoch: f.current().view.task.ownerEpoch,
      operationId: execution.operationId,
    });
    f.engine.modelResult(
      {
        id: randomUUID(),
        taskId: f.taskId,
        ownerEpoch: f.current().view.task.ownerEpoch,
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
    f.engine.clusterObserve({ taskId: f.taskId, operationId: execution.operationId });
    action({ kind: 'status', scopeIds: [scopeId], offsetBytes: 0, maxBytes: 8192 });
    action({
      kind: 'merge',
      scopeId,
      candidateArtifactHash: candidate.hash,
      disposition: 'INCLUDE',
      reason: 'Inspected original',
    });
  }
  f.settle(f.issue(), proposal());
  expect(f.current().run?.reason).toBe('DELIVERED');
  return { ...f, cluster: query() };
}

describe('execution-domain complete artifact retention graph', () => {
  it('certifies actual v5 work-plan, action-snapshot and feedback rewrites without mistaking their digests for files', () => {
    const f = branchFixture();
    fixtures.push(f);
    const bundle = f.artifacts.put('Explicit experimental instruction bundle').hash;
    const policies = new HarnessPolicyAuthority(f.store, f.artifacts);
    const policy = policies.publish({
      ...BASELINE_POLICY,
      version: 5,
      implementation: 'runtime-policy-v5',
      manager: {
        enabled: false,
        role: 'CONTEXT',
        instructionBundleHash: bundle,
        maxModelCalls: 1,
        maxReadCalls: 1,
        maxReadBytes: 4096,
        maxCandidateCount: 16,
        maxCandidateBytes: 4096,
      },
      memoryLearning: {
        representation: 'SOURCE_BOUND_V2',
        query: 'LEXICAL',
        discovery: 'GAP',
        discoveryCards: 1,
        feedback: 'DECLARED_APPLICATION_AND_RECEIPT',
        consolidation: 'EVENT_BOUND',
        procedures: 'VERSIONED',
        instructionBundleHash: bundle,
        programs: [],
      },
      delegation: {},
    });
    f.engine.runtimeBind(f.taskId, 'SINGLE', 'legacy-resource-binding');
    policies.select(f.taskId, policy.hash, true);
    f.start();
    const plans = new WorkPlanAuthority(f.store, f.artifacts),
      task = f.engine.view(f.taskId).task;
    plans.put(task, 'plan-source-operation', {
      expectedVersion: null,
      assignments: task.criteria.map((criterion) => ({
        criterionId: criterion.id,
        owner: 'ROOT',
        reason: 'Root retains ownership',
      })),
    });
    plans.view(task);
    plans.receive(task, null, 'decision-source-operation', proposal('progress'));
    plans.view(task);
    expect(
      f.store.getRecord<{ outcome: string }>('work-decision', 'decision-source-operation')?.outcome,
    ).toBe('NO_COMPLETED_ACTION_RECEIPT');
    f.engine.userPause({
      taskId: f.taskId,
      expectedRevision: f.engine.view(f.taskId).task.revision,
    });
    const report = planArtifactRetention(f.store, f.artifacts);
    expect(report.status, JSON.stringify(report.blockers, null, 2)).toBe('READY');
  });
  it('certifies only the exact current scoped approval-refusal wrappers and follows blocked work-packet originals', () => {
    const refusal = {
      status: 'INVALID_REQUEST',
      scannedBytes: 0,
      payload: {
        kind: 'error',
        code: 'APPROVAL_DENIED',
        message: 'The exact effect was not released; no write or execution job occurred.',
      },
    };
    expect(
      scopeToolArtifactRetentionPolicy('scope-tool-result:workspace.run', refusal)?.edges,
    ).toEqual([]);
    expect(() =>
      scopeToolArtifactRetentionPolicy('scope-tool-result:workspace.future-v99', refusal),
    ).toThrow(/UNSUPPORTED_TOOL_RESULT_FAMILY/);
    expect(() =>
      scopeToolArtifactRetentionPolicy('scope-tool-result:workspace.run', {
        ...refusal,
        hiddenArtifactHash: 'a'.repeat(64),
      }),
    ).toThrow();
    const metadata = {
      scopeId: 'worker',
      approvalId: 'approval',
      reason: 'APPROVAL_DENIED',
      effectReleased: false,
    };
    expect(
      clusterMessageArtifactRetentionPolicy('cluster-message:TOOL_RESULT', metadata)?.edges,
    ).toEqual([]);
    expect(
      clusterMessageArtifactRetentionPolicy('cluster-message:APPROVAL_READY', {
        ...metadata,
        reason: null,
      })?.edges,
    ).toEqual([]);
    const blocked = clusterMessageArtifactRetentionPolicy('cluster-message:BLOCKED', {
      reason: 'WORK_GAP',
      response: {
        packetHash: 'a'.repeat(64),
        status: 'GAP',
        reason: 'Missing inputs',
        missingInputs: [],
      },
    });
    expect(blocked?.edges).toContainEqual({
      hash: 'a'.repeat(64),
      format: 'cluster-packet',
      path: 'response.packetHash',
    });
  });
  it('retains the real paired solve-review-revise history and its frozen configuration', () => {
    const f = branchFixture(2000);
    fixtures.push(f);
    const root = f.current().root;
    f.engine.userCollaborationConfigure({
      taskId: f.taskId,
      expectedRevision: f.current().view.task.revision,
      reviewer: {
        connectionId: root.modelBinding.connectionId,
        connectionRevision: root.modelBinding.connectionRevision,
        priceProfile: root.priceProfile,
        maxOutputTokens: root.maxOutputTokens,
      },
      rounds: 1,
      reason: 'Retention paired fixture',
    });
    f.start();
    const first = f.issue(),
      candidate = proposal();
    const candidateHash = f.artifacts.put(canonicalJson(candidate)).hash;
    f.settle(first, candidate);
    const second = f.issue(),
      review = {
        ...proposal('review'),
        review: {
          candidateTurnId: first.turn!.id,
          candidateArtifactHash: candidateHash,
          findings: [],
        },
      };
    const reviewHash = f.artifacts.put(canonicalJson(review)).hash;
    f.settle(second, review);
    f.settle(f.issue(), {
      ...proposal(),
      reviewResponse: { reviewArtifactHash: reviewHash, responses: [] },
    });
    const report = planArtifactRetention(f.store, f.artifacts);
    expect(f.current().run?.reason).toBe('DELIVERED');
    expect(f.store.listRecords('user-collaboration-stage')).toHaveLength(3);
    expect(report.status, JSON.stringify(report.blockers, null, 2)).toBe('READY');
    expect(report.retained.map((entry) => entry.hash)).toEqual(
      expect.arrayContaining([candidateHash, reviewHash]),
    );
  });
  it('retains a real scheduled task dispatch and successful chat delivery ledger', () => {
    const f = branchFixture();
    fixtures.push(f);
    const schedule = f.engine.scheduledCreate({
      requestId: randomUUID(),
      title: 'Retain delivery',
      instruction: 'Report supplied facts',
      recurrence: { kind: 'daily', time: '09:00' },
      timeZone: 'UTC',
      template: {
        mode: 'general',
        permissionProfile: 'RESTRICTED',
        maxStepsPerRun: 8,
        timeoutMs: 900000,
      },
      origin: { taskId: f.taskId },
    });
    const scheduled = f.engine.scheduledRunNow({ id: schedule.id, requestId: randomUUID() });
    f.start();
    const runId = f.current().run!.id;
    f.engine.scheduledRunDispatched({ scheduledRunId: scheduled.id, taskId: f.taskId, runId });
    f.engine.scheduledRunRunning({ scheduledRunId: scheduled.id, taskId: f.taskId, runId });
    f.settle(f.issue(), proposal());
    f.engine.scheduledRunSettle({ scheduledRunId: scheduled.id, status: 'SUCCEEDED' });
    const report = planArtifactRetention(f.store, f.artifacts);
    expect(f.current().run?.reason).toBe('DELIVERED');
    expect(report.status, JSON.stringify(report.blockers, null, 2)).toBe('READY');
  });
  it('certifies a real delivered ULTRA history including original admission receipts and computed action digests', () => {
    const f = deliveredUltra(),
      orphan = f.artifacts.put('actual orphan');
    const report = planArtifactRetention(f.store, f.artifacts);
    expect(report.status, JSON.stringify(report.blockers, null, 2)).toBe('READY');
    expect(report.retained.map((entry) => entry.hash)).toContain(
      f.cluster.plan!.configArtifactHash,
    );
    expect(report.retained.map((entry) => entry.hash)).toContain(
      f.cluster.scopes[0]!.packetArtifactHash,
    );
    expect(report.orphanCandidates.map((entry) => entry.hash)).toContain(orphan.hash);
  });
  it('blocks a missing scope packet original rather than trusting its embedded projection', () => {
    const f = deliveredUltra(),
      hash = f.cluster.scopes[0]!.packetArtifactHash;
    unlinkSync(join(f.artifacts.directory, hash));
    const report = planArtifactRetention(f.store, f.artifacts);
    expect(report.status).toBe('BLOCKED');
    expect(report.blockers.some((blocker) => blocker.root.includes(hash))).toBe(true);
    expect(report.orphanCandidates).toEqual([]);
  });
  it('certifies both generations of dependency grants from a completed two-worker task', () => {
    const f = deliveredUltra(true);
    const grants = f.store.recordsForTask<{
      consumerScopeId: string;
      object: { id: string };
      candidateHash: string;
      scopeEpoch: number;
      planId: string;
    }>('scope-object-grant', f.taskId);
    expect(grants.length).toBeGreaterThan(0);
    const current = planArtifactRetention(f.store, f.artifacts);
    expect(current.status, JSON.stringify(current.blockers)).toBe('READY');
    for (const { scopeEpoch: _epoch, planId: _planId, ...legacy } of grants)
      f.store.putRecord(
        'scope-object-grant',
        legacy.consumerScopeId + ':' + legacy.object.id,
        legacy,
      );
    const restored = planArtifactRetention(f.store, f.artifacts);
    expect(restored.status, JSON.stringify(restored.blockers)).toBe('READY');
    expect(restored.retained.map((item) => item.hash)).toContain(grants[0]!.candidateHash);
  });
  it('blocks a future config version and an unknown durable execution domain', () => {
    const f = deliveredUltra(),
      plan = f.cluster.plan!;
    const original = JSON.parse(f.artifacts.read(plan.configArtifactHash).toString('utf8'));
    const hash = f.artifacts.put(canonicalJson({ ...original, version: 99 })).hash;
    f.store.putRecord('cluster-plan', plan.id, { ...plan, configArtifactHash: hash });
    f.store.putRecord('future-execution-domain-v99', 'future', { artifactHash: hash });
    const report = planArtifactRetention(f.store, f.artifacts);
    expect(report.status).toBe('BLOCKED');
    expect(report.blockers.some((blocker) => blocker.root.includes(hash))).toBe(true);
    expect(
      report.blockers.some((blocker) => blocker.root.includes('future-execution-domain-v99')),
    ).toBe(true);
    expect(report.orphanCandidates).toEqual([]);
  });
});
