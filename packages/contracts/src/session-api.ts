import type { SessionMessage, SessionRun } from './session-stream.js';
import type { UserSubmissionReceipt } from './user-task-commands.js';
import type { NavigationConversationItem } from './navigation-query.js';
export type { SessionMessageOptions, SessionMessagePage } from './session-history.js';
export {
  MAX_SESSION_EVENT_BYTES,
  RUN_OUTCOMES,
  type RunOutcome,
  type SessionMessage,
  type SessionRun,
  type RunEvent,
  type SessionStreamEvent,
} from './session-stream.js';
import type { SessionInteractionTiming } from './session-timing.js';
export type { SessionInteractionTiming } from './session-timing.js';

/** Version-one wire types for the standalone control API. */
export const DEFAULT_SESSION_PORT = 8765;
export type SessionMode = 'coding' | 'research' | 'reasoning' | 'general';

export interface SessionFence {
  inputVersion: number;
  contractVersion: number;
  authorizationVersion: number;
  ownerEpoch: number;
  runId: string | null;
}

export interface SessionInfo {
  id: string;
  title?: string;
  /** Revision shared by title, archive, project and pin updates. */
  organizationRevision?: number;
  goal: string;
  mode: SessionMode;
  revision: number;
  forkedFrom?: { sessionId: string; revision: number; throughSequence: number };
  fence: SessionFence;
  run: SessionRun | null;
}

export interface RenameSession {
  requestId: string;
  title: string;
  expectedRevision?: number;
}

export interface RenameSessionResult {
  sessionId: string;
  title: string;
  organizationRevision: number;
}

export interface SessionListOptions {
  query?: string;
  archived?: 'exclude' | 'include' | 'only';
  /** null selects sessions without a project. */
  projectId?: string | null;
  limit?: number;
  cursor?: string;
}

export interface SessionListPage {
  sessions: Array<Omit<NavigationConversationItem, 'kind' | 'taskId'> & { id: string }>;
  total: number;
  nextCursor: string | null;
}

export interface StartSession {
  requestId: string;
  title?: string;
  /** Defaults to requestId, so a retry can recover the same session and first run. */
  sessionId?: string;
  prompt: string;
  mode?: SessionMode;
  projectId?: string;
  projectRevision?: number;
  modelEntryId?: string;
  strategy?: 'SINGLE' | 'ULTRA';
  extraReview?: boolean;
  autoReasoning?: boolean;
  maxSteps?: number;
  finalInstruction?: string;
}

export interface SubmitSessionMessage {
  requestId: string;
  prompt: string;
  fence: SessionFence;
  intent?: 'ADVANCE' | 'QUEUE' | 'INTERRUPT';
  maxSteps?: number;
}

export interface SessionSubmission {
  requestId: string;
  sessionId: string;
  status: 'RECEIVED' | 'QUEUED' | 'APPLIED' | 'REJECTED';
  reason: string | null;
  runId: string | null;
  fence: SessionFence;
  maxSteps: number | null;
  /** Present on current controllers when reading a pending receipt. */
  waitingFor?: 'APPROVAL' | 'RESUME' | 'RECONCILIATION' | null;
}

export function sessionSubmissionFromReceipt(receipt: UserSubmissionReceipt): SessionSubmission {
  return {
    requestId: receipt.submissionId,
    sessionId: receipt.taskId,
    status: receipt.status,
    reason: receipt.reason,
    runId: receipt.applied?.runId ?? null,
    fence: receipt.admitted,
    maxSteps: receipt.runPolicy?.maxSteps ?? null,
  };
}

export interface StopSessionRun {
  requestId: string;
  ownerEpoch: number;
  action?: 'INTERRUPT' | 'CANCEL' | 'PAUSE';
}

export interface ResumeSessionRun {
  requestId: string;
  revision: number;
}

export interface ForkSession {
  requestId: string;
  title?: string;
  sessionId?: string;
  revision: number;
  throughSequence: number;
  budgetLimit: number;
}

/** Resolve the parent's public history and independent budget at first commit. */
export interface ForkLatestSession extends Pick<ForkSession, 'requestId' | 'sessionId' | 'title'> {
  boundary: 'latest';
  budgetLimit?: number;
}

export interface SessionCheckpoint {
  /** Zero denotes the initial goal. Other values identify public user messages. */
  sequence: number;
  excerpt: string;
  workspaceRevisionHash: string | null;
}

export interface SessionCheckpointPage {
  revision: number;
  checkpoints: SessionCheckpoint[];
  nextAfterSequence: number | null;
}

export interface RewindSessionFiles {
  requestId: string;
  expectedRevision: number;
  beforeSequence: number;
}

export interface SessionFileRewindResult {
  sessionId: string;
  checkpointSequence: number;
  workspaceRevisionHash: string;
  restoredPaths: number;
}

export type RewindSession = RewindSessionFiles &
  (
    | { scope: 'files' }
    | { scope: 'conversation' | 'both'; continuationId?: string; budgetLimit?: number }
  );

export interface SessionHistoryRewindResult {
  sessionId: string;
  sourceSessionId: string;
  checkpointSequence: number;
  workspaceRevisionHash: string | null;
  restoredPaths: number;
}

export type SessionRewindResult = SessionFileRewindResult | SessionHistoryRewindResult;

export interface RunRef {
  sessionId: string;
  runId: string;
}

export interface TerminalRef {
  sessionId: string;
  terminalId: string;
}

export interface TerminalGrant {
  version: number;
  root: string;
}

export interface TerminalSize {
  columns: number;
  rows: number;
}

export interface TerminalView extends TerminalRef, TerminalSize {
  backend: 'conpty' | 'unix';
  state: 'STARTING' | 'RUNNING' | 'STOPPING' | 'EXITED' | 'FAILED' | 'LOST';
  processId: number | null;
  exitCode: number | null;
  signal: number | null;
  reason: 'user' | 'grant-changed' | 'daemon-shutdown' | 'launch-failed' | 'owner-lost' | null;
  ownerRevision: number;
  outputEnd: number;
}

export interface OpenTerminal extends TerminalSize {
  requestId: string;
  grantVersion: number;
}

export interface TerminalAttachment {
  ownerRevision: number;
  lease: string;
}

/** Byte offsets address the PTY's UTF-8 output; the encoded bytes can span code points. */
export interface TerminalOutput {
  terminal: TerminalView;
  from: number;
  to: number;
  truncated: boolean;
  dataBase64: string;
}

export interface SessionTranscript {
  format: 'horae-transcript-v1';
  sourceSessionId: string;
  sourceRevision: number;
  mode: SessionMode;
  goal: string;
  messages: Array<{ sequence: number; role: 'user' | 'assistant'; text: string }>;
}

export interface SessionArchive {
  transcript: SessionTranscript;
  sha256: string;
}

export interface ImportSessionArchive {
  requestId: string;
  sessionId?: string;
  modelEntryId?: string;
  archive: SessionArchive;
}

export interface SessionRunResult {
  run: SessionRun;
  lastMessage: SessionMessage | null;
  /** Missing on controllers predating session timing. Individual missing milestones are null. */
  timing?: SessionInteractionTiming;
}

export interface SessionToolApproval {
  id: string;
  runId: string;
  tool: string;
  status: 'PENDING' | 'APPROVED' | 'DENIED' | 'STALE' | 'RELEASED';
  policyRevision: number;
  decisionSource?: 'model-reviewer';
  reviewId?: string;
  /** Reviewable, scoped call descriptor with the proposed arguments. */
  call: { name: string };
}

export interface SessionApprovalPage {
  approvals: SessionToolApproval[];
  nextAfterSequence: number | null;
}
export type {
  ApprovalReview,
  ApprovalReviewerPolicy,
  ConfigureApprovalReviewer,
  RequestApprovalReview,
} from './approval-review.js';
export type { WorkspaceLanguageQuery, WorkspaceLanguageResult } from './workspace-language.js';
export type { NativeSandboxQuery, NativeSandboxResult } from './native-sandbox.js';
export type { ConfigureWebSearch, WebSearchSettings } from './web-search.js';
export type { EnableNetworkInput, RevokeNetworkInput, UserNetworkView } from './net.js';
export type {
  McpServerView,
  SaveMcpServer,
  McpServerRevision,
  McpTaskGrant,
  McpGrantChange,
  McpAuthorizationView,
} from './mcp-registry.js';
export type { McpAppSession, OpenMcpApp } from './mcp-app.js';
export type { ExtensionCommand, ExtensionReply } from './extensions.js';
export type { SkillCommand, SkillReply } from './skills.js';
export type { ReviewCommand, ReviewReply } from './reviews.js';
export type { ManageModelResources, ManageModelResourcesReply } from './model-resources.js';
export type { VideoManifest, VideoUpload } from './video.js';
export type { GoalCommand, GoalReply, SessionGoal, GoalChanged } from './session-goal.js';
export type { IdleTicket, IdleTicketCommand, IdleTicketReply } from './idle-ticket.js';
export type {
  HistoryImport,
  HistoryImportReport,
  HistoryAttachment,
  HistoryAttachmentData,
  HistoryAttachmentPage,
} from './history-import.js';
export type {
  CompanionAdminCommand,
  CompanionAdminReply,
  CompanionDevice,
  CompanionLease,
  CompanionTicket,
  CompanionDeviceCommand,
  CompanionDeviceReply,
  CompanionView,
} from './companion.js';
export type {
  GatewayAdminCommand,
  GatewayAdminReply,
  GatewayReceiptView,
  GatewayRouteView,
} from './gateway.js';
export type {
  LocationCommand,
  LocationReply,
  LocationView,
  RemoteSnapshot,
  RemoteFile,
  RemoteList,
} from './execution-location.js';
export type {
  SessionExecutionCommand,
  SessionExecutionReply,
  UserExecutionsView,
  ExecutionLogPage,
} from './user-execution.js';
export type { WorkboardCardView, WorkboardCommand, WorkboardReply } from './workboard.js';
export type { TeamCommand, TeamInboxPage, TeamReply } from './team.js';
export type {
  WorkflowCommand,
  WorkflowReply,
  WorkflowRunView,
  WorkflowRunRequest,
  WorkflowDefinition,
  WorkflowDefinitionRecord,
  WorkflowSchedule,
} from './workflow.js';

export interface DecideSessionApproval {
  requestId: string;
  policyRevision: number;
  decision: 'APPROVE' | 'DENY';
  reason?: string;
}
