import { z } from 'zod';
import {
  ContextConsumerRefSchema,
  ManagerReadSchema,
  EvidenceGapSchema,
} from '../../contracts/src/context-management.js';
import { ReadingAnalysisSchema } from '../../contracts/src/context-reading.js';
import { OperationSchema } from '../../contracts/src/index.js';
import { USER_RECORD_FIELDS } from './retention-user-record-fields.js';
import {
  Id,
  Hash,
  Count,
  Text,
  ReadReceiptSchema,
  VisualPageRecordSchema,
  contextReadRetention,
} from './retention-context-sources.js';
import { userMemoryReceiptRetention } from './retention-user-memory-receipts.js';
import {
  applyUserRecordRule,
  closedObject,
  combineRetention,
  referencedArtifacts,
  retentionResult,
  type UserRecordRule,
} from './retention-user-common.js';

const Range = z.strictObject({ artifactHash: Hash, offsetBytes: Count, lengthBytes: Count });
const Status = z.enum([
  'COVERED',
  'INFORMATION_EXHAUSTED',
  'BUDGET_EXHAUSTED',
  'EXECUTOR_REQUIRED',
  'OPEN',
]);
export const ContextGapSchema = EvidenceGapSchema.extend({
  id: Id,
  consumerKey: Id,
  jobId: Id,
  status: Status,
  history: z.array(
    z.strictObject({
      gapId: Id,
      status: Status,
      sourceReadIds: z.array(Id),
      reason: Text,
      jobId: Id,
      operationId: Id,
      assessment: z.literal('MODEL_REPORTED_NOT_RESEARCH_ACCEPTANCE'),
    }),
  ),
});
const Repair = z.strictObject({
  id: Id,
  consumer: ContextConsumerRefSchema,
  jobId: Id,
  operationId: Id,
  oldSummaryHash: Hash,
  newSummaryHash: Hash,
  gapId: Id,
  restored: z.array(Range),
  calls: Count,
  auxiliaryCalls: Count,
  operations: z.array(
    z.strictObject({
      id: Id,
      status: OperationSchema.shape.status,
      actualCost: Count.nullable(),
      reservedCost: Count.nullable(),
    }),
  ),
  readBytes: Count,
  status: z.literal('MODEL_PROPOSED_REPAIR'),
});
const Consumer = z.strictObject({
  jobId: Id,
  triggerHash: Hash,
  selectedIds: z.array(Id),
  rebase: Count,
  publicationJobId: Id.optional(),
  clearRevision: Count.optional(),
  clearArtifactHashes: z.array(Hash).optional(),
  clearActions: z
    .array(z.strictObject({ revision: Count, artifactHashes: z.array(Hash) }))
    .optional(),
});
function publication(raw: unknown) {
  const value = closedObject(
    raw,
    USER_RECORD_FIELDS['context-publication']!,
    'context-publication',
  );
  Id.parse(value.jobId);
  Hash.parse(value.proposalHash);
  Hash.parse(value.viewHash);
  z.discriminatedUnion('mode', [
    z.strictObject({ mode: z.literal('KEEP') }),
    z.strictObject({
      mode: z.literal('CLEAR'),
      blockIds: z.array(Id),
      restoreBlockIds: z.array(Id),
    }),
    z.strictObject({
      mode: z.literal('REBASE'),
      continuationSummaryId: Id,
      restoreBlockIds: z.array(Id),
    }),
  ]).parse(value.compaction);
  z.array(z.strictObject({ id: Id, hash: Hash, sourceReads: z.array(Id) })).parse(value.summaries);
  const reading = z
    .array(
      ReadingAnalysisSchema.extend({
        receipt: z.enum(['SOURCE_NOT_DELIVERED', 'RECORDED_MODEL_ANALYSIS']),
      }),
    )
    .parse(value.readingReceipts);
  z.array(
    z.strictObject({
      unitId: Id,
      status: z.enum(['SOURCE_NOT_DELIVERED', 'RECORDED_MODEL_ANALYSIS']),
    }),
  ).parse(value.unitAnalysisReceipts);
  return combineRetention(
    retentionResult(
      referencedArtifacts(value, [
        ['proposalHash', 'context-manager-proposal'],
        ['viewHash', 'user-context'],
        ['summaries.*.hash', 'opaque'],
      ]),
    ),
    retentionResult(referencedArtifacts(reading, [['*.artifactHash', 'opaque']])),
    userMemoryReceiptRetention(value.memoryReceipts, 'task'),
    userMemoryReceiptRetention(value.procedureReceipts, 'procedure'),
    userMemoryReceiptRetention(value.experienceReceipts, 'experience'),
  );
}
const rules: Record<string, UserRecordRule> = {
  'context-consumer': {
    fields: USER_RECORD_FIELDS['context-consumer']!,
    inspect: (raw) => {
      const value = Consumer.parse(raw);
      return retentionResult(
        referencedArtifacts(value, [
          ['clearArtifactHashes.*', 'opaque'],
          ['clearActions.*.artifactHashes.*', 'opaque'],
        ]),
      );
    },
  },
  'context-gap': {
    fields: USER_RECORD_FIELDS['context-gap']!,
    inspect: (raw) => {
      ContextGapSchema.parse(raw);
      return retentionResult();
    },
  },
  'context-search-step': {
    fields: USER_RECORD_FIELDS['context-search-step']!,
    inspect: (raw) => {
      const value = z
        .strictObject({
          id: Id,
          jobId: Id,
          consumerKey: Id,
          gapId: Id.nullable(),
          request: ManagerReadSchema,
          sources: z.array(Range.extend({ id: Id })),
          repeatedSourceReadIds: z.array(Id),
          newSourceCount: Count,
        })
        .parse(raw);
      return retentionResult(
        referencedArtifacts(value, [
          ['sources.*.artifactHash', 'opaque'],
          ['request.expectedArtifactHash', 'opaque'],
        ]),
      );
    },
  },
  'context-summary-repair': {
    fields: USER_RECORD_FIELDS['context-summary-repair']!,
    inspect: (raw) => {
      const value = Repair.parse(raw);
      return retentionResult(
        referencedArtifacts(value, [
          ['oldSummaryHash', 'opaque'],
          ['newSummaryHash', 'opaque'],
          ['restored.*.artifactHash', 'opaque'],
        ]),
      );
    },
  },
  'context-page-render': {
    fields: USER_RECORD_FIELDS['context-page-render']!,
    inspect: (raw) => {
      const value = z
        .strictObject({
          renderProfileHash: Hash,
          originalHash: Hash,
          pageIndex: Count,
          artifactHash: Hash,
          width: Count,
          height: Count,
        })
        .parse(raw);
      return retentionResult(
        referencedArtifacts(value, [
          ['originalHash', 'opaque'],
          ['artifactHash', 'opaque'],
        ]),
      );
    },
  },
  'context-read-receipt': {
    fields: USER_RECORD_FIELDS['context-read-receipt']!,
    inspect: (raw) => {
      const value = ReadReceiptSchema.extend({
        jobId: Id,
        consumer: ContextConsumerRefSchema,
        authorizationVersion: Count,
      }).parse(raw);
      const {
        jobId: _job,
        consumer: _consumer,
        authorizationVersion: _authorization,
        ...receipt
      } = value;
      return contextReadRetention(receipt);
    },
  },
  'context-visual-page': {
    fields: USER_RECORD_FIELDS['context-visual-page']!,
    inspect: (raw) => {
      const value = VisualPageRecordSchema.parse(raw);
      return retentionResult(
        referencedArtifacts(value, [
          ['artifactHash', 'opaque'],
          ['originalPdfHash', 'opaque'],
          ['imageHash', 'opaque'],
          ['generationHash', 'knowledge-generation'],
        ]),
      );
    },
  },
  'context-publication': {
    fields: USER_RECORD_FIELDS['context-publication']!,
    inspect: publication,
  },
  'context-selection': {
    fields: USER_RECORD_FIELDS['context-selection']!,
    inspect: (raw) => {
      const value = z
        .strictObject({
          jobId: Id,
          snapshotHash: Hash,
          proposalHash: Hash,
          omitted: z.array(Id),
          budget: z
            .strictObject({
              hardByteLimit: Count,
              requiredBytes: Count,
              finalPromptBytes: Count,
              optionalBytes: Count,
            })
            .nullable(),
        })
        .parse(raw);
      return retentionResult(
        referencedArtifacts(value, [['proposalHash', 'context-manager-proposal']]),
      );
    },
  },
};
export const CONTEXT_CORE_RECORD_KINDS = Object.freeze(Object.keys(rules));
export function contextCoreRecordRetention(kind: string, id: string, raw: unknown) {
  const rule = rules[kind];
  return rule ? applyUserRecordRule(kind, id, raw, rule) : undefined;
}
