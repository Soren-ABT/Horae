import { z } from 'zod';
import { CandidateAttemptSchema } from '../../contracts/src/candidates.js';
import { ProcedureCardSchema } from '../../contracts/src/procedures.js';
import { contextSourceRetention } from './retention-user-context.js';
import { userMemoryReceiptRetention } from './retention-user-memory-receipts.js';
import { USER_RECORD_FIELDS } from './retention-user-record-fields.js';
import {
  closedObject,
  combineRetention,
  referencedArtifacts,
  retentionResult,
  type UserRetentionResult,
  type RetentionSnapshot,
} from './retention-user-common.js';
const Id = z.string().min(1),
  Hash = z.string().regex(/^[a-f0-9]{64}$/),
  Count = z.number().int().nonnegative();
const objectArray = z.array(z.record(z.string(), z.unknown()));
function snapshots(kind: string, values: unknown[], key = 'id'): RetentionSnapshot[] {
  return values.map((value) => ({
    kind,
    id: Id.parse((value as Record<string, unknown>)[key]),
    value,
  }));
}
function projectRetention(raw: unknown): UserRetentionResult {
  const v = z
    .strictObject({
      projectId: z.string().nullable(),
      entries: objectArray,
      proposals: objectArray,
      omitted: z.array(z.strictObject({ id: Id, reason: z.string() })),
      personal: z.strictObject({ entries: objectArray, proposals: objectArray }),
      authority: z.string().optional(),
      sourceOriginals: z.array(Hash).optional(),
      newObservations: Count.optional(),
      receipts: z.array(z.unknown()).optional(),
    })
    .parse(raw);
  return combineRetention(
    retentionResult(
      referencedArtifacts(v, [['sourceOriginals.*', 'opaque']]),
      [],
      [],
      [
        ...snapshots('project-memory', v.entries),
        ...snapshots('project-memory-proposal', v.proposals, 'proposalId'),
        ...snapshots('personal-memory', v.personal.entries),
        ...snapshots('personal-memory-proposal', v.personal.proposals, 'proposalId'),
      ],
    ),
    ...(v.receipts ?? []).map((raw) => userMemoryReceiptRetention(raw, 'experience')),
  );
}
function feedbackRetention(raw: unknown): UserRetentionResult {
  const v = z
    .strictObject({
      exposures: objectArray,
      applications: objectArray,
      comparisons: z.array(z.unknown()),
      comparisonExperiences: z.array(z.unknown()).optional(),
    })
    .parse(raw);
  const comparisons = v.comparisons.map((raw) => {
    const row = z
      .strictObject({
        id: Id,
        candidateIds: z.array(Id),
        comparable: z.boolean(),
        reason: z.string(),
        uniqueSourceCount: Count,
        uniqueObservationCount: Count,
        independence: z.literal('NOT_ESTABLISHED'),
        commonSourceKeys: z.array(z.string()),
        independenceBasis: z.array(z.string()),
        attempts: z.array(
          z.strictObject({
            candidateId: Id,
            facts: CandidateAttemptSchema.nullable(),
            operationIds: z.array(Id),
            actualCost: z.number().nullable(),
            toolRequestIds: z.array(Id),
            executionJobIds: z.array(Id),
          }),
        ),
        attemptHashes: z.array(Hash.nullable()),
        integration: z.array(
          z.strictObject({
            workspaceRevisionHash: Hash,
            inputManifestHash: Hash,
            status: z.enum(['PASS', 'INCONCLUSIVE', 'REQUIRED']),
            jobId: Id.nullable(),
            receiptArtifactHash: Hash.nullable(),
            sourceCandidateHash: Hash,
            scope: z.string(),
            instruction: z.string(),
          }),
        ),
      })
      .parse(raw);
    return retentionResult(
      referencedArtifacts(row, [
        ['attemptHashes.*', 'candidate-attempt'],
        ['attempts.*.facts.startWorkspaceRevisionHash', 'workspace-revision'],
        ['attempts.*.facts.modelBindingHash', 'opaque'],
        ['attempts.*.facts.policyHash', 'harness-policy'],
        ['attempts.*.facts.contextArtifactHash', 'user-context'],
        ['integration.*.workspaceRevisionHash', 'workspace-revision'],
        ['integration.*.inputManifestHash', 'project-manifest'],
        ['integration.*.receiptArtifactHash', 'execution-result'],
        ['integration.*.sourceCandidateHash', 'model-output'],
      ]),
    );
  });
  const experiences = (v.comparisonExperiences ?? []).map((raw) => {
    const row = z
      .strictObject({
        prediction: z.record(z.string(), z.unknown()),
        results: objectArray,
        uniqueObservationCount: Count,
        independentConfirmations: Count,
        confirmations: z.array(
          z.strictObject({ taskId: Id, trialId: Id, receiptHash: Hash, status: z.string() }),
        ),
        reuseStatus: z.enum([
          'REVALIDATE_CHANGED_CONDITIONS',
          'CONFIRMED_IN_RECORDED_CONDITIONS',
          'PENDING_CONFIRMATION',
        ]),
        instruction: z.string(),
      })
      .parse(raw);
    return retentionResult(
      referencedArtifacts(row, [['confirmations.*.receiptHash', 'evaluation-trial-receipt']]),
      [],
      [],
      [
        ...snapshots('memory-comparison-prediction', [row.prediction], 'artifactHash'),
        ...snapshots('memory-comparison-result', row.results, 'artifactHash'),
      ],
    );
  });
  return combineRetention(
    retentionResult(
      [],
      [],
      [],
      [
        ...snapshots('memory-exposure', v.exposures),
        ...snapshots('memory-application', v.applications),
      ],
    ),
    ...comparisons,
    ...experiences,
  );
}
function procedureDetailRetention(raw: unknown): UserRetentionResult {
  const row = closedObject(raw, USER_RECORD_FIELDS.procedure + ' history', 'procedure-detail');
  const history = z.array(z.record(z.string(), z.unknown())).parse(row.history);
  for (const item of history)
    closedObject(
      item,
      USER_RECORD_FIELDS['procedure-application'] +
        ' execution resultHash receiptHash validation checks semantic cost',
      'procedure-history',
    );
  const body = Object.fromEntries(Object.entries(row).filter(([key]) => key !== 'history'));
  return retentionResult(
    [
      ...referencedArtifacts(row, [
        ['history.*.version', 'procedure-definition'],
        ['history.*.validationCaseHash', 'procedure-validation-case'],
        ['history.*.originalCall.arguments.inputs.*.version', 'opaque'],
        ['history.*.resultHash', 'execution-result'],
        ['history.*.receiptHash', 'user-tool-receipt'],
        ['history.*.validation.artifactManifestHash', 'execution-manifest'],
        ['history.*.semantic.procedureVersion', 'procedure-definition'],
        ['history.*.semantic.outputManifestHash', 'execution-manifest'],
      ]),
    ],
    [],
    [],
    snapshots('procedure', [body], 'version'),
  );
}
export function runtimeLearningReceiptRetention(raw: unknown): UserRetentionResult | undefined {
  if (
    !raw ||
    typeof raw !== 'object' ||
    Array.isArray(raw) ||
    !('currentPolicyHash' in raw) ||
    !('policies' in raw)
  )
    return undefined;
  const v = z
    .strictObject({
      taskId: Id,
      revision: Count,
      currentPolicyHash: Hash.nullable(),
      nextPolicyHash: Hash.nullable(),
      policies: objectArray,
      project: z.unknown(),
      sharedMemories: objectArray.optional(),
      memoryFeedback: z.unknown().optional(),
      memories: objectArray.optional(),
      maintenance: z
        .array(
          z.strictObject({
            id: Id,
            state: z.string(),
            reason: z.string().nullable(),
            calls: Count,
            allocation: Count,
            eventCutoff: Count,
          }),
        )
        .optional(),
      procedures: z
        .array(
          ProcedureCardSchema.pick({
            version: true,
            title: true,
            conditions: true,
            state: true,
            validationLevel: true,
          }),
        )
        .optional(),
      costs: z
        .strictObject({
          unit: z.string(),
          solving: z.number(),
          memoryMaintenance: z.number(),
          offlineSearch: z.number(),
        })
        .optional(),
      trace: z.array(z.strictObject({ sequence: Count, type: Id, payload: z.unknown() })),
      sourceDetail: z
        .strictObject({
          source: z.unknown(),
          content: z.string(),
          offsetBytes: Count,
          totalBytes: Count,
          nextOffsetBytes: Count.nullable(),
        })
        .optional(),
      procedureDetail: z.unknown().optional(),
      procedureCase: z
        .strictObject({ caseHash: Hash, expected: z.enum(['PASS', 'REJECT']), family: Id })
        .optional(),
    })
    .parse(raw);
  const result = combineRetention(
    retentionResult(
      referencedArtifacts(v, [
        ['currentPolicyHash', 'harness-policy'],
        ['nextPolicyHash', 'harness-policy'],
        ['procedures.*.version', 'procedure-definition'],
        ['procedureCase.caseHash', 'procedure-validation-case'],
      ]),
      [],
      [],
      [
        ...snapshots('harness-policy', v.policies, 'hash'),
        ...snapshots('task-memory', v.memories ?? []),
        ...snapshots('project-memory', v.sharedMemories ?? []),
      ],
    ),
    projectRetention(v.project),
    v.memoryFeedback ? feedbackRetention(v.memoryFeedback) : undefined,
    v.sourceDetail ? contextSourceRetention(v.sourceDetail.source) : undefined,
    v.procedureDetail ? procedureDetailRetention(v.procedureDetail) : undefined,
  );
  return {
    ...result,
    historicalEvents: v.trace.map((row) => ({ type: row.type, payload: row.payload })),
  };
}
