import { type Task, type Operation, type ModelExecutionRecord } from '../../contracts/src/index.js';
import {
  UserClusterActionInputSchema,
  ClusterNextInputSchema,
  ClusterObserveInputSchema,
  type ClusterPlan,
  type ClusterScope,
  type ClusterTurn,
  type ClusterNextResult,
} from '../../contracts/src/cluster.js';
import { type CollaborationSlot } from '../../contracts/src/collaboration.js';
import type { ReasoningWorkUnit } from '../../contracts/src/reasoning-assist.js';
import {
  type UserTaskRoot,
  type UserTaskState,
  type UserToolRequest,
  type WorkProposal,
} from '../../contracts/src/user-task.js';
import type { TaskView } from '../../contracts/src/task-view.js';
import { z } from 'zod';
import { ResearchProvenance, ResearchDossierRef } from '../../contracts/src/research.js';
import type { ClusterRecords } from './cluster-records.js';
import type { ClusterReadAuthority } from './cluster-read.js';
import type { ClusterControlAuthority } from './cluster-control.js';
import type { ClusterLifecycleAuthority } from './cluster-lifecycle.js';
import type { ClusterActionAuthority } from './cluster-actions.js';
import type { ClusterTurnAdmission } from './cluster-turn-admission.js';
import type { ClusterObservationAuthority } from './cluster-observation.js';
import type { ClusterToolControl } from './cluster-tool-control.js';
import type { ClusterWorkTools } from './cluster-work-tools.js';
export interface ClusterHost {
  publishWorkspace(taskId: string, commandId: string, from: string, to: string): void;
  acceptEvidencePatch?(
    task: Task,
    patchId: string,
    dossier: ResearchDossierRef,
    provenance: ResearchProvenance,
  ): unknown;
  reasoningHandoffs?(taskId: string, scopeId: string): unknown[];
  dialogueReports?(
    taskId: string,
    scopeId: string,
  ): NonNullable<import('./user-context-types.js').UserContextSource['dialogueReports']>;
  dialogueOffer?(taskId: string, scopeId: string): unknown;
  allowLegacyReasoningRequest?(taskId: string): boolean;
  issueDialogueReports?(
    task: Task,
    scopeId: string,
    turnId: string,
    prompt: string,
  ): Pick<ClusterTurn, 'dialogueReportWorkUnitId' | 'legacyDialogueReportWorkUnitId'> | void;
  reportStillCurrent?(task: Task, unit: ReasoningWorkUnit): boolean;
  dialogueTurnCurrent?(task: Task, turn: ClusterTurn): boolean;
  rootReasoningConsumer?(
    taskId: string,
  ): { scopeId: string; epoch: number; premiseVersion: string } | null;
  cancelReasoningConsumer?(taskId: string, scopeId: string, epoch: number, reason: string): void;
  requestReasoning?(
    taskId: string,
    scopeId: string,
    scopeEpoch: number,
    turnId: string,
    proposal: WorkProposal,
  ): { started: boolean; reason: string; workUnitId?: string };
  abandonScopedKnowledge?(task: Task, request: UserToolRequest): void;
  verifyReasoningReservation?(taskId: string): void;
  reasoningReservation?(taskId: string): number;
  reasoningAdmission?(
    taskId: string,
  ): { provider: 'openai' | 'anthropic' | 'google'; ready: boolean } | null;
  ownerEpoch: number;
  task(id: string): Task;
  view(id: string): TaskView;
  root(id: string): UserTaskRoot;
  state(id: string): UserTaskState;
  slot(input: unknown): CollaborationSlot;
  capabilities(task: Task, turnId: string): string[];
  prepare(task: Task, scope: ClusterScope, turn: ClusterTurn, prompt: string): ModelExecutionRecord;
  event(task: Task, type: string, detail: unknown): void;
}
export interface PendingClusterTool {
  callIndex?: number;
  taskId: string;
  planId: string;
  scopeId: string;
  scopeEpoch: number;
  turnId: string;
  proposalArtifactHash: string;
  state: 'PENDING' | 'APPLIED' | 'DENIED' | 'STALE';
}
export interface ClusterObservationFacts {
  candidateArtifactHash?: string;
  responseArtifactHash?: string;
}
export type ClusterActionInput = z.infer<typeof UserClusterActionInputSchema>;
export interface ClusterActionFrame {
  i: ClusterActionInput;
  p: ClusterPlan;
  t: Task;
  actor: ClusterScope | null;
  fromModel: boolean;
  provenance: ResearchProvenance;
}
export interface ClusterTurnFrame {
  i: z.infer<typeof ClusterNextInputSchema>;
  t: Task;
  p: ClusterPlan;
  s: ClusterScope;
  none(reason: string | null): ClusterNextResult;
}
export interface ClusterObservationFrame {
  dialogueReport?: ReasoningWorkUnit;
  i: z.infer<typeof ClusterObserveInputSchema>;
  t: Task;
  p: ClusterPlan;
  s: ClusterScope;
  turn: ClusterTurn;
  op: Operation;
  facts: ClusterObservationFacts & { candidateArtifactHash: string };
}
export type TeamToolCall = NonNullable<WorkProposal['tool']>;
export interface ClusterToolFrame {
  t: Task;
  p: ClusterPlan;
  s: ClusterScope;
  turn: ClusterTurn;
  proposal: WorkProposal;
  hash: string;
  allowed: string[];
}
export interface ScopedToolAdapter {
  bounds: { maxScannedBytes: number; maxResultBytes: number; maxWrittenBytes?: number };
  execute(): unknown;
}
export interface ClusterPorts {
  plan: ClusterRecords['plan'];
  scopes: ClusterRecords['scopes'];
  turns: ClusterRecords['turns'];
  turn: ClusterRecords['turn'];
  putTurn: ClusterRecords['putTurn'];
  put: ClusterRecords['put'];
  scope: ClusterRecords['scope'];
  op: ClusterRecords['op'];
  current: ClusterRecords['current'];
  record: ClusterRecords['record'];
  messages: ClusterRecords['messages'];
  page: ClusterRecords['page'];
  calls: ClusterRecords['calls'];
  counts: ClusterRecords['counts'];
  contextOperations: ClusterRecords['contextOperations'];
  readyWait: ClusterRecords['readyWait'];
  rootReady: ClusterRecords['rootReady'];
  unresolved: ClusterRecords['unresolved'];
  rootTail: ClusterRecords['rootTail'];
  context: ClusterReadAuthority['context'];
  freezeRootTurn: ClusterReadAuthority['freezeRootTurn'];
  ackRootTurn: ClusterReadAuthority['ackRootTurn'];
  view: ClusterReadAuthority['view'];
  allowedArtifacts: ClusterReadAuthority['allowedArtifacts'];
  knowledgeBindings: ClusterReadAuthority['knowledgeBindings'];
  instructions: ClusterReadAuthority['instructions'];
  materialPage: ClusterReadAuthority['materialPage'];
  validateMaterialRecall: ClusterReadAuthority['validateMaterialRecall'];
  verify: ClusterReadAuthority['verify'];
  configure: ClusterControlAuthority['configure'];
  checkPaths: ClusterControlAuthority['checkPaths'];
  pathAllowed: ClusterControlAuthority['pathAllowed'];
  descendant: ClusterControlAuthority['descendant'];
  stopScope: ClusterControlAuthority['stopScope'];
  controlTree: ClusterControlAuthority['controlTree'];
  mergeWorkspace: ClusterControlAuthority['mergeWorkspace'];
  reasoningConsumer: ClusterLifecycleAuthority['reasoningConsumer'];
  setReasoningWait: ClusterLifecycleAuthority['setReasoningWait'];
  acceptReasoningResponse: ClusterLifecycleAuthority['acceptReasoningResponse'];
  sync: ClusterLifecycleAuthority['sync'];
  authorizationChanged: ClusterLifecycleAuthority['authorizationChanged'];
  recover: ClusterLifecycleAuthority['recover'];
  yieldUnreleased: ClusterLifecycleAuthority['yieldUnreleased'];
  action: ClusterActionAuthority['action'];
  dependenciesReady: ClusterTurnAdmission['dependenciesReady'];
  dispatchOrder: ClusterTurnAdmission['dispatchOrder'];
  next: ClusterTurnAdmission['next'];
  release: ClusterTurnAdmission['release'];
  observe: ClusterObservationAuthority['observe'];
  advanceToolBatch: ClusterToolControl['advanceToolBatch'];
  toolId: ClusterToolControl['toolId'];
  approveTool: ClusterToolControl['approveTool'];
  finishPendingTool: ClusterToolControl['finishPendingTool'];
  approvalDecided: ClusterToolControl['approvalDecided'];
  toolCurrent: ClusterToolControl['toolCurrent'];
  finishJob: ClusterToolControl['finishJob'];
  tool: ClusterWorkTools['tool'];
}
