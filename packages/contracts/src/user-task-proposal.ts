import { CoordinationProposalSchema } from './delegation.js';
import { DialogueUseSchema } from './reasoning-dialogue.js';
import { DelegateToolCallSchema } from './subagent.js';
import { MemoryUpdateSchema } from './context-runtime.js';
import { MemoryApplicationInputSchema, MemoryFeedbackInputSchema } from './memory-learning.js';
import { ExperienceActionSchema } from './runtime-learning.js';
import { ObjectToolCallSchema } from './objects.js';
import { ProcedureDefinitionSchema } from './procedures.js';
import { z } from 'zod';
import { GoalProgressSchema } from './session-goal.js';
import { RecallSourcesSchema } from './context-recall.js';
import { ReadingAnalysesSchema } from './context-reading.js';
import { EvidenceToolCallSchema } from './evidence-view.js';
import {
  ReasoningReportInputSchema,
  ReasoningDispositionSchema,
  RequestReasoningSchema,
} from './reasoning-assist.js';
import { ClusterActionSchema } from './cluster.js';
import { ResearchToolCallSchema, ResearchDossierRefSchema } from './research.js';
import { DirectedReviewSchema, ReviewResponseSchema } from './collaboration.js';
import { KnowledgeToolCallSchema } from './knowledge.js';
import { KnowledgeTargetSchema, RecallKnowledgeInputSchema } from './attachments.js';
import { WorkspaceRunToolSchema, WorkspaceLogToolSchema } from './user-execution.js';
import { WorkspaceToolCallSchema } from './workspace.js';
import { ProjectToolCallSchema } from './project.js';
import { BrowserToolCallSchema } from './browser.js';
import { WebSearchToolCallSchema } from './web-search.js';
import { McpToolCallSchema } from './mcp-tool.js';
import { Id, Hash, Text } from './user-task-shared.js';

export const QuestionOptionSchema = z.strictObject({
  id: Id,
  label: z.string().trim().min(1).max(200),
  description: z.string().trim().max(1_000).optional(),
});

export type QuestionOption = z.infer<typeof QuestionOptionSchema>;

/**
 * A bounded, structured question. Options are a closed set so an answer is a
 * stable identifier rather than free text the kernel must interpret.
 */
export const QuestionSchema = z.strictObject({
  prompt: z.string().trim().min(1).max(2_000),
  options: z.array(QuestionOptionSchema).min(2).max(8),
  multiSelect: z.boolean().default(false),
  allowCustom: z.boolean().default(false),
});

export type Question = z.infer<typeof QuestionSchema>;

export const ArtifactExportInputSchema = z.strictObject({
  taskId: Id,
  artifactHash: Hash,
  fileName: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .refine((value) => !/[\\/:*?"<>|]/.test(value), 'File name must not contain path characters'),
  bytes: z.number().int().min(0),
});

export interface ArtifactExportRecord {
  id: string;
  taskId: string;
  artifactHash: string;
  fileName: string;
  bytes: number;
  createdAt: string;
}

export const GetUserQuestionInputSchema = z.strictObject({ taskId: Id });

export interface UserQuestionView {
  taskId: string;
  questionId: string;
  question: Question;
  /** Presentation only. Never included in the model's answer options. */
  unverifiedTestClaims?: true;
  createdAt: string;
}

export const WorkFrontierSchema = z.strictObject({
  summary: z.string().max(8192),
  nextSteps: z.array(Text).max(32),
  unresolved: z.array(Text).max(32),
});

export const UserHistoryPageSchema = z.strictObject({
  kind: z.enum(['messages', 'tools', 'stages']),
  offset: z.number().int().min(0).max(4096),
});

export const UserStageRecallRequestSchema = z.strictObject({
  stageId: Id,
  expectedArtifactHash: Hash,
  offsetBytes: z.number().int().min(0).max(65536).default(0),
  maxBytes: z.number().int().min(4).max(16384).default(16384),
});

export const WorkProposalSchema = z
  .strictObject({
    version: z.literal(1),
    coordination: CoordinationProposalSchema.optional(),
    kind: z.enum([
      'progress',
      'needs_input',
      'candidate',
      'recall',
      'tool',
      'review',
      'cluster',
      'request_reasoning',
    ]),
    memoryUpdates: z.array(MemoryUpdateSchema).min(1).max(4).optional(),
    memoryApplications: z.array(MemoryApplicationInputSchema).max(8).optional(),
    memoryFeedback: z.array(MemoryFeedbackInputSchema).max(8).optional(),
    procedureProposals: z.array(ProcedureDefinitionSchema).max(2).optional(),
    procedureDeclines: z
      .array(
        z.strictObject({
          version: Hash,
          reason: z.string().trim().min(1).max(512),
        }),
      )
      .max(4)
      .optional(),
    readingAnalyses: ReadingAnalysesSchema.optional(),
    experienceActions: z.array(ExperienceActionSchema).min(1).max(4).optional(),
    knowledgeTarget: KnowledgeTargetSchema.optional(),
    toolKnowledgeTargets: z.array(KnowledgeTargetSchema.nullable()).min(1).max(8).optional(),
    recallKnowledge: RecallKnowledgeInputSchema.optional(),
    cluster: ClusterActionSchema.optional(),
    message: z.string().min(1).max(32768),
    goalProgress: GoalProgressSchema.optional(),
    /** Only meaningful with kind 'needs_input'; ignored otherwise. */
    question: QuestionSchema.optional(),
    frontier: WorkFrontierSchema,
    recallMessageIds: z.array(Id).max(8).optional(),
    recallSources: RecallSourcesSchema.optional(),
    recallToolRequestIds: z.array(Id).max(8).optional(),
    recallStages: z.array(UserStageRecallRequestSchema).max(4).optional(),
    recallReasoningStages: z.array(UserStageRecallRequestSchema).max(4).optional(),
    history: UserHistoryPageSchema.optional(),
    review: DirectedReviewSchema.optional(),
    reviewResponse: ReviewResponseSchema.optional(),
    reasoningReport: ReasoningReportInputSchema.optional(),
    reasoningDisposition: ReasoningDispositionSchema.optional(),
    dialogueUse: DialogueUseSchema.optional(),
    readDialogueReport: z
      .strictObject({
        workUnitId: Id,
        reportArtifactHash: Hash,
        offset: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
      })
      .optional(),
    requestReasoning: RequestReasoningSchema.optional(),
    researchDossierRef: ResearchDossierRefSchema.optional(),
    tool: z
      .union([
        ProjectToolCallSchema,
        WorkspaceToolCallSchema,
        WorkspaceRunToolSchema,
        WorkspaceLogToolSchema,
        KnowledgeToolCallSchema,
        ResearchToolCallSchema,
        EvidenceToolCallSchema,
        ObjectToolCallSchema,
        BrowserToolCallSchema,
        WebSearchToolCallSchema,
        McpToolCallSchema,
        DelegateToolCallSchema,
      ])
      .optional(),
    toolBatch: z
      .union([
        ProjectToolCallSchema,
        WorkspaceToolCallSchema,
        WorkspaceRunToolSchema,
        WorkspaceLogToolSchema,
        KnowledgeToolCallSchema,
        ResearchToolCallSchema,
        EvidenceToolCallSchema,
        ObjectToolCallSchema,
        BrowserToolCallSchema,
        WebSearchToolCallSchema,
        McpToolCallSchema,
        DelegateToolCallSchema,
      ])
      .array()
      .min(1)
      .max(7)
      .optional(),
  })
  .superRefine((proposal, context) => {
    if (
      proposal.goalProgress &&
      proposal.kind !== (proposal.goalProgress.state === 'COMPLETE' ? 'candidate' : 'needs_input')
    )
      context.addIssue({
        code: 'custom',
        message: 'Goal reports require a final candidate or a request for input',
      });
    if (
      proposal.toolKnowledgeTargets &&
      (proposal.kind !== 'tool' ||
        proposal.toolKnowledgeTargets.length !== 1 + (proposal.toolBatch?.length ?? 0))
    )
      context.addIssue({
        code: 'custom',
        message: 'Per-call knowledge targets must align with the complete tool batch',
      });
    if (proposal.toolBatch && proposal.kind !== 'tool')
      context.addIssue({ code: 'custom', message: 'Only tool proposals may carry a tool batch' });
    if ((proposal.kind === 'request_reasoning') !== (proposal.requestReasoning !== undefined))
      context.addIssue({
        code: 'custom',
        message: 'Exactly request_reasoning proposals require one bounded request',
      });
    if (proposal.kind === 'request_reasoning' && proposal.reasoningDisposition)
      context.addIssue({
        code: 'custom',
        message: 'An advisory response cannot recursively request reasoning',
      });
    if (
      proposal.knowledgeTarget &&
      (proposal.kind !== 'tool' || !proposal.tool?.name.startsWith('knowledge.'))
    )
      context.addIssue({
        code: 'custom',
        message: 'Only knowledge tool proposals can select a knowledge target',
      });
    if ((proposal.kind === 'cluster') !== (proposal.cluster !== undefined))
      context.addIssue({
        code: 'custom',
        message: 'Exactly cluster proposals require one authorized cluster action',
      });
    if ((proposal.kind === 'review') !== (proposal.review !== undefined))
      context.addIssue({
        code: 'custom',
        message: 'Exactly review proposals require directed review',
      });
    if (proposal.reviewResponse && proposal.kind !== 'candidate')
      context.addIssue({ code: 'custom', message: 'Only candidates may respond to a review' });
    if (proposal.reasoningReport && proposal.kind !== 'candidate')
      context.addIssue({
        code: 'custom',
        message: 'Only reasoning candidates may include a report',
      });
    if (proposal.researchDossierRef && proposal.kind !== 'candidate')
      context.addIssue({
        code: 'custom',
        message: 'Only root candidates may bind a research dossier',
      });
    if ((proposal.kind === 'tool') !== (proposal.tool !== undefined))
      context.addIssue({
        code: 'custom',
        message: 'Exactly tool proposals require one structured tool call',
      });
    if (new TextEncoder().encode(JSON.stringify(proposal)).byteLength > 65536)
      context.addIssue({ code: 'custom', message: 'Work proposal exceeds the 64 KiB UTF-8 limit' });
    if (
      proposal.kind === 'recall' &&
      !proposal.recallMessageIds?.length &&
      !proposal.recallSources?.length &&
      !proposal.recallToolRequestIds?.length &&
      !proposal.recallStages?.length &&
      !proposal.recallReasoningStages?.length &&
      !proposal.recallKnowledge &&
      !proposal.history
    )
      context.addIssue({
        code: 'custom',
        message: 'Recall requires message IDs, tool request IDs or a history page',
      });
    if (
      proposal.kind !== 'recall' &&
      (proposal.recallMessageIds !== undefined ||
        proposal.recallSources !== undefined ||
        proposal.recallToolRequestIds !== undefined ||
        proposal.recallStages !== undefined ||
        proposal.recallReasoningStages !== undefined ||
        proposal.recallKnowledge !== undefined ||
        proposal.history !== undefined)
    )
      context.addIssue({ code: 'custom', message: 'Only recall proposals may request history' });
    if (
      proposal.recallMessageIds &&
      new Set(proposal.recallMessageIds).size !== proposal.recallMessageIds.length
    )
      context.addIssue({ code: 'custom', message: 'Duplicate recall ID' });
    if (
      proposal.recallToolRequestIds &&
      new Set(proposal.recallToolRequestIds).size !== proposal.recallToolRequestIds.length
    )
      context.addIssue({ code: 'custom', message: 'Duplicate tool recall ID' });
    if (
      (proposal.recallStages?.length ?? 0) + (proposal.recallReasoningStages?.length ?? 0) > 4 ||
      [...(proposal.recallStages ?? []), ...(proposal.recallReasoningStages ?? [])].reduce(
        (sum, item) => sum + item.maxBytes,
        0,
      ) > 49152 ||
      new Set(
        [...(proposal.recallStages ?? []), ...(proposal.recallReasoningStages ?? [])].map(
          (item) => item.stageId + ':' + item.offsetBytes,
        ),
      ).size !==
        (proposal.recallStages?.length ?? 0) + (proposal.recallReasoningStages?.length ?? 0)
    )
      context.addIssue({
        code: 'custom',
        message: 'Stage recall must be unique and within the 48 KiB aggregate bound',
      });
  });

export type WorkProposal = z.infer<typeof WorkProposalSchema>;
