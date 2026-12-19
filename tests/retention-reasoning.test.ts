import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import type { WorkProposal } from '../packages/contracts/src/user-task.js';
import { branchFixture, proposal } from './helpers/backend-branches.js';
import {
  reasoningRecordRetentionPolicy,
  reasoningArtifactRetentionPolicy,
  reasoningEventRetentionPolicy,
  reasoningReceiptValueRetentionPolicy,
} from '../packages/kernel/src/retention-reasoning.js';
import { planArtifactRetention } from '../packages/kernel/src/artifact-retention.js';
import { scopedRetentionFixture } from './fixtures/retention-scoped-reasoning.js';

import { openLegacyReview } from './fixtures/legacy-review-history.js';

const cleanups: Array<() => void> = [];
afterEach(() =>
  cleanups
    .splice(0)
    .reverse()
    .forEach((close) => close()),
);
function fixture() {
  const f = branchFixture();
  cleanups.push(() => {
    f.artifacts.close();
    f.close();
  });
  f.start(f.taskId, 16);
  return f;
}
type Fixture = ReturnType<typeof fixture>;
const report = (): WorkProposal => ({
  ...proposal(),
  reasoningReport: {
    result: 'RESOLVED_IN_SCOPE',
    claims: [{ id: 'claim', text: 'Offline fixture claim requires independent human review.' }],
    assumptions: [],
    unresolved: [],
  },
});
function start(f: Fixture, sequential = false) {
  const run = f.current().run!,
    model = {
      connectionId: f.input.connectionId,
      connectionRevision: f.input.connectionRevision,
      maxOutputTokens: f.input.maxOutputTokens,
      priceProfile: f.input.priceProfile,
    };
  return f.engine.userReasoningStart({
    taskId: f.taskId,
    workUnitId: randomUUID(),
    expectedRevision: f.engine.view(f.taskId).task.revision,
    expectedRunId: run.id,
    expectedOwnerEpoch: f.engine.view(f.taskId).task.ownerEpoch,
    question: 'Check one bounded intermediate claim.',
    maxCalls: sequential ? 4 : 2,
    ...(sequential
      ? {
          execution: {
            kind: 'SEQUENTIAL_REVIEW',
            solver: model,
            critic: model,
            synthesis: { reuse: 'SOLVER' },
            rounds: 1,
            reason: 'Audit real sequential original publication.',
          },
        }
      : {}),
  });
}
function auditPublished(f: Pick<Fixture, 'store' | 'artifacts' | 'taskId'>) {
  const records = f.store.db
    .prepare("SELECT kind,id,json FROM records WHERE kind LIKE 'reasoning-%' ORDER BY kind,id")
    .all() as Array<{ kind: string; id: string; json: string }>;
  const hashes = new Set<string>();
  for (const record of records) {
    const value = reasoningRecordRetentionPolicy(record.kind, record.id, JSON.parse(record.json));
    expect(value, record.kind).toBeDefined();
    for (const edge of value!.edges) {
      hashes.add(edge.hash);
      if (edge.format.startsWith('reasoning-'))
        expect(
          reasoningArtifactRetentionPolicy(
            edge.format,
            JSON.parse(f.artifacts.read(edge.hash).toString()),
          ),
          edge.format,
        ).toBeDefined();
    }
  }
  for (const event of f.store
    .events(f.taskId)
    .filter((event) => /Reasoning|AutomaticAdvice/.test(event.type)))
    expect(reasoningEventRetentionPolicy(event.type, event.payload), event.type).toBeDefined();
  return hashes;
}
function finishManual(f: Fixture, workUnitId: string) {
  let current = f.engine.userReasoningGet({ taskId: f.taskId, workUnitId });
  expect(current.unit.state).toBe('RETURNED');
  expect(current.unit.checks).toEqual([]);
  current = f.engine.userReasoningHandoff({
    taskId: f.taskId,
    workUnitId,
    expectedRevision: current.unit.revision,
    expectedEpoch: current.unit.epoch,
    consumerTaskId: f.taskId,
    consumerScopeId: 'root',
    reason: 'Return only to the original root.',
  });
  const handoff = current.handoffs.at(-1)!;
  current = f.engine.userReasoningAdopt({
    taskId: f.taskId,
    handoffId: handoff.id,
    expectedRevision: f.engine.view(f.taskId).task.revision,
    decision: 'INCLUDE',
    reason: 'Retain checked scoped result with its original evidence.',
  });
  expect(
    reasoningReceiptValueRetentionPolicy(current)?.snapshots?.some(
      (entry) => entry.kind === 'reasoning-handoff',
    ),
  ).toBe(true);
  return current;
}

describe('reasoning retention from real source Engine writers', () => {
  it('retains manual candidate/handoff/adoption/config and rejects unknown artifact versions', () => {
    const f = fixture(),
      opened = start(f),
      workUnitId = opened.unit.workUnitId;
    f.settle(f.issue(), report());
    const finished = finishManual(f, workUnitId),
      hashes = auditPublished(f);
    expect(hashes.has(finished.unit.configArtifactHash)).toBe(true);
    expect(hashes.has(finished.unit.candidate!.reportArtifactHash)).toBe(true);
    const config = JSON.parse(f.artifacts.read(finished.unit.configArtifactHash).toString());
    expect(reasoningArtifactRetentionPolicy('reasoning-config', config)?.snapshots?.[0]?.kind).toBe(
      'user-root',
    );
    expect(() =>
      reasoningArtifactRetentionPolicy('reasoning-config', { ...config, version: 2 }),
    ).toThrow();
    const orphan = f.artifacts.put('Unpublished reasoning fixture orphan');
    const plan = planArtifactRetention(f.store, f.artifacts);
    expect(plan.blockers).toEqual([]);
    expect(plan.status).toBe('READY');
    expect(plan.orphanCandidates).toContainEqual({ hash: orphan.hash, bytes: orphan.size });
  });
  it('retains every sequential solver/critic/synthesis original and the immutable plan', () => {
    const f = openLegacyReview('sequential');
    cleanups.push(f.close);
    const finished = f.engine.userReasoningGet({ taskId: f.taskId, workUnitId: f.workUnitId });
    expect(finished.stages.map((s) => s.execution?.phase)).toEqual([
      'SOLVE',
      'CRITIQUE',
      'SYNTHESIZE',
    ]);
    expect(finished.handoffs).toHaveLength(1);
    const candidate = finished.unit.executionState!.actorCandidateRef!;
    const critique = finished.unit.executionState!.critiqueRef!;
    const hashes = auditPublished(f);
    expect(hashes).toEqual(expect.objectContaining({ size: expect.any(Number) }));
    expect([...hashes]).toEqual(
      expect.arrayContaining([
        candidate.artifactHash,
        critique.artifactHash,
        finished.unit.executionState!.synthesisRef!.artifactHash,
        finished.unit.executionPlan!.configArtifactHash,
      ]),
    );
  });
  it('reads a saved sequential preset as one solver call and returns its first report', () => {
    const f = fixture();
    const opened = start(f, true);
    expect(opened.unit.executionPlan).toBeUndefined();
    const issued = f.issue();
    expect(issued.turn!.reasoning?.execution).toBeUndefined();
    f.settle(issued, report());
    const finished = f.engine.userReasoningGet({
      taskId: f.taskId,
      workUnitId: opened.unit.workUnitId,
    });
    expect(finished.unit.state).toBe('RETURNED');
    expect(finished.stages).toHaveLength(1);
    expect(finished.stages[0]!.execution).toBeUndefined();
    expect(finished.unit.checks).toEqual([]);
    expect(f.current().view.budget.spent).toBe(10);
  });
  it('retains automatic trigger source proposals, advisory and root disposition without following equality digests', () => {
    const f = fixture();
    f.engine.userReasoningPolicyConfigure({
      taskId: f.taskId,
      expectedRevision: f.engine.view(f.taskId).task.revision,
      mode: 'AUTO',
      reason: 'Explicit offline automatic reasoning fixture.',
    });
    const progress = proposal('progress', 'Repeated root proposal');
    f.settle(f.issue(), progress);
    f.settle(f.issue(), progress);
    const advice = f.issue();
    expect(advice.turn?.reasoning).toBeDefined();
    f.settle(advice, report());
    const response = f.issue(),
      marker = response.turn!.reasoningAdvisory!;
    expect(marker).toBeDefined();
    f.settle(response, {
      ...proposal('progress', 'Original root records an unverified disposition.'),
      reasoningDisposition: {
        workUnitId: marker.workUnitId,
        workUnitEpoch: marker.workUnitEpoch,
        reportArtifactHash: marker.reportArtifactHash,
        decision: 'RETAIN',
        reason: 'Retain as unverified context only.',
      },
    });
    const hashes = auditPublished(f),
      policy = f.store.getRecord<{ artifactHash: string; bindingHash: string }>(
        'reasoning-policy',
        f.taskId,
      )!;
    expect(hashes.has(policy.artifactHash)).toBe(true);
    expect(hashes.has(policy.bindingHash)).toBe(false);
    expect(hashes.has(marker.reportArtifactHash)).toBe(true);
  });
  it('requires the exact six-field save envelope and does not authorize unknown record/format/event', () => {
    expect(() =>
      reasoningEventRetentionPolicy('ReasoningCancelled', { detail: { workUnitId: 'u' } }),
    ).toThrow();
    expect(reasoningRecordRetentionPolicy('reasoning-future', 'id', {})).toBeUndefined();
    expect(reasoningArtifactRetentionPolicy('reasoning-future', {})).toBeUndefined();
    expect(reasoningEventRetentionPolicy('ReasoningFuture', {})).toBeUndefined();
    expect(reasoningReceiptValueRetentionPolicy({ hash: 'a'.repeat(64) })).toBeUndefined();
  });
  it('parses real ULTRA private reasoning/advisory context packets and retains their original source references', () => {
    const f = scopedRetentionFixture();
    cleanups.push(() => f.close());
    const local = f.next(),
      localHash = local.execution!.contextArtifactHash!,
      localContext = JSON.parse(f.artifacts.read(localHash).toString());
    expect(localContext.prompt).toContain('BEGIN_SCOPED_REASONING_PACKET');
    expect(reasoningArtifactRetentionPolicy('user-context', localContext)).toBeDefined();
    f.finish(local.execution!, report());
    const response = f.next(),
      responseContext = JSON.parse(
        f.artifacts.read(response.execution!.contextArtifactHash!).toString(),
      ),
      marker = response.turn!.reasoningAdvisory!;
    expect(
      reasoningArtifactRetentionPolicy('user-context', responseContext)?.edges.map(
        (edge) => edge.hash,
      ),
    ).toContain(marker.reportArtifactHash);
    f.finish(response.execution!, {
      ...proposal('progress'),
      reasoningDisposition: {
        workUnitId: marker.workUnitId,
        workUnitEpoch: marker.workUnitEpoch,
        reportArtifactHash: marker.reportArtifactHash,
        decision: 'RETAIN',
        reason: 'Keep as unverified local advice.',
      },
    });
    auditPublished(f);
    const malformed = structuredClone(responseContext);
    malformed.manifest.reasoningAutoAdvisory.futureArtifact = 'f'.repeat(64);
    expect(() => reasoningArtifactRetentionPolicy('user-context', malformed)).toThrow();
  });
});
