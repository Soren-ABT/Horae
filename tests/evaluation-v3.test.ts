import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { ArtifactStore, openStore, type Store } from '../packages/storage/src/index.js';
import { canonicalJson, type Task } from '../packages/contracts/src/index.js';
import {
  BASELINE_POLICY,
  type EvaluationPack,
} from '../packages/contracts/src/runtime-learning.js';
import { RuntimeEvaluationAuthority } from '../packages/kernel/src/runtime-evaluation.js';
import { HarnessPolicyAuthority } from '../packages/kernel/src/harness-policy.js';
import {
  EvaluationTrialAuthority,
  type EvaluationTrialReceipt,
} from '../packages/kernel/src/evaluation-trials.js';
import { ExecutionAuthority } from '../packages/kernel/src/execution-state.js';
import {
  evaluationBuild,
  runEvaluationProtocol,
  protocolVerified,
} from '../packages/kernel/src/evaluation-protocol.js';
import {
  evaluateTrial,
  semanticGrader,
  registerBlindReview,
} from '../packages/kernel/src/evaluation-grading.js';
import { removeFixture, evaluationFixture } from './helpers/evaluation-fixture.js';
import {
  captureEvaluationEvidence,
  copyEvidence,
} from '../packages/kernel/src/evaluation-evidence.js';
import { MemoryPolicyEvolutionAuthority } from '../packages/kernel/src/memory-policy-evolution.js';
const opened: Array<{ dir: string; store: Store }> = [];
afterEach(() => {
  for (const e of opened.splice(0)) {
    e.store.close();
    removeFixture(e.dir);
  }
});
function setup(groups = 2, repetitions = 1, members = 1) {
  const dir = mkdtempSync(join(tmpdir(), 'horae-eval-es-unit-')),
    store = openStore(dir),
    artifacts = new ArtifactStore(dir);
  opened.push({ dir, store });
  const policies = new HarnessPolicyAuthority(store, artifacts),
    evaluation = new RuntimeEvaluationAuthority(store, artifacts);
  const baseline = policies.publish(BASELINE_POLICY).hash,
    candidate = policies.publish({
      ...BASELINE_POLICY,
      name: 'v3 fixture',
      scheduler: 'CONDITIONAL',
    }).hash;
  const object = artifacts.put(canonicalJson({ value: 42 })).hash,
    grader = artifacts.put(canonicalJson({ kind: 'EXACT_JSON' })).hash;
  const cases: EvaluationPack['cases'] = [];
  for (const mode of ['SINGLE', 'ULTRA'] as const)
    for (const split of ['DEVELOPMENT', 'CONFIRMATION'] as const)
      for (let g = 0; g < (split === 'DEVELOPMENT' ? 1 : groups); g++)
        for (let m = 0; m < (split === 'DEVELOPMENT' ? 1 : members); m++)
          cases.push({
            id: `${mode}-${split}-${g}-${m}`,
            family: 'same-capability',
            independentGroupId: `${split}-${g}`,
            split,
            architecture: mode,
            promptHash: object,
            expectedHash: object,
            initialStateHash: object,
            graderSpecHash: grader,
            critical: true,
          });
  const pack: EvaluationPack = {
    version: 3,
    id: 'v3',
    purpose: 'MECHANISM',
    grader: 'CANONICAL_JSON_EXACT_V1',
    resourcesHash: object,
    cases,
    limits: { calls: 6, elapsedMs: 10000 },
    confirmationDesign: {
      phase: 'CONFIRMATION',
      primaryMetric: 'ACTUAL_DELIVERY_PASS_RATE',
      population: 'Controlled mechanism fixtures',
      independentUnit: 'original source',
      repetitions,
      minimumImprovement: 0,
      method: 'PAIRED_INDEPENDENT_GROUP_HOEFFDING_95_V3',
      buildHash: evaluationBuild(artifacts),
      requiredChecks: ['unit'],
      expectedDefaultsByArchitecture: { SINGLE: baseline, ULTRA: baseline },
    },
  };
  const packHash = evaluation.pack(pack),
    protocolHash = artifacts.put(
      canonicalJson({ kind: 'protocol-regression', exitCode: 0, checks: ['unit'] }),
    ).hash;
  evaluation.start({
    id: 'unit',
    packHash,
    baselineHash: baseline,
    candidateHashes: [candidate],
    protocolHash,
    maxCalls: 100000,
    deadline: Date.now() + 60000,
  });
  // Statistics-only fixtures: never represent these fabricated observations as real model runs.
  const observe = (split: string, pass: (mode: string, policy: string) => boolean) => {
    for (const slot of evaluation
      .slots('unit')
      .filter((s) => cases.find((c) => c.id === s.caseId)!.split === split)) {
      const c = cases.find((c) => c.id === slot.caseId)!;
      store.putRecord('evaluation-attempt', 'unit:' + slot.id, {
        experimentId: 'unit',
        attemptId: slot.id,
        slotId: slot.id,
        caseId: slot.caseId,
        policyHash: slot.policyHash,
        status: pass(c.architecture, slot.policyHash) ? 'PASS' : 'FAIL',
        receiptHash: object,
        outputHash: object,
        cost: {
          modelCalls: 1,
          verificationCalls: 0,
          elapsedMs: 1,
          repeatedWork: 0,
          costMicroUsd: 0,
        },
      });
      store.putRecord('evaluation-slot', slot.id, { ...slot, state: 'TERMINAL' });
    }
  };
  return {
    dir,
    store,
    artifacts,
    policies,
    evaluation,
    baseline,
    candidate,
    pack,
    packHash,
    protocolHash,
    object,
    observe,
  };
}
describe('v3 confirmation and budget invariants', () => {
  it('counts independent sources, not identical repetitions or capability labels', () => {
    const e = setup(1, 5, 12);
    e.observe('DEVELOPMENT', () => true);
    e.evaluation.select('unit', e.candidate);
    e.observe('CONFIRMATION', (_mode, p) => p === e.candidate);
    const report = e.evaluation.finish('unit').report;
    expect(report.familyCount).toBe(1);
    expect(report.lower95).toBeLessThan(0);
    expect(report.coverage).toMatchObject({ planned: 240, passed: 120, pending: 0 });
    expect(report.reasonCodes).toContain('PROTOCOL_FAILED');
    expect(report.reasonCodes).toContain('QUALITY_GAIN_UNCONFIRMED');
    expect(report.eligibleForDefault).toBe(false);
    expect(() =>
      e.evaluation.pack({
        ...e.pack,
        cases: e.pack.cases.map((c) => ({ ...c, independentGroupId: 'leaked-source' })),
      }),
    ).toThrow();
  });
  it('explains an ULTRA regression even when SINGLE improves', () => {
    const e = setup(16);
    e.observe('DEVELOPMENT', () => true);
    e.evaluation.select('unit', e.candidate);
    e.observe('CONFIRMATION', (mode, p) =>
      mode === 'SINGLE' ? p === e.candidate : p === e.baseline,
    );
    const report = e.evaluation.finish('unit').report;
    expect(report.byArchitecture!.find((a) => a.architecture === 'SINGLE')!.eligible).toBe(true);
    expect(report.byArchitecture!.find((a) => a.architecture === 'ULTRA')!.eligible).toBe(false);
    expect(report.reasonCodes).toContain('CRITICAL_REGRESSION');
    expect(report.reasonCodes).toContain('ARCHITECTURE_GAIN_UNCONFIRMED');
  });
  it('retains preparation failures and unresolved slots in the planned denominator', () => {
    const e = setup(1);
    e.observe('DEVELOPMENT', () => true);
    e.evaluation.select('unit', e.candidate);
    const slots = e.evaluation
      .slots('unit')
      .filter((s) => e.pack.cases.find((c) => c.id === s.caseId)!.split === 'CONFIRMATION');
    e.evaluation.failSlot('unit', slots[0]!.id, 'WORKSPACE_PREPARATION_FAILED');
    const report = e.evaluation.finish('unit').report;
    expect(report.coverage).toMatchObject({
      planned: 4,
      started: 0,
      terminal: 1,
      infrastructureFailed: 1,
      pending: 3,
      successLower: 0,
      successUpper: 0.75,
    });
    expect(e.store.getRecord<any>('runtime-experiment', 'unit').phase).toBe('CONFIRMATION');
    expect(e.store.getRecord('evaluation-result', 'unit')).toBeUndefined();
  });
  it('serializes isolated allocations and refuses to allocate a settled global budget twice', () => {
    const e = setup();
    const exp = e.store.getRecord<any>('runtime-experiment', 'unit');
    e.store.putRecord('runtime-experiment', 'unit', { ...exp, maxCalls: 6 });
    const slots = e.evaluation
      .slots('unit')
      .filter((s) => e.pack.cases.find((c) => c.id === s.caseId)!.split === 'DEVELOPMENT');
    const a = e.evaluation.reserveTrial('unit', slots[0]!.id);
    expect(a.allocation.calls).toBe(6);
    expect(e.evaluation.reserveTrial('unit', slots[0]!.id)).toEqual(a);
    expect(() => e.evaluation.reserveTrial('unit', slots[1]!.id)).toThrow('Collect');
    e.evaluation.failSlot('unit', slots[0]!.id, 'PREPARATION_FAILED');
    expect(e.evaluation.reserveTrial('unit', slots[1]!.id).allocation.calls).toBe(6);
    const slot = e.evaluation.slots('unit').find((s) => s.id === slots[1]!.id)!;
    e.store.putRecord('evaluation-slot', slot.id, { ...slot, state: 'TERMINAL' });
    e.store.putRecord('evaluation-attempt', 'spent', {
      experimentId: 'unit',
      attemptId: 'spent',
      slotId: slot.id,
      caseId: slot.caseId,
      policyHash: slot.policyHash,
      status: 'FAIL',
      cost: {
        modelCalls: 4,
        verificationCalls: 2,
        elapsedMs: 10,
        repeatedWork: 0,
        costMicroUsd: 0,
      },
    });
    expect(() => e.evaluation.reserveTrial('unit', slots[2]!.id)).toThrow('budget');
  });
  it('enforces the same admission budget for model and execution jobs; changed task budgets alter v3 identity', () => {
    const e = setup(),
      trials = new EvaluationTrialAuthority(e.store, e.artifacts);
    e.store.putRecord('task', 't', { id: 't', budgetUnit: 'modelCalls', budgetLimit: 6 });
    e.store.putRecord('task-resources', 't', { pools: {}, preferences: {} });
    const frozen = trials.resourceIdentity('t', 3),
      legacy = trials.resourceIdentity('t');
    e.store.putRecord('task', 't', { id: 't', budgetUnit: 'modelCalls', budgetLimit: 7 });
    expect(trials.resourceIdentity('t', 3)).not.toBe(frozen);
    expect(trials.resourceIdentity('t')).toBe(legacy);
    e.store.putRecord('evaluation-trial', 't', {
      id: 't',
      taskId: 't',
      experimentId: 'unit',
      startedAt: Date.now(),
      callLimit: 2,
    });
    e.store.putRecord('operation', 'm', {
      id: 'm',
      taskId: 't',
      capability: 'model.generate',
      status: 'FAILED',
      actualCost: 1,
    });
    trials.assertCanIssue('t');
    e.store.putRecord('execution-job', 'j', { id: 'j', taskId: 't', state: 'CLEANED' });
    expect(() => trials.assertCanIssue('t')).toThrow('budget');
    const authority = new ExecutionAuthority(e.store, e.artifacts),
      task = e.store.getRecord<Task>('task', 't')!;
    expect(() => authority.create(task, { id: 'next' } as any)).toThrow('budget');
    const key =
      'exec-' +
      createHash('sha256')
        .update(canonicalJson({ taskId: 't', requestId: 'retry' }))
        .digest('hex');
    e.store.putRecord('execution-job', key, { id: key, taskId: 't', state: 'CLEANED' });
    expect(authority.create(task, { id: 'retry' } as any).id).toBe(key);
  });
  it('requires actual successful protocol processes and freezes the executed build', async () => {
    const e = setup();
    expect(
      protocolVerified(e.store, e.artifacts, e.protocolHash, e.pack.confirmationDesign!.buildHash, [
        'unit',
      ]),
    ).toBe(false);
    const good = await runEvaluationProtocol(e.dir, {
      cwd: resolve('.'),
      checks: [
        {
          name: 'unit',
          command: process.execPath,
          args: ['-e', 'console.log("verified fixture")'],
        },
      ],
    });
    expect(
      protocolVerified(e.store, e.artifacts, good.hash, e.pack.confirmationDesign!.buildHash, [
        'unit',
      ]),
    ).toBe(true);
    expect(
      protocolVerified(e.store, e.artifacts, good.hash, e.pack.confirmationDesign!.buildHash, [
        'missing',
      ]),
    ).toBe(false);
    const bad = await runEvaluationProtocol(e.dir, {
      cwd: resolve('.'),
      checks: [{ name: 'unit', command: process.execPath, args: ['-e', 'process.exit(3)'] }],
    });
    expect(
      protocolVerified(e.store, e.artifacts, bad.hash, e.pack.confirmationDesign!.buildHash, [
        'unit',
      ]),
    ).toBe(false);
    const buildRoot = join(e.dir, 'build');
    mkdirSync(join(buildRoot, 'dist', 'packages'), { recursive: true });
    writeFileSync(join(buildRoot, 'dist', 'packages', 'a.js'), 'old');
    await expect(
      runEvaluationProtocol(e.dir, {
        cwd: buildRoot,
        checks: [
          {
            name: 'mutation',
            command: process.execPath,
            args: ['-e', "require('fs').writeFileSync('dist/packages/a.js','changed')"],
          },
        ],
      }),
    ).rejects.toThrow('build changed');
  });
  it('checks all target defaults before an atomic dual-mode switch, and activation is idempotent', () => {
    const e = setup(16);
    e.observe('DEVELOPMENT', () => true);
    e.evaluation.select('unit', e.candidate);
    e.observe('CONFIRMATION', (_mode, p) => p === e.candidate);
    const measured = e.evaluation.finish('unit').report;
    // Unit fixture for the report consumer, not a claim of real model improvement.
    const report = {
      ...measured,
      purpose: 'MODEL_QUALITY',
      runBound: true,
      protocolPassed: true,
      protocolVerified: true,
      eligibleForDefault: true,
      reasonCodes: [],
      reason: 'CONFIRMED_QUALITY_GAIN',
    };
    const hash = e.artifacts.put(canonicalJson(report)).hash;
    e.store.putRecord('evaluation-report', hash, report);
    const changed = e.policies.publish({ ...BASELINE_POLICY, name: 'Another prior default' }).hash;
    e.store.putRecord('harness-policy-default', 'ULTRA', { hash: changed, reportHash: e.object });
    expect(() => e.policies.validateDefault(hash)).toThrow('ULTRA default changed');
    expect(e.policies.baseline('SINGLE').hash).toBe(e.baseline);
    expect(e.policies.get(e.candidate).state).toBe('EXPERIMENTAL');
    e.store.putRecord('harness-policy-default', 'ULTRA', {
      hash: e.baseline,
      reportHash: e.object,
    });
    e.policies.validateDefault(hash);
    e.policies.validateDefault(hash);
    expect(e.policies.baseline('SINGLE').hash).toBe(e.candidate);
    expect(e.policies.baseline('ULTRA').hash).toBe(e.candidate);
    expect(
      e.store.db
        .prepare('SELECT COUNT(*) AS n FROM events WHERE type=?')
        .get('DefaultPolicyValidated'),
    ).toEqual({ n: 1 });
  });
});
describe('semantic grading and late accounting', () => {
  it('reconstructs policy generation costs from portable evidence and rejects missing originals before publication', () => {
    const e = setup(),
      target = setup();
    const provenance = {
      baseHash: e.baseline,
      provenance: { taskId: 'search', requestId: 'request' },
    };
    e.store.putRecord('memory-policy-candidate', e.candidate, provenance);
    e.store.putRecord('task', 'search', { id: 'search', budgetUnit: 'microUSD' });
    e.store.putRecord('operation', 'search-op', {
      id: 'search-op',
      taskId: 'search',
      capability: 'model.generate',
      status: 'FAILED',
      actualCost: 125,
    });
    e.store.appendEvent({ taskId: 'search', type: 'started', payload: {} });
    e.store.appendEvent({ taskId: 'search', type: 'finished', payload: {} });
    const snapshot = captureEvaluationEvidence(
      e.store,
      e.artifacts,
      ['search'],
      [{ kind: 'memory-policy-candidate', id: e.candidate }],
    );
    copyEvidence(e.artifacts, target.artifacts, [snapshot.hash]);
    target.store.putRecord('memory-policy-candidate', e.candidate, provenance);
    target.store.putRecord('evaluation-trial-evidence', 'portable', { hash: snapshot.hash });
    const cost = new MemoryPolicyEvolutionAuthority(e.store, e.artifacts).searchCost(
      [e.candidate],
      [],
      true,
    );
    expect(
      new MemoryPolicyEvolutionAuthority(target.store, target.artifacts).searchCost(
        [e.candidate],
        [],
        true,
      ),
    ).toEqual(cost);
    expect(cost).toMatchObject({ modelCalls: 1, costMicroUsd: 125 });
    const broken = e.artifacts.put(canonicalJson({ graderSpecHash: 'f'.repeat(64) })).hash;
    expect(() => copyEvidence(e.artifacts, target.artifacts, [broken])).toThrow('missing');
    expect(() => target.artifacts.read(broken)).toThrow();
  });
  it('accepts equivalent structured answers, requires frozen code assertions and preserves checker failures', () => {
    const e = setup(),
      c = e.pack.cases[0]!,
      outputHash = e.artifacts.put(
        canonicalJson({ value: 42.001, explanation: 'Equivalent answer' }),
      ).hash;
    const receipt = {
      outputHash,
      trial: { taskId: 'none' },
      executionJobs: [],
    } as unknown as EvaluationTrialReceipt;
    const graded = evaluateTrial(e.store, e.artifacts, e.object, receipt, {
      ...c,
      graderSpecHash: e.artifacts.put(
        canonicalJson({ kind: 'STRUCTURED_VALUES', paths: [['value']], tolerance: 0.01 }),
      ).hash,
    });
    expect(graded.status).toBe('PASS');
    expect(
      semanticGrader({ kind: 'CODE_BEHAVIOR', argv: ['python', 'check.py'], expectedExitCode: 0 }),
    ).toBe(false);
    const missing = evaluateTrial(
      e.store,
      e.artifacts,
      e.object,
      { ...receipt, outputHash: 'f'.repeat(64) },
      c,
    );
    expect(missing.status).toBe('HARNESS_ERROR');
    expect(missing.dimensions[0]!.reason).not.toBe('');
  });
  it('keeps UNKNOWN accounting pending and later settles without changing the delivery or elapsed time', async () => {
    const e = await evaluationFixture();
    try {
      const controller = new AbortController();
      controller.abort();
      const done = await e.run(e.tasks[0]!, { signal: controller.signal });
      await e.client.close();
      const store = openStore(e.dir),
        trials = new EvaluationTrialAuthority(store, e.artifacts);
      try {
        const original = trials.receipt(done.outcome.receiptHash),
          id = original.trial.id;
        // Simulate a provider's late reconciliation after host stop, at the existing ledger boundary.
        store.db
          .prepare('DELETE FROM records WHERE kind=? AND id=?')
          .run('evaluation-trial-settled', id);
        store.putRecord('operation', 'unknown', {
          id: 'unknown',
          taskId: original.trial.taskId,
          capability: 'model.generate',
          status: 'UNKNOWN',
          actualCost: null,
        });
        const pending = trials.settle(id);
        expect(pending.accountingStatus).toBe('PENDING');
        expect(pending.money!.amountMicroUsd).toBeNull();
        expect(pending.cost.modelCalls).toBe(1);
        store.putRecord('operation', 'unknown', {
          id: 'unknown',
          taskId: original.trial.taskId,
          capability: 'model.generate',
          status: 'FAILED',
          actualCost: 1,
        });
        const settled = trials.settle(id);
        expect(settled.accountingStatus).toBe('COMPLETE');
        expect(settled.outputHash).toBe(original.outputHash);
        expect(settled.cost.elapsedMs).toBe(original.cost.elapsedMs);
        expect(settled.terminalAt).toBe(original.terminalAt);
        expect(trials.settle(id).receiptHash).toBe(settled.receiptHash);
      } finally {
        store.close();
      }
    } finally {
      await e.client.close();
      removeFixture(e.dir);
    }
  });
  it('waits for calibrated independent review and then resolves the same immutable trial', async () => {
    const rubric = { question: 'Does the selected delivery satisfy the frozen task?' },
      hash = (v: unknown) => createHash('sha256').update(canonicalJson(v)).digest('hex'),
      rubricHash = hash(rubric);
    const calibration = {
      kind: 'grader-calibration-v1',
      rubricHash,
      cases: [
        { kind: 'FALSE_ACCEPT', expected: 'FAIL', observed: 'FAIL' },
        { kind: 'FALSE_REJECT', expected: 'PASS', observed: 'PASS' },
        { kind: 'MISSING_EVIDENCE', expected: 'INCONCLUSIVE', observed: 'INCONCLUSIVE' },
      ],
    };
    const calibrationHash = hash(calibration),
      e = await evaluationFixture({
        grader: { kind: 'RUBRIC_REVIEW', rubricHash, calibrationHash },
        extraArtifacts: [rubric, calibration],
      });
    try {
      const result = await e.run(e.tasks[0]!);
      expect(result.outcome.status).toBe('PENDING');
      expect(result.outcome.gradingStatus).toBe('INCONCLUSIVE');
      const receiptHash = result.outcome.receiptHash;
      const review = {
        receiptHash,
        rubricHash,
        calibrationHash,
        reviewer: 'Independent fixture assessor',
        blind: true,
        status: 'PASS',
        evidenceHashes: [result.outcome.outputHash],
        reason: 'Checked the exact selected delivery against the frozen rubric',
      };
      await e.client.request('evaluation.registerBlindReview', review);
      const final = await e.client.request<any>('evaluation.settleTrial', {
        experimentId: 'campaign',
        trialId: result.outcome.trialId,
      });
      expect(final.status).toBe('PASS');
      expect(final.receiptHash).toBe(receiptHash);
      await expect(
        e.client.request('evaluation.registerBlindReview', { ...review, status: 'FAIL' }),
      ).rejects.toThrow('frozen review');
    } finally {
      await e.client.close();
      removeFixture(e.dir);
    }
  });
});
