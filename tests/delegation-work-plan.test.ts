import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ArtifactStore, openStore, type Store } from '../packages/storage/src/index.js';
import { canonicalJson, type Task } from '../packages/contracts/src/index.js';
import {
  BASELINE_POLICY,
  EvaluationPackSchema,
  HarnessPolicyV4Schema,
  HarnessPolicyV5Schema,
  learningPolicy,
  managedPolicy,
} from '../packages/contracts/src/runtime-learning.js';
import { memoryObservationKeys } from '../packages/kernel/src/memory-observations.js';
import { RoleCalibrationAuthority } from '../packages/kernel/src/role-calibration.js';
import { collectArtifactStream, CONTROL_HASH } from '../packages/execution/src/artifact-profile.js';
import { prepareExecution } from '../packages/execution/src/index.js';
import { createWorkspaceRevision } from '../packages/workspaces/src/index.js';
import { ProjectSnapshotSummarySchema } from '../packages/contracts/src/project.js';
import type { ExecutionEnvironment } from '../packages/contracts/src/execution.js';
import { WorkPlanInputSchema } from '../packages/contracts/src/delegation.js';
import type { ClusterScope } from '../packages/contracts/src/cluster.js';
import type { CandidateVersion } from '../packages/contracts/src/candidates.js';
import { WorkPlanAuthority, packetHash } from '../packages/kernel/src/work-plan.js';
import { CandidateAuthority } from '../packages/kernel/src/candidate-state.js';
import { ComparisonExperienceAuthority } from '../packages/kernel/src/comparison-experience.js';
import { MemoryFeedbackAuthority } from '../packages/kernel/src/memory-feedback.js';
import { WorkSharingAuthority } from '../packages/kernel/src/work-sharing.js';
import { CoordinationValidationAuthority } from '../packages/kernel/src/coordination-validation.js';
import { HarnessPolicyAuthority } from '../packages/kernel/src/harness-policy.js';
import { ObjectAuthority } from '../packages/kernel/src/object-state.js';
const envs: Array<{ dir: string; store: Store }> = [];
const hash = (v: unknown) => createHash('sha256').update(canonicalJson(v)).digest('hex');
afterEach(() => {
  vi.useRealTimers();
  for (const e of envs.splice(0)) {
    e.store.close();
    if (
      dirname(resolve(e.dir)) !== resolve(tmpdir()) ||
      !basename(e.dir).startsWith('horae-delegation-')
    )
      throw new Error('UNSAFE_CLEANUP');
    rmSync(e.dir, { recursive: true, force: true });
  }
});
function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'horae-delegation-')),
    store = openStore(dir),
    artifacts = new ArtifactStore(dir);
  envs.push({ dir, store });
  const task = {
    id: 'task',
    createdAt: new Date().toISOString(),
    inputVersion: 1,
    contractVersion: 1,
    authorizationVersion: 1,
    criteria: [
      { id: 'a', checkerId: 'fixture' },
      { id: 'b', checkerId: 'fixture' },
    ],
  } as Task;
  const bundle = artifacts.put('versioned instructions').hash;
  const v4 = HarnessPolicyV4Schema.parse({
    ...BASELINE_POLICY,
    version: 4,
    implementation: 'runtime-policy-v4',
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
  });
  const policy = new HarnessPolicyAuthority(store, artifacts).publish({
    ...v4,
    version: 5,
    implementation: 'runtime-policy-v5',
    delegation: {},
  });
  store.putRecord('task', task.id, task);
  store.putRecord('task-policy-selection', task.id, { hash: policy.hash });
  const plans = new WorkPlanAuthority(store, artifacts),
    candidates = new CandidateAuthority(store, artifacts),
    feedback = new MemoryFeedbackAuthority(store, artifacts);
  const input = WorkPlanInputSchema.parse({
    expectedVersion: null,
    assignments: [
      { criterionId: 'a', owner: 'ROOT', reason: 'main' },
      { criterionId: 'b', owner: 'ROOT', reason: 'main' },
    ],
  });
  const candidate = (id: string, workspace: string | null = null) =>
    candidates.propose(task, {
      turnId: id,
      operationId: id,
      artifactHash: artifacts.put(
        canonicalJson({
          version: 1,
          kind: 'candidate',
          message: id,
          frontier: { summary: id, nextSteps: [], unresolved: [] },
        }),
      ).hash,
      workspaceRevisionHash: workspace,
    });
  const qualify = (c: CandidateVersion, status = 'PASS') => {
    for (const criterionId of ['a', 'b'])
      store.putRecord('evidence', c.id + criterionId, {
        id: c.id + criterionId,
        taskId: task.id,
        criterionId,
        artifactHash: c.artifactHash,
        inputVersion: 1,
        contractVersion: 1,
        checkerId: 'fixture',
        checkerVersion: '1',
        status,
        reason: 'test evidence',
      });
  };
  return {
    task,
    dir,
    store,
    artifacts,
    plans,
    candidates,
    feedback,
    input,
    v4,
    policy,
    candidate,
    qualify,
  };
}
describe('v5 work obligations and continuity', () => {
  it('inherits context, memory and procedure capabilities and stays experimental', () => {
    const e = setup(),
      v5 = HarnessPolicyV5Schema.parse(e.policy.manifest);
    expect(managedPolicy(v5)?.manager).toEqual(e.v4.manager);
    expect(learningPolicy(v5)?.memoryLearning).toEqual(e.v4.memoryLearning);
    expect(e.policy.state).toBe('EXPERIMENTAL');
    expect(
      new HarnessPolicyAuthority(e.store, e.artifacts).baseline('SINGLE').manifest.version,
    ).toBe(2);
  });
  it('rejects individually legal IDs that omit the root goal set and never equates allocation with proof', () => {
    const e = setup();
    expect(() =>
      e.plans.put(e.task, 'plan', { ...e.input, assignments: [e.input.assignments[0]] }),
    ).toThrow('every root condition');
    expect(() =>
      e.plans.put(e.task, 'plan', {
        ...e.input,
        assignments: [e.input.assignments[0], e.input.assignments[0]],
      }),
    ).toThrow('every root condition');
    e.plans.put(e.task, 'plan', e.input);
    expect(e.plans.view(e.task).coverage.map((c) => c.status)).toEqual([
      'ASSIGNED_NOT_PROVEN',
      'ASSIGNED_NOT_PROVEN',
    ]);
    expect(e.plans.view({ ...e.task, inputVersion: 2 }).stale).toBe(true);
  });
  it('rejects inconsistent work ownership and dependency cycles', () => {
    const e = setup();
    expect(() =>
      e.plans.put(e.task, 'plan', {
        ...e.input,
        assignments: [
          { criterionId: 'a', owner: 'WORK', workIds: ['w'], reason: 'split' },
          e.input.assignments[1],
        ],
      }),
    ).toThrow('covering');
    const works = [
      {
        id: 'w',
        criterionIds: ['a'],
        purpose: 'DEPENDENCY_IMPLEMENTATION',
        method: 'one',
        dependencies: ['x'],
      },
      {
        id: 'x',
        criterionIds: ['b'],
        purpose: 'DEPENDENCY_IMPLEMENTATION',
        method: 'two',
        dependencies: ['w'],
      },
    ];
    expect(() =>
      e.plans.put(e.task, 'plan', {
        ...e.input,
        works,
        assignments: [
          { criterionId: 'a', owner: 'WORK', workIds: ['w'], reason: 'one' },
          { criterionId: 'b', owner: 'WORK', workIds: ['x'], reason: 'two' },
        ],
      }),
    ).toThrow('acyclic');
  });
  it('validates downstream references before traversal and accepts a shared prerequisite', () => {
    const e = setup();
    const work = (id: string, dependencies: string[]) => ({
      id,
      dependencies,
      purpose: 'DEPENDENCY_IMPLEMENTATION',
      criterionIds: ['a'],
      method: id,
    });
    const works = [
      work('publish', ['review', 'verify']),
      work('review', ['prepare']),
      work('verify', ['prepare']),
      work('prepare', []),
    ];
    const plan = {
      ...e.input,
      works,
      assignments: [
        { criterionId: 'a', owner: 'WORK', workIds: works.map((w) => w.id), reason: 'delivery' },
        e.input.assignments[1],
      ],
    };
    expect(() =>
      e.plans.put(e.task, 'draft', {
        ...plan,
        works: works.map((w) => (w.id === 'verify' ? work(w.id, ['missing']) : w)),
      }),
    ).toThrow(expect.objectContaining({ code: 'WORK_PLAN_ASSIGNMENT' }));
    expect(e.plans.current(e.task.id)).toBeNull();
    expect(e.plans.put(e.task, 'publish', plan).works).toHaveLength(4);
  });
  it('keeps rejected packets and missing inputs visible without another acknowledgment call', () => {
    const e = setup(),
      scope = {
        id: 'w',
        taskId: e.task.id,
        epoch: 1,
        state: 'READY',
        packet: {
          goal: 'do',
          criterionIds: ['a'],
          acceptance: ['result'],
          facts: [],
          obligations: [],
          artifactHashes: [],
        },
      } as unknown as ClusterScope;
    e.store.putRecord('cluster-scope', scope.id, scope);
    e.plans.receive(e.task, scope, 'op', {
      version: 1,
      kind: 'progress',
      message: 'missing',
      frontier: { summary: 'gap', nextSteps: [], unresolved: ['input'] },
      coordination: {
        response: {
          packetHash: packetHash(scope.packet),
          status: 'GAP',
          reason: 'Need denominator definition',
          missingInputs: ['denominator'],
        },
      },
    });
    expect(scope.state).toBe('BLOCKED');
    expect(e.plans.view(e.task).conflicts[0]?.reason).toContain('denominator');
  });
  it('uses one deadline across pauses and switches, including a backward wall clock change', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-05T00:00:00Z'));
    const e = setup(),
      start = Date.now();
    e.plans.put(e.task, 'plan', { ...e.input, deadlineAt: start + 60000 });
    vi.setSystemTime(start + 40000);
    expect(e.plans.clock(e.task).remainingMs).toBe(20000);
    vi.setSystemTime(start + 20000);
    expect(e.plans.clock(e.task).remainingMs).toBe(20000);
    vi.advanceTimersByTime(10000);
    expect(e.plans.clock(e.task).remainingMs).toBe(10000);
    expect(() =>
      e.plans.put(e.task, 'replan', {
        ...e.input,
        expectedVersion: e.plans.current(e.task.id)!.version,
        deadlineAt: start + 120000,
      }),
    ).toThrow('reset');
    vi.setSystemTime(start + 61000);
    expect(() => e.plans.assertTime(e.task)).toThrow('deadline');
  });
  it('requires input resolution or continuous execution instead of dispatching a declared coupled gap', () => {
    const e = setup();
    const proposal = {
      version: 1 as const,
      kind: 'progress' as const,
      message: 'next',
      frontier: { summary: 'next', nextSteps: [], unresolved: [] },
      coordination: {
        decision: {
          action: 'DELEGATE' as const,
          criterionIds: ['a'],
          reason: 'try',
          expectedContribution: 'fix',
          estimatedCalls: 1,
          missingInputs: ['source'],
          coupledWork: false,
        },
      },
    };
    expect(() => e.plans.receive(e.task, null, 'op', proposal)).toThrow('Resolve missing inputs');
  });
  it('publishes a coordinated return atomically and preserves its receipts on replay', () => {
    const e = setup();
    const proposal = {
      version: 1 as const,
      kind: 'progress' as const,
      message: 'Plan the review',
      frontier: { summary: 'Prepare the review', nextSteps: [], unresolved: [] },
      coordination: { plan: e.input },
    };
    const invalid = {
      ...proposal,
      coordination: {
        plan: e.input,
        validation: [{ objectId: 'missing-report', version: 'a'.repeat(64) }],
      },
    };
    expect(() => e.plans.receive(e.task, null, 'review', invalid)).toThrow();
    expect(e.plans.current(e.task.id)).toBeNull();
    expect(e.store.getRecord('work-decision', 'review')).toBeUndefined();
    expect(
      e.store.events(e.task.id).filter((event) => event.type === 'WorkPlanRevised'),
    ).toHaveLength(0);
    e.plans.receive(e.task, null, 'review', proposal);
    e.plans.view(e.task);
    const recorded = e.store.getRecord('work-decision', 'review');
    e.plans.receive(e.task, null, 'review', proposal);
    expect(e.store.getRecord('work-decision', 'review')).toEqual(recorded);
    expect(
      e.store.events(e.task.id).filter((event) => event.type === 'WorkDecisionRecorded'),
    ).toHaveLength(1);
    expect(() =>
      e.plans.receive(e.task, null, 'review', { ...proposal, message: 'Changed return' }),
    ).toThrow(expect.objectContaining({ code: 'DECISION_PROPOSAL_CONFLICT' }));
  });
});
describe('fixed comparison facts, counterexamples and sharing', () => {
  it('keeps historical SINGLE candidate comparison stable after live scope, model and budget changes', () => {
    const e = setup();
    const attempt = {
      id: 'attempt',
      taskId: e.task.id,
      runId: 'run',
      scopeId: null,
      scopeEpoch: 1,
      generation: 1,
      availableBudgetAtStart: 20,
      firstOperationId: 'one',
      contextArtifactHash: null,
      inputVersion: 1,
      contractVersion: 1,
      authorizationVersion: 1,
      startWorkspaceRevisionHash: null,
      modelBindingHash: hash('model'),
      policyHash: null,
      taskBudgetLimit: 20,
      scopeBudgetLimit: null,
    };
    const frozen = e.artifacts.put(canonicalJson(attempt)).hash;
    for (const id of ['one', 'two']) {
      e.store.putRecord('model-execution', id, {
        taskId: e.task.id,
        operationId: id,
        attemptHash: frozen,
      });
      e.candidate(id);
    }
    const before = e.feedback.view(e.task, null).comparisons;
    expect(before[0]?.comparable).toBe(true);
    e.store.putRecord('cluster-scope', 'live', {
      taskId: e.task.id,
      id: 'live',
      epoch: 44,
      budgetMicroUsd: 1,
      slot: { modelBinding: { model: 'different' } },
    });
    e.task.budgetLimit = 999;
    expect(e.feedback.view(e.task, null).comparisons).toEqual(before);
    e.candidate('legacy');
    expect(e.feedback.view(e.task, null).comparisons[0]?.comparable).toBe(false);
  });
  it('freezes predictions, retains failed results and flags changed conditions', () => {
    const e = setup(),
      experience = new ComparisonExperienceAuthority(e.store, e.artifacts);
    const prediction = {
      kind: 'PREDICT' as const,
      id: 'trial',
      baselineCandidateId: null,
      change: 'partition',
      prediction: 'fewer calls',
      discrimination: 'same final checker',
      conditions: ['same data'],
      excludedConditions: ['tight coupling'],
    };
    experience.apply(e.task, null, 'predict', [prediction]);
    expect(() =>
      e.plans.receive(e.task, null, 'late', {
        version: 1,
        kind: 'candidate',
        message: 'already have the result',
        frontier: { summary: 'done', nextSteps: [], unresolved: [] },
        coordination: { comparisons: [prediction] },
      }),
    ).toThrow('earlier return');
    expect(() =>
      experience.apply(e.task, null, 'rewrite', [{ ...prediction, prediction: 'more calls' }]),
    ).toThrow('cannot be rewritten');
    const candidate = e.candidate('failed');
    experience.apply(e.task, null, 'observe', [
      {
        kind: 'RESULT',
        id: 'trial',
        candidateId: candidate.id,
        outcome: 'FAILED',
        failureStage: 'integration',
        confounds: [],
        measurementKind: 'NEW_MEASUREMENT',
        sourceObjectIds: [],
      },
    ]);
    expect(experience.view(e.task, null)[0]?.results[0]?.action.outcome).toBe('FAILED');
    expect(experience.view({ ...e.task, inputVersion: 2 }, null)[0]?.reuseStatus).toBe(
      'REVALIDATE_CHANGED_CONDITIONS',
    );
    expect(experience.view(e.task, null)[0]?.independentConfirmations).toBe(0);
    // Registered evaluator receipt fixtures exercise linkage and deduplication, not model quality.
    const predictionHash = experience.view(e.task, null)[0]!.prediction.artifactHash;
    const receipt = {
      trial: {
        taskId: 'independent-task',
        id: 'confirmation',
        comparisonPredictionHash: predictionHash,
      },
    };
    const receiptHash = e.artifacts.put(canonicalJson(receipt)).hash;
    e.store.putRecord('evaluation-trial-receipt', receiptHash, receipt);
    const report = {
      runBound: true,
      eligibleForDefault: true,
      protocolPassed: true,
      purpose: 'MODEL_QUALITY',
      split: 'CONFIRMATION',
      criticalRegressions: [],
      lower95: 0.1,
      candidateHash: e.policy.hash,
      outcomes: [{ policyHash: e.policy.hash, receiptHash, status: 'PASS' }],
    };
    e.store.putRecord('evaluation-report', 'first', report);
    e.store.putRecord('evaluation-report', 'replay', report);
    expect(experience.view(e.task, null)[0]?.independentConfirmations).toBe(1);
    expect(experience.view({ ...e.task, inputVersion: 2 }, null)[0]?.reuseStatus).toBe(
      'REVALIDATE_CHANGED_CONDITIONS',
    );
  });
  it('withholds exploration conclusions while allowing necessary facts and corrections', () => {
    const e = setup(),
      scope = {
        id: 'w',
        taskId: e.task.id,
        packet: { purpose: 'CANDIDATE_EXPLORATION', artifactHashes: [] },
      } as unknown as ClusterScope,
      sharing = new WorkSharingAuthority(e.store);
    expect(() => sharing.assert(scope, 'CONCLUSION')).toThrow('first candidate');
    expect(() => sharing.assert(scope, 'CONSTRAINT')).not.toThrow();
    expect(() => sharing.assert(scope, 'FACT')).not.toThrow();
    sharing.disclosed(e.task.id, scope.id, 'op', [hash('correction')], 'CORRECTION');
    e.store.putRecord('operation', 'op', { status: 'ADMITTED' });
    expect(sharing.exposure(scope.id).blindness).toBe('NO_PEER_DISCLOSURE_RECORDED');
    e.store.putRecord('operation', 'op', { status: 'SUCCEEDED' });
    expect(sharing.exposure(scope.id).blindness).toBe('PEER_INFORMATION_DISCLOSED');
    expect(sharing.exposure(scope.id).independence).toBe('NOT_ESTABLISHED');
  });
});
describe('combination semantics and measured candidate selection', () => {
  it('checks actual exported reports, preserves same-observation lineage and invalidates only changed check inputs', () => {
    const e = setup();
    // Real local checker execution, followed by an execution-adapter receipt fixture.
    const checker = `const w=process.argv[2], input=process.argv[3]; const values=[1,1,1,1,100]; const p95=values.sort((a,b)=>a-b)[Math.ceil(values.length*.95)-1]; console.log(JSON.stringify({version:1,workspaceRevisionHash:w,inputs:[{id:'data',artifactHash:input}],checks:[{id:'p95',status:p95===100?'PASS':'FAIL',diagnostic:'p95 of the union, not mean of local p95'}],measurements:[{id:'latency',quantity:'p95',unit:'ms',value:p95,uncertainty:0,observationIds:['union-measurement']}]}));`;
    const code = e.artifacts.put(checker),
      data = e.artifacts.put('[1,1,1,1,100]');
    const entries = [
      { path: 'check.cjs', artifactHash: code.hash, size: code.size },
      { path: 'data.json', artifactHash: data.hash, size: data.size },
    ];
    const manifest = {
      version: 1,
      kind: 'project-snapshot',
      policyVersion: 'project-readonly-v1',
      createdAt: e.task.createdAt,
      consistency: 'per-file-capture',
      entries,
      totalBytes: code.size + data.size,
      excludedCount: 0,
      partial: false,
      exclusions: [],
    };
    const workspace = createWorkspaceRevision(
      e.dir,
      'workspace',
      ProjectSnapshotSummarySchema.parse({
        id: 'input',
        label: 'checker fixture',
        manifestHash: e.artifacts.put(canonicalJson(manifest)).hash,
        createdAt: e.task.createdAt,
        fileCount: 2,
        totalBytes: manifest.totalBytes,
        excludedCount: 0,
        partial: false,
        policyVersion: 'project-readonly-v1',
      }),
    );
    const environment: ExecutionEnvironment = {
      id: 'node-offline-artifacts-v2',
      revision: 1,
      profile: 'node-offline-artifacts-v2',
      imageId: 'sha256:' + hash('image'),
      imageDigest: 'sha256:' + hash('image'),
      controlHash: CONTROL_HASH,
      baseImages: [
        'library/node@sha256:' + hash('node'),
        'library/python@sha256:' + hash('python'),
      ],
    };
    writeFileSync(
      join(e.dir, 'execution-environments.json'),
      JSON.stringify({ version: 1, environments: [environment] }),
    );
    writeFileSync(join(e.dir, 'check.cjs'), checker);
    const descriptor = prepareExecution(
      e.dir,
      {
        jobId: 'job',
        taskId: e.task.id,
        operationId: 'check-op',
        workspaceRevisionHash: workspace.revisionHash,
        argv: ['node', 'check.cjs', workspace.revisionHash, data.hash],
        exportPaths: ['report.json'],
        timeoutMs: 10000,
        outputLimitBytes: 4096,
      },
      environment,
    );
    const bytes = execFileSync(process.execPath, [
      join(e.dir, 'check.cjs'),
      workspace.revisionHash,
      data.hash,
    ]);
    const definition = {
      id: 'p95',
      criterionIds: ['a'],
      description: 'aggregate p95',
      inputIds: ['data'],
      checkerPath: 'check.cjs',
      checkerHash: code.hash,
      checkerVersion: '1',
    };
    const objective = {
      id: 'latency',
      quantity: 'p95',
      unit: 'ms',
      direction: 'MINIMIZE',
      minimumImprovement: 0,
      checkerPath: 'check.cjs',
      checkerHash: code.hash,
      checkerVersion: '1',
    };
    const plan = e.plans.put(e.task, 'plan', {
      ...e.input,
      inputs: [{ id: 'data', artifactHash: data.hash }],
      composition: [definition],
      objective,
    });
    const handle = {
      requestHash: descriptor.requestHash,
      containerId: hash('container'),
      stagingContainerId: hash('stage'),
      userExecId: hash('exec'),
    };
    const row = (kind: string, content: Buffer, more: object) => ({
      kind,
      ...more,
      size: content.length,
      hash: createHash('sha256').update(content).digest('hex'),
      data: content.toString('base64'),
    });
    const output = collectArtifactStream(
      e.dir,
      descriptor,
      { containerId: handle.containerId, userExecId: handle.userExecId, exitCode: 0 },
      Buffer.from(
        [
          row('log', Buffer.alloc(0), { stream: 'stdout', truncated: false }),
          row('log', Buffer.alloc(0), { stream: 'stderr', truncated: false }),
          row('file', bytes, { path: 'report.json' }),
          { kind: 'end', totalBytes: bytes.length },
        ]
          .map((v) => JSON.stringify(v))
          .join('\n') + '\n',
      ),
    );
    e.store.putRecord('execution-job', 'job', {
      id: 'job',
      taskId: e.task.id,
      toolRequestId: 'tool',
      state: 'CLEANED',
      outcome: 'EXITED',
      observation: { exitCode: 0 },
      output,
      handle,
      descriptor,
      workspaceRevisionHash: workspace.revisionHash,
      inputVersion: 1,
      contractVersion: 1,
      authorizationVersion: 1,
    });
    const ref = new ObjectAuthority(e.store, e.artifacts).index(
      e.task,
      null,
      'job',
      e.artifacts.put(bytes).hash,
      'execution-file',
      'report.json',
    );
    const authority = new CoordinationValidationAuthority(e.store, e.artifacts);
    authority.record(e.task, null, 'register', [{ objectId: ref.id, version: ref.version }]);
    authority.record(e.task, null, 'register-again', [{ objectId: ref.id, version: ref.version }]);
    const candidate = e.candidate('combined', workspace.revisionHash);
    expect(authority.checks(e.task, candidate).missing).toEqual([]);
    expect(authority.measurement(e.task, candidate)).toMatchObject({
      lower: 100,
      upper: 100,
      uniqueObservationCount: 1,
    });
    const summary1 = e.artifacts.put(
      canonicalJson({ text: 'summary one', sourceRefs: [{ artifactHash: ref.version }] }),
    ).hash;
    const summary2 = e.artifacts.put(
      canonicalJson({ text: 'summary two', sourceRefs: [{ artifactHash: ref.version }] }),
    ).hash;
    expect(
      memoryObservationKeys(e.store, e.artifacts, [ref.version, summary1, summary2]),
    ).toHaveLength(1);
    expect(
      authority.checks(e.task, { ...candidate, workspaceRevisionHash: hash('new workspace') })
        .missing,
    ).toEqual(['p95']);
    const scopedDefinition = { ...definition, scope: 'INPUTS' };
    const scopedPlan = e.plans.put(e.task, 'scoped-plan', {
      ...e.input,
      expectedVersion: plan.version,
      inputs: [{ id: 'data', artifactHash: data.hash }],
      composition: [scopedDefinition],
      objective,
    });
    authority.record(e.task, null, 'scoped-report', [{ objectId: ref.id, version: ref.version }]);
    const extra = e.artifacts.put('unrelated documentation');
    const updatedManifest = {
      ...manifest,
      entries: [...entries, { path: 'note.txt', artifactHash: extra.hash, size: extra.size }],
      totalBytes: manifest.totalBytes + extra.size,
    };
    const unchangedInputs = createWorkspaceRevision(
      e.dir,
      'workspace',
      ProjectSnapshotSummarySchema.parse({
        id: 'updated',
        label: 'unchanged checked inputs',
        manifestHash: e.artifacts.put(canonicalJson(updatedManifest)).hash,
        createdAt: e.task.createdAt,
        fileCount: 3,
        totalBytes: updatedManifest.totalBytes,
        excludedCount: 0,
        partial: false,
        policyVersion: 'project-readonly-v1',
      }),
    );
    expect(
      authority.checks(e.task, {
        ...candidate,
        workspaceRevisionHash: unchangedInputs.revisionHash,
      }).missing,
    ).toEqual([]);
    e.plans.put(e.task, 'replan', {
      ...e.input,
      expectedVersion: scopedPlan.version,
      inputs: [{ id: 'data', artifactHash: hash('changed data') }],
      composition: [scopedDefinition],
      objective,
    });
    expect(authority.checks(e.task, candidate).missing).toEqual(['p95']);
    expect(() =>
      authority.record(e.task, null, 'stale-report', [{ objectId: ref.id, version: ref.version }]),
    ).toThrow('every relevant input');
  });
  it('rejects a model-written report without executed checker provenance', () => {
    const e = setup();
    e.plans.put(e.task, 'plan', e.input);
    const ref = new ObjectAuthority(e.store, e.artifacts).index(
      e.task,
      null,
      'model',
      e.artifacts.put('{}').hash,
      'tool-result',
      'claimed-check.json',
    );
    expect(() =>
      new CoordinationValidationAuthority(e.store, e.artifacts).record(e.task, null, 'op', [
        { objectId: ref.id, version: ref.version },
      ]),
    ).toThrow('completed, verified checker');
  });
  it('keeps an eligible incumbent for noisy, unknown or constraint-breaking challengers', () => {
    const e = setup(),
      objective = {
        id: 'latency',
        quantity: 'p95',
        unit: 'ms',
        direction: 'MINIMIZE' as const,
        minimumImprovement: 0,
        checkerPath: 'check.py',
        checkerHash: hash('code'),
        checkerVersion: '1',
      };
    e.plans.put(e.task, 'plan', { ...e.input, objective });
    const first = e.candidate('first'),
      faster = e.candidate('faster'),
      invalid = e.candidate('invalid'),
      unknown = e.candidate('unknown');
    e.qualify(first);
    e.qualify(faster);
    e.qualify(invalid, 'FAIL');
    e.qualify(unknown);
    // Selection unit fixture: source validation has its own execution-provenance test above.
    const metric = (c: CandidateVersion, value: number, uncertainty: number) =>
      e.store.putRecord('composition-validation', c.id, {
        taskId: e.task.id,
        definitionHash: hash(objective),
        workspaceRevisionHash: null,
        dossierHash: null,
        inputVersion: 1,
        contractVersion: 1,
        authorizationVersion: 1,
        kind: 'MEASUREMENT',
        value,
        uncertainty,
        reportHash: c.artifactHash,
        observationKeys: [c.id],
      });
    for (const c of [first, faster, invalid, unknown]) {
      c.dossierRef = null;
      c.workspaceRevisionHash = e.artifacts.put(c.id).hash;
      e.store.putRecord('candidate-version', c.id, c);
    }
    const measure = (c: CandidateVersion, v: number, u: number) => {
      metric(c, v, u);
      const r = e.store.getRecord<Record<string, unknown>>('composition-validation', c.id)!;
      e.store.putRecord('composition-validation', c.id, {
        ...r,
        workspaceRevisionHash: c.workspaceRevisionHash,
      });
    };
    measure(first, 100, 10);
    measure(faster, 95, 10);
    measure(invalid, 1, 0);
    e.candidates.refresh(e.task);
    expect(e.candidates.portfolio(e.task).incumbentCandidateId).toBe(first.id);
    measure(faster, 70, 1);
    expect(e.candidates.portfolio(e.task).incumbentCandidateId).toBe(faster.id);
    expect(() =>
      e.plans.put(e.task, 'late', {
        ...e.input,
        expectedVersion: e.plans.current(e.task.id)!.version,
        objective: { ...objective, direction: 'MAXIMIZE' },
      }),
    ).toThrow('before producing candidates');
  });
  it('does not treat locally passing evidence as a combined semantic check', () => {
    const e = setup(),
      definition = {
        id: 'denominator',
        criterionIds: ['a'],
        description: 'whole population denominator',
        inputIds: [],
        checkerPath: 'check.py',
        checkerHash: hash('checker'),
        checkerVersion: '1',
      };
    e.plans.put(e.task, 'plan', { ...e.input, composition: [definition] });
    const combined = e.candidate('combined');
    e.qualify(combined);
    expect(e.candidates.assess(e.task, combined).reasons).toContain(
      'COMPOSITION_CHECKS_REQUIRED:denominator',
    );
    e.store.putRecord('composition-validation', 'old', {
      taskId: e.task.id,
      definitionHash: hash(definition),
      workspaceRevisionHash: hash('old workspace'),
      dossierHash: null,
      inputVersion: 1,
      contractVersion: 1,
      authorizationVersion: 1,
      status: 'PASS',
    });
    expect(e.candidates.assess(e.task, combined).status).toBe('INELIGIBLE');
  });
});

describe('delivery and evaluation boundaries', () => {
  it('keeps missing plans, deferred roots and contested premises open at delivery', () => {
    const e = setup();
    expect(e.plans.deliveryGaps(e.task)).toEqual(['CURRENT_WORK_PLAN_REQUIRED']);
    e.plans.put(e.task, 'plan', {
      ...e.input,
      assignments: [
        { criterionId: 'a', owner: 'DEFERRED', reason: 'no input' },
        e.input.assignments[1],
      ],
      premises: [{ id: 'denominator', statement: 'population is fixed', status: 'CONTESTED' }],
    });
    expect(e.plans.deliveryGaps(e.task)).toEqual(['DEFERRED:a', 'PREMISE:denominator']);
    expect(() =>
      e.plans.put(e.task, 'invented', {
        ...e.input,
        expectedVersion: e.plans.current(e.task.id)!.version,
        premises: [{ id: 'p', statement: 'assumption', status: 'SUPPORTED' }],
      }),
    ).toThrow('original evidence');
  });
  it('freezes five baselines, seven failure families, pilot references and confirmation repetitions', () => {
    const capabilities = [
      'ROOT_GOAL_SET',
      'COMPOSITION_SEMANTICS',
      'COMMON_SOURCE',
      'TIGHT_COUPLING',
      'ARCHITECTURE_SWITCH',
      'EXPERIENCE_TRANSFER',
      'INCUMBENT_RETENTION',
    ];
    const pack = {
      version: 1,
      id: 'delegation',
      grader: 'CANONICAL_JSON_EXACT_V1',
      resourcesHash: hash('pool'),
      purpose: 'MODEL_QUALITY',
      limits: { calls: 100, elapsedMs: 60000 },
      cases: capabilities.map((capability, i) => ({
        id: 'case-' + i,
        family: 'family-' + i,
        split: i < 4 ? 'DEVELOPMENT' : 'CONFIRMATION',
        architecture: 'SINGLE',
        promptHash: hash('prompt'),
        expectedHash: hash('gold'),
        critical: true,
        capability,
      })),
      delegation: {
        version: 1,
        phase: 'PILOT',
        comparisonArms: [
          'CURRENT',
          'STRONG_SINGLE',
          'INDEPENDENT_CANDIDATES',
          'FIXED_ULTRA',
          'CONDITIONAL_RULES',
        ],
        perTaskCallBudget: 20,
        perTaskElapsedMs: 60000,
        qualityRegressionTolerance: 0,
        pilotReceiptHashes: [],
        previousCampaignRefs: [],
      },
    };
    const boundPack = {
      ...pack,
      delegation: {
        ...pack.delegation,
        armBindings: pack.delegation.comparisonArms.map((arm, i) => ({
          arm,
          policyHash: hash('policy-' + i),
          architecture: arm === 'FIXED_ULTRA' ? 'ULTRA' : 'SINGLE',
          resourcesHash: hash('resources-' + i),
        })),
      },
    };
    expect(EvaluationPackSchema.safeParse(boundPack).success).toBe(true);
    expect(
      EvaluationPackSchema.safeParse({ ...boundPack, cases: pack.cases.slice(1) }).success,
    ).toBe(false);
    expect(
      EvaluationPackSchema.safeParse({
        ...boundPack,
        delegation: { ...boundPack.delegation, phase: 'CONFIRMATION' },
      }).success,
    ).toBe(false);
    expect(
      EvaluationPackSchema.safeParse({
        ...boundPack,
        version: 2,
        statistics: {
          method: 'PAIRED_FAMILY_BOOTSTRAP_95_V2',
          seed: 1,
          samples: 2000,
          repetitions: 2,
        },
        delegation: {
          ...boundPack.delegation,
          phase: 'CONFIRMATION',
          pilotReceiptHashes: [hash('one'), hash('two')],
        },
      }).success,
    ).toBe(true);
  });
  it('does not calibrate roles from unconfirmed or synthetic success', () => {
    const e = setup();
    expect(() =>
      new RoleCalibrationAuthority(e.store, e.artifacts).confirm({
        reportHash: hash('invented'),
        taskFamily: 'USER',
        role: 'EXECUTOR',
        modelKey: hash('model'),
        toolsHash: hash('tools'),
        contextPolicyHash: e.policy.hash,
        maxOutputTokens: 1000,
      }),
    ).toThrow('independently confirmed');
  });
});
