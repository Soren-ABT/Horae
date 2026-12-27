import { type CoordinationView } from './delegation.js';
import { z } from 'zod';
import { type RecallSource } from './context-recall.js';
import {
  type ReasoningFrame,
  type ReasoningWorkUnit,
  type ReasoningAdvisoryFrame,
  type ReasoningAutoAdvisory,
  type ReasoningRequestRejection,
} from './reasoning-assist.js';
import { type ResearchDeliveryReceipt } from './research.js';
import type { InstructionManifest } from './instructions.js';
import { type CollaborationTurn, type UserCollaborationView } from './collaboration.js';
import { type KnowledgeSummary } from './knowledge.js';
import type { UserKnowledgeGrant } from './user-knowledge.js';
import { RecallKnowledgeInputSchema, type AttachmentAssociation } from './attachments.js';
import { type UserExecutionGrant } from './user-execution.js';
import { type ModelExecutionRecord, type RealModelBinding } from './model-execution.js';
import type { PriceProfile } from './pricing.js';
import type { TaskView } from './task-view.js';
import { type ProjectSnapshotSummary } from './project.js';
import {
  UserHistoryPageSchema,
  UserStageRecallRequestSchema,
  type WorkProposal,
} from './user-task-proposal.js';
import {
  type UserTaskHandoff,
  type UserWorkspace,
  type UserProjectGrant,
} from './user-task-commands.js';
import { type UserToolBudget, type UserToolRequestView } from './user-task-tools.js';
import type { WorkspaceCheckpoint } from './session-rewind.js';

export interface UserTaskRoot {
  taskId: string;
  goal: string;
  hardConstraints: Array<{ id: string; text: string }>;
  acceptanceCriteria: Array<{ id: string; text: string }>;
  /** Older tasks use the human-review gate; new tasks only require delivery. */
  acceptancePolicy: 'human-review' | 'delivery';
  modelBinding: RealModelBinding;
  priceProfile: PriceProfile;
  maxOutputTokens: number;
}

export interface UserRunRecord {
  previousRunId?: string;
  reasoningOnlyWorkUnitId?: string;
  reasoningAllowance?: { totalSteps: number; segmentSteps: number; completedSteps: number };
  scheduledDeadline?: { scheduledRunId: string; at: string };
  id: string;
  taskId: string;
  inputVersion: number;
  contractVersion: number;
  state: 'ACTIVE' | 'PAUSING' | 'PAUSED' | 'STOPPED';
  reason: string | null;
  maxSteps: number;
  stepsAllocated: number;
  runtimeOwnerEpoch: number;
}

export interface UserTurnRecord {
  duringDialogue?: string;
  dialogueReportWorkUnitId?: string;
  legacyDialogueReportWorkUnitId?: string;
  evidenceFingerprint?: string;
  reasoningAdvisory?: ReasoningAdvisoryFrame;
  reasoning?: ReasoningFrame;
  collaboration?: CollaborationTurn;
  id: string;
  taskId: string;
  runId: string;
  ordinal: number;
  turnKey: string;
  inputVersion: number;
  contractVersion: number;
  operationId: string;
  status: 'ADMITTED' | 'DISPATCHED' | 'SETTLED' | 'SUPERSEDED';
  /**
   * When the loop admitted this turn and when it settled.
   *
   * Recorded by the loop, like the reference harnesses: the transcript prints a
   * duration only from a real pair of stamps, never from a guess. Records written
   * before this field existed stay valid and simply show no duration.
   */
  startedAt?: string;
  settledAt?: string;
  contextArtifactHash: string;
  requestArtifactHash: string;
  responseArtifactHash: string | null;
  proposalKind: WorkProposal['kind'] | null;
  capabilityManifestHash?: string;
}

export interface UserMessageRecord {
  /** Authorized kernel observation at settlement, independent of model prose. */
  fileDelivery?: import('./file-delivery.js').FileDeliveryStatus;
  /** Workspace head when this public user message entered the task. */
  workspaceCheckpoint?: WorkspaceCheckpoint;
  /**
   * A control instruction written by the harness, not by the person. It stays in
   * the model's context but is not part of the conversation the person reads.
   */
  internal?: boolean;
  attachments?: AttachmentAssociation[];
  attachmentAssociationId?: string;
  reasoningWorkUnitId?: string;
  id: string;
  taskId: string;
  sequence: number;
  role: 'user' | 'assistant';
  inputVersion: number;
  contractVersion: number;
  artifactHash: string;
  operationId: string | null;
  turnId: string | null;
  /**
   * `invalid` means the turn produced nothing usable — no text and no parsable
   * proposal, which is a real failure.
   *
   * `answer` is the degraded case: the model wrote prose but its envelope did not
   * parse. The text is shown as a normal assistant reply and the task stays
   * usable; treating that as a failure is what used to park a run on a missing
   * brace.
   */
  kind: 'supplement' | WorkProposal['kind'] | 'invalid' | 'answer';
}

export interface HumanReviewReceipt {
  researchDelivery?: ResearchDeliveryReceipt;
  unverifiedReasoningReportHashes?: string[];
  id: string;
  taskId: string;
  decision: 'APPROVE' | 'REJECT';
  turnId: string;
  artifactHash: string;
  inputVersion: number;
  contractVersion: number;
  source: 'desktop-user';
  assurance: 'human-review-not-automated-proof';
  createdAt: string;
}

export interface UserTaskState {
  dialogueAttributionCorrection?: {
    inputVersion: number;
    contractVersion: number;
    ordinal: number;
  };
  lastReasoningRejection?: ReasoningRequestRejection;
  /** Workspace head when the original goal first received a run. */
  rootWorkspaceCheckpoint?: WorkspaceCheckpoint;
  architectureHandoffHash?: string;
  recallKnowledge?: z.infer<typeof RecallKnowledgeInputSchema>;
  recallStages?: Array<z.infer<typeof UserStageRecallRequestSchema>>;
  collaborationId?: string;
  taskId: string;
  lastHandoffId?: string;
  /** Previously undisclosed, settled observations carried by an explicit strategy handoff. */
  handoffToolRequestIds?: string[];
  /** Manual report bound to the latest ordinary continuation. */
  continuedDialogueReportId?: string;
  runId: string | null;
  nextMessageSequence: number;
  nextTurnOrdinal: number;
  candidate: null | {
    turnId: string;
    artifactHash: string;
    inputVersion: number;
    contractVersion: number;
  };
  frontier: WorkProposal['frontier'] | null;
  frontierSourceMessageId: string | null;
  recallMessageIds: string[];
  recallSources?: RecallSource[];
  recallToolRequestIds?: string[];
  history?: z.infer<typeof UserHistoryPageSchema>;
  lastProposalHash: string | null;
  repeatedProposals: number;
}

export type ChatModelAvailability =
  | 'AVAILABLE'
  | 'CONNECTION_REMOVED'
  | 'MODEL_REMOVED'
  | 'API_DISABLED'
  | 'MODEL_DISABLED'
  | 'CONNECTION_CHANGED'
  | 'CREDENTIAL_MISSING';

export interface UserTaskView {
  /** Explicitly enabled in a previous Metis stage. Preserve its existing review obligations. */
  priorResearchPolicy?: true;
  /** Actual paper tool calls in the visible transcript, including older stages. */
  paperSearchTurnIds?: string[];
  modelAvailability?: { primary: ChatModelAvailability; reviewer?: ChatModelAvailability };
  forkModel?: Pick<
    import('./model-resources.js').ResourceBindingReference,
    'modelEntryId' | 'modelRevision' | 'apiConnectionId' | 'apiRevision'
  >;
  paymentRequired?: true;
  coordination?: CoordinationView;
  runtime?: import('./runtime.js').RuntimeProjection | null;
  candidatePortfolio?: import('./candidates.js').CandidatePortfolio;
  reasoningAdvisories: ReasoningAutoAdvisory[];
  instructionManifest: InstructionManifest | null;
  collaboration: UserCollaborationView | null;
  view: TaskView;
  handoff: UserTaskHandoff | null;
  root: UserTaskRoot;
  run: UserRunRecord | null;
  state: UserTaskState;
  messages: Array<
    UserMessageRecord & {
      /** The manual request whose verified report produced this exact public reply. */
      reportRequest?: {
        workUnitId: string;
        question: string;
        reportArtifactHash: string;
        numericUnconfirmed?: true;
      };
      /** Latest completed AUTO run with one root turn and no bilateral work unit. */
      directDialogueReply?: true;
      /** Optional public summary for this operation, outside the message body. */
      reasoningSummary?: string;
      reasoningSummaryTruncated?: true;
      reasoningRequestActivity?:
        | { admitted: false }
        | {
            admitted: true;
            workUnitId: string;
            state: ReasoningWorkUnit['state'];
            bilateral: boolean;
            hasReport: boolean;
          };
      excerpt: string;
      failure?: import('./model-execution.js').ModelFailure;
      truncated: boolean;
      /** An older artifact includes a protocol frame outside the displayed message. */
      bodyProjection?: 'reply' | 'tool-commentary';
      historical: boolean;
      modelSource: Pick<RealModelBinding, 'provider' | 'model' | 'revision'> | null;
    }
  >;
  messagePage: {
    /** Exclusive real sequence anchor for the returned public page. */
    afterSequence: number;
    /** No earlier public message exists; the independently stored root goal belongs here. */
    atStart: boolean;
    hasEarlier: boolean;
    /** The actor selected the public tail in response to latest:true. */
    latest: boolean;
  };
  nextSequence: number;
  hasMore: boolean;
  turns: UserTurnRecord[];
  reviews: HumanReviewReceipt[];
  totalMessages: number;
  totalTurns: number;
  totalReviews: number;
  projectGrant: UserProjectGrant | null;
  projectSnapshot: ProjectSnapshotSummary | null;
  workspace: UserWorkspace | null;
  executionGrant: UserExecutionGrant | null;
  knowledgeGrant: UserKnowledgeGrant | null;
  knowledgeCollection: KnowledgeSummary | null;
  rootAttachments?: AttachmentAssociation[];
  toolRequests: Array<
    UserToolRequestView & { historical: boolean; excerpt: string | null; truncated: boolean }
  >;
  totalTools: number;
  toolBudget: UserToolBudget;
  allowedActions: {
    configureCluster: boolean;
    migrate: boolean;
    append: boolean;
    start: boolean;
    pause: boolean;
    resume: boolean;
    review: boolean;
    reconcile: boolean;
    bindProject: boolean;
    revokeProject: boolean;
    enableWorkspace: boolean;
    revokeWorkspace: boolean;
    reviewWorkspace: boolean;
    bindKnowledge: boolean;
    revokeKnowledge: boolean;
  };
}

export interface UserNextTurnResult {
  parallel?: Array<{ turn: UserTurnRecord; execution: ModelExecutionRecord }>;
  contextJobId?: string;
  view: TaskView;
  run: UserRunRecord;
  turn: UserTurnRecord | null;
  execution: ModelExecutionRecord | null;
}
