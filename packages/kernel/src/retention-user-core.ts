import { z } from 'zod';
import { FileDeliveryStatusSchema } from '../../contracts/src/file-delivery.js';
import {
  GlobalMemoryProfileSchema,
  GlobalMemoryScopeSchema,
} from '../../contracts/src/global-memory.js';
import { IdentifierSchema } from '../../contracts/src/index.js';
import { ReasoningRequestRejectionSchema } from '../../contracts/src/reasoning-assist.js';
import {
  ModelExecutionRecordSchema,
  ModelRequestArtifactSchema,
  RealModelBindingSchema,
} from '../../contracts/src/model-execution.js';
import {
  WorkProposalSchema,
  ToolCapabilityManifestSchema,
  UserTaskHandoffSchema,
  SubmitUserMessageInputSchema,
} from '../../contracts/src/user-task.js';
import { AttachmentSelectionSchema } from '../../contracts/src/attachments.js';
import { TaskRuntimeBindingSchema } from '../../contracts/src/runtime.js';
import { ConnectionRecordSchema } from '../../contracts/src/connections.js';
import { USER_RECORD_FIELDS } from './retention-user-record-fields.js';
import {
  applyUserRecordRule,
  closedObject,
  combineRetention,
  referencedArtifacts,
  retentionEdge,
  retentionResult,
  type UserRecordRule,
  type UserRetentionResult,
} from './retention-user-common.js';
import { knowledgeBindingRetention } from './retention-user-knowledge.js';
import { CandidateAttemptSchema } from '../../contracts/src/candidates.js';
import { WorkspaceCheckpointSchema } from '../../contracts/src/session-rewind.js';
import { submissionReceiptRetention } from './retention-user-receipts.js';
import { parseEnvelope } from './proposal-parse.js';
import { toolCallRetention } from './retention-user-tools.js';

const recallRefs = [
  ['recallSources.*.expectedArtifactHash', 'opaque'],
  ['recallStages.*.expectedArtifactHash', 'model-output'],
] as const;
const candidateRefs = [['candidate.artifactHash', 'model-output']] as const;
function inbox(value: Record<string, unknown>): UserRetentionResult {
  z.number().int().positive().optional().parse(value.queuePosition);
  IdentifierSchema.nullable().optional().parse(value.queuePredecessorId);
  const { message: _message, ...requestFields } = SubmitUserMessageInputSchema.shape;
  const request = z
    .strictObject({ ...requestFields, message: z.string().optional() })
    .parse(value.request);
  const receipt = closedObject(
    value.receipt,
    'attachments submissionId taskId sequence predecessorId enqueuedAt intent status reason messageArtifactHash runPolicy messageExcerpt messageTruncated admitted applied',
    'submission-receipt',
  );
  z.string().min(1).parse(receipt.submissionId);
  const result = retentionResult([
    retentionEdge(receipt.messageArtifactHash, 'opaque', 'receipt.messageArtifactHash'),
  ]);
  return combineRetention(
    submissionReceiptRetention(receipt),
    result,
    retentionResult([
      ...(request.attachments ?? []).map((item, index) =>
        retentionEdge(
          item.manifestHash,
          'attachment-manifest',
          `request.attachments[${index}].manifestHash`,
        ),
      ),
      ...(z.array(AttachmentSelectionSchema).optional().parse(receipt.attachments) ?? []).map(
        (item, index) =>
          retentionEdge(
            item.manifestHash,
            'attachment-manifest',
            `receipt.attachments[${index}].manifestHash`,
          ),
      ),
    ]),
  );
}
function rule(
  kind: string,
  references: UserRecordRule['references'] = [],
  inspect?: UserRecordRule['inspect'],
): UserRecordRule {
  return { fields: USER_RECORD_FIELDS[kind]!, references, ...(inspect ? { inspect } : {}) };
}
const rules: Record<string, UserRecordRule> = {
  'global-memory-profile': rule('global-memory-profile', [], (v) => {
    GlobalMemoryProfileSchema.parse(v);
    return retentionResult();
  }),
  'global-memory-scope': rule('global-memory-scope', [], (v) => {
    GlobalMemoryScopeSchema.parse(v);
    return retentionResult();
  }),
  'agentmd-profile': rule('agentmd-profile', [
    ['builtin.hash', 'opaque'],
    ['personal.hash', 'opaque'],
  ]),
  'agentmd-run': rule('agentmd-run', [['sources.*.hash', 'opaque']]),
  'user-root': rule('user-root', [], (v) => {
    RealModelBindingSchema.parse(v.modelBinding);
    return retentionResult();
  }),
  'user-state': rule(
    'user-state',
    [
      ...recallRefs,
      ...candidateRefs,
      ['architectureHandoffHash', 'runtime-handoff'],
      ['rootWorkspaceCheckpoint.revisionHash', 'workspace-revision'],
    ],
    (value) => {
      WorkspaceCheckpointSchema.optional().parse(value.rootWorkspaceCheckpoint);
      ReasoningRequestRejectionSchema.optional().parse(value.lastReasoningRejection);
      z.strictObject({
        inputVersion: z.number().int(),
        contractVersion: z.number().int(),
        ordinal: z.number().int(),
      })
        .optional()
        .parse(value.dialogueAttributionCorrection);
      return retentionResult();
    },
  ),
  'user-run': {
    ...rule('user-run', [], (v) => {
      z.strictObject({ scheduledRunId: IdentifierSchema, at: z.iso.datetime() })
        .optional()
        .parse(v.scheduledDeadline);
      return retentionResult();
    }),
    recordLinks: [
      ['previousRunId', 'user-run'],
      ['scheduledDeadline.scheduledRunId', 'scheduled-run'],
    ],
  },
  'user-turn': rule('user-turn', [
    ['contextArtifactHash', 'user-context'],
    ['requestArtifactHash', 'model-request'],
    ['responseArtifactHash', 'model-output'],
    ['capabilityManifestHash', 'capability-manifest'],
    ['reasoningAdvisory.reportArtifactHash', 'reasoning-report'],
    ['reasoningAdvisory.candidateArtifactHash', 'model-output'],
    ['reasoning.execution.configArtifactHash', 'reasoning-execution-config'],
    ['reasoning.dialogue.snapshotHash', 'reasoning-dialogue-history'],
  ]),
  'user-message': rule(
    'user-message',
    [
      ['artifactHash', 'opaque'],
      ['attachments.*.artifactHash', 'attachment-association'],
      ['attachments.*.selections.*.manifestHash', 'attachment-manifest'],
      ['attachments.*.items.*.originalHash', 'opaque'],
      ['attachments.*.items.*.document.artifactHash', 'opaque'],
      ['attachments.*.items.*.document.origin.originalHash', 'opaque'],
      ['attachments.*.items.*.document.origin.extractionHash', 'pdf-extraction'],
      ['attachments.*.items.*.binding.generationHash', 'knowledge-generation'],
      ['workspaceCheckpoint.revisionHash', 'workspace-revision'],
    ],
    (value) => {
      WorkspaceCheckpointSchema.optional().parse(value.workspaceCheckpoint);
      FileDeliveryStatusSchema.optional().parse(value.fileDelivery);
      return retentionResult();
    },
  ),
  'user-inbox': rule('user-inbox', [], inbox),
  'user-inbox-outbox': rule('user-inbox-outbox'),
  'user-question': rule('user-question'),
  'user-tool-budget': rule('user-tool-budget'),
  'model-execution': rule(
    'model-execution',
    [
      ['requestArtifactHash', 'model-request'],
      ['contextArtifactHash', 'user-context'],
      ['request.images.*.artifactHash', 'opaque'],
      ['attemptHash', 'candidate-attempt'],
    ],
    (value) => {
      ModelExecutionRecordSchema.parse(value);
      return retentionResult();
    },
  ),
  'model-result': rule('model-result', [
    ['streamArtifactHash', 'opaque'],
    ['candidateArtifactHash', 'model-output'],
    ['responseArtifactHash', 'opaque'],
    ['partialResponseArtifactHash', 'opaque'],
    ['nativeCompletionHash', 'opaque'],
  ]),
  'model-task-plan': rule('model-task-plan'),
  'native-pending': rule('native-pending', [['promptHash', 'opaque']]),
  'native-session': rule('native-session', [
    ['turns.*.promptHash', 'opaque'],
    ['turns.*.completionHash', 'opaque'],
  ]),
  connection: rule('connection', [], (value) => {
    ConnectionRecordSchema.parse(value);
    return retentionResult();
  }),
  'connection-history': rule('connection-history', [], (value) => {
    ConnectionRecordSchema.parse(value);
    return retentionResult();
  }),
  'candidate-attempt': rule('candidate-attempt', [
    ['artifactHash', 'candidate-attempt'],
    ['startWorkspaceRevisionHash', 'workspace-revision'],
    ['modelBindingHash', 'opaque'],
    ['policyHash', 'harness-policy'],
    ['contextArtifactHash', 'user-context'],
  ]),
  'candidate-version': rule(
    'candidate-version',
    [
      ['artifactHash', 'model-output'],
      ['attemptHash', 'candidate-attempt'],
      ['workspaceRevisionHash', 'workspace-revision'],
      ['dossierRef.artifactHash', 'research-dossier'],
    ],
    (value) => {
      const entries = z
        .array(
          z.strictObject({
            kind: z.enum([
              'procedure',
              'candidate',
              'memory',
              'memory-case',
              'project-memory',
              'personal-memory',
            ]),
            id: z.string(),
            version: z.string().regex(/^[a-f0-9]{64}$/),
          }),
        )
        .parse(value.readSet);
      return retentionResult(
        entries.map((entry, index) =>
          retentionEdge(
            entry.version,
            entry.kind === 'procedure'
              ? 'procedure-definition'
              : entry.kind === 'candidate'
                ? 'model-output'
                : 'memory-source',
            `readSet[${index}].version`,
          ),
        ),
      );
    },
  ),
  'candidate-incumbent': {
    ...rule('candidate-incumbent'),
    recordLinks: [['candidateId', 'candidate-version']],
  },
  'candidate-selection': rule('candidate-selection', [['artifactHash', 'model-output']]),
  'user-handoff': rule('user-handoff', [['artifactHash', 'user-handoff' as never]], (value) => {
    UserTaskHandoffSchema.parse(value);
    return retentionResult();
  }),
  'user-collaboration': rule('user-collaboration', [
    ['configArtifactHash', 'collaboration-config' as never],
    ['state.candidate.artifactHash', 'model-output'],
    ['state.review.artifactHash', 'model-output'],
  ]),
  'user-collaboration-stage': rule('user-collaboration-stage', [
    ['artifactHash', 'model-output'],
    ['stageArtifactHash', 'collaboration-stage' as never],
  ]),
  'human-review': rule('human-review', [
    ['artifactHash', 'model-output'],
    ['unverifiedReasoningReportHashes.*', 'reasoning-report'],
    ['researchDelivery.policyArtifactHash', 'research-policy'],
    ['researchDelivery.dossier.artifactHash', 'research-dossier'],
    ['researchDelivery.checkArtifactHash', 'research-check'],
    ['researchDelivery.candidateArtifactHash', 'model-output'],
  ]),
  'artifact-export': rule('artifact-export', [['artifactHash', 'opaque']]),
  'task-runtime': rule('task-runtime', [['policyArtifactHash', 'runtime-policy']], (value) => {
    TaskRuntimeBindingSchema.parse(value);
    return retentionResult();
  }),
  'single-runtime': rule('single-runtime'),
  'ultra-runtime': rule('ultra-runtime'),
  'runtime-object': rule('runtime-object', [['ref.version', 'opaque']]),
  'runtime-switch': rule('runtime-switch', [
    ['snapshotHash', 'task-resource-snapshot'],
    ['policyHash', 'harness-policy'],
    ['handoffHash', 'runtime-handoff'],
  ]),
  'runtime-switch-current': rule('runtime-switch-current', [
    ['snapshotHash', 'task-resource-snapshot'],
    ['policyHash', 'harness-policy'],
    ['handoffHash', 'runtime-handoff'],
  ]),
  'runtime-controller-archive': rule('runtime-controller-archive', [
    ['binding.policyArtifactHash', 'runtime-policy'],
    ['handoffHash', 'runtime-handoff'],
  ]),
  'runtime-deferred-review': rule('runtime-deferred-review'),
  'runtime-run-policy': rule('runtime-run-policy', [['policyHash', 'harness-policy']]),
  'tool-surface-expansion': rule('tool-surface-expansion'),
};
export const USER_CORE_RECORD_KINDS = Object.freeze(Object.keys(rules));
export function userCoreRecordRetention(
  kind: string,
  id: string,
  raw: unknown,
): UserRetentionResult | undefined {
  const rule = rules[kind];
  return rule ? applyUserRecordRule(kind, id, raw, rule) : undefined;
}

/** Canonical proposal artifacts and untrusted raw model output deliberately have distinct formats. */
export function workProposalRetention(raw: unknown): UserRetentionResult {
  const value = WorkProposalSchema.parse(raw);
  const edges = referencedArtifacts(value, [
    ...recallRefs,
    ['recallReasoningStages.*.expectedArtifactHash', 'model-output'],
    ['knowledgeTarget.generationHash', 'knowledge-generation'],
    ['toolKnowledgeTargets.*.generationHash', 'knowledge-generation'],
    ['review.candidateArtifactHash', 'model-output'],
    ['reviewResponse.reviewArtifactHash', 'model-output'],
    ['researchDossierRef.artifactHash', 'research-dossier'],
    ['reasoningDisposition.reportArtifactHash', 'reasoning-report'],
    ['memoryUpdates.*.sources.*.artifactHash', 'opaque'],
    ['memoryUpdates.*.expectedVersion', 'task-memory-version'],
    ['memoryUpdates.*.details.procedureHash', 'procedure-definition'],
    ['procedureDeclines.*.version', 'procedure-definition'],
    ['memoryUpdates.*.details.bindings.*.sourceHashes.*', 'opaque'],
    ['memoryUpdates.*.details.relations.*.version', 'memory-source'],
    ['memoryUpdates.*.details.preference.statedBySourceHash', 'opaque'],
    ['memoryApplications.*.version', 'memory-source'],
    ['memoryFeedback.*.sourceHashes.*', 'opaque'],
    ['experienceActions.*.expectedVersion', 'memory-source'],
    ['experienceActions.*.proposalHash', 'experience-memory'],
    ['experienceActions.*.memoryVersion', 'task-memory-version'],
    ['procedureProposals.*.sourceHashes.*', 'opaque'],
    ['coordination.plan.expectedVersion', 'work-plan'],
    ['coordination.plan.inputs.*.artifactHash', 'opaque'],
    ['coordination.plan.works.*.inputVersions.*.artifactHash', 'opaque'],
    ['coordination.plan.premises.*.witnessHashes.*', 'opaque'],
    ['coordination.plan.composition.*.checkerHash', 'opaque'],
    ['coordination.plan.objective.checkerHash', 'opaque'],
    ['coordination.validation.*.version', 'opaque'],
    ['cluster.packet.planVersion', 'work-plan'],
    ['cluster.packet.inputVersions.*.artifactHash', 'opaque'],
    ['cluster.packet.artifactHashes.*', 'opaque'],
    ['cluster.merge.candidateArtifactHash', 'model-output'],
  ]);
  const checkpoint = (value as { cluster?: { handoff?: { checkpoint?: unknown } } }).cluster
    ?.handoff?.checkpoint;
  if (checkpoint && typeof checkpoint === 'object')
    edges.push(
      ...referencedArtifacts(checkpoint, [
        ['workspaceRevisionHash', 'workspace-revision'],
        ['artifactHashes.*', 'opaque'],
      ]),
    );
  return combineRetention(
    retentionResult(edges),
    value.tool ? toolCallRetention(value.tool) : undefined,
    ...(value.toolBatch ?? []).map(toolCallRetention),
  );
}
export function userCoreArtifactRetention(
  format: string,
  raw: unknown,
): UserRetentionResult | undefined {
  if (format === 'model-request') {
    const value = ModelRequestArtifactSchema.parse(raw);
    return retentionResult(
      referencedArtifacts(value, [
        ['contextArtifactHash', 'user-context'],
        ['request.images.*.artifactHash', 'opaque'],
        ['request.video.artifactHash', 'opaque'],
        ['request.video.frames.*.artifactHash', 'opaque'],
      ]),
    );
  }
  if (format === 'model-output') {
    if (typeof raw === 'string') {
      const parsed = parseEnvelope(raw, (value) => WorkProposalSchema.safeParse(value));
      return parsed.ok && parsed.value ? workProposalRetention(parsed.value) : retentionResult();
    }
    const parsed = WorkProposalSchema.safeParse(raw);
    // The actor treats malformed envelopes as prose, with no artifact-dereference authority.
    return parsed.success ? workProposalRetention(parsed.data) : retentionResult();
  }
  if (format === 'work-proposal') return workProposalRetention(raw);
  if (format === 'capability-manifest') {
    const value = ToolCapabilityManifestSchema.parse(raw);
    return combineRetention(
      retentionResult(
        referencedArtifacts(value, [
          ['manifestHash', 'project-manifest'],
          ['revisionHash', 'workspace-revision'],
          ['research.policyArtifactHash', 'research-policy'],
        ]),
      ),
      value.knowledge ? knowledgeBindingRetention(value.knowledge, 'knowledge') : undefined,
      ...(value.knowledgeBindings ?? []).map((binding, index) =>
        knowledgeBindingRetention(binding, `knowledgeBindings[${index}]`),
      ),
    );
  }
  if (format === 'candidate-attempt') {
    const value = CandidateAttemptSchema.parse(raw);
    return retentionResult(
      referencedArtifacts(value, [
        ['startWorkspaceRevisionHash', 'workspace-revision'],
        ['modelBindingHash', 'opaque'],
        ['policyHash', 'harness-policy'],
        ['contextArtifactHash', 'user-context'],
      ]),
    );
  }
  if (format === 'runtime-policy') {
    if ((raw as { version?: unknown } | null)?.version !== 1) return undefined;
    z.strictObject({
      version: z.literal(1),
      architecture: z.enum(['SINGLE', 'ULTRA']),
      context: z.literal('source-bound-continuous-v1'),
      scheduler: z.enum(['continuous-v1', 'dependency-budget-v1']),
      acceptance: z.enum(['human-review', 'delivery']),
    }).parse(raw);
    return retentionResult();
  }
  return undefined;
}
