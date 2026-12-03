import { z } from 'zod';
import {
  ContextConsumerRefSchema,
  ManagerReadSchema,
} from '../../contracts/src/context-management.js';
import { CollaborationSlotSchema } from '../../contracts/src/collaboration.js';
import { KnowledgeBindingSchema } from '../../contracts/src/knowledge.js';
import { ModelExecutionRecordSchema } from '../../contracts/src/model-execution.js';
import { retainedCommitDetail } from './retention-commit.js';
import { userMemoryReceiptRetention } from './retention-user-memory-receipts.js';
import {
  ContextBlockSchema,
  ReadReceiptSchema,
  PageRenderSchema,
  AuxiliarySchema,
  Id,
  Hash,
  Count,
  Text,
  contextBlockRetention,
  contextReadRetention,
  contextAuxiliaryRetention,
} from './retention-context-sources.js';
import { combineRetention, referencedArtifacts, retentionResult } from './retention-user-common.js';

export const ContextJobStateSchema = z.enum([
  'QUEUED',
  'MODEL_READY',
  'MODEL_RUNNING',
  'PUBLISHED',
  'NO_CHANGE',
  'FALLBACK',
  'STALE',
  'CANCELLED',
  'RECOVERY_REQUIRED',
]);
const UnitRef = z.strictObject({ planId: Id, unitId: Id });
export const ContextJobSchema = z.strictObject({
  selectionEpoch: Count.optional(),
  discoveryFingerprint: z
    .strictObject({ question: Text, cards: z.array(z.array(Text)) })
    .optional(),
  maintenance: z
    .strictObject({
      eventCutoff: Count,
      allocation: Count,
      expectedVersions: z.array(z.strictObject({ id: Id, version: Hash })),
      triggerIds: z.array(Count),
    })
    .optional(),
  readingUnit: UnitRef.optional(),
  readingUnits: z.array(UnitRef).optional(),
  pendingRender: PageRenderSchema.optional(),
  pendingReads: z.array(ManagerReadSchema).optional(),
  auxiliaryCalls: Count.optional(),
  auxiliary: AuxiliarySchema.optional(),
  id: Id,
  consumer: ContextConsumerRefSchema,
  authorizationVersion: Count,
  inputVersion: Count,
  contractVersion: Count,
  generation: Count,
  policyHash: Hash,
  instructionBundleHash: Hash,
  instructionsArtifactHash: Hash,
  snapshotHash: Hash,
  triggerHash: Hash,
  contextArtifactHash: Hash,
  executionMaxBytes: Count,
  consumerStateHash: Hash,
  previousJobId: Id.nullable(),
  state: ContextJobStateSchema,
  slot: CollaborationSlotSchema,
  blocks: z.array(ContextBlockSchema),
  reads: z.array(ReadReceiptSchema),
  knowledgeBindings: z.array(KnowledgeBindingSchema),
  calls: Count,
  readCalls: Count,
  readBytes: Count,
  operationId: Id.nullable(),
  proposalHash: Hash.nullable(),
  reason: Text.nullable(),
  feedback: Text.nullable(),
});
export function contextJobRetention(raw: unknown) {
  const value = ContextJobSchema.parse(raw);
  return combineRetention(
    retentionResult(
      referencedArtifacts(value, [
        ['policyHash', 'harness-policy'],
        ['instructionsArtifactHash', 'opaque'],
        ['instructionBundleHash', 'opaque'],
        ['contextArtifactHash', 'user-context'],
        ['proposalHash', 'context-manager-proposal'],
        ['maintenance.expectedVersions.*.version', 'memory-source'],
        ['knowledgeBindings.*.generationHash', 'knowledge-generation'],
        ['pendingRender.originalHash', 'opaque'],
        ['pendingReads.*.expectedArtifactHash', 'opaque'],
      ]),
      ['QUEUED', 'MODEL_READY', 'MODEL_RUNNING', 'RECOVERY_REQUIRED'].includes(value.state)
        ? ['UNSETTLED_CONTEXT_JOB:' + value.state]
        : [],
    ),
    ...value.blocks.map(contextBlockRetention),
    ...value.reads.map(contextReadRetention),
    value.auxiliary ? contextAuxiliaryRetention(value.auxiliary) : undefined,
  );
}
export function contextJobEventRetention(type: string, raw: unknown) {
  if (type === 'ContextManagementPaused') {
    retainedCommitDetail(raw, z.strictObject({ runId: Id, jobId: Id }));
    return retentionResult();
  }
  if (type === 'MemoryMaintenanceFailed') {
    z.strictObject({ message: Text.max(512) }).parse(raw);
    return retentionResult();
  }
  if (type === 'MemoryMaintenanceCompleted') {
    const value = z
      .strictObject({ jobId: Id, eventCutoff: Count, receipts: z.unknown(), proposalHash: Hash })
      .parse(raw);
    return combineRetention(
      retentionResult(referencedArtifacts(value, [['proposalHash', 'context-manager-proposal']])),
      userMemoryReceiptRetention(value.receipts, 'task'),
    );
  }
  if (type === 'ContextManagementUnavailable') {
    z.strictObject({ reason: Text }).parse(raw);
    return retentionResult();
  }
  if (type === 'ContextManagementQueued') {
    z.strictObject({ jobId: Id, consumer: ContextConsumerRefSchema }).parse(raw);
    return retentionResult();
  }
  if (type === 'ContextManagementState') {
    z.strictObject({
      jobId: Id,
      state: ContextJobStateSchema,
      reason: Text.nullable(),
      modelCalls: Count,
      readCalls: Count,
      readBytes: Count,
    }).parse(raw);
    return retentionResult();
  }
  return undefined;
}
export function contextReceiptValueRetentionPolicy(raw: unknown) {
  if (
    !raw ||
    typeof raw !== 'object' ||
    Array.isArray(raw) ||
    !('job' in raw) ||
    !('execution' in raw)
  )
    return undefined;
  const value = z
    .strictObject({
      job: ContextJobSchema,
      execution: ModelExecutionRecordSchema.nullable(),
      render: PageRenderSchema.optional(),
    })
    .parse(raw);
  return retentionResult(
    [],
    [],
    [],
    [
      { kind: 'context-job', id: value.job.id, value: value.job, path: 'job' },
      ...(value.execution
        ? [
            {
              kind: 'model-execution',
              id: value.execution.operationId,
              value: value.execution,
              path: 'execution',
            },
          ]
        : []),
    ],
  );
}
