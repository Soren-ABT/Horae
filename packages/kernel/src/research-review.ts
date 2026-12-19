import {
  ResearchConditionsSchema,
  type ResearchCheck,
  type ResearchCheckItem,
  type ResearchClaimAssessment,
  type ResearchDraft,
  type ResearchProvenance,
  type UserResearchReadPage,
  type UserResearchView,
} from '../../contracts/src/research.js';

type Claim = ResearchDraft['claims'][number];
type Program = ResearchClaimAssessment['program'];
const fields = ResearchConditionsSchema.keyof().options;

/** Compare declared labels only. Absence on both sides is still an unknown. */
function compareLabels(comparison: Claim['comparison']) {
  const differences: Program['differences'] = [],
    missing: Program['missing'] = [];
  if (comparison) {
    for (const field of fields) {
      const left = comparison.baseline[field],
        right = comparison.candidate[field];
      const absent = (value?: string) =>
        !value || /^(unknown|unspecified|n\/a|\?|未说明|未知|不详)$/i.test(value);
      if (absent(left) || absent(right)) missing.push(field);
      else if (left !== right) differences.push(field);
    }
  }
  const comparability: Program['comparability'] = !comparison
    ? 'NOT_SUPPLIED'
    : differences.length
      ? 'DIFFERENT'
      : missing.length
        ? 'UNKNOWN'
        : 'LABELS_MATCH';
  return { comparability, differences, missing };
}

/** A direction check applies only to a declared numeric predicate with a supporting
 * analysis. A contrary reference may be intentional and must remain readable. */
export function directionChecks(
  draft: ResearchDraft,
  receipts: ResearchCheckItem[],
): ResearchCheckItem[] {
  const results: ResearchCheckItem[] = [];
  const byId = new Map(
    receipts.filter((i) => i.targetKind === 'ANALYSIS').map((i) => [i.targetId, i]),
  );
  const sources = new Map(draft.sources.map((source) => [source.id, source.artifactHash]));
  const inputs = new Map(draft.analyses.map((a) => [a.id, sources.get(a.dataSourceId)!]));
  for (const claim of draft.claims) {
    const direction = claim.comparison?.direction;
    if (!direction || claim.type === 'HYPOTHESIS') continue;
    const numeric = draft.links.flatMap((link) =>
      link.claimId === claim.id && link.relation === 'SUPPORTS' && link.evidence.kind === 'ANALYSIS'
        ? [byId.get(link.evidence.analysisId)]
        : [],
    );
    if (!numeric.length || numeric.some((item) => item?.status !== 'PASS' || !item.recomputed))
      continue;
    const mismatch = numeric.find((item) => {
      const delta = item!.recomputed!.meanDifference;
      const tolerance = item!.tolerance;
      const tie = tolerance
        ? tolerance.absolute + tolerance.relative * Math.max(1, Math.abs(delta))
        : 0;
      return (Math.abs(delta) <= tie ? 'TIED' : delta > 0 ? 'HIGHER' : 'LOWER') !== direction;
    });
    results.push({
      kind: 'NUMERIC_RECOMPUTATION',
      targetKind: 'CLAIM',
      targetId: claim.id,
      coverage: 'DECLARED_DIRECTION',
      checkerVersion: 'declared-direction-v1',
      scopeArtifactHashes: [...new Set(numeric.map((item) => inputs.get(item!.targetId)!))].sort(),
      status: mismatch ? 'FAIL' : 'PASS',
      reason: mismatch
        ? 'Declared candidate direction disagrees with supporting analysis ' +
          mismatch.targetId +
          '. Check its metric and evidence relation.'
        : 'Only the declared numerical direction matches the recomputed supporting analyses. Meaning and study validity are not checked.',
    });
  }
  return results;
}

/** Project a current immutable dossier and its exact matching check. No input from
 * this projection is ever accepted as a proof or as permission to deliver. */
export function reviewClaims(
  draft: ResearchDraft,
  submittedBy: ResearchProvenance['kind'],
  check: ResearchCheck | null,
) {
  const claims = new Map(draft.claims.map((c) => [c.id, c]));
  const sources = new Map(draft.analyses.map((a) => [a.id, a.dataSourceId]));
  const items = check?.items ?? [];
  const passed = (kind: ResearchCheckItem['targetKind'], id: string) =>
    items.some(
      (i) =>
        i.targetKind === kind &&
        i.targetId === id &&
        i.status === 'PASS' &&
        i.coverage !== 'DECLARED_DIRECTION',
    );
  const byId = new Map<string, ResearchClaimAssessment>();
  function assess(claim: Claim): ResearchClaimAssessment {
    const known = byId.get(claim.id);
    if (known) return known;
    const links = draft.links.filter((link) => link.claimId === claim.id);
    const declared = {
      supports: links.filter((link) => link.relation === 'SUPPORTS').length,
      contradicts: links.filter((link) => link.relation === 'CONTRADICTS').length,
      limits: links.filter((link) => link.relation === 'LIMITS').length,
    };
    const valid = links.every(({ evidence }) =>
      evidence.kind === 'SOURCE'
        ? passed('SOURCE', evidence.sourceId)
        : passed('ANALYSIS', evidence.analysisId) &&
          passed('SOURCE', sources.get(evidence.analysisId)!),
    );
    const direction = items.find(
      (i) => i.coverage === 'DECLARED_DIRECTION' && i.targetId === claim.id,
    );
    const numeric = links.flatMap(({ evidence }) =>
      evidence.kind === 'ANALYSIS'
        ? items.filter(
            (i) =>
              i.targetKind === 'ANALYSIS' &&
              i.targetId === evidence.analysisId &&
              i.status === 'PASS',
          )
        : [],
    );
    const dependencyLimited = claim.dependsOn.some(
      (id) => assess(claims.get(id)!).status !== 'DECLARED_SUPPORT',
    );
    const program: Program = {
      ...compareLabels(claim.comparison),
      evidence:
        !check || claim.type === 'HYPOTHESIS'
          ? 'NOT_CHECKED'
          : valid && passed('CLAIM', claim.id)
            ? 'PASSED_SCOPE'
            : 'INCOMPLETE',
      direction:
        direction?.status === 'FAIL'
          ? 'MISMATCH'
          : direction?.status === 'PASS'
            ? 'MATCH'
            : 'NOT_CHECKED',
      aggregationReversal: numeric.some((i) => i.recomputed?.grouped?.directionChanges),
      dependencyLimited,
    };
    const typedSupport = links.some(
      (link) =>
        link.relation === 'SUPPORTS' &&
        (claim.type === 'LITERATURE'
          ? link.evidence.kind === 'SOURCE'
          : claim.type === 'DATA_OBSERVATION'
            ? link.evidence.kind === 'ANALYSIS'
            : true),
    );
    let status: ResearchClaimAssessment['status'];
    if (claim.type === 'HYPOTHESIS') status = 'HYPOTHESIS';
    else if (declared.contradicts || program.direction === 'MISMATCH') status = 'CONFLICT';
    else if (program.evidence !== 'PASSED_SCOPE') status = 'UNASSESSED';
    else if (
      declared.limits ||
      dependencyLimited ||
      program.aggregationReversal ||
      program.comparability === 'DIFFERENT' ||
      program.comparability === 'UNKNOWN'
    )
      status = 'LIMITED';
    else status = typedSupport ? 'DECLARED_SUPPORT' : 'UNASSESSED';
    const assessment: ResearchClaimAssessment = {
      claimId: claim.id,
      revision: claim.revision,
      dossierSubmittedBy: submittedBy,
      status,
      declared,
      program,
      semanticEntailment: 'NOT_CHECKED',
      ...(claim.qualifiedConclusion ? { qualifiedConclusion: claim.qualifiedConclusion } : {}),
    };
    byId.set(claim.id, assessment);
    return assessment;
  }
  const assessments = draft.claims.map(assess);
  const withStatus = (status: ResearchClaimAssessment['status']) =>
    assessments.filter((a) => a.status === status);
  const conflicts = withStatus('CONFLICT'),
    limited = withStatus('LIMITED'),
    unassessed = withStatus('UNASSESSED');
  return {
    assessments,
    claimReview: {
      total: assessments.length,
      checked: !!check,
      conflicts: conflicts.length,
      limited: limited.length,
      unassessed: unassessed.length,
      pendingIds: [...conflicts, ...limited, ...unassessed].slice(0, 8).map((a) => a.claimId),
    },
  };
}

export function researchRows(
  view: UserResearchView,
  section: UserResearchReadPage['section'],
): unknown[] {
  if (section === 'assessments') return view.assessments ?? [];
  if (section === 'checks') return view.check?.items ?? [];
  if (section !== 'summary') return view.draft?.[section] ?? [];
  return [
    {
      policy: view.policy
        ? {
            taskId: view.policy.taskId,
            revision: view.policy.revision,
            kind: view.policy.kind,
            artifactHash: view.policy.artifactHash,
          }
        : null,
      dossier: view.dossier,
      check: view.check
        ? {
            id: view.check.id,
            artifactHash: view.check.artifactHash,
            deliveryEligible: view.check.deliveryEligible,
          }
        : null,
      unknownCoverage: view.unknownCoverage,
      ...(view.claimReview ? { claimReview: view.claimReview } : {}),
      totalCounts: {
        claims: view.draft?.claims.length ?? 0,
        sources: view.draft?.sources.length ?? 0,
        analyses: view.draft?.analyses.length ?? 0,
        links: view.draft?.links.length ?? 0,
        unresolved: view.draft?.unresolved.length ?? 0,
        checks: view.check?.items.length ?? 0,
        assessments: view.assessments?.length ?? 0,
      },
    },
  ];
}
