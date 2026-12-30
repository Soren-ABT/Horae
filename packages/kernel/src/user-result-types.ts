import type { Task, Operation } from '../../contracts/src/index.js';
import type {
  UserTaskState,
  UserTurnRecord,
  UserRunRecord,
  UserToolRequest,
  UserWorkspace,
  WorkProposal,
} from '../../contracts/src/user-task.js';
import type { BillingResult } from '../../providers/src/billing.js';
import type { RecallSource } from '../../contracts/src/context-recall.js';
import type { ModelFailure } from '../../contracts/src/model-execution.js';
import type { ModelStreamTiming } from '../../contracts/src/session-timing.js';
import type { ParseLevel } from './proposal-parse.js';
import type { ClusterAuthority } from './cluster-state.js';
import type { ReasoningAuthority } from './reasoning-state.js';
import type { ToolProposalAdmission } from './tool-proposal-admission.js';
export interface ModelResultFacts {
  reasoningSummary?: string;
  reasoningSummaryTruncated?: true;
  failure?: ModelFailure;
  /** Provider signed off, but the tool stream was unusable and could not be dispatched. */
  toolProtocolError?: true;
  /** The sealed native response ended during a single undispatched workspace edit. */
  nativeWriteTruncated?: true;
  /** A sealed text edit was cut off after its closing brace. No admission. */
  textWriteTruncated?: true;
  /** A clean terminal with no public answer or tool, including thought-only responses. */
  emptyReply?: true;
  /** A provider cutoff during plain public prose, with no call in the stream. */
  answerInterrupted?: true;
  /** The sealed native turn narrated an action but supplied no invocation. */
  nativeToolAbsent?: true;
  /** Contradictory finish on the sealed Chat stream. No invocation was admitted. */
  nativeToolDiscarded?: true;
  /** A provider-confirmed exhausted context cannot be repaired by a longer answer. */
  contextWindowExceeded?: true;
  /** An HTTP rejection received before any provider frame. No model terminal or usage is implied. */
  requestRejected?: true;
  paymentRequired?: true;
  nativeUsage?: unknown;
  nativeCompletionHash?: string;
  reason: string;
  terminal: boolean;
  hasErrors: boolean;
  candidateArtifactHash?: string;
  responseArtifactHash?: string;
  partialResponseArtifactHash?: string;
  billing: BillingResult;
  streamArtifactHash: string;
  timing?: ModelStreamTiming;
}
export interface UserResultContext {
  taskId: string;
  operationId: string;
  facts: ModelResultFacts;
  task: Task;
  state: UserTaskState;
  turn: UserTurnRecord;
  run: UserRunRecord;
  parsed: WorkProposal | null;
  parseLevel: ParseLevel;
  responseText: string;
  degraded: boolean;
  toolProtocolError: boolean;
  recovery?: import('./tool-recovery.js').ToolRecovery;
  fileCheck?: import('./file-delivery.js').FileCheck;
  verification?: import('./coding-verification.js').CodingExecutionEvidence;
  continuedAnswer?: true;
  visibleGoal?: WorkProposal['goalProgress'];
  refusedBatch?: string | undefined;
  staleReport: boolean;
  messageId: string | null;
}
/** Only the reads and authority transitions needed by settlement; no Engine dependency. */
export interface UserResultPort {
  clusters(): Pick<
    ClusterAuthority,
    | 'turn'
    | 'acceptReasoningResponse'
    | 'setReasoningWait'
    | 'ackRootTurn'
    | 'yieldUnreleased'
    | 'plan'
    | 'action'
    | 'unresolved'
  >;
  reasonings(): Pick<
    ReasoningAuthority,
    | 'auto'
    | 'canObserve'
    | 'observe'
    | 'selected'
    | 'validateStageRecall'
    | 'observeDialogue'
    | 'reportStillCurrent'
    | 'dialogueTurnCurrent'
  >;
  task(id: string): Task;
  userState(id: string): UserTaskState;
  userTurns(id: string): UserTurnRecord[];
  userRun(id: string, taskId: string): UserRunRecord;
  op(taskId: string, operationId: string): Operation;
  fail(code: string, message: string): never;
  save(task: Task, type: string, detail: unknown): void;
  toolProposals(): Pick<
    ToolProposalAdmission,
    'recordNativeRefusals' | 'admit' | 'admitDialogueSearch'
  >;
  sourceRecallPages(task: Task, requests: RecallSource[], reasoningWorkUnitId?: string): unknown;
  validateKnowledgeRecall(
    task: Task,
    turn: UserTurnRecord,
    input: NonNullable<WorkProposal['recallKnowledge']>,
  ): void;
  toolResultDisclosable(task: Task, request: UserToolRequest): boolean;
  costBoundViolated(taskId: string): boolean;
  workspace(taskId: string): UserWorkspace | null;
  reasoningConsumer(
    taskId: string,
    scopeId: string,
  ): { consumer: { epoch: number; premiseVersion: string } } | null;
}
