import { z } from 'zod';
import { retainedCommitDetail } from './retention-commit.js';
import { userMemoryReceiptRetention } from './retention-user-memory-receipts.js';
import { MemoryControlSchema } from '../../contracts/src/memory-control.js';
import {
  referencedArtifacts,
  retentionResult,
  type UserRetentionResult,
} from './retention-user-common.js';
const Id = z.string().min(1),
  Hash = z.string().regex(/^[a-f0-9]{64}$/),
  Count = z.number().int().nonnegative();
const direct: Record<string, z.ZodType> = {
  TaskMemoryProposed: z.strictObject({
    scopeId: Id.nullable(),
    operationId: Id,
    receipts: z.array(z.unknown()),
  }),
  ProjectExperienceActions: z.strictObject({
    scopeId: Id.nullable(),
    operationId: Id,
    receipts: z.array(z.unknown()),
  }),
  ProjectExperienceProposed: z.strictObject({
    proposalId: Id,
    memoryVersion: Hash,
    scopeId: Id.nullable(),
  }),
  PersonalExperienceProposed: z.strictObject({ proposalId: Id, memoryVersion: Hash }),
  ProjectExperienceCommitted: z.strictObject({
    id: Id,
    status: z.enum(['PROPOSED', 'ACTIVE', 'REJECTED', 'CONFLICTED', 'RETIRED']),
    proposalId: Id,
  }),
  PersonalExperienceCommitted: z.strictObject({
    id: Id,
    status: z.enum(['PROPOSED', 'ACTIVE', 'REJECTED', 'CONFLICTED', 'RETIRED']),
    proposalId: Id,
  }),
  CrossProjectMemoryDiscovered: z.strictObject({
    key: Hash,
    scopeId: Id.nullable(),
    ids: z.array(Id),
  }),
  MemoryTransferFeedbackReceived: z.strictObject({ applicationId: Id, consumerTaskId: Id }),
  MemoryApplicationsRecorded: z.strictObject({
    operationId: Id,
    scopeId: Id.nullable(),
    receipts: z.array(
      z.union([
        z.strictObject({ status: z.enum(['RECORDED', 'FEEDBACK_RECORDED']), id: Id }),
        z.strictObject({ status: z.literal('SOURCE_NOT_LOADED') }),
      ]),
    ),
  }),
  MemoryMaintenanceQueued: z.strictObject({ jobId: Id, eventCutoff: Count, allocation: Count }),
  ComparisonPredicted: z.strictObject({ comparisonId: Id, artifactHash: Hash, operationId: Id }),
  ProcedureProposed: z.strictObject({ version: Hash, scopeId: Id.nullable() }),
  ProcedurePublished: z.strictObject({
    version: Hash,
    requests: z.array(Id),
    negativeRequest: Id,
    checkerHash: Hash,
  }),
  ProcedureValidationCaseRegistered: z.strictObject({
    caseHash: Hash,
    version: Hash,
    expected: z.enum(['PASS', 'REJECT']),
  }),
};
const commit: Record<string, z.ZodType> = {
  UserNextRunPolicySelected: z.strictObject({ policyHash: Hash }),
  MemoryControlApplied: z.strictObject({ action: MemoryControlSchema.shape.action }),
  UserExperienceReviewed: z.strictObject({
    action: z.enum(['ACCEPT', 'REJECT', 'PROPOSE', 'RETIRE']),
    receipt: z.unknown(),
  }),
};
export function userMemoryEventRetention(
  type: string,
  raw: unknown,
): UserRetentionResult | undefined {
  const schema = direct[type] ?? commit[type];
  if (!schema) return undefined;
  const value = (commit[type] ? retainedCommitDetail(raw, schema) : schema.parse(raw)) as Record<
    string,
    unknown
  >;
  if (type === 'TaskMemoryProposed') return userMemoryReceiptRetention(value.receipts, 'task');
  if (type === 'ProjectExperienceActions')
    return userMemoryReceiptRetention(value.receipts, 'experience');
  if (type === 'UserExperienceReviewed')
    return userMemoryReceiptRetention(value.receipt, 'experience');
  const references =
    type === 'ProjectExperienceProposed' || type === 'PersonalExperienceProposed'
      ? ([['memoryVersion', 'task-memory-version']] as const)
      : type === 'ComparisonPredicted'
        ? ([['artifactHash', 'comparison-prediction']] as const)
        : type === 'ProcedureProposed' || type === 'ProcedurePublished'
          ? ([['version', 'procedure-definition']] as const)
          : type === 'ProcedureValidationCaseRegistered'
            ? ([
                ['caseHash', 'procedure-validation-case'],
                ['version', 'procedure-definition'],
              ] as const)
            : type === 'UserNextRunPolicySelected'
              ? ([['policyHash', 'harness-policy']] as const)
              : type === 'MemoryControlApplied'
                ? ([
                    ['action.expectedVersion', 'memory-source'],
                    ['action.version', 'procedure-definition'],
                    ['action.memoryVersion', 'task-memory-version'],
                    ['action.validation.call.arguments.version', 'procedure-definition'],
                    ['action.validation.call.arguments.inputs.*.version', 'opaque'],
                    ['action.validation.expectedArtifacts.*.artifactHash', 'opaque'],
                  ] as const)
                : [];
  return retentionResult(referencedArtifacts(value, references));
}
