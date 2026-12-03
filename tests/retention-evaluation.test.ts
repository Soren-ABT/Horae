import { randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ArtifactStore, Store } from '../packages/storage/src/index.js';
import { canonicalJson } from '../packages/contracts/src/index.js';
import { BASELINE_POLICY } from '../packages/contracts/src/runtime-learning.js';
import { EXECUTION_ENVIRONMENT } from '../packages/contracts/src/execution.js';
import { HarnessPolicyAuthority } from '../packages/kernel/src/harness-policy.js';
import { captureMemoryCheckpoint } from '../packages/kernel/src/evaluation-checkpoint.js';
import { EvaluationTrialAuthority } from '../packages/kernel/src/evaluation-trials.js';
import { ModelResourceAuthority } from '../packages/kernel/src/model-resources.js';
import { RuntimeEvaluationAuthority } from '../packages/kernel/src/runtime-evaluation.js';
import { evaluationBuild } from '../packages/kernel/src/evaluation-protocol.js';
import { planArtifactRetention } from '../packages/kernel/src/artifact-retention.js';
import {
  evaluationArtifactRetentionPolicy,
  evaluationRecordRetentionPolicy,
  evaluationReceiptValueRetentionPolicy,
  evaluationEventRetentionPolicy,
} from '../packages/kernel/src/retention-execution-evaluation.js';
import { branchFixture, proposal } from './helpers/backend-branches.js';

const hash = (letter: string) => letter.repeat(64),
  policy = hash('a'),
  resources = hash('b'),
  initial = hash('c');
const cost = {
  modelCalls: 0,
  verificationCalls: 0,
  elapsedMs: 0,
  repeatedWork: 0,
  costMicroUsd: 0,
};
const trial = {
  id: 'trial',
  experimentId: 'experiment',
  caseId: 'case',
  policyHash: policy,
  taskId: 'task',
  runId: 'run',
  architecture: 'SINGLE',
  resourcesHash: resources,
  initialStateHash: initial,
  checkpointHash: null,
  startedAt: 0,
  startSequence: 0,
  inputVersion: 1,
  authorizationVersion: 1,
  contractVersion: 1,
};
const receipt = {
  kind: 'real-runtime-trial-v3',
  trial,
  models: [],
  operations: [],
  toolReceipts: [],
  executionJobs: [],
  outputHash: null,
  cost,
  settledAt: 1,
  accountingStatus: 'PENDING',
};
const cleanups: Array<() => void> = [];
afterEach(() =>
  cleanups
    .splice(0)
    .reverse()
    .forEach((close) => close()),
);
const references = (value: ReturnType<typeof evaluationArtifactRetentionPolicy>) =>
  value?.edges.map((edge) => edge.hash) ?? [];

describe('audited evaluation artifact references', () => {
  it('validates the actual trial bind/terminal/settle writer and published resource/initial-state formats', () => {
    const f = branchFixture();
    cleanups.push(() => {
      f.artifacts.close();
      f.close();
    });
    const frozen = new ModelResourceAuthority(f.store, f.artifacts).freezeTask(f.taskId);
    f.engine.runtimeBind(f.taskId, 'SINGLE', frozen.artifactHash);
    f.start(f.taskId, 1);
    const trials = new EvaluationTrialAuthority(f.store, f.artifacts),
      evaluation = new RuntimeEvaluationAuthority(f.store, f.artifacts),
      policyHash = new HarnessPolicyAuthority(f.store, f.artifacts).current(f.taskId).hash!,
      resourcesHash = trials.resourceIdentity(f.taskId, 3),
      initialStateHash = trials.initialState(f.taskId, true, 3),
      expectedHash = f.artifacts.put('{"value":42}').hash,
      promptHash = f.artifacts.put(
        f.store.getRecord<{ goal: string }>('user-root', f.taskId)!.goal,
      ).hash;
    const item = {
      id: 'actual-development',
      family: 'retention',
      independentGroupId: 'actual-source',
      split: 'DEVELOPMENT' as const,
      architecture: 'SINGLE' as const,
      promptHash,
      expectedHash,
      resourcesHash,
      initialStateHash,
      critical: true,
      graderSpecHash: f.artifacts.put('{"kind":"EXACT_JSON"}').hash,
    };
    const pack = {
      version: 3 as const,
      id: 'actual-retention',
      purpose: 'MECHANISM' as const,
      grader: 'CANONICAL_JSON_EXACT_V1' as const,
      resourcesHash,
      cases: [
        item,
        {
          ...item,
          id: 'actual-confirmation',
          independentGroupId: 'held-out',
          split: 'CONFIRMATION' as const,
        },
      ],
      limits: { calls: 3, elapsedMs: 10000 },
      confirmationDesign: {
        phase: 'PILOT' as const,
        primaryMetric: 'ACTUAL_DELIVERY_PASS_RATE' as const,
        population: 'Retained writer fixtures',
        independentUnit: 'source',
        repetitions: 1,
        minimumImprovement: 0,
        method: 'PAIRED_INDEPENDENT_GROUP_HOEFFDING_95_V3' as const,
        buildHash: evaluationBuild(f.artifacts),
        requiredChecks: ['source'],
        expectedDefaultsByArchitecture: { SINGLE: policyHash },
      },
    };
    const packHash = evaluation.pack(pack),
      protocolHash = f.artifacts.put('Unexecuted fixture protocol; no success claim').hash;
    evaluation.start({
      id: 'actual-retention',
      packHash,
      baselineHash: policyHash,
      candidateHashes: [
        new HarnessPolicyAuthority(f.store, f.artifacts).publish({
          ...BASELINE_POLICY,
          name: 'Retention candidate',
        }).hash,
      ],
      protocolHash,
      maxCalls: 3,
      deadline: Date.now() + 30000,
    });
    const run = f.current().run!;
    const bound = trials.bind(
      {
        id: 'actual-trial',
        experimentId: 'actual-retention',
        caseId: item.id,
        policyHash,
        taskId: f.taskId,
        runId: run.id,
        checkpointHash: null,
      },
      pack,
    );
    f.engine.userStop({
      taskId: f.taskId,
      expectedOwnerEpoch: f.engine.view(f.taskId).task.ownerEpoch,
      expectedRunId: run.id,
      action: 'INTERRUPT',
    });
    trials.close(bound.id);
    const settled = trials.settle(bound.id),
      { receiptHash, ...body } = settled;
    for (const event of f.store
      .events(f.taskId)
      .filter((event) => event.type.startsWith('Evaluation'))) {
      expect(evaluationEventRetentionPolicy(event.type, event.payload)).toBeDefined();
    }
    expect(evaluationRecordRetentionPolicy('evaluation-trial', bound.id, bound)).toBeDefined();
    expect(
      evaluationRecordRetentionPolicy('evaluation-trial-receipt', receiptHash, body),
    ).toBeDefined();
    expect(
      evaluationArtifactRetentionPolicy(
        'evaluation-trial-receipt',
        JSON.parse(f.artifacts.read(receiptHash).toString()),
      ),
    ).toBeDefined();
    expect(
      evaluationArtifactRetentionPolicy(
        'evaluation-resources',
        JSON.parse(f.artifacts.read(resourcesHash).toString()),
      ),
    ).toEqual({ edges: [], blockers: [] });
    expect(
      evaluationArtifactRetentionPolicy(
        'evaluation-initial-state',
        JSON.parse(f.artifacts.read(initialStateHash).toString()),
      ),
    ).toBeDefined();
  });
  it('retains actual checkpoint bytes, embedded material/state and historical memory versions from the real checkpoint writer', () => {
    const f = branchFixture();
    cleanups.push(() => {
      f.artifacts.close();
      f.close();
    });
    f.start(f.taskId, 1);
    f.settle(f.issue(), proposal());
    f.issue();
    const captured = captureMemoryCheckpoint(f.store, f.artifacts, f.taskId);
    const value = evaluationRecordRetentionPolicy(
      'memory-evaluation-checkpoint',
      captured.hash,
      captured.checkpoint,
    )!;
    expect(value.edges.map((edge) => edge.hash)).toEqual(
      expect.arrayContaining([
        captured.hash,
        captured.checkpoint.stateHash,
        captured.checkpoint.materialStateHash,
      ]),
    );
    expect(
      evaluationArtifactRetentionPolicy(
        'memory-checkpoint',
        JSON.parse(f.artifacts.read(captured.hash).toString()),
      ),
    ).toEqual({ edges: value.edges.slice(1), blockers: [] });
    expect(captured.checkpoint.version).toBe(3);
    expect(
      evaluationArtifactRetentionPolicy('memory-checkpoint', {
        ...captured.checkpoint,
        version: 2,
      }),
    ).toBeDefined();
    expect(() =>
      evaluationArtifactRetentionPolicy('memory-checkpoint', {
        ...captured.checkpoint,
        version: 4,
      }),
    ).toThrow();
  });
  it('follows treatment/clone/checkpoint JSON and exact memory/source/replacement addresses', () => {
    const treatment = {
      version: 1,
      arm: 'TREATMENT',
      scope: { kind: 'ALL' },
      boundary: 'SETTLED_CHECKPOINT',
      reread: 'BLOCK_ORIGINAL',
      targets: [{ kind: 'MEMORY', id: 'memory', version: hash('d'), replacementHash: hash('e') }],
    };
    expect(
      references(
        evaluationArtifactRetentionPolicy('evaluation-treatment', {
          checkpointHash: hash('f'),
          treatment,
        }),
      ),
    ).toEqual([hash('f'), hash('d'), hash('e')]);
    expect(
      references(
        evaluationArtifactRetentionPolicy('evaluation-clone', {
          checkpointHash: hash('f'),
          policyHash: policy,
          treatmentHash: hash('d'),
        }),
      ),
    ).toEqual([hash('f'), policy, hash('d')]);
  });
  it('keeps protocol build/log originals and treats runtime file hashes as digests', () => {
    const log = hash('d'),
      build = hash('e');
    expect(
      references(
        evaluationArtifactRetentionPolicy('evaluation-protocol', {
          kind: 'executed-protocol-v1',
          buildHash: build,
          checks: [
            { name: 'test', command: 'node', args: [], exitCode: 0, signal: null, outputHash: log },
          ],
          startedAt: 0,
          finishedAt: 1,
        }),
      ),
    ).toEqual([build, log]);
    expect(
      evaluationArtifactRetentionPolicy('evaluation-build', {
        kind: 'horae-runtime-build-v1',
        files: [{ path: 'kernel/engine.js', hash: log }],
      }),
    ).toEqual({ edges: [], blockers: [] });
  });
  it('excludes evidence content identity digests while retaining semantic grader input artifacts', () => {
    const digest = hash('d');
    expect(
      evaluationArtifactRetentionPolicy('evaluation-grader', {
        kind: 'EVIDENCE_BOUND',
        requiredHashes: [digest],
      }),
    ).toEqual({ edges: [], blockers: [] });
    expect(
      references(
        evaluationArtifactRetentionPolicy('evaluation-grader', {
          kind: 'CODE_BEHAVIOR',
          argv: ['node'],
          expectedExitCode: 0,
          checker: { path: 'check.js', artifactHash: digest },
          expectedArtifacts: [{ path: 'out.txt', artifactHash: hash('e') }],
        }),
      ),
    ).toEqual([digest, hash('e')]);
    expect(() =>
      evaluationArtifactRetentionPolicy('evaluation-grader', { kind: 'FUTURE', hash: digest }),
    ).toThrow();
  });
  it('preserves the receipt operation/job dependencies without confusing historical unsettled state with live authority', () => {
    const value = evaluationArtifactRetentionPolicy('evaluation-trial-receipt', {
      ...receipt,
      operations: [
        { id: 'old-operation', status: 'UNKNOWN', actualCost: null, artifactHash: hash('d') },
      ],
      executionJobs: ['old-job'],
    })!;
    expect(value.blockers).toEqual([]);
    expect(value.records).toEqual([
      { kind: 'operation', id: 'old-operation', path: 'operations[0].id' },
      { kind: 'execution-job', id: 'old-job', path: 'executionJobs[0]' },
    ]);
    expect(references(value)).toEqual([policy, resources, initial, hash('d')]);
  });
  it('uses exact receipt return envelopes and rejects unknown extra reference fields', () => {
    const value = evaluationReceiptValueRetentionPolicy({ ...receipt, receiptHash: hash('d') })!;
    expect(value.edges[0]).toMatchObject({ hash: hash('d'), format: 'evaluation-trial-receipt' });
    expect(evaluationReceiptValueRetentionPolicy({ hash: hash('d') })).toBeUndefined();
    expect(() =>
      evaluationReceiptValueRetentionPolicy({
        ...receipt,
        receiptHash: hash('d'),
        futureArtifact: hash('e'),
      }),
    ).toThrow();
  });
  it('audits evaluation event addresses and role calibration conditions without following equality digests', () => {
    expect(
      evaluationEventRetentionPolicy('EvaluationHostFailed', {
        trialId: 'trial',
        scopeId: null,
        code: 'FAILED',
        message: 'Observed failure',
      }),
    ).toEqual({ edges: [], blockers: [] });
    expect(
      evaluationEventRetentionPolicy('EvaluationCandidateFrozen', {
        experimentId: 'e',
        candidateHash: policy,
      })!.edges,
    ).toEqual([{ hash: policy, format: 'harness-policy', path: 'candidateHash' }]);
    expect(evaluationEventRetentionPolicy('FutureEvaluationEvent', {})).toBeUndefined();
    expect(() =>
      evaluationEventRetentionPolicy('EvaluationHostFailed', {
        trialId: 'trial',
        scopeId: null,
        code: 'FAILED',
        message: 'x',
        newArtifact: resources,
      }),
    ).toThrow();
    const value = evaluationRecordRetentionPolicy('role-calibration', hash('d'), {
      reportHash: initial,
      taskFamily: 'general',
      role: 'EXECUTOR',
      modelKey: hash('e'),
      toolsHash: hash('f'),
      contextPolicyHash: policy,
      maxOutputTokens: 100,
      samples: 1,
      failures: [],
      outcomeLevel: 'TASK_CONDITIONAL',
      lower95: 0.1,
      confirmed: true,
      version: hash('d'),
    })!;
    expect(value.edges.map((edge) => edge.hash)).toEqual([hash('d'), initial, policy]);
  });
  it('exposes portable records/events for owning policies instead of guessing nested hash fields', () => {
    const records = [{ kind: 'future-record', id: 'id', value: { newReference: hash('d') } }],
      events = [
        { seq: 1, taskId: 'task', type: 'FutureEvent', payload: { hash: hash('e') }, createdAt: 0 },
      ];
    const value = evaluationArtifactRetentionPolicy('evaluation-evidence', {
      kind: 'evaluation-evidence-v1',
      taskIds: ['task'],
      records,
      events,
    })!;
    expect(value.snapshots).toEqual(records);
    expect(value.historicalEvents).toEqual([{ type: 'FutureEvent', payload: events[0]!.payload }]);
    expect(() =>
      evaluationArtifactRetentionPolicy('evaluation-evidence', {
        kind: 'evaluation-evidence-v2',
        taskIds: [],
        records: [],
        events: [],
      }),
    ).toThrow();
  });
  it('uses inline portable operation records through a receipt artifact after the source task is absent', () => {
    const original = branchFixture();
    cleanups.push(() => {
      original.artifacts.close();
      original.close();
    });
    original.start(original.taskId, 1);
    const issued = original.issue();
    original.settle(issued, proposal());
    const operation = original.store.getRecord<Record<string, unknown>>(
      'operation',
      issued.execution!.operationId,
    )!;
    const directory = mkdtempSync(join(tmpdir(), 'horae-eval-retention-')),
      store = new Store(directory),
      artifacts = new ArtifactStore(directory);
    cleanups.push(() => {
      artifacts.close();
      store.close();
      if (
        dirname(resolve(directory)) !== resolve(tmpdir()) ||
        !basename(directory).startsWith('horae-eval-retention-')
      )
        throw new Error('UNSAFE_TEST_CLEANUP');
      rmSync(directory, { recursive: true, force: true, maxRetries: 5 });
    });
    for (const name of readdirSync(original.artifacts.directory))
      artifacts.put(original.artifacts.read(name));
    const policyHash = new HarnessPolicyAuthority(store, artifacts).publish(BASELINE_POLICY).hash;
    const preferences = {
      revision: 0,
      strategy: 'SINGLE',
      executorPool: 'LARGE_EXECUTOR',
      pinnedModelEntryId: null,
      extraReview: false,
      reviewRounds: 1,
      autoReasoning: true,
      contextManagement: false,
      limits: { maxCalls: 100, maxSteps: 40, maxActive: 2, maxScopes: 16, maxTurnsPerScope: 16 },
      workspaceEdits: false,
      approvalMode: 'ASK',
    };
    const resourcesHash = artifacts.put(canonicalJson({ pools: [], preferences })).hash,
      initialStateHash = artifacts.put(
        canonicalJson({
          goal: null,
          criteria: null,
          workspace: null,
          project: null,
          environment: hash('f'),
        }),
      ).hash;
    const historical = { ...operation, status: 'ADMITTED', actualCost: null };
    const body = {
      ...receipt,
      trial: { ...trial, policyHash, resourcesHash, initialStateHash },
      operations: [
        {
          id: operation.id,
          status: 'ADMITTED',
          actualCost: null,
          artifactHash: operation.artifactHash,
        },
      ],
    };
    const receiptHash = artifacts.put(canonicalJson(body)).hash;
    const evidenceHash = artifacts.put(
      canonicalJson({
        kind: 'evaluation-evidence-v1',
        taskIds: ['task'],
        records: [
          { kind: 'evaluation-trial-receipt', id: receiptHash, value: body },
          { kind: 'operation', id: operation.id, value: historical },
        ],
        events: [],
      }),
    ).hash;
    store.putRecord('evaluation-trial-evidence', 'trial', { hash: evidenceHash });
    expect(store.getRecord('operation', String(operation.id))).toBeUndefined();
    const plan = planArtifactRetention(store, artifacts);
    expect(plan.blockers).toEqual([]);
    expect(plan.status).toBe('READY');
    expect(plan.retained.map((entry) => entry.hash)).toEqual(
      expect.arrayContaining([evidenceHash, receiptHash, String(operation.artifactHash)]),
    );
    expect(plan.canDelete).toBe(false);
    const malformedHash = artifacts.put(
      canonicalJson({
        kind: 'evaluation-evidence-v1',
        taskIds: [],
        records: [{ kind: 'future-kind', id: 'future', value: {} }],
        events: [],
      }),
    ).hash;
    store.putRecord('evaluation-trial-evidence', 'bad-trial', { hash: malformedHash });
    expect(planArtifactRetention(store, artifacts).status).toBe('BLOCKED');
  });
});
