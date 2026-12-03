import { Sha256HexSchema as Hash, RevisionSchema as N } from './protocol-primitives.js';
import { z } from 'zod';
import { WorkPurposeSchema, VersionedInputSchema } from './delegation.js';
import { EvidenceViewGrantSchema } from './evidence-view.js';
import { ResearchDossierRefSchema } from './research.js';
import { ModelGetSchema, type ModelExecutionRecord } from './model-execution.js';
import { CollaborationModelInputSchema, CollaborationSlotSchema } from './collaboration.js';
import type { TaskView } from './task-view.js';
import type { RecallKnowledgeInput } from './attachments.js';

const Id = ModelGetSchema.shape.taskId;
const Text = z.string().trim().min(1).max(8192);
/** V2 is opt-in: historical plans keep their original delegation contract. */
export const ClusterResourcePolicySchema = z.strictObject({
  version: z.literal(2),
  snapshotId: Id,
  commanderRouteId: Id,
  extraReview: z.boolean().default(false),
});
export const ClusterHandoffCheckpointSchema = z.strictObject({
  version: z.literal(1),
  summary: Text,
  facts: z.array(Text).max(32),
  obligations: z.array(Text).max(32),
  nextSteps: z.array(Text).max(32),
  artifactHashes: z.array(Hash).max(32),
  sourceScopeEpoch: N,
  workspaceRevisionHash: Hash.nullable(),
});
export const ClusterToolNameSchema = z.enum([
  'project.list',
  'project.read',
  'project.search',
  'workspace.list',
  'workspace.read',
  'workspace.search',
  'workspace.edit',
  'workspace.run',
  'workspace.log',
  'knowledge.search',
  'knowledge.read',
  'tools.discover',
  'context.inspect',
  'objects.list',
  'objects.read',
  'objects.assess',
  'objects.transform',
  'procedures.read',
  'procedures.apply',
  'research.view.read',
  'research.patch.propose',
]);
export const ClusterRoleInputSchema = z.strictObject({
  id: Id,
  label: z.string().trim().min(1).max(128),
  model: CollaborationModelInputSchema,
  allowedTools: z
    .array(ClusterToolNameSchema)
    .max(ClusterToolNameSchema.options.length)
    .default([]),
  writePaths: z.array(z.string().min(1).max(1024)).max(32).default([]),
  canSpawn: z.boolean().default(false),
  resourcePool: z.enum(['LARGE_EXECUTOR', 'SMALL_EXECUTOR']).optional(),
});
export const ConfigureUserClusterInputSchema = z
  .strictObject({
    taskId: Id,
    expectedRevision: N,
    strategy: z.enum(['DELEGATED', 'ULTRA']),
    resourcePolicy: ClusterResourcePolicySchema.optional(),
    roles: z.array(ClusterRoleInputSchema).min(1).max(8),
    maxActive: z.number().int().min(2).max(4).default(4),
    maxScopes: z.number().int().min(1).max(32).default(16),
    maxDepth: z.number().int().min(1).max(3).default(1),
    maxTurnsPerScope: z.number().int().min(1).max(200).default(32),
    providerConcurrency: z
      .strictObject({
        openai: z.number().int().min(1).max(4),
        anthropic: z.number().int().min(1).max(4),
        google: z.number().int().min(1).max(4),
      })
      .default({ openai: 2, anthropic: 2, google: 2 }),
    protectedRootTurns: z.number().int().min(1).max(4).default(1),
    reason: z.string().trim().min(1).max(2048),
  })
  .superRefine((v, c) => {
    if (
      v.resourcePolicy &&
      (v.strategy !== 'ULTRA' ||
        v.maxDepth !== 1 ||
        v.roles.some((r) => r.canSpawn || !r.resourcePool))
    )
      c.addIssue({
        code: 'custom',
        message: 'V2 Ultra reserves dispatch for the commander at depth one',
      });
    if (new Set(v.roles.map((r) => r.id)).size !== v.roles.length)
      c.addIssue({ code: 'custom', message: 'Role identifiers must be unique' });
    if (new TextEncoder().encode(JSON.stringify(v.roles)).byteLength > 65536)
      c.addIssue({
        code: 'custom',
        message: 'Approved role pool exceeds the 64 KiB configuration bound',
      });
  });
export const DisableUserClusterInputSchema = z.strictObject({
  taskId: Id,
  expectedRevision: N,
  reason: Text,
});
export const ClusterTaskPacketSchema = z
  .strictObject({
    goal: Text,
    workId: Id.optional(),
    planVersion: Hash.optional(),
    deliverable: Text.optional(),
    purpose: WorkPurposeSchema.optional(),
    method: Text.optional(),
    inputVersions: z.array(VersionedInputSchema).max(32).optional(),
    premiseIds: z.array(Id).max(32).optional(),
    localChecks: z.array(Text).max(32).optional(),
    compositionCheckIds: z.array(Id).max(32).optional(),
    criterionIds: z.array(Id).min(1).max(32),
    acceptance: z.array(Text).min(1).max(32),
    facts: z.array(Text).max(32).default([]),
    obligations: z.array(Text).max(32).default([]),
    artifactHashes: z.array(Hash).max(17).default([]),
  })
  .refine(
    (v) => new TextEncoder().encode(JSON.stringify(v)).byteLength <= 65536,
    'Task packet exceeds 64 KiB',
  );
export const ClusterActionSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('revise_work'),
    target: Id,
    expectedPacketHash: Hash,
    packet: ClusterTaskPacketSchema,
    reason: Text,
  }),
  EvidenceViewGrantSchema.extend({ kind: z.literal('share_evidence') }),
  z.strictObject({
    kind: z.literal('accept_evidence_patch'),
    patchId: Id,
    dossier: ResearchDossierRefSchema,
    reason: Text,
  }),
  z.strictObject({
    kind: z.literal('spawn'),
    scopeId: Id,
    roleId: Id,
    modelId: Id.optional(),
    reviewOf: z.strictObject({ scopeId: Id, candidateArtifactHash: Hash }).optional(),
    allowedTools: z
      .array(ClusterToolNameSchema)
      .max(ClusterToolNameSchema.options.length)
      .optional(),
    writePaths: z.array(z.string().min(1).max(1024)).max(32).optional(),
    packet: ClusterTaskPacketSchema,
    dependencies: z.array(Id).max(17).default([]),
    dependencyEdges: z
      .array(
        z.strictObject({
          producerScopeId: Id,
          requiredGate: z.enum(['DRAFT', 'STRUCTURED', 'VERIFIED']),
          objectType: z.enum(['work-proposal', 'workspace']).default('work-proposal'),
          requiredConditionIds: z.array(Id).max(32).default([]),
        }),
      )
      .max(17)
      .optional(),
    estimatedRemainingTurns: z.number().int().min(1).max(200).optional(),
    maxTurns: z.number().int().min(1).max(200).optional(),
    budgetMicroUsd: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  }),
  z.strictObject({
    kind: z.literal('send'),
    messageId: Id,
    to: Id,
    messageType: z.enum([
      'FOLLOW_UP',
      'EVIDENCE',
      'DEPENDENCY_READY',
      'CONFLICT',
      'REVIEW',
      'CORRECTION',
    ]),
    message: Text,
    informationKind: z.enum(['FACT', 'CONCLUSION', 'CONSTRAINT']).default('CONCLUSION'),
  }),
  z.strictObject({
    kind: z.literal('status'),
    scopeIds: z.array(Id).max(32).default([]),
    offsetBytes: z.number().int().min(0).max(65536).default(0),
    maxBytes: z.number().int().min(4).max(16384).default(8192),
  }),
  z.strictObject({
    kind: z.literal('wait'),
    scopeIds: z.array(Id).min(1).max(32),
    mode: z.enum(['any', 'all']),
    afterSequence: z.number().int().min(0).default(0),
  }),
  z.strictObject({ kind: z.literal('interrupt'), target: Id, reason: Text }),
  z.strictObject({ kind: z.literal('resume_member'), target: Id, reason: Text }),
  z.strictObject({ kind: z.literal('cancel'), target: Id, reason: Text }),
  z.strictObject({
    kind: z.literal('handoff'),
    target: Id,
    roleId: Id,
    modelId: Id.optional(),
    checkpoint: z.union([Text, ClusterHandoffCheckpointSchema]),
  }),
  z.strictObject({ kind: z.literal('close'), target: Id, reason: Text }),
  z.strictObject({
    kind: z.literal('merge'),
    scopeId: Id,
    candidateArtifactHash: Hash,
    disposition: z.enum(['INCLUDE', 'REJECT', 'DEFER']),
    reason: Text,
  }),
]);
export const UserClusterActionInputSchema = z.strictObject({
  id: Id,
  taskId: Id,
  planId: Id,
  ownerEpoch: N,
  scopeId: Id,
  scopeEpoch: N,
  expectedTargetEpoch: N.optional(),
  action: ClusterActionSchema,
});
export const GetUserClusterInputSchema = z.strictObject({
  taskId: Id,
  planId: Id.optional(),
  afterSequence: z.number().int().min(0).default(0),
  limit: z.number().int().min(1).max(100).default(50),
});
export const ClusterNextInputSchema = z.strictObject({
  id: Id,
  taskId: Id,
  planId: Id,
  ownerEpoch: N,
  scopeId: Id,
  scopeEpoch: N,
});
export const ClusterObserveInputSchema = z.strictObject({ taskId: Id, operationId: Id });
export const ClusterScopeStateSchema = z.enum([
  'READY',
  'RUNNING',
  'WAITING',
  'PAUSED',
  'CANDIDATE',
  'FAILED',
  'CANCELLED',
  'CLOSED',
  'BLOCKED',
]);
export type ClusterAction = z.infer<typeof ClusterActionSchema>;
export type ClusterTaskPacket = z.infer<typeof ClusterTaskPacketSchema>;
export interface ClusterRole extends Omit<z.infer<typeof ClusterRoleInputSchema>, 'model'> {
  slot: z.infer<typeof CollaborationSlotSchema>;
}
export interface ClusterPlan {
  id: string;
  taskId: string;
  revision: number;
  strategy: 'DELEGATED' | 'ULTRA';
  resourcePolicy?: z.infer<typeof ClusterResourcePolicySchema>;
  state: 'ACTIVE' | 'PAUSED' | 'CANCELLED' | 'DISABLED';
  inputVersion: number;
  contractVersion: number;
  authorizationVersion: number;
  ownerEpoch: number;
  runtimeOwnerEpoch: number;
  configArtifactHash: string;
  roles: ClusterRole[];
  primary: z.infer<typeof CollaborationSlotSchema>;
  maxActive: number;
  maxScopes: number;
  maxDepth: number;
  maxTurnsPerScope: number;
  providerConcurrency: { openai: number; anthropic: number; google: number };
  protectedRootTurns: number;
  rootWaiting: null | { scopeIds: string[]; mode: 'any' | 'all'; afterSequence: number };
  rootInboxCursor: number;
  nextSequence: number;
}
export interface ClusterScope {
  contextViewId?: string;
  localPhase?: import('./runtime.js').SingleRuntimeState['phase'];
  localRecall?: Pick<
    import('./user-task.js').WorkProposal,
    'history' | 'recallMessageIds' | 'recallToolRequestIds' | 'recallStages' | 'recallSources'
  >;
  dependencyEdges?: DependencyEdge[];
  estimatedRemainingTurns?: number;
  readySequence?: number;
  sessionId?: string;
  toolBatch?: {
    turnId: string;
    proposalArtifactHash: string;
    nextIndex: number;
    scopeEpoch: number;
  };
  id: string;
  taskId: string;
  planId: string;
  parentId: string;
  roleId: string;
  epoch: number;
  depth: number;
  state: z.infer<typeof ClusterScopeStateSchema>;
  reason: string | null;
  slot: z.infer<typeof CollaborationSlotSchema>;
  routeDecisionId?: string;
  handoffCheckpointHash?: string;
  reasoningWait?: { workUnitId: string; epoch: number; premiseVersion: string };
  reviewOf?: { scopeId: string; candidateArtifactHash: string };
  packet: ClusterTaskPacket;
  packetArtifactHash: string;
  /** Frozen document scopes captured at spawn; absence denotes a historical primary-only scope. */
  knowledgeScopeArtifactHash?: string;
  /** One bounded metadata recall, validated against the issuing turn and the current scope. */
  recallKnowledge?: RecallKnowledgeInput;
  knowledgeRecallReset?: 'KNOWLEDGE_CATALOG_CHANGED' | 'INVALID_KNOWLEDGE_CURSOR';
  allowedTools: z.infer<typeof ClusterToolNameSchema>[];
  writePaths: string[];
  canSpawn: boolean;
  dependencies: string[];
  waiting: null | { scopeIds: string[]; mode: 'any' | 'all'; afterSequence: number };
  maxTurns: number;
  turnsAllocated: number;
  /** Cancelled before API release at a root stop; ordinal remains monotonic. */
  turnsYieldedBeforeRelease?: number;
  budgetMicroUsd: number;
  inboxCursor: number;
  frontier: { summary: string; nextSteps: string[]; unresolved: string[] } | null;
  candidate: null | {
    artifactHash: string;
    operationId: string;
    turnId: string;
    scopeEpoch: number;
    workspaceRevisionHash: string | null;
  };
  resolution: null | {
    candidateArtifactHash: string;
    disposition: 'INCLUDE' | 'REJECT' | 'DEFER';
    reason: string;
  };
  baseWorkspaceRevisionHash: string | null;
  workspaceRevisionHash: string | null;
  pendingJobId: string | null;
  pendingContextJobId?: string;
  contextManagementRunnable?: boolean;
  pendingToolRequestId: string | null;
  /** Read-only actor scheduling hint; never a release authorization. */
  knowledgeToolRunnable?: boolean;
  usage?: { spent: number; reserved: number; unknown: number };
}
export interface ClusterMessage {
  id: string;
  taskId: string;
  planId: string;
  sequence: number;
  from: string;
  to: string;
  type: string;
  artifactHash: string;
  scopeEpoch: number;
  inputVersion: number;
  contractVersion: number;
  authorizationVersion: number;
  status: 'RECEIVED' | 'APPLIED';
}
export interface ClusterTurn {
  dependencySelections?: Array<{
    edgeId: string;
    candidateId: string;
    artifactHash: string;
    workspaceRevisionHash: string | null;
  }>;
  callIndex?: number;
  id: string;
  taskId: string;
  planId: string;
  scopeId: string;
  scopeEpoch: number;
  ownerEpoch: number;
  runtimeOwnerEpoch: number;
  inputVersion: number;
  contractVersion: number;
  authorizationVersion: number;
  ordinal: number;
  operationId: string;
  contextArtifactHash: string;
  requestArtifactHash: string;
  responseArtifactHash: string | null;
  observed: boolean;
  messageCursor: number;
  dialogueReportWorkUnitId?: string;
  legacyDialogueReportWorkUnitId?: string;
  status: 'ADMITTED' | 'DISPATCHED' | 'SETTLED' | 'SUPERSEDED';
}
export interface DependencyEdge {
  id: string;
  producerScopeId: string;
  consumerScopeId: string;
  requiredGate: 'DRAFT' | 'STRUCTURED' | 'VERIFIED';
  objectType: 'work-proposal' | 'workspace';
  requiredConditionIds: string[];
  selectedObject: {
    candidateId: string;
    artifactHash: string;
    workspaceRevisionHash: string | null;
  } | null;
  consumedByOperationId: string | null;
}
export interface UserClusterView {
  dispatchOrder?: Array<{
    scopeId: string;
    criticalPath: number;
    unblocks: number;
    readySequence: number;
  }>;
  plan: ClusterPlan | null;
  scopes: Array<
    ClusterScope & {
      reasoningConsumer?: { scopeId: string; epoch: number; premiseVersion: string } | null;
    }
  >;
  messages: Array<ClusterMessage & { message: string }>;
  nextAfterSequence: number | null;
  hasMore: boolean;
  budget: TaskView['budget'];
  /** Derived protection for unmerged scopes plus final integration; not a ledger reservation. */
  minimumRootCalls: number;
  protectedRootMicroUsd: number;
  protectedReasoningMicroUsd: number;
  activeCalls: number;
  providerActive: { openai: number; anthropic: number; google: number };
  rootReady: boolean;
  unresolvedScopeIds: string[];
  eventSequence: number;
}
export interface ClusterNextResult {
  contextJobId?: string;
  view: TaskView;
  scope: ClusterScope | null;
  turn: ClusterTurn | null;
  execution: ModelExecutionRecord | null;
  reason: string | null;
  executionJobId: string | null;
  /** Exact queued scoped knowledge request; absent for in-flight or unresolved reads. */
  knowledgeToolRequestId?: string;
}
