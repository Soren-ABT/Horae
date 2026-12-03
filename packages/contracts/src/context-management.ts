import { Sha256HexSchema as Hash } from './protocol-primitives.js';
import { z } from 'zod';
import { MemoryUpdateSchema } from './context-runtime.js';
import { ReadingAnalysesSchema } from './context-reading.js';
import { MemoryConditionsSchema } from './context-memory.js';
import { ExperienceActionSchema, ConditionDependencySchema } from './runtime-learning.js';
import { ReadingPlanActionSchema, ReadingUnitAnalysisSchema } from './reading-plan.js';
import { ProcedureDefinitionSchema } from './procedures.js';

const Id = z.string().min(1).max(160);
const Reason = z.string().trim().min(1).max(1000);
const Range = z.strictObject({
  offsetBytes: z.number().int().nonnegative(),
  lengthBytes: z.number().int().positive(),
});
export const ContextConsumerRefSchema = z.strictObject({
  taskId: Id,
  runId: Id,
  scopeId: Id.nullable(),
  scopeEpoch: z.number().int().positive(),
});
export const ManagerReadSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('PDF_PAGE'),
    collectionId: Id,
    documentId: Id,
    pageIndex: z.number().int().min(0).max(511),
    mode: z.enum(['LAYOUT', 'VISION']),
    purpose: Reason,
  }),
  z.strictObject({
    kind: z.literal('SOURCE'),
    blockId: Id,
    expectedArtifactHash: Hash,
    offsetBytes: z.number().int().nonnegative(),
    maxBytes: z.number().int().min(1).max(8192),
    purpose: Reason,
  }),
  z.strictObject({
    kind: z.literal('HISTORY_LIST'),
    sourceType: z.enum(['messages', 'tools', 'stages']),
    offset: z.number().int().nonnegative(),
    purpose: Reason,
  }),
  z.strictObject({
    kind: z.literal('CANDIDATE_LIST'),
    offset: z.number().int().nonnegative(),
    purpose: Reason,
  }),
  z.strictObject({
    kind: z.literal('KNOWLEDGE_LIST'),
    collectionId: Id.optional(),
    offset: z.number().int().nonnegative(),
    purpose: Reason,
  }),
  z.strictObject({
    kind: z.literal('KNOWLEDGE_SEARCH'),
    mode: z.enum(['LEXICAL', 'HYBRID']).optional(),
    gapId: Id.optional(),
    collectionId: Id.optional(),
    query: z.string().trim().min(1).max(256),
    limit: z.number().int().min(1).max(12),
    purpose: Reason,
  }),
  z.strictObject({
    kind: z.literal('MEMORY_QUERY'),
    dependencyTargets: z.array(ConditionDependencySchema).max(8).optional(),
    mode: z.enum(['LEXICAL', 'HYBRID']).optional(),
    intent: z.enum(['METHOD', 'FACT', 'CASE', 'COUNTEREXAMPLE']).optional(),
    includeArchived: z.boolean().optional(),
    conditions: MemoryConditionsSchema.optional(),
    sourceHashes: z.array(Hash).max(32).optional(),
    query: z.string().trim().min(1).max(512),
    limit: z.number().int().min(1).max(16),
    purpose: Reason,
  }),
]);
const SourceSelection = z
  .strictObject({
    kind: z.literal('SOURCE'),
    blockId: Id,
    representation: z.enum(['ORIGINAL', 'EXCERPT', 'REFERENCE']),
    range: Range.optional(),
  })
  .superRefine((value, ctx) => {
    if ((value.representation === 'EXCERPT') !== (value.range !== undefined))
      ctx.addIssue({ code: 'custom', message: 'Only EXCERPT requires a range.' });
  });
const Selection = z.union([
  SourceSelection,
  z.strictObject({ kind: z.literal('SUMMARY'), summaryId: Id }),
]);
const DerivedSummary = z.strictObject({
  summaryId: Id,
  body: z.string().trim().min(1).max(6000),
  sourceReads: z.array(Id).min(1).max(32),
  exactBlockIds: z.array(Id).max(32),
  replacesSummaryHash: Hash.optional(),
  repairGapId: Id.optional(),
});
export const EvidenceGapSchema = z.strictObject({
  gapId: Id,
  question: z.string().trim().min(1).max(1000),
  decisionAffected: z.string().trim().min(1).max(1000),
  existingRefs: z.array(Id).max(32),
  missingType: z.enum(['SOURCE', 'COUNTEREXAMPLE', 'CONDITION', 'CONFLICT', 'COVERAGE']),
  nextReadOrQuery: z.string().trim().min(1).max(1000),
  stopCondition: z.string().trim().min(1).max(1000),
});
const Compaction = z.discriminatedUnion('mode', [
  z.strictObject({ mode: z.literal('KEEP') }),
  z.strictObject({
    mode: z.literal('CLEAR'),
    blockIds: z.array(Id).min(1).max(128),
    restoreBlockIds: z.array(Id).max(128),
  }),
  z.strictObject({
    mode: z.literal('REBASE'),
    continuationSummaryId: Id,
    restoreBlockIds: z.array(Id).max(128),
  }),
]);
const envelope = { version: z.literal(1), jobId: Id, snapshotHash: Hash };
export const ManagerReplySchema = z
  .discriminatedUnion('action', [
    z.strictObject({
      ...envelope,
      action: z.literal('READ'),
      reads: z.array(ManagerReadSchema).min(1).max(4),
    }),
    z.strictObject({
      ...envelope,
      action: z.literal('NO_CHANGE'),
      reason: Reason,
    }),
    z.strictObject({
      ...envelope,
      action: z.literal('PROPOSE'),
      selection: z.array(Selection).max(128),
      summaries: z.array(DerivedSummary).max(8),
      gaps: z.array(EvidenceGapSchema).max(16),
      memoryUpdates: z.array(MemoryUpdateSchema).max(8),
      procedureProposals: z.array(ProcedureDefinitionSchema).max(4).optional(),
      experienceProposals: z.array(ExperienceActionSchema.options[0]).max(8).optional(),
      gapUpdates: z
        .array(
          z.strictObject({
            gapId: Id,
            status: z.enum([
              'COVERED',
              'INFORMATION_EXHAUSTED',
              'BUDGET_EXHAUSTED',
              'EXECUTOR_REQUIRED',
              'OPEN',
            ]),
            sourceReadIds: z.array(Id).max(32),
            reason: Reason,
          }),
        )
        .max(16)
        .optional(),
      readingAnalyses: ReadingAnalysesSchema.optional(),
      readingPlans: z.array(ReadingPlanActionSchema).max(4).optional(),
      unitAnalyses: z.array(ReadingUnitAnalysisSchema).max(16).optional(),
      compaction: Compaction,
      reason: Reason,
    }),
  ])
  .superRefine((reply, ctx) => {
    if (reply.action !== 'PROPOSE') return;
    const ids = reply.summaries.map((s) => s.summaryId);
    if (new Set(ids).size !== ids.length)
      ctx.addIssue({ code: 'custom', message: 'summaryId must be unique.' });
    const selectedSummaries = reply.selection
      .filter((s) => s.kind === 'SUMMARY')
      .map((s) => s.summaryId);
    for (const id of selectedSummaries)
      if (!ids.includes(id)) ctx.addIssue({ code: 'custom', message: `Unknown summary: ${id}` });
    if (
      reply.compaction.mode === 'REBASE' &&
      !selectedSummaries.includes(reply.compaction.continuationSummaryId)
    )
      ctx.addIssue({ code: 'custom', message: 'REBASE requires a selected continuation summary.' });
  });

export type ManagerReply = z.infer<typeof ManagerReplySchema>;
export type ManagerRead = z.infer<typeof ManagerReadSchema>;
export type ContextConsumerRef = z.infer<typeof ContextConsumerRefSchema>;
export const ContextJobRequestSchema = z.strictObject({
  taskId: Id,
  jobId: Id,
  ownerEpoch: z.number().int().positive(),
});
export interface ContextBlock {
  visual?: {
    originalPdfHash: string;
    pageIndex: number;
    imageHash: string;
    producerOperationId: string;
    verification: string;
    collectionId?: string;
    documentId?: string;
    generationHash?: string;
  };
  blockId: string;
  artifactHash: string;
  kind: string;
  label: string;
  offsetBytes: number;
  lengthBytes: number;
  required: boolean;
  blockType?: string;
  sectionPath?: string[];
  relatedBlockIds?: string[];
  derivedFrom?: Array<{
    id: string;
    artifactHash: string;
    offsetBytes: number;
    lengthBytes: number;
  }>;
  document?: import('./context-runtime.js').ContextSourceRef['document'];
  provenance?: import('./pdf.js').PdfTextProvenance;
  knowledge?: import('./knowledge.js').KnowledgeBinding & { documentId: string };
  objectId?: string;
}
export interface ContextReadReceipt {
  visual?: ContextBlock['visual'];
  id: string;
  blockId: string;
  artifactHash: string;
  offsetBytes: number;
  lengthBytes: number;
  contentHash: string;
  content: string;
  nextOffsetBytes: number | null;
  document?: import('./context-runtime.js').ContextSourceRef['document'];
  provenance?: import('./pdf.js').PdfTextProvenance;
}
export interface ContextJob {
  selectionEpoch?: number;
  discoveryFingerprint?: { question: string; cards: string[][] };
  maintenance?: {
    eventCutoff: number;
    allocation: number;
    expectedVersions: Array<{ id: string; version: string }>;
    triggerIds: number[];
  };
  readingUnit?: { planId: string; unitId: string };
  readingUnits?: Array<{ planId: string; unitId: string }>;
  pendingRender?: ContextPageRender | undefined;
  pendingReads?: ManagerRead[];
  auxiliaryCalls?: number;
  auxiliary?: ContextAuxiliary | undefined;
  id: string;
  consumer: ContextConsumerRef;
  authorizationVersion: number;
  inputVersion: number;
  contractVersion: number;
  generation: number;
  policyHash: string;
  instructionBundleHash: string;
  instructionsArtifactHash: string;
  snapshotHash: string;
  triggerHash: string;
  contextArtifactHash: string;
  executionMaxBytes: number;
  consumerStateHash: string;
  previousJobId: string | null;
  state:
    | 'QUEUED'
    | 'MODEL_READY'
    | 'MODEL_RUNNING'
    | 'PUBLISHED'
    | 'NO_CHANGE'
    | 'FALLBACK'
    | 'STALE'
    | 'CANCELLED'
    | 'RECOVERY_REQUIRED';
  slot: import('./collaboration.js').CollaborationSlot;
  blocks: ContextBlock[];
  reads: ContextReadReceipt[];
  knowledgeBindings: import('./knowledge.js').KnowledgeBinding[];
  calls: number;
  readCalls: number;
  readBytes: number;
  operationId: string | null;
  proposalHash: string | null;
  reason: string | null;
  feedback: string | null;
}
export interface ContextAuxiliary {
  id: string;
  kind: 'EMBED_INDEX' | 'EMBED_QUERY' | 'PDF_VISION';
  slot: import('./collaboration.js').CollaborationSlot;
  request: import('./model-execution.js').ModelExecutionRecord['request'];
  metadata: Record<string, any>;
}
export interface ContextNextResult {
  render?: ContextPageRender;
  job: ContextJob;
  execution: import('./model-execution.js').ModelExecutionRecord | null;
}
export interface ContextPageRender {
  id: string;
  originalHash: string;
  originalSize: number;
  pageIndex: number;
  pageCount: number;
  request: Extract<ManagerRead, { kind: 'PDF_PAGE' }>;
}

// Remaining checks belong to the actor: snapshot/authority, source receipts and ranges,
// exactBlockIds coverage, source availability, budget, memory CAS and native pairing.
