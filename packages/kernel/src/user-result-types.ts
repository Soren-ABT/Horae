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
import type { ModelStreamTiming } from '../../contracts/src/session-timing.js';
import type { ParseLevel } from './proposal-parse.js';
import type { ClusterAuthority } from './cluster-state.js';
import type { ReasoningAuthority } from './reasoning-state.js';
import type { ToolProposalAdmission } from './tool-proposal-admission.js';
export interface ModelResultFacts {
  paymentRequired?: true;
  nativeUsage?: unknown;
  nativeCompletionHash?: string;
  reason: string;
  terminal: boolean;
  hasErrors: boolean;
  candidateArtifactHash?: string;
  responseArtifactHash?: string;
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
  mixedDialogueRequest: boolean;
  unsupportedAttribution: boolean;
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
  collaborationProposal(
    task: Task,
    turn: UserTurnRecord,
    proposal: WorkProposal,
    artifactHash: string,
  ): 'CONTINUE' | 'COMPLETE' | 'ERROR' | null;
  reasoningConsumer(
    taskId: string,
    scopeId: string,
  ): { consumer: { epoch: number; premiseVersion: string } } | null;
}
