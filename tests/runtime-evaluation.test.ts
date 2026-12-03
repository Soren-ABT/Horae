import { describe, expect, it, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname, basename } from 'node:path';
import { ArtifactStore, openStore, type Store } from '../packages/storage/src/index.js';
import { canonicalJson } from '../packages/contracts/src/index.js';
import { BASELINE_POLICY } from '../packages/contracts/src/runtime-learning.js';
import { HarnessPolicyAuthority } from '../packages/kernel/src/harness-policy.js';
import { RuntimeEvaluationAuthority } from '../packages/kernel/src/runtime-evaluation.js';
const dirs: Array<{ dir: string; store: Store }> = [];
afterEach(() => {
  for (const e of dirs.splice(0)) {
    e.store.close();
    if (
      dirname(resolve(e.dir)) !== resolve(tmpdir()) ||
      !basename(e.dir).startsWith('horae-evaluation-')
    )
      throw new Error('CLEANUP_PATH');
    rmSync(e.dir, { recursive: true, force: true });
  }
});
function setup(families = 4) {
  const dir = mkdtempSync(join(tmpdir(), 'horae-evaluation-')),
    store = openStore(dir),
    artifacts = new ArtifactStore(dir);
  dirs.push({ dir, store });
  const policies = new HarnessPolicyAuthority(store, artifacts),
    evaluation = new RuntimeEvaluationAuthority(store, artifacts);
  const baseline = policies.publish(BASELINE_POLICY).hash,
    candidate = policies.publish({
      ...BASELINE_POLICY,
      name: 'candidate',
      architectures: ['SINGLE'],
      scheduler: 'CONDITIONAL',
    }).hash;
  const expected = artifacts.put(canonicalJson({ value: 42 })).hash,
    bad = artifacts.put(canonicalJson({ value: 43 })).hash;
  const resourcesHash = artifacts.put(canonicalJson({ provider: 'synthetic', budget: 5 })).hash;
  const cases = [
    {
      id: 'dev',
      family: 'dev-only',
      split: 'DEVELOPMENT' as const,
      architecture: 'SINGLE' as const,
      promptHash: resourcesHash,
      expectedHash: expected,
      critical: true,
    },
    ...Array.from({ length: families }, (_, n) => ({
      id: `confirm-${n}`,
      family: `family-${n}`,
      split: 'CONFIRMATION' as const,
      architecture: 'SINGLE' as const,
      promptHash: resourcesHash,
      expectedHash: expected,
      critical: true,
    })),
  ];
  const pack = {
    version: 1 as const,
    id: 'pack',
    purpose: 'MECHANISM' as const,
    grader: 'CANONICAL_JSON_EXACT_V1' as const,
    resourcesHash,
    cases,
    limits: { calls: 5, elapsedMs: 1000 },
  };
  const packHash = evaluation.pack(pack),
    protocolHash = artifacts.put(
      canonicalJson({ kind: 'protocol-regression', exitCode: 0, checks: ['contracts'] }),
    ).hash;
  evaluation.start({
    id: 'experiment',
    packHash,
    baselineHash: baseline,
    candidateHashes: [candidate],
    protocolHash,
    maxCalls: 10000,
    deadline: Date.now() + 60000,
  });
  const record = (
    caseId: string,
    policyHash: string,
    good = true,
    attemptId = caseId + policyHash,
  ) =>
    evaluation.record('experiment', {
      attemptId,
      caseId,
      policyHash,
      outcome: 'COMPLETED',
      outputHash: good ? expected : bad,
      receiptHash: protocolHash,
      cost: {
        modelCalls: 1,
        verificationCalls: 1,
        costMicroUsd: 10,
        elapsedMs: 20,
        repeatedWork: 0,
      },
    });
  const dev = () => {
    record('dev', baseline);
    record('dev', candidate);
    evaluation.select('experiment', candidate);
  };
  return {
    store,
    artifacts,
    policies,
    evaluation,
    baseline,
    candidate,
    record,
    dev,
    pack,
    protocolHash,
  };
}
describe('offline independent confirmation', () => {
  it.each([
    'TOOL_SURFACE',
    'CONTEXT_SELECTION',
    'KNOWLEDGE_SHARING',
    'PROCEDURE_TRANSFER',
    'FILE_DEPENDENCIES',
    'HISTORY',
    'EFFORT',
  ] as const)(
    'freezes %s recipes, architecture, resources and pilot status before trial issuance',
    (axis) => {
      const e = setup();
      const comparison = {
        version: 1,
        phase: 'PILOT',
        axis,
        hypothesisHash: e.protocolHash,
        pilotReceiptHashes: [],
        armBindings: [
          {
            arm: 'current',
            policyHash: e.baseline,
            architecture: 'SINGLE',
            resourcesHash: e.pack.resourcesHash,
          },
          {
            arm: 'experimental',
            policyHash: e.candidate,
            architecture: 'SINGLE',
            resourcesHash: e.pack.resourcesHash,
          },
        ],
      };
      const cases = e.pack.cases.map((c) => ({ ...c, initialStateHash: e.protocolHash }));
      const packHash = e.evaluation.pack({
        ...e.pack,
        cases,
        version: 2,
        harnessComparison: comparison,
        statistics: {
          method: 'PAIRED_FAMILY_BOOTSTRAP_95_V2',
          seed: 13,
          samples: 2000,
          repetitions: 1,
        },
      });
      expect(() =>
        e.evaluation.start({
          id: axis,
          packHash,
          baselineHash: e.baseline,
          candidateHashes: [e.baseline],
          protocolHash: e.protocolHash,
          maxCalls: 100,
          deadline: Date.now() + 60000,
        }),
      ).toThrow('recipes');
      expect(() =>
        e.evaluation.pack({
          ...e.pack,
          cases,
          version: 2,
          harnessComparison: { ...comparison, phase: 'CONFIRMATION' },
          statistics: {
            method: 'PAIRED_FAMILY_BOOTSTRAP_95_V2',
            seed: 13,
            samples: 2000,
            repetitions: 1,
          },
        }),
      ).toThrow('pilot');
      expect(JSON.parse(e.artifacts.read(packHash).toString('utf8')).harnessComparison.axis).toBe(
        axis,
      );
    },
  );
  it('separates families, hides gold from execution prompts, and freezes selection before confirmation', () => {
    const e = setup();
    expect(() =>
      e.evaluation.pack({
        ...e.pack,
        cases: [e.pack.cases[0], { ...e.pack.cases[1], family: 'dev-only' }],
      }),
    ).toThrow('families');
    expect(e.evaluation.cases('experiment')).toHaveLength(1);
    expect(e.evaluation.cases('experiment')[0]).not.toHaveProperty('expectedHash');
    expect(() => e.record('confirm-0', e.candidate)).toThrow('phase');
    expect(() => e.evaluation.select('experiment', e.candidate)).toThrow('development');
    e.dev();
    expect(() => e.evaluation.select('experiment', e.candidate)).toThrow('frozen');
    expect(() => e.record('dev', e.candidate, true, 'late-dev')).toThrow('phase');
  });
  it('includes failed retries in quality and cost and refuses default switching for an uncertain pilot', () => {
    const e = setup();
    e.record('dev', e.candidate, false, 'failed-search');
    e.dev();
    for (let i = 0; i < 4; i++) {
      e.record(`confirm-${i}`, e.baseline);
      e.record(`confirm-${i}`, e.candidate);
    }
    e.record('confirm-0', e.candidate, false, 'failed-confirm');
    const result = e.evaluation.finish('experiment');
    expect(result.report.searchCost.modelCalls).toBe(3);
    expect(result.report.outcomes).toHaveLength(9);
    expect(result.report.criticalRegressions).toEqual(['confirm-0']);
    expect(result.report.lower95).toBeLessThan(0);
    expect(() => e.policies.validateDefault(result.hash)).toThrow('confirmation');
    expect(e.evaluation.finish('experiment').hash).toBe(result.hash);
  });
  it('uses fixed independent family bounds for a default gate; the grader is not a candidate parameter', () => {
    const e = setup(64);
    e.dev();
    for (let i = 0; i < 64; i++) {
      e.record(`confirm-${i}`, e.baseline, false);
      e.record(`confirm-${i}`, e.candidate);
    }
    const report = e.evaluation.finish('experiment');
    expect(report.report.lower95).toBeGreaterThan(0);
    expect(report.report.interval).toBe('PAIRED_FAMILY_HOEFFDING_95');
    expect(report.report.runBound).toBe(false);
    expect(() => e.policies.validateDefault(report.hash)).toThrow('confirmation');
    expect(e.policies.baseline('SINGLE').hash).toBe(e.baseline);
    expect(() => e.policies.publish({ ...BASELINE_POLICY, grader: 'ALWAYS_PASS' })).toThrow();
  });
  it('enforces immutable attempt identity and budgets without erasing already incurred costs', () => {
    const e = setup(),
      first = e.record('dev', e.baseline, true, 'fixed');
    expect(e.record('dev', e.baseline, true, 'fixed').status).toBe(first.status);
    expect(() => e.record('dev', e.baseline, false, 'fixed')).toThrow('replaced');
    expect(e.evaluation.canIssue('experiment', 10001)).toBe(false);
    expect(e.evaluation.canIssue('experiment', 1, Date.now() + 120000)).toBe(false);
  });
  it('counts every attempt against the same per-case limit', () => {
    const e = setup();
    e.dev();
    for (let i = 0; i < 4; i++) {
      e.record(`confirm-${i}`, e.baseline);
      e.record(`confirm-${i}`, e.candidate);
    }
    e.record('confirm-0', e.candidate, true, 'retry-1');
    e.record('confirm-0', e.candidate, true, 'retry-2');
    const result = e.evaluation.finish('experiment');
    expect(result.report.criticalRegressions).toContain('confirm-0');
    expect(
      result.report.outcomes.filter(
        (o) => o.caseId === 'confirm-0' && o.policyHash === e.candidate,
      ),
    ).toHaveLength(3);
  });
});
