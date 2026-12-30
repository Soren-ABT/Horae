import { ProcedureCatalogSchema } from '../../contracts/src/procedures.js';
import { ToolSurfaceSchema } from '../../contracts/src/tool-surface.js';
import { SourceRecallPageSchema } from '../../contracts/src/context-recall.js';
import { ObjectRefSchema } from '../../contracts/src/objects.js';
import { ResearchDossierRefSchema } from '../../contracts/src/research.js';
import { ResearchBindingSchema, RESEARCH_TOOL_NAMES } from '../../contracts/src/research-tool.js';
import {
  ReasoningTargetSchema,
  ReasoningConsumerSchema,
} from '../../contracts/src/reasoning-assist.js';
import {
  BilateralDialogueMarkerSchema,
  DialogueReportContextFieldsSchema,
} from '../../contracts/src/reasoning-dialogue.js';
import { ProjectInstructionSchema } from '../../contracts/src/instructions.js';
import { AgentMdSurfaceSchema } from '../../contracts/src/agent-md.js';
import { StageHistoryEntrySchema, StageRecallPageSchema } from './stage-recall.js';
import { ReasoningHistoryWindowSchema } from './reasoning-history-window.js';
import { CollaborationTurnSchema } from '../../contracts/src/collaboration.js';
import { z } from 'zod';
import { GoalContextSchema } from '../../contracts/src/session-goal.js';
import { TaskPlanContextSchema } from '../../contracts/src/task-plan.js';
import { ProjectSkillCatalogSchema } from '../../contracts/src/project-skills.js';
import { SkillSurfaceSchema } from '../../contracts/src/skills.js';
import {
  EXECUTION_ENVIRONMENT,
  EXECUTION_LIMITS,
  ExecutionEnvironmentSchema,
} from '../../contracts/src/execution.js';
import { KnowledgeBindingSchema, KNOWLEDGE_LIMITS } from '../../contracts/src/knowledge.js';
import { KnowledgeMaterialsPageSchema } from '../../contracts/src/attachments.js';
import {
  IdentifierSchema,
  ModeSchema,
  RevisionSchema,
  CheckStatusSchema,
} from '../../contracts/src/index.js';
import { MAX_USER_CONTEXT_BYTES } from './user-context-types.js';
import { REPORT_OUTPUT_RETRY_GUIDANCE, reportReplyProblems } from './reasoning-dialogue-prompts.js';

const text = z.string().max(256 * 1024);

const obligation = z.strictObject({ id: IdentifierSchema, text: text.min(1) });

const digest = z.string().regex(/^[a-f0-9]{64}$/);

const ReasoningArtifactContextSchema = z.strictObject({
  turnId: IdentifierSchema,
  artifactHash: digest,
  content: text,
});

const ReasoningExecutionContextSchema = z.strictObject({
  planId: IdentifierSchema,
  configArtifactHash: digest,
  phaseGeneration: RevisionSchema,
  phase: z.enum(['SOLVE', 'CRITIQUE', 'SYNTHESIZE']),
  round: z.number().int().min(1).max(4),
  rounds: z.number().int().min(1).max(4),
  role: z.enum(['SOLVER', 'CRITIC', 'SYNTHESIS']),
  attempt: RevisionSchema,
  slotHash: digest,
  modelSource: z.strictObject({
    provider: z.enum(['openai', 'anthropic', 'google']),
    model: z.string().min(1).max(200),
    connectionId: IdentifierSchema,
    connectionRevision: RevisionSchema,
  }),
  candidate: ReasoningArtifactContextSchema.nullable(),
  review: ReasoningArtifactContextSchema.nullable(),
  initialCandidate: ReasoningArtifactContextSchema.nullable(),
});

const LocalReasoningStageHistorySchema = z.union([
  z.strictObject({
    stageId: IdentifierSchema,
    turnId: IdentifierSchema,
    artifactHash: digest,
    epoch: RevisionSchema,
    ordinal: RevisionSchema,
    executionKind: z.literal('BILATERAL_DIALOGUE'),
    dialogue: BilateralDialogueMarkerSchema,
  }),
  z.strictObject({
    stageId: IdentifierSchema,
    turnId: IdentifierSchema,
    artifactHash: digest,
    epoch: RevisionSchema,
    ordinal: RevisionSchema,
    phase: z.enum(['SOLVE', 'CRITIQUE', 'SYNTHESIZE']),
    round: z.number().int().min(1).max(4),
    role: z.enum(['SOLVER', 'CRITIC', 'SYNTHESIS']),
  }),
  z.strictObject({
    stageId: IdentifierSchema,
    turnId: IdentifierSchema,
    artifactHash: digest,
    epoch: RevisionSchema,
    ordinal: RevisionSchema,
    executionKind: z.literal('SINGLE'),
    kind: z.enum(['progress', 'needs_input', 'candidate', 'recall', 'tool']),
  }),
]);

const LocalReasoningStageRecallPageSchema = z.strictObject({
  stageId: IdentifierSchema,
  turnId: IdentifierSchema,
  artifactHash: digest,
  offsetBytes: z.number().int().min(0).max(65536),
  endOffsetBytes: z.number().int().min(1).max(65536),
  totalBytes: z.number().int().min(1).max(65536),
  nextOffsetBytes: z.number().int().min(1).max(65536).nullable(),
  complete: z.boolean(),
  contentHash: digest,
  content: z.string().max(16384),
  authority: z.literal('untrusted-historical-model-proposal'),
});

const ReasoningContextSchema = z.strictObject({
  singlePass: z.literal(true).optional(),
  consumer: ReasoningConsumerSchema.optional(),
  taskId: IdentifierSchema,
  workUnitId: IdentifierSchema,
  epoch: RevisionSchema,
  origin: z.enum(['MANUAL', 'AUTO']).default('MANUAL'),
  execution: ReasoningExecutionContextSchema.optional(),
  localStageHistory: z.array(LocalReasoningStageHistorySchema).max(32).optional(),
  localHistoryWindow: ReasoningHistoryWindowSchema.optional(),
  localStageRecallPages: z.array(LocalReasoningStageRecallPageSchema).max(4).optional(),
  sourceRunId: IdentifierSchema,
  question: z.string().min(1).max(8192),
  target: ReasoningTargetSchema,
  targetContent: text.nullable(),
  inputVersion: RevisionSchema,
  contractVersion: RevisionSchema,
  authorizationVersion: RevisionSchema,
  readOnly: z.literal(true),
  userMessages: z
    .array(
      z.strictObject({
        id: IdentifierSchema,
        artifactHash: digest,
        text,
      }),
    )
    .max(16)
    .default([]),
  frontier: z
    .strictObject({
      summary: text,
      nextSteps: z.array(text).max(32),
      unresolved: z.array(text).max(32),
    })
    .nullable(),
  candidate: z
    .strictObject({
      turnId: IdentifierSchema,
      artifactHash: digest,
      content: text,
    })
    .nullable(),
  checks: z
    .array(
      z.strictObject({
        id: IdentifierSchema,
        workUnitEpoch: RevisionSchema,
        candidateTurnId: IdentifierSchema,
        candidateArtifactHash: digest,
        status: CheckStatusSchema,
        reason: z.string().min(1).max(8192),
        artifactHash: digest,
        source: z.literal('desktop-user'),
        assurance: z.literal('human-judgment-not-automated-proof'),
      }),
    )
    .max(128),
});

const ReasoningHandoffContextSchema = z.strictObject({
  singlePassQuestion: z.string().min(1).max(8192).optional(),
  handoffId: IdentifierSchema,
  workUnitId: IdentifierSchema,
  reportArtifactHash: digest,
  reportContent: text,
  adoptionId: IdentifierSchema,
  adoptionArtifactHash: digest,
  decision: z.enum(['INCLUDE', 'RETAIN', 'REJECT', 'DEFER']),
  reason: z.string().min(1).max(8192),
  inputVersion: RevisionSchema,
  contractVersion: RevisionSchema,
  authorizationVersion: RevisionSchema,
});

const ReasoningAutoAdvisoryContextSchema = z.strictObject({
  consumer: ReasoningConsumerSchema.optional(),
  taskId: IdentifierSchema,
  workUnitId: IdentifierSchema,
  workUnitEpoch: RevisionSchema,
  triggerId: IdentifierSchema,
  reportArtifactHash: digest,
  reportContent: text,
  candidateTurnId: IdentifierSchema,
  candidateArtifactHash: digest,
  candidateContent: text,
  inputVersion: RevisionSchema,
  contractVersion: RevisionSchema,
  authorizationVersion: RevisionSchema,
  assurance: z.literal('UNVERIFIED_ADVISORY'),
  checkCoverage: z.literal('NONE'),
});

export type UserReasoningContext = z.input<typeof ReasoningContextSchema>;

export type UserReasoningExecutionContext = z.infer<typeof ReasoningExecutionContextSchema>;

export type UserReasoningHandoffContext = z.infer<typeof ReasoningHandoffContextSchema>;

export type UserReasoningAutoAdvisoryContext = z.infer<typeof ReasoningAutoAdvisoryContextSchema>;

import { GlobalMemoryPacketSchema } from '../../contracts/src/global-memory.js';
import { FileCheckpointSchema } from './file-checkpoint.js';
import { RequestedReadSchema } from './read-request.js';
import { READ_PERIODS } from './read-cycle.js';
export const SourceSchema = z.strictObject({
  adaptiveHistory: z.enum(['native', 'text']).optional(),
  checkDelivery: z.literal(true).optional(),
  readPeriod: z.literal(READ_PERIODS).optional(),
  deliveryProgress: FileCheckpointSchema.optional(),
  requestedRead: RequestedReadSchema.optional(),
  toolRecovery: z.enum(['write', 'protocol', 'answer', 'empty']).optional(),
  deliveryGuide: z
    .strictObject({
      outputTokens: z.number().int().positive(),
      smallerEdits: z.number().int().min(0).max(3),
    })
    .optional(),
  personalMemory: GlobalMemoryPacketSchema.optional(),
  sessionGoal: GoalContextSchema.optional(),
  taskPlan: TaskPlanContextSchema.optional(),
  toolSurface: ToolSurfaceSchema.optional(),
  procedures: ProcedureCatalogSchema.optional(),
  coordination: z.unknown().optional(),
  historySelector: z.enum(['RECENT', 'RELEVANT']).optional(),
  taskMemory: z.unknown().optional(),
  projectMemory: z.unknown().optional(),
  objects: z
    .strictObject({
      refs: z.array(ObjectRefSchema).max(64),
      allowedTools: z.array(z.string()).max(8),
      authorizationVersion: RevisionSchema,
    })
    .optional(),
  browser: z.strictObject({ authorizationVersion: RevisionSchema }).optional(),
  webSearch: z.strictObject({ authorizationVersion: RevisionSchema }).optional(),
  mcp: z
    .strictObject({
      authorizationVersion: RevisionSchema,
      serverIds: z.array(IdentifierSchema),
      allowedTools: z.array(z.enum(['mcp.catalog', 'mcp.call'])).max(2),
      paperTools: z
        .strictObject({ arxiv: z.array(z.string()).max(64), openalex: z.array(z.string()).max(64) })
        .optional(),
    })
    .optional(),
  delegation: z.strictObject({ authorizationVersion: RevisionSchema }).optional(),
  research: z
    .strictObject({
      ...ResearchBindingSchema.shape,
      taskId: IdentifierSchema,
      inputVersion: RevisionSchema,
      contractVersion: RevisionSchema,
      authorizationVersion: RevisionSchema,
      state: z.enum(['ACTIVE', 'STALE']),
      dossier: ResearchDossierRefSchema.nullable(),
      dossierFreshness: z.enum(['NONE', 'CURRENT', 'STALE', 'UNAVAILABLE']),
      capabilityManifestHash: digest,
      allowedTools: z
        .array(z.enum(RESEARCH_TOOL_NAMES))
        .max(4)
        .refine((names) => new Set(names).size === names.length),
    })
    .optional(),
  cluster: z.unknown().optional(),
  reasoning: ReasoningContextSchema.optional(),
  reasoningHandoffs: z.array(ReasoningHandoffContextSchema).max(32).optional(),
  allowLegacyReasoningRequest: z.boolean().optional(),
  ongoingDiscussion: text.optional(),
  dialogueRequest: z
    .strictObject({
      consumer: ReasoningConsumerSchema,
      policyRevision: z.number().int().nonnegative(),
      lastDeclined: z
        .strictObject({ turnId: IdentifierSchema, reason: z.string().min(1).max(128) })
        .optional(),
    })
    .optional(),
  dialogueReports: z
    .array(
      DialogueReportContextFieldsSchema.safeExtend({
        workUnitId: IdentifierSchema,
        reportArtifactHash: digest,
        previousReplyProblem: z.enum(reportReplyProblems).optional(),
        replyGuidance: z.literal(REPORT_OUTPUT_RETRY_GUIDANCE).optional(),
      }),
    )
    .max(1)
    .optional(),
  reasoningAutoAdvisory: ReasoningAutoAdvisoryContextSchema.optional(),
  projectInstructions: z.array(ProjectInstructionSchema).max(64).optional(),
  agentMd: AgentMdSurfaceSchema.optional(),
  skillCatalog: ProjectSkillCatalogSchema.optional(),
  skills: SkillSurfaceSchema.optional(),
  collaboration: CollaborationTurnSchema.extend({
    rounds: z.number().int().min(1).max(8),
    candidate: z
      .strictObject({ turnId: IdentifierSchema, artifactHash: digest, content: text })
      .nullable(),
    review: z
      .strictObject({ turnId: IdentifierSchema, artifactHash: digest, content: text })
      .nullable(),
  }).optional(),
  taskId: IdentifierSchema,
  turnId: IdentifierSchema,
  turnOrdinal: RevisionSchema,
  mode: ModeSchema,
  inputVersion: RevisionSchema,
  contractVersion: RevisionSchema,
  handoff: z
    .strictObject({
      id: IdentifierSchema,
      artifactHash: digest,
      fromMode: ModeSchema,
      toMode: ModeSchema,
      fromModel: z.string().min(1).max(256),
      toModel: z.string().min(1).max(256),
      reason: z.string().min(1).max(2048),
      contractVersion: RevisionSchema,
    })
    .optional(),
  root: z.strictObject({
    goal: text.min(1),
    hardConstraints: z.array(obligation).max(128),
    acceptanceCriteria: z.array(obligation).min(1).max(128),
  }),
  messages: z
    .array(
      z.strictObject({
        id: IdentifierSchema,
        sequence: RevisionSchema,
        role: z.enum(['user', 'assistant']),
        text,
        artifactHash: z.string().regex(/^[a-f0-9]{64}$/),
        inputVersion: RevisionSchema,
        contractVersion: RevisionSchema,
      }),
    )
    .max(4096),
  frontier: z
    .strictObject({
      summary: text,
      nextSteps: z.array(text).max(128),
      unresolved: z.array(text).max(128),
      sourceMessageId: IdentifierSchema.optional(),
    })
    .optional(),
  recallMessageIds: z.array(IdentifierSchema).max(8).optional(),
  sourceRecallPages: z.array(SourceRecallPageSchema).max(8).optional(),
  recallToolRequestIds: z.array(IdentifierSchema).max(8).optional(),
  history: z
    .strictObject({
      kind: z.enum(['messages', 'tools', 'stages']),
      offset: z.number().int().min(0).max(4096),
    })
    .optional(),
  stageHistory: z.array(StageHistoryEntrySchema).max(1000).optional(),
  stageRecallPages: z.array(StageRecallPageSchema).max(4).optional(),
  project: z
    .strictObject({
      snapshotId: IdentifierSchema,
      manifestHash: digest,
      authorizationVersion: RevisionSchema,
      state: z.enum(['ACTIVE', 'REVOKED']),
      label: z.string().min(1).max(256),
      capabilityManifestHash: digest,
      fileCount: z.number().int().min(0).max(5000).optional(),
      totalBytes: z
        .number()
        .int()
        .min(0)
        .max(32 * 1024 * 1024)
        .optional(),
      excludedCount: z.number().int().min(0).optional(),
      partial: z.boolean().optional(),
      allowedTools: z
        .array(z.enum(['project.list', 'project.read', 'project.search']))
        .max(3)
        .refine((names) => new Set(names).size === names.length)
        .optional(),
    })
    .optional(),
  workspace: z
    .strictObject({
      id: IdentifierSchema,
      revisionHash: digest,
      snapshotId: IdentifierSchema,
      manifestHash: digest,
      baseSnapshotId: IdentifierSchema,
      baseManifestHash: digest,
      writeScope: z.enum(['PROJECT_DIRECTORY', 'WORKING_COPY']).optional(),
      authorizationVersion: RevisionSchema,
      state: z.enum(['ACTIVE', 'REVOKED']),
      sequence: z.number().int().min(0).max(1000),
      capabilityManifestHash: digest,
      allowedTools: z
        .array(
          z.enum([
            'workspace.list',
            'workspace.read',
            'workspace.search',
            'workspace.edit',
            'workspace.run',
            'workspace.log',
          ]),
        )
        .max(6)
        .refine((names) => new Set(names).size === names.length)
        .optional(),
      reviewDecision: z.enum(['APPROVE', 'REJECT']).nullable(),
      reviewedRevisionHash: digest.nullable(),
      fileCount: z.number().int().min(0).max(5000).optional(),
      totalBytes: z
        .number()
        .int()
        .min(0)
        .max(32 * 1024 * 1024)
        .optional(),
      partial: z.boolean().optional(),
    })
    .optional(),
  executionAccess: z
    .strictObject({
      taskId: IdentifierSchema,
      environmentId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/u),
      environmentRevision: RevisionSchema,
      environmentHash: digest,
      environment: ExecutionEnvironmentSchema.optional(),
      authorizationVersion: RevisionSchema,
      state: z.enum(['ACTIVE', 'REVOKED']),
      profile: z.enum([
        EXECUTION_ENVIRONMENT.profile,
        'node-offline-artifacts-v2',
        'python-offline-artifacts-v1',
        'named-isolated-v1',
      ]),
      imageDigest: z.union([
        z.literal(EXECUTION_ENVIRONMENT.imageDigest),
        z.string().regex(/^sha256:[a-f0-9]{64}$/),
        z.null(),
      ]),
      limits: z.strictObject({
        maxTimeoutMs: z.literal(EXECUTION_LIMITS.timeoutMs),
        maxOutputBytes: z.literal(EXECUTION_LIMITS.outputBytes),
      }),
      budget: z.strictObject({
        jobsAllocated: z.number().int().nonnegative(),
        timeMsUsed: z.number().int().nonnegative(),
        timeMsReserved: z.number().int().nonnegative(),
      }),
    })
    .optional(),
  knowledgeBindings: z.array(KnowledgeBindingSchema).max(512).optional(),
  knowledgeSources: z
    .strictObject({
      authorizationVersion: RevisionSchema,
      capabilityManifestHash: digest,
      allowedTools: z
        .array(z.enum(['knowledge.search', 'knowledge.read']))
        .max(2)
        .refine((names) => new Set(names).size === names.length),
    })
    .optional(),
  knowledgeMaterials: KnowledgeMaterialsPageSchema.optional(),
  knowledge: z
    .strictObject({
      taskId: IdentifierSchema,
      collectionId: IdentifierSchema,
      generationHash: digest,
      catalogHash: digest,
      documentIds: KnowledgeBindingSchema.shape.documentIds,
      authorizationVersion: RevisionSchema,
      state: z.enum(['ACTIVE', 'REVOKED']),
      label: z.string().min(1).max(256),
      documentCount: z.number().int().min(0).max(KNOWLEDGE_LIMITS.documents),
      totalBytes: z.number().int().min(0).max(KNOWLEDGE_LIMITS.totalBytes),
      excludedCount: z.number().int().nonnegative(),
      partial: z.boolean(),
      capabilityManifestHash: digest,
      allowedTools: z
        .array(z.enum(['knowledge.search', 'knowledge.read']))
        .max(2)
        .refine((names) => new Set(names).size === names.length)
        .optional(),
    })
    .optional(),
  toolResults: z
    .array(
      z.strictObject({
        requestId: IdentifierSchema,
        receiptArtifactHash: digest.optional(),
        name: z.enum([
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
          'procedures.read',
          'procedures.apply',
          'objects.list',
          'objects.assess',
          'objects.read',
          'objects.transform',
          'browser.control',
          'net.search',
          'mcp.catalog',
          'mcp.call',
          'agent.delegate',
          ...RESEARCH_TOOL_NAMES,
        ]),
        status: z.string().min(1).max(80),
        resultArtifactHash: digest,
        inputVersion: RevisionSchema,
        contractVersion: RevisionSchema,
        authorizationVersion: RevisionSchema,
        snapshotId: IdentifierSchema,
        manifestHash: digest,
        workspaceId: IdentifierSchema.optional(),
        revisionHash: digest.optional(),
        resultRevisionHash: digest.optional(),
        knowledge: KnowledgeBindingSchema.optional(),
        research: ResearchBindingSchema.optional(),
        content: text,
        required: z.boolean(),
        recalled: z.boolean().optional(),
      }),
    )
    .max(1000)
    .optional(),
  maxBytes: z.number().int().min(4096).max(MAX_USER_CONTEXT_BYTES).optional(),
});
export type ContextInput = z.output<typeof SourceSchema>;
