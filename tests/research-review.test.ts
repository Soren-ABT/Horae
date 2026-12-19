import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  ClaimAssessment,
  RecomputedMetrics,
} from '../apps/desktop/src/renderer/research-comparison.js';
import {
  ResearchDraftSchema,
  ResearchRecomputationSchema,
  ResearchToolCallSchema,
  RESEARCH_UNKNOWN_COVERAGE,
  type ResearchDraft,
  type ResearchCheck,
  type ResearchAnalysis,
} from '../packages/contracts/src/research.js';
import { ResearchToolResultSchema } from '../packages/contracts/src/research-tool.js';
import { checkResearchMetrics } from '../packages/verification/src/research-data.js';
import { directionChecks, reviewClaims } from '../packages/kernel/src/research-review.js';

const rows = [
  { id: 'minus-2', n: 100, baselineCorrect: 60, candidateCorrect: 70 },
  { id: 'plus-6', n: 900, baselineCorrect: 846, candidateCorrect: 810 },
];
const dataset = (values: unknown[] = rows) =>
  JSON.stringify({ version: 1, kind: 'grouped-accuracy', rows: values });
const report: ResearchAnalysis = {
  kind: 'grouped-accuracy-v1',
  id: 'group',
  dataSourceId: 'data',
  protocol: { metric: 'EQUAL_GROUP_ACCURACY', missing: 'REJECT' },
  reported: { n: 2, baselineMean: 77, candidateMean: 80, meanDifference: 3 },
};
const hash = 'a'.repeat(64);
const claim = {
  id: 'winner',
  revision: 1,
  text: 'A is higher',
  scope: 'development only',
  type: 'DATA_OBSERVATION' as const,
  required: true,
  dependsOn: [],
  assumptions: [],
};
function draft(): ResearchDraft {
  return ResearchDraftSchema.parse({
    title: 'Counting fixture',
    claims: [claim],
    sources: [
      {
        id: 'data',
        kind: 'PROJECT',
        toolRequestId: 'r',
        toolReceiptArtifactHash: hash,
        toolResultArtifactHash: hash,
        artifactHash: hash,
        offsetBytes: 0,
        bytesLength: dataset().length,
        project: { snapshotId: 'split', manifestHash: hash, path: 'counts.json' },
      },
    ],
    analyses: [report],
    links: [
      {
        id: 'counted',
        claimId: claim.id,
        evidence: { kind: 'ANALYSIS', analysisId: report.id },
        relation: 'SUPPORTS',
        rationale: 'mean per bin',
      },
    ],
    unresolved: [],
  });
}
function receipt(draft: ResearchDraft): ResearchCheck {
  const result = checkResearchMetrics(dataset(), report);
  const base = { status: 'PASS' as const, reason: 'Fixture', scopeArtifactHashes: [hash] };
  const items: ResearchCheck['items'] = [
    {
      ...base,
      kind: 'SOURCE_INTEGRITY',
      coverage: 'SOURCE_BYTES_AND_REGISTRATION',
      targetKind: 'SOURCE',
      targetId: 'data',
    },
    {
      ...base,
      kind: 'NUMERIC_RECOMPUTATION',
      coverage: 'COMPUTATION_CONSISTENCY',
      targetKind: 'ANALYSIS',
      targetId: 'group',
      recomputed: ResearchRecomputationSchema.parse(
        'recomputed' in result ? result.recomputed : undefined,
      ),
    },
    ...draft.claims.map((c) => ({
      ...base,
      kind: 'SOURCE_INTEGRITY' as const,
      coverage: 'REQUIRED_EVIDENCE_PRESENT' as const,
      targetKind: 'CLAIM' as const,
      targetId: c.id,
    })),
  ];
  items.push(...directionChecks(draft, items));
  return {
    id: 'check',
    taskId: 'task',
    policyRevision: 1,
    inputVersion: 1,
    contractVersion: 1,
    authorizationVersion: 1,
    ownerEpoch: 1,
    artifactHash: hash,
    dossier: { id: 'sample', revision: 1, artifactHash: hash },
    createdAt: new Date().toISOString(),
    items,
    unknownCoverage: [...RESEARCH_UNKNOWN_COVERAGE],
    deliveryEligible: items.every((i) => i.status === 'PASS'),
    usage: { physicalReads: 1, scannedBytes: dataset().length },
  };
}

describe('Metis comparison evidence', () => {
  it('recomputes percent and point values under both aggregations, never chooses by the result', () => {
    const pooled = { ...report, protocol: { ...report.protocol, metric: 'POOLED_ACCURACY' } };
    expect(checkResearchMetrics(dataset(), pooled)).toMatchObject({
      status: 'FAIL',
      studyValidity: 'NOT_CHECKED',
    });
    expect(
      checkResearchMetrics(Buffer.from(dataset()), {
        ...pooled,
        reported: { n: 2, baselineMean: 90.6, candidateMean: 88, meanDifference: -2.6 },
      }),
    ).toMatchObject({
      status: 'PASS',
      recomputed: {
        n: 2,
        grouped: {
          metric: 'POOLED_ACCURACY',
          samples: 1000,
          directionChanges: true,
          equalGroup: { candidateMean: 80, baselineMean: 77, meanDifference: expect.closeTo(3) },
          pooled: {
            candidateMean: 88,
            baselineMean: expect.closeTo(90.6, 10),
            meanDifference: expect.closeTo(-2.6, 10),
          },
        },
      },
    });
  });
  it.each([
    dataset([]),
    dataset([rows[0], rows[0]]),
    dataset([{ ...rows[0], n: 0 }]),
    dataset([{ ...rows[0], n: 70.5 }]),
    dataset([{ ...rows[0], candidateCorrect: 101 }]),
    dataset([{ ...rows[0], baselineCorrect: -1 }]),
    dataset([{ ...rows[0], injected: true }]),
    dataset().replace('"n":100', '"n":50,"n":100'),
    dataset().replace('100', '1e20'),
    ' '.repeat(65537),
    new Uint8Array([0xff]),
  ])('rejects ambiguous, incomplete, unbounded, or invalid input', (bad) => {
    expect(checkResearchMetrics(bad, report).status).toBe('INCONCLUSIVE');
  });
  it('prohibits synthetic status and threshold overrides in drafts and metric requests', () => {
    const d = draft();
    expect(
      ResearchDraftSchema.safeParse({ ...d, claims: [{ ...claim, semanticEntailment: 'PASS' }] })
        .success,
    ).toBe(false);
    expect(
      ResearchDraftSchema.safeParse({
        ...d,
        claims: [{ ...claim, comparison: { baseline: {}, candidate: {}, supported: true } }],
      }).success,
    ).toBe(false);
    expect(checkResearchMetrics(dataset(), { ...report, tolerance: 999 }).status).toBe(
      'INCONCLUSIVE',
    );
    expect(
      ResearchToolCallSchema.parse({
        name: 'research.read',
        arguments: { section: 'assessments' },
      }),
    ).toMatchObject({ arguments: { section: 'assessments', offset: 0, limit: 8 } });
  });
  it('limits a correctly computed claim when direction reverses, and propagates uncertainty to derived claims', () => {
    const d = draft();
    d.claims[0]!.comparison = {
      baseline: { dataset: 'r1' },
      candidate: { dataset: 'r1' },
      direction: 'HIGHER',
    };
    d.claims.unshift({ ...claim, id: 'derived', type: 'DERIVATION', dependsOn: ['winner'] });
    const check = receipt(d);
    const result = reviewClaims(d, 'ROOT_MODEL', check);
    expect(result.claimReview).toMatchObject({ limited: 2, conflicts: 0 });
    expect(result.assessments[0]).toMatchObject({
      status: 'LIMITED',
      program: { dependencyLimited: true },
    });
    expect(result.assessments[1]).toMatchObject({
      status: 'LIMITED',
      semanticEntailment: 'NOT_CHECKED',
      program: {
        direction: 'MATCH',
        aggregationReversal: true,
        comparability: 'UNKNOWN',
        missing: expect.arrayContaining(['split', 'unit']),
      },
    });
    const parsed = ResearchToolResultSchema.parse({
      taskId: 'task',
      research: { policyRevision: 1, policyArtifactHash: hash },
      status: 'OK',
      ...check.usage,
      payload: {
        kind: 'check',
        checkId: check.id,
        checkArtifactHash: hash,
        dossier: check.dossier,
        deliveryEligible: check.deliveryEligible,
        unknownCoverage: check.unknownCoverage,
        claimReview: result.claimReview,
      },
    });
    expect(parsed.payload).toMatchObject({ claimReview: { limited: 2 } });
  });
  it('reports mismatches and unknown conditions separately with bounded priority IDs', () => {
    const d = draft();
    d.claims[0]!.comparison = {
      baseline: { split: 'dev', dataset: 'unknown' },
      candidate: { split: 'test', dataset: 'unknown' },
    };
    for (let i = 0; i < 10; i++) d.claims.unshift({ ...claim, id: 'unaudited-' + i });
    const check = receipt(d);
    const result = reviewClaims(d, 'USER', check);
    expect(result.assessments.at(-1)).toMatchObject({
      status: 'LIMITED',
      program: {
        comparability: 'DIFFERENT',
        differences: ['split'],
        missing: expect.arrayContaining(['dataset']),
      },
    });
    expect(result.claimReview.unassessed).toBe(10);
    expect(result.claimReview.pendingIds).toHaveLength(8);
    expect(result.claimReview.pendingIds[0]).toBe('winner');
  });
  it('shows provenance, limits and both aggregation results in the desktop review', () => {
    const d = draft();
    const c = d.claims[0]!;
    c.comparison = { baseline: { split: 'dev' }, candidate: { split: 'test' }, direction: 'LOWER' };
    c.qualifiedConclusion = '仅比较开发样本';
    const check = receipt(d);
    expect(check.items.find((i) => i.coverage === 'DECLARED_DIRECTION')).toMatchObject({
      status: 'FAIL',
      scopeArtifactHashes: [hash],
    });
    const assessment = reviewClaims(d, 'ROOT_MODEL', check).assessments[0]!;
    const html = renderToStaticMarkup(
      createElement(ClaimAssessment, { assessment, claim: c, draft: d }),
    );
    expect(html).toContain('主模型');
    expect(html).toContain('原文能否推出主张仍需判断');
    expect(html).toContain('与重算方向冲突');
    expect(html).toContain('样本划分不同');
    expect(html).toContain(c.qualifiedConclusion);
    const numbers = renderToStaticMarkup(
      createElement(RecomputedMetrics, { value: check.items[1]!.recomputed! }),
    );
    expect(numbers).toContain('分组等权 · 基线 77%，候选 80%');
    expect(numbers).toContain('合并样本 · 基线 90.6%，候选 88%');
    expect(numbers).toContain('两种汇总方式的比较方向不同');
  });
  it('never promotes a hypothesis or a failed source to a supported result', () => {
    const d = draft();
    d.claims.push({ ...claim, id: 'h', type: 'HYPOTHESIS' });
    const check = receipt(d);
    check.items[0]!.status = 'HARNESS_ERROR';
    const result = reviewClaims(d, 'USER', check);
    expect(result.assessments[0]).toMatchObject({
      status: 'UNASSESSED',
      program: { evidence: 'INCOMPLETE' },
    });
    expect(result.assessments[1]).toMatchObject({
      status: 'HYPOTHESIS',
      program: { evidence: 'NOT_CHECKED' },
    });
  });
});
