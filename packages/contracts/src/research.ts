import { z } from 'zod';
import {
  IdentifierSchema as Id,
  ArtifactHashSchema as Hash,
  RevisionSchema as Revision,
  CheckStatusSchema,
} from './index.js';
import { ProjectPathSchema } from './project.js';
import { PDF_LIMITS, PdfTextSpanSchema } from './pdf.js';
import type { Task } from './index.js';

const Count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const Text = z.string().trim().min(1).max(8192);
export const RESEARCH_PDF_ORIGINAL_READ_LIMITS = Object.freeze({
  bytes: 64 * 1024 * 1024,
  reads: 64,
});
export const ResearchPdfObservationSchema = z
  .strictObject({
    originalHash: Hash,
    extractionHash: Hash,
    pageCount: z.number().int().min(1).max(PDF_LIMITS.pages),
    spans: z.array(PdfTextSpanSchema).min(1).max(PDF_LIMITS.pages),
  })
  .refine(
    (pdf) =>
      pdf.spans.every(
        (span, index) =>
          span.pageIndex < pdf.pageCount &&
          (index === 0 || pdf.spans[index - 1]!.endBytes <= span.startBytes),
      ),
    'Physical PDF spans must stay within the registered page count and be ordered',
  );
export const ResearchReadUsageShape = {
  scannedBytes: Count.max(8 * 1024 * 1024),
  physicalReads: Count.max(128),
  pdfOriginalBytes: Count.max(RESEARCH_PDF_ORIGINAL_READ_LIMITS.bytes).optional(),
  pdfOriginalReads: Count.max(RESEARCH_PDF_ORIGINAL_READ_LIMITS.reads).optional(),
};
export const ResearchReadUsageSchema = z
  .strictObject(ResearchReadUsageShape)
  .superRefine((usage, context) => {
    if ((usage.pdfOriginalBytes === undefined) !== (usage.pdfOriginalReads === undefined))
      context.addIssue({
        code: 'custom',
        message: 'PDF original read usage fields must occur together',
      });
  });
export type ResearchReadUsage = z.infer<typeof ResearchReadUsageSchema>;
export const RESEARCH_LIMITS = Object.freeze({
  recordBytes: 24 * 1024,
  draftBytes: 256 * 1024,
  claims: 64,
  sources: 128,
  analyses: 64,
  links: 256,
  readBytes: 32768,
  readItems: 16,
});
export const ResearchDossierRefSchema = z.strictObject({
  id: Id,
  revision: Revision,
  artifactHash: Hash,
});
export type ResearchDossierRef = z.infer<typeof ResearchDossierRefSchema>;
export const ResearchSourceSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    id: Id,
    kind: z.literal('KNOWLEDGE'),
    toolRequestId: Id,
    toolReceiptArtifactHash: Hash,
    toolResultArtifactHash: Hash,
    artifactHash: Hash,
    offsetBytes: Count,
    bytesLength: z.number().int().min(1).max(65536),
    quoteHash: Hash.optional(),
    knowledge: z.strictObject({ collectionId: Id, generationHash: Hash, documentId: Hash }),
  }),
  z.strictObject({
    id: Id,
    kind: z.literal('PROJECT'),
    toolRequestId: Id,
    toolReceiptArtifactHash: Hash,
    toolResultArtifactHash: Hash,
    artifactHash: Hash,
    offsetBytes: Count,
    bytesLength: z.number().int().min(1).max(65536),
    quoteHash: Hash.optional(),
    project: z.strictObject({ snapshotId: Id, manifestHash: Hash, path: ProjectPathSchema }),
  }),
]);
export type ResearchSource = z.infer<typeof ResearchSourceSchema>;
const Analysis = z.strictObject({
  id: Id,
  dataSourceId: Id,
  reported: z.strictObject({
    n: z.number().int().min(1).max(1024),
    baselineMean: z.number().finite(),
    candidateMean: z.number().finite(),
    meanDifference: z.number().finite(),
  }),
});
export const AccuracyAggregation = z.enum(['EQUAL_GROUP_ACCURACY', 'POOLED_ACCURACY']);
export const ResearchAnalysisSchema = z.discriminatedUnion('kind', [
  Analysis.extend({
    kind: z.literal('paired-metrics-v1'),
    protocol: z.strictObject({
      metric: z.literal('MEAN_PAIRED_DIFFERENCE'),
      missing: z.literal('REJECT'),
    }),
  }),
  Analysis.extend({
    kind: z.literal('grouped-accuracy-v1'),
    protocol: z.strictObject({
      metric: AccuracyAggregation,
      missing: z.literal('REJECT'),
    }),
  }),
]);
export type ResearchAnalysis = z.infer<typeof ResearchAnalysisSchema>;
/** These are the submitter's labels. Matching strings cannot verify study design. */
const Condition = z.string().trim().min(1).max(256).optional();
export const ResearchConditionsSchema = z.strictObject({
  dataset: Condition,
  split: Condition,
  metric: Condition,
  aggregation: Condition,
  unit: Condition,
  budget: Condition,
});
export const ResearchComparisonSchema = z.strictObject({
  baseline: ResearchConditionsSchema,
  candidate: ResearchConditionsSchema,
  direction: z.enum(['HIGHER', 'LOWER', 'TIED']).optional(),
});
export type ResearchCondition = keyof z.infer<typeof ResearchConditionsSchema>;
export const ResearchDraftSchema = z
  .strictObject({
    title: z.string().trim().min(1).max(256),
    claims: z
      .array(
        z.strictObject({
          id: Id,
          revision: Revision,
          text: Text,
          type: z.enum(['LITERATURE', 'HYPOTHESIS', 'DATA_OBSERVATION', 'DERIVATION']),
          scope: z.string().trim().min(1).max(4096),
          comparison: ResearchComparisonSchema.optional(),
          qualifiedConclusion: z.string().trim().min(1).max(2048).optional(),
          assumptions: z.array(z.string().trim().min(1).max(2048)).max(16),
          dependsOn: z.array(Id).max(RESEARCH_LIMITS.claims),
          required: z.boolean(),
        }),
      )
      .max(RESEARCH_LIMITS.claims),
    sources: z.array(ResearchSourceSchema).max(RESEARCH_LIMITS.sources),
    analyses: z.array(ResearchAnalysisSchema).max(RESEARCH_LIMITS.analyses),
    links: z
      .array(
        z.strictObject({
          id: Id,
          claimId: Id,
          evidence: z.discriminatedUnion('kind', [
            z.strictObject({ kind: z.literal('SOURCE'), sourceId: Id }),
            z.strictObject({ kind: z.literal('ANALYSIS'), analysisId: Id }),
          ]),
          relation: z.enum(['SUPPORTS', 'CONTRADICTS', 'LIMITS']),
          rationale: z.string().trim().min(1).max(2048),
        }),
      )
      .max(RESEARCH_LIMITS.links),
    unresolved: z.array(z.strictObject({ id: Id, text: Text, required: z.boolean() })).max(64),
  })
  .superRefine((draft, context) => {
    for (const [name, values] of [
      ['claims', draft.claims],
      ['sources', draft.sources],
      ['analyses', draft.analyses],
      ['links', draft.links],
      ['unresolved', draft.unresolved],
    ] as const) {
      if (new Set(values.map((value) => value.id)).size !== values.length)
        context.addIssue({ code: 'custom', message: `Duplicate ${name} ID` });
      for (const [index, value] of values.entries())
        if (new TextEncoder().encode(JSON.stringify(value)).length > RESEARCH_LIMITS.recordBytes)
          context.addIssue({
            code: 'custom',
            path: [name, index],
            message: 'One research record exceeds its 24KiB encoded read allocation',
          });
    }
    const claims = new Map(draft.claims.map((claim) => [claim.id, claim]));
    const sources = new Set(draft.sources.map((source) => source.id)),
      analyses = new Set(draft.analyses.map((analysis) => analysis.id));
    for (const claim of draft.claims)
      if (
        new Set(claim.dependsOn).size !== claim.dependsOn.length ||
        claim.dependsOn.some((id) => !claims.has(id))
      )
        context.addIssue({
          code: 'custom',
          message: 'Claim dependencies must be unique registered IDs',
        });
    for (const analysis of draft.analyses)
      if (!sources.has(analysis.dataSourceId))
        context.addIssue({ code: 'custom', message: 'Analysis data source is not registered' });
    for (const link of draft.links)
      if (
        !claims.has(link.claimId) ||
        (link.evidence.kind === 'SOURCE'
          ? !sources.has(link.evidence.sourceId)
          : !analyses.has(link.evidence.analysisId))
      )
        context.addIssue({
          code: 'custom',
          message: 'Evidence link references an unregistered object',
        });
    const visiting = new Set<string>(),
      complete = new Set<string>();
    const visit = (id: string): boolean => {
      if (visiting.has(id)) return false;
      if (complete.has(id)) return true;
      visiting.add(id);
      for (const dependency of claims.get(id)?.dependsOn ?? [])
        if (!visit(dependency)) return false;
      visiting.delete(id);
      complete.add(id);
      return true;
    };
    if (draft.claims.some((claim) => !visit(claim.id)))
      context.addIssue({ code: 'custom', message: 'Claim dependencies must be acyclic' });
    if (new TextEncoder().encode(JSON.stringify(draft)).length > RESEARCH_LIMITS.draftBytes)
      context.addIssue({ code: 'custom', message: 'Research draft exceeds its byte limit' });
  });
export type ResearchDraft = z.infer<typeof ResearchDraftSchema>;
export const ResearchUnknownCoverageSchema = z.enum([
  'SEMANTIC_ENTAILMENT',
  'DATA_AUTHENTICITY',
  'STUDY_DESIGN',
  'GENERALIZATION',
  'FORMAL_PROOF',
  'ROOT_GOAL_COVERAGE',
]);
export type ResearchUnknownCoverage = z.infer<typeof ResearchUnknownCoverageSchema>;
export const RESEARCH_UNKNOWN_COVERAGE: readonly ResearchUnknownCoverage[] = Object.freeze([
  'SEMANTIC_ENTAILMENT',
  'DATA_AUTHENTICITY',
  'STUDY_DESIGN',
  'GENERALIZATION',
  'FORMAL_PROOF',
  'ROOT_GOAL_COVERAGE',
]);
export const EnableUserResearchInputSchema = z.strictObject({
  taskId: Id,
  expectedRevision: Revision,
  reason: Text,
});
export const GetUserResearchInputSchema = z.strictObject({ taskId: Id });
export const ProposeUserResearchInputSchema = z.strictObject({
  taskId: Id,
  expectedRevision: Revision,
  expectedPolicyRevision: Revision,
  dossierId: Id,
  expectedDossierRevision: Count,
  draft: ResearchDraftSchema,
});
export const ResearchPatchSchema = z
  .strictObject({
    title: ResearchDraftSchema.shape.title.optional(),
    upsertClaims: z.array(ResearchDraftSchema.shape.claims.element).max(16).optional(),
    removeClaimIds: z.array(Id).max(64).optional(),
    upsertSources: z.array(ResearchSourceSchema).max(16).optional(),
    removeSourceIds: z.array(Id).max(128).optional(),
    upsertAnalyses: z.array(ResearchAnalysisSchema).max(16).optional(),
    removeAnalysisIds: z.array(Id).max(64).optional(),
    upsertLinks: z.array(ResearchDraftSchema.shape.links.element).max(64).optional(),
    removeLinkIds: z.array(Id).max(256).optional(),
    upsertUnresolved: z.array(ResearchDraftSchema.shape.unresolved.element).max(16).optional(),
    removeUnresolvedIds: z.array(Id).max(64).optional(),
  })
  .superRefine((patch, context) => {
    if (
      !Object.values(patch).some(
        (value) => typeof value === 'string' || (Array.isArray(value) && value.length > 0),
      )
    )
      context.addIssue({
        code: 'custom',
        message: 'Research patch must contain at least one operation',
      });
    if (new TextEncoder().encode(JSON.stringify(patch)).length > 48 * 1024)
      context.addIssue({
        code: 'custom',
        message: 'Research patch exceeds its 48KiB operation limit',
      });
    for (const [upserts, removals] of [
      [patch.upsertClaims, patch.removeClaimIds],
      [patch.upsertSources, patch.removeSourceIds],
      [patch.upsertAnalyses, patch.removeAnalysisIds],
      [patch.upsertLinks, patch.removeLinkIds],
      [patch.upsertUnresolved, patch.removeUnresolvedIds],
    ] as const) {
      const ids = upserts?.map((value) => value.id) ?? [];
      if (
        new Set(ids).size !== ids.length ||
        new Set(removals ?? []).size !== (removals?.length ?? 0) ||
        ids.some((id) => removals?.includes(id))
      )
        context.addIssue({
          code: 'custom',
          message: 'Patch object IDs must be unique and cannot be upserted and removed together',
        });
    }
  });
export const PatchUserResearchInputSchema = ProposeUserResearchInputSchema.omit({
  draft: true,
}).extend({ patch: ResearchPatchSchema });
export const CheckUserResearchInputSchema = z.strictObject({
  taskId: Id,
  expectedRevision: Revision,
  expectedPolicyRevision: Revision,
  dossier: ResearchDossierRefSchema,
});
export const ResearchSectionSchema = z.enum([
  'summary',
  'claims',
  'sources',
  'analyses',
  'links',
  'unresolved',
  'checks',
  'assessments',
]);
export const ReadUserResearchInputSchema = z.strictObject({
  taskId: Id,
  section: ResearchSectionSchema.default('summary'),
  offset: Count.default(0),
  limit: z.number().int().min(1).max(RESEARCH_LIMITS.readItems).default(8),
});
export const ResearchDeliveryAcknowledgmentSchema = z
  .strictObject({
    policyRevision: Revision,
    dossier: ResearchDossierRefSchema,
    checkId: Id,
    acknowledgedUnknownCoverage: z.array(ResearchUnknownCoverageSchema).max(6),
    acknowledgedUnresolvedIds: z.array(Id).max(64),
    acknowledgedHypothesisIds: z.array(Id).max(64),
  })
  .superRefine((value, context) => {
    for (const values of [
      value.acknowledgedUnknownCoverage,
      value.acknowledgedUnresolvedIds,
      value.acknowledgedHypothesisIds,
    ])
      if (new Set(values).size !== values.length)
        context.addIssue({ code: 'custom', message: 'Duplicate research acknowledgment ID' });
  });
export type ResearchDeliveryAcknowledgment = z.infer<typeof ResearchDeliveryAcknowledgmentSchema>;
export const ResearchToolCallSchema = z.discriminatedUnion('name', [
  z.strictObject({
    name: z.literal('research.read'),
    arguments: ReadUserResearchInputSchema.omit({ taskId: true }),
  }),
  z.strictObject({
    name: z.literal('research.propose'),
    arguments: ProposeUserResearchInputSchema.omit({ taskId: true, expectedRevision: true }),
  }),
  z.strictObject({
    name: z.literal('research.patch'),
    arguments: PatchUserResearchInputSchema.omit({ taskId: true, expectedRevision: true }),
  }),
  z.strictObject({
    name: z.literal('research.check'),
    arguments: CheckUserResearchInputSchema.omit({ taskId: true, expectedRevision: true }),
  }),
]);
export interface ResearchPolicy {
  taskId: string;
  revision: number;
  kind: 'provenance-review-v1';
  enabledAt: string;
  reason: string;
  artifactHash: string;
}
export interface ResearchVersions {
  inputVersion: number;
  contractVersion: number;
  authorizationVersion: number;
  ownerEpoch: number;
}
export type ResearchProvenance = (
  | { kind: 'USER' }
  | { kind: 'ROOT_MODEL'; turnId: string; operationId: string; toolRequestId?: string }
) & {
  workerPatch?: { patchId: string; artifactHash: string; scopeId: string; operationId: string };
};
export interface ResearchDossier extends ResearchDossierRef, ResearchVersions {
  taskId: string;
  policyRevision: number;
  provenance: ResearchProvenance;
  previousDossier: ResearchDossierRef | null;
  candidateAssociation: { turnId: string; artifactHash: string } | null;
  createdAt: string;
}
const AccuracyValues = z.strictObject({
  baselineMean: z.number().finite().min(0).max(100),
  candidateMean: z.number().finite().min(0).max(100),
  meanDifference: z.number().finite().min(-100).max(100),
});
export const ResearchRecomputationSchema = z.strictObject({
  n: z.number().int().min(1).max(1024),
  baselineMean: z.number().finite(),
  candidateMean: z.number().finite(),
  meanDifference: z.number().finite(),
  grouped: z
    .strictObject({
      metric: AccuracyAggregation,
      samples: Count.min(1),
      equalGroup: AccuracyValues,
      pooled: AccuracyValues,
      directionChanges: z.boolean(),
    })
    .optional(),
});
export interface ResearchVerification {
  status: z.infer<typeof CheckStatusSchema>;
  reason: string;
  scopeArtifactHashes: string[];
  checkerVersion?: string;
  tolerance?: { absolute: number; relative: number; rule: 'ABS_PLUS_RELATIVE' };
  observed?: {
    contentHash: string;
    startLine: number;
    endLine: number;
    size: number;
    text?: string;
    pdf?: z.infer<typeof ResearchPdfObservationSchema>;
  };
  recomputed?: z.infer<typeof ResearchRecomputationSchema>;
}
/** One resolver per check/revalidation: source and data verification share a bounded read cache. */
export interface ResearchCheckResolver {
  verifySource(source: ResearchSource): ResearchVerification;
  verifyAnalysis(analysis: ResearchAnalysis, sources: ResearchSource[]): ResearchVerification;
  stats(): ResearchReadUsage;
}
export interface ResearchCheckItem extends Omit<ResearchVerification, 'observed'> {
  kind: 'SOURCE_INTEGRITY' | 'NUMERIC_RECOMPUTATION';
  targetKind: 'SOURCE' | 'ANALYSIS' | 'CLAIM' | 'OBLIGATION';
  targetId: string;
  coverage:
    | 'SOURCE_BYTES_AND_REGISTRATION'
    | 'COMPUTATION_CONSISTENCY'
    | 'REQUIRED_EVIDENCE_PRESENT'
    | 'DECLARED_DIRECTION';
  observed?: Omit<NonNullable<ResearchVerification['observed']>, 'text'>;
}
export interface ResearchCheck extends ResearchVersions {
  id: string;
  taskId: string;
  policyRevision: number;
  dossier: ResearchDossierRef;
  items: ResearchCheckItem[];
  unknownCoverage: ResearchUnknownCoverage[];
  deliveryEligible: boolean;
  usage: ResearchReadUsage;
  artifactHash: string;
  createdAt: string;
}
export interface ResearchDeliveryReceipt extends ResearchVersions {
  /** Independent final audit I/O; separate from execution tool quotas and model fees. */
  verificationUsage: ResearchReadUsage;
  policyRevision: number;
  policyArtifactHash: string;
  dossier: ResearchDossierRef;
  checkId: string;
  checkArtifactHash: string;
  candidateTurnId: string;
  candidateArtifactHash: string;
  unknownCoverage: ResearchUnknownCoverage[];
  acknowledgedUnresolvedIds: string[];
  acknowledgedHypothesisIds: string[];
  assurance: 'human-reviewed-delivery-with-limited-check-coverage';
}
export const ClaimReviewSummarySchema = z.strictObject({
  total: Count.max(RESEARCH_LIMITS.claims),
  checked: z.boolean(),
  conflicts: Count.max(RESEARCH_LIMITS.claims),
  limited: Count.max(RESEARCH_LIMITS.claims),
  unassessed: Count.max(RESEARCH_LIMITS.claims),
  pendingIds: z.array(Id).max(8),
});
export type ClaimReviewSummary = z.infer<typeof ClaimReviewSummarySchema>;
/** Derived from one exact dossier and its bounded receipts, never accepted from a draft. */
export interface ResearchClaimAssessment {
  claimId: string;
  revision: number;
  dossierSubmittedBy: ResearchProvenance['kind'];
  status: 'HYPOTHESIS' | 'UNASSESSED' | 'CONFLICT' | 'LIMITED' | 'DECLARED_SUPPORT';
  declared: { supports: number; contradicts: number; limits: number };
  program: {
    evidence: 'NOT_CHECKED' | 'INCOMPLETE' | 'PASSED_SCOPE';
    comparability: 'NOT_SUPPLIED' | 'LABELS_MATCH' | 'DIFFERENT' | 'UNKNOWN';
    differences: ResearchCondition[];
    missing: ResearchCondition[];
    direction: 'NOT_CHECKED' | 'MATCH' | 'MISMATCH';
    aggregationReversal: boolean;
    dependencyLimited: boolean;
  };
  semanticEntailment: 'NOT_CHECKED';
  qualifiedConclusion?: string;
}
export interface UserResearchView {
  policy: ResearchPolicy | null;
  dossier: ResearchDossier | null;
  draft: ResearchDraft | null;
  check: ResearchCheck | null;
  claimReview?: ClaimReviewSummary;
  assessments?: ResearchClaimAssessment[];
  /** Final review independently revalidates every evidence dependency. */
  deliveryCandidate: { turnId: string; artifactHash: string } | null;
  freshness: 'NONE' | 'CURRENT' | 'STALE' | 'UNAVAILABLE';
  unknownCoverage: ResearchUnknownCoverage[];
  allowedActions: { enable: boolean; propose: boolean; check: boolean; acknowledge: boolean };
}
export interface UserResearchReadPage {
  taskId: string;
  dossier: ResearchDossierRef | null;
  section: z.infer<typeof ReadUserResearchInputSchema>['section'];
  items: unknown[];
  total: number;
  nextOffset: number | null;
  freshness: UserResearchView['freshness'];
  assurance: 'research-records-not-scientific-verification';
}
export interface ResearchHost {
  task(id: string): Task;
  state(id: string): {
    candidate: null | {
      turnId: string;
      artifactHash: string;
      inputVersion: number;
      contractVersion: number;
    };
  };
  /** Return a blocking reason, including any unresolved effects/tool work, or null. */
  quiescent(task: Task, ignoredToolRequestId?: string): string | null;
  save(task: Task, event: string, payload: unknown): void;
  createResolver(task: Task): ResearchCheckResolver;
}
