import { z } from 'zod';
import { CollaborationSlotSchema } from '../../contracts/src/collaboration.js';
import { FrontierSchema } from '../../contracts/src/index.js';
import { RecallKnowledgeInputSchema } from '../../contracts/src/attachments.js';
import { WorkProposalSchema } from '../../contracts/src/user-task.js';
import { SinglePhaseSchema } from '../../contracts/src/runtime.js';
import { KnowledgeBindingSchema } from '../../contracts/src/knowledge.js';
import {
  ClusterHandoffCheckpointSchema,
  ClusterResourcePolicySchema,
  ClusterRoleInputSchema,
  ClusterScopeStateSchema,
  ClusterTaskPacketSchema,
  ClusterToolNameSchema,
} from '../../contracts/src/cluster.js';
import { Count, Hash, Id, Text, link, refs, result } from './retention-execution-types.js';
import { knowledgeBindingRetention } from './retention-user-knowledge.js';
import { CLUSTER_TEXT_MESSAGE_TYPES } from './retention-execution-cluster-messages.js';
import { referencedArtifacts } from './retention-user-common.js';

const Candidate = z.strictObject({
  artifactHash: Hash,
  operationId: Id,
  turnId: Id,
  scopeEpoch: Count,
  workspaceRevisionHash: Hash.nullable(),
});
const Resolution = z.strictObject({
  candidateArtifactHash: Hash,
  disposition: z.enum(['INCLUDE', 'REJECT', 'DEFER']),
  reason: Text,
});
const Waiting = z.strictObject({
  scopeIds: z.array(Id),
  mode: z.enum(['any', 'all']),
  afterSequence: Count,
});
const Slot = CollaborationSlotSchema;
const Role = ClusterRoleInputSchema.omit({ model: true }).extend({ slot: Slot });
const Plan = z.strictObject({
  id: Id,
  taskId: Id,
  revision: Count,
  strategy: z.enum(['DELEGATED', 'ULTRA']),
  resourcePolicy: ClusterResourcePolicySchema.optional(),
  state: z.enum(['ACTIVE', 'PAUSED', 'CANCELLED', 'DISABLED']),
  inputVersion: Count,
  contractVersion: Count,
  authorizationVersion: Count,
  ownerEpoch: Count,
  runtimeOwnerEpoch: Count,
  configArtifactHash: Hash,
  roles: z.array(Role),
  primary: Slot,
  maxActive: Count,
  maxScopes: Count,
  maxDepth: Count,
  maxTurnsPerScope: Count,
  providerConcurrency: z.strictObject({ openai: Count, anthropic: Count, google: Count }),
  protectedRootTurns: Count,
  rootWaiting: Waiting.nullable(),
  rootInboxCursor: Count,
  nextSequence: Count,
});
const Selection = z.strictObject({
  candidateId: Id,
  artifactHash: Hash,
  workspaceRevisionHash: Hash.nullable(),
});
const Dependency = z.strictObject({
  id: Id,
  producerScopeId: Id,
  consumerScopeId: Id,
  requiredGate: z.enum(['DRAFT', 'STRUCTURED', 'VERIFIED']),
  objectType: z.enum(['work-proposal', 'workspace']),
  requiredConditionIds: z.array(Id),
  selectedObject: Selection.nullable(),
  consumedByOperationId: Id.nullable(),
});
const LocalRecall = z.strictObject({
  history: WorkProposalSchema.shape.history,
  recallMessageIds: WorkProposalSchema.shape.recallMessageIds,
  recallToolRequestIds: WorkProposalSchema.shape.recallToolRequestIds,
  recallStages: WorkProposalSchema.shape.recallStages,
  recallSources: WorkProposalSchema.shape.recallSources,
});
const Scope = z.strictObject({
  id: Id,
  taskId: Id,
  planId: Id,
  parentId: Id,
  roleId: Id,
  epoch: Count,
  depth: Count,
  state: ClusterScopeStateSchema,
  reason: Text.nullable(),
  slot: Slot,
  routeDecisionId: Id.optional(),
  handoffCheckpointHash: Hash.optional(),
  reasoningWait: z.strictObject({ workUnitId: Id, epoch: Count, premiseVersion: Hash }).optional(),
  reviewOf: z.strictObject({ scopeId: Id, candidateArtifactHash: Hash }).optional(),
  packet: ClusterTaskPacketSchema,
  packetArtifactHash: Hash,
  knowledgeScopeArtifactHash: Hash.optional(),
  recallKnowledge: RecallKnowledgeInputSchema.optional(),
  knowledgeRecallReset: z
    .enum(['KNOWLEDGE_CATALOG_CHANGED', 'INVALID_KNOWLEDGE_CURSOR'])
    .optional(),
  allowedTools: z.array(ClusterToolNameSchema),
  writePaths: z.array(Text),
  canSpawn: z.boolean(),
  dependencies: z.array(Id),
  waiting: Waiting.nullable(),
  maxTurns: Count,
  turnsAllocated: Count,
  turnsYieldedBeforeRelease: Count.optional(),
  budgetMicroUsd: Count,
  inboxCursor: Count,
  frontier: FrontierSchema.nullable(),
  candidate: Candidate.nullable(),
  resolution: Resolution.nullable(),
  baseWorkspaceRevisionHash: Hash.nullable(),
  workspaceRevisionHash: Hash.nullable(),
  pendingJobId: Id.nullable(),
  pendingContextJobId: Id.optional(),
  contextManagementRunnable: z.boolean().optional(),
  pendingToolRequestId: Id.nullable(),
  knowledgeToolRunnable: z.boolean().optional(),
  usage: z.strictObject({ spent: Count, reserved: Count, unknown: Count }).optional(),
  contextViewId: Id.optional(),
  localPhase: SinglePhaseSchema.optional(),
  localRecall: LocalRecall.optional(),
  dependencyEdges: z.array(Dependency).optional(),
  estimatedRemainingTurns: Count.optional(),
  readySequence: Count.optional(),
  sessionId: Id.optional(),
  toolBatch: z
    .strictObject({ turnId: Id, proposalArtifactHash: Hash, nextIndex: Count, scopeEpoch: Count })
    .optional(),
});
const Turn = z.strictObject({
  dependencySelections: z.array(Selection.extend({ edgeId: Id })).optional(),
  callIndex: Count.optional(),
  id: Id,
  taskId: Id,
  planId: Id,
  scopeId: Id,
  scopeEpoch: Count,
  ownerEpoch: Count,
  runtimeOwnerEpoch: Count,
  inputVersion: Count,
  contractVersion: Count,
  authorizationVersion: Count,
  ordinal: Count,
  operationId: Id,
  contextArtifactHash: Hash,
  requestArtifactHash: Hash,
  responseArtifactHash: Hash.nullable(),
  observed: z.boolean(),
  messageCursor: Count,
  dialogueReportWorkUnitId: Id.optional(),
  legacyDialogueReportWorkUnitId: Id.optional(),
  status: z.enum(['ADMITTED', 'DISPATCHED', 'SETTLED', 'SUPERSEDED']),
});
const Message = z.strictObject({
  id: Id,
  taskId: Id,
  planId: Id,
  sequence: Count,
  from: Id,
  to: Id,
  type: Id,
  artifactHash: Hash,
  scopeEpoch: Count,
  inputVersion: Count,
  contractVersion: Count,
  authorizationVersion: Count,
  status: z.enum(['RECEIVED', 'APPLIED', 'PENDING']),
});
const PendingTool = z.strictObject({
  taskId: Id,
  planId: Id,
  scopeId: Id,
  scopeEpoch: Count,
  turnId: Id,
  callIndex: Count.optional(),
  proposalArtifactHash: Hash,
  state: z.enum(['PENDING', 'APPLIED', 'DENIED', 'STALE']),
});
const KnowledgeScope = z.strictObject({
  taskId: Id,
  planId: Id,
  scopeId: Id,
  bindings: z.array(z.unknown()),
});
const RebasedConfig = z.strictObject({
  version: z.literal(1),
  kind: z.enum(['cluster-generation', 'cluster-resource-authorization']),
  previousPlanId: Id,
  previousConfigArtifactHash: Hash,
  id: Id,
  taskId: Id,
  inputVersion: Count,
  contractVersion: Count,
  authorizationVersion: Count,
  roles: z.array(Role),
  primary: Slot,
  resourcePolicy: ClusterResourcePolicySchema.optional(),
  policy: z.strictObject({
    strategy: z.enum(['DELEGATED', 'ULTRA']),
    maxActive: Count,
    maxScopes: Count,
    maxDepth: Count,
    maxTurnsPerScope: Count,
    providerConcurrency: Plan.shape.providerConcurrency,
    protectedRootTurns: Count,
  }),
});

function packetEdges(value: z.infer<typeof ClusterTaskPacketSchema>) {
  return [
    ...refs(value.planVersion, 'work-plan', 'planVersion'),
    ...(value.inputVersions ?? []).flatMap((input, index) =>
      refs(input.artifactHash, 'opaque', `inputVersions[${index}].artifactHash`),
    ),
    ...value.artifactHashes.flatMap((hash, index) =>
      refs(hash, 'opaque', `artifactHashes[${index}]`),
    ),
  ];
}
function candidateEdges(value: z.infer<typeof Candidate> | null | undefined, path: string) {
  return value
    ? [
        ...refs(value.artifactHash, 'work-proposal', path + '.artifactHash'),
        ...refs(value.workspaceRevisionHash, 'workspace-revision', path + '.workspaceRevisionHash'),
      ]
    : [];
}
function scopeEdges(value: z.infer<typeof Scope>) {
  return [
    ...referencedArtifacts(value.localRecall ?? {}, [
      ['recallSources.*.expectedArtifactHash', 'opaque'],
      ['recallStages.*.expectedArtifactHash', 'model-output'],
    ]),
    ...packetEdges(value.packet),
    ...refs(value.packetArtifactHash, 'cluster-packet', 'packetArtifactHash'),
    ...refs(value.handoffCheckpointHash, 'cluster-checkpoint', 'handoffCheckpointHash'),
    ...refs(
      value.knowledgeScopeArtifactHash,
      'cluster-knowledge-scope',
      'knowledgeScopeArtifactHash',
    ),
    ...refs(
      value.reviewOf?.candidateArtifactHash,
      'work-proposal',
      'reviewOf.candidateArtifactHash',
    ),
    ...candidateEdges(value.candidate, 'candidate'),
    ...refs(
      value.resolution?.candidateArtifactHash,
      'work-proposal',
      'resolution.candidateArtifactHash',
    ),
    ...refs(value.baseWorkspaceRevisionHash, 'workspace-revision', 'baseWorkspaceRevisionHash'),
    ...refs(value.workspaceRevisionHash, 'workspace-revision', 'workspaceRevisionHash'),
    ...refs(
      value.toolBatch?.proposalArtifactHash,
      'work-proposal',
      'toolBatch.proposalArtifactHash',
    ),
    ...(value.dependencyEdges ?? []).flatMap((item, index) =>
      item.selectedObject
        ? [
            ...refs(
              item.selectedObject.artifactHash,
              'work-proposal',
              `dependencyEdges[${index}].selectedObject.artifactHash`,
            ),
            ...refs(
              item.selectedObject.workspaceRevisionHash,
              'workspace-revision',
              `dependencyEdges[${index}].selectedObject.workspaceRevisionHash`,
            ),
          ]
        : [],
    ),
  ];
}

export function clusterRecordRetentionPolicy(kind: string, _id: string, raw: unknown) {
  switch (kind) {
    case 'cluster-plan': {
      const value = Plan.parse(raw);
      return result(refs(value.configArtifactHash, 'cluster-config', 'configArtifactHash'));
    }
    case 'cluster-current': {
      const value = z.strictObject({ planId: Id }).parse(raw);
      return result([], [], link('cluster-plan', value.planId, 'planId'));
    }
    case 'cluster-scope':
      return result(scopeEdges(Scope.parse(raw)));
    case 'cluster-turn':
    case 'cluster-operation': {
      const value = Turn.parse(raw);
      return result(
        [
          ...refs(value.contextArtifactHash, 'user-context', 'contextArtifactHash'),
          ...refs(value.requestArtifactHash, 'model-request', 'requestArtifactHash'),
          ...refs(value.responseArtifactHash, 'model-output', 'responseArtifactHash'),
          ...(value.dependencySelections ?? []).flatMap((item, index) => [
            ...refs(
              item.artifactHash,
              'work-proposal',
              `dependencySelections[${index}].artifactHash`,
            ),
            ...refs(
              item.workspaceRevisionHash,
              'workspace-revision',
              `dependencySelections[${index}].workspaceRevisionHash`,
            ),
          ]),
        ],
        ['ADMITTED', 'DISPATCHED'].includes(value.status)
          ? ['UNSETTLED_CLUSTER_TURN:' + value.status]
          : [],
      );
    }
    case 'cluster-message':
    case 'cluster-outbox': {
      const value = Message.parse(raw);
      return result(
        refs(
          value.artifactHash,
          CLUSTER_TEXT_MESSAGE_TYPES.has(value.type) ? 'opaque' : `cluster-message:${value.type}`,
          'artifactHash',
        ),
      );
    }
    case 'cluster-pending-tool': {
      const value = PendingTool.parse(raw);
      return result(
        refs(value.proposalArtifactHash, 'work-proposal', 'proposalArtifactHash'),
        value.state === 'PENDING' ? ['UNSETTLED_CLUSTER_TOOL'] : [],
      );
    }
    case 'cluster-root-turn': {
      const value = z.strictObject({ planId: Id, throughSequence: Count }).parse(raw);
      return result([], [], link('cluster-plan', value.planId, 'planId'));
    }
    case 'cluster-action':
      z.strictObject({ hash: Hash, taskId: Id, planId: Id }).parse(raw);
      return result(); // hash is the canonical command digest, not an artifact.
    case 'cluster-send':
      z.strictObject({ hash: Hash }).parse(raw);
      return result(); // Immutable message command identity digest.
    case 'cluster-tool-scope':
      z.strictObject({ scopeId: Id, scopeEpoch: Count, planId: Id }).parse(raw);
      return result();
    case 'cluster-knowledge-scope': {
      const value = KnowledgeScope.extend({ artifactHash: Hash }).parse(raw);
      return result(refs(value.artifactHash, 'cluster-knowledge-scope', 'artifactHash'));
    }
    case 'cluster-tool-result': {
      const value = z
        .strictObject({
          authorizationVersion: Count.optional(),
          inputVersion: Count.optional(),
          contractVersion: Count.optional(),
          taskId: Id.optional(),
          planId: Id.optional(),
          scopeId: Id,
          scopeEpoch: Count.optional(),
          turn: Count,
          artifactHash: Hash,
          requestId: Id.optional(),
          receiptArtifactHash: Hash.optional(),
          knowledge: KnowledgeBindingSchema.optional(),
          call: WorkProposalSchema.shape.tool,
          resultId: Id.optional(),
          resultSequence: Count.optional(),
        })
        .parse(raw);
      const child = value.call
        ? result(refs(value.artifactHash, `scope-tool-result:${value.call.name}`, 'artifactHash'))
        : result(refs(value.artifactHash, 'user-tool-result', 'artifactHash'));
      return result(
        [
          ...child.edges,
          ...refs(value.receiptArtifactHash, 'user-tool-receipt', 'receiptArtifactHash'),
          ...(value.knowledge ? knowledgeBindingRetention(value.knowledge, 'knowledge').edges : []),
        ],
        child.blockers,
        child.records,
      );
    }
    case 'work-packet-history': {
      const value = z
        .strictObject({
          taskId: Id,
          scopeId: Id,
          epoch: Count,
          packet: ClusterTaskPacketSchema,
          candidate: Candidate.nullable(),
          frontier: FrontierSchema.nullable(),
        })
        .parse(raw);
      return result([
        ...packetEdges(value.packet),
        ...candidateEdges(value.candidate, 'candidate'),
      ]);
    }
    default:
      return undefined;
  }
}

export function clusterArtifactRetentionPolicy(format: string, raw: unknown) {
  if (format === 'cluster-packet') return result(packetEdges(ClusterTaskPacketSchema.parse(raw)));
  if (format === 'cluster-config') {
    // The config artifact captures the initial empty self-pointer, plus the user's reason.
    const value = z
      .union([
        z.strictObject({ ...Plan.shape, configArtifactHash: z.literal(''), reason: Text }),
        RebasedConfig,
      ])
      .parse(raw);
    return 'previousConfigArtifactHash' in value
      ? result(
          refs(value.previousConfigArtifactHash, 'cluster-config', 'previousConfigArtifactHash'),
        )
      : result();
  }
  if (format === 'cluster-checkpoint') {
    const Endpoint = z.strictObject({ epoch: Count, slot: Slot, routeDecisionId: Id.nullable() });
    const value = z
      .strictObject({
        version: z.literal(1),
        taskId: Id,
        scopeId: Id,
        previous: Endpoint,
        next: Endpoint,
        checkpoint: ClusterHandoffCheckpointSchema,
      })
      .parse(raw);
    return result([
      ...refs(
        value.checkpoint.workspaceRevisionHash,
        'workspace-revision',
        'checkpoint.workspaceRevisionHash',
      ),
      ...value.checkpoint.artifactHashes.flatMap((hash, index) =>
        refs(hash, 'opaque', `checkpoint.artifactHashes[${index}]`),
      ),
    ]);
  }
  if (format === 'cluster-knowledge-scope') {
    const value = KnowledgeScope.parse(raw);
    const children = value.bindings.map((binding, index) =>
      knowledgeBindingRetention(binding, `bindings[${index}]`),
    );
    return result(
      children.flatMap((child) => child.edges),
      children.flatMap((child) => child.blockers),
    );
  }
  return undefined;
}

export {
  Plan as ClusterPlanRetentionSchema,
  Scope as ClusterScopeRetentionSchema,
  Turn as ClusterTurnRetentionSchema,
  Message as ClusterMessageRetentionSchema,
};
