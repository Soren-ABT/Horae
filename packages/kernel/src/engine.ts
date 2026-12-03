import { userReadActions } from './user-task-read-actions.js';
import {
  pendingRuntimeSwitchTaskIds,
  tasksWithLegacyReviewGate,
  unfinishedUserRuns,
} from './task-recovery-queries.js';
import {
  defaultConversationTitle,
  presentUserMessages,
  presentTaskTools,
  presentInstructionManifest,
  userReadArtifacts,
} from './user-task-read-presentation.js';
import { UserWorkspaceEnableAuthority } from './user-workspace-enable.js';
import { ModelPreparation } from './model-preparation.js';
import { ModelResultSettlement } from './model-result-settlement.js';
import type { ModelPrepared, ModelReleased } from './model-lifecycle-types.js';
import { TaskCommandTransitions } from './task-command-transitions.js';
import { UserLearningAuthority } from './user-learning-authority.js';
import { UserCollaborationAuthority } from './user-collaboration-authority.js';
import { UserResultSettlement } from './user-result-settlement.js';
import type { ModelResultFacts } from './user-result-types.js';
import { ModelRequestPreparation } from './model-request-preparation.js';
import { WorkspacePublicationAuthority } from './workspace-publication-authority.js';
import { ScopedReasoningTurns } from './scoped-reasoning-turns.js';
import { RootTurnContexts } from './root-turn-context.js';
import { UserTurnAuthority } from './user-turn-authority.js';
import { requireTaskRun } from './task-run-record.js';
import { withDialogueMessageSources } from './reasoning-public-answer.js';
import { publicMessagePage, recentTurnOperations } from './task-read-queries.js';
import {
  selectedTaskLedger,
  taskHasUnresolvedOperation,
  recentUserTurns,
  runHasAdmittedTurn,
  orderedTaskTools,
  orderedTaskEvidence,
  recentHumanReviews,
} from './task-read-ledger.js';
import { taskCostBoundViolated } from './task-cost-bound.js';
import { ToolApprovalControl } from './tool-approval-control.js';
import { UserToolAdmission } from './user-tool-admission.js';
import { ObjectToolAuthority } from './object-tool-lifecycle.js';
import { ResearchToolAuthority } from './research-tool-lifecycle.js';
import { ProgramToolAuthority } from './program-tool-lifecycle.js';
import {
  LocalToolSettlement,
  workspaceObservation,
  readWorkspaceLogSource,
} from './local-tool-support.js';
import { ToolProposalAdmission } from './tool-proposal-admission.js';
import { UserToolSettlement } from './user-tool-settlement.js';
import { SnapshotToolProofs } from './tool-result-proofs.js';
import { UserInboxAuthority, type UserInboxRecord } from './user-inbox.js';
import { UserRunControl } from './user-run-control.js';
import { yieldUnreleasedUserTurn } from './user-turn-yield.js';
import { commitTask } from './task-commit.js';
import { scheduledRecoveryIssues, scheduledRunPage } from './scheduled-records.js';
import { taskPlanContext } from './task-plan-state.js';
import { SubagentAuthority, subagentCurrent } from './subagent-state.js';
import { NavigationAuthority } from './navigation-state.js';
import { BoundTaskCreateCommandSchema, IdentifierSchema } from '../../contracts/src/index.js';
import { GetSubagentInputSchema, ListSubagentsInputSchema } from '../../contracts/src/subagent.js';
import {
  ForkUserTaskCommandSchema,
  type ForkUserTaskResult,
  type TaskForkRecord,
} from '../../contracts/src/task-branch.js';
import { createReadOnlyBranch } from './task-branch.js';
import { CoordinationValidationAuthority } from './coordination-validation.js';
import { WorkPlanAuthority } from './work-plan.js';
import {
  RuntimeSwitchAuthority,
  pendingArchitectureSwitch,
  assertRuntimeAdmission,
  yieldUnreleasedTaskActions,
} from './runtime-switch.js';
import { freezeCandidateAttempt } from './candidate-attempt.js';
import { type ProgramBrokerResponse } from '../../contracts/src/program-broker.js';
import { putScopeToolResult } from './scope-tool-history.js';
import {
  toolSurfacePolicy,
  type RuntimeLearningView,
} from '../../contracts/src/runtime-learning.js';
import { HarnessPolicyAuthority } from './harness-policy.js';
import { ProjectMemoryAuthority } from './project-memory.js';
import { EvaluationTrialAuthority } from './evaluation-trials.js';
import { ProcedureAuthority } from './procedure-state.js';
import { ToolSurfaceAuthority } from './tool-surface.js';
import { ContextInspectionAuthority } from './context-inspection.js';
import { ProcedureValidationAuthority } from './procedure-validation.js';
import { MemoryMaintenanceAuthority } from './memory-maintenance.js';
import { RuntimeControlCommandSchema } from '../../contracts/src/runtime.js';
import { IntegrationAuthority } from './integration-state.js';
import { TaskMemoryAuthority } from './context-runtime.js';
import { ObjectAuthority } from './object-state.js';
import { NativeSessionAuthority } from './native-session.js';
import { CandidateAuthority } from './candidate-state.js';
import { SelectCandidateSchema } from '../../contracts/src/candidates.js';
import { EvidenceViewAuthority } from './evidence-view-state.js';
import { RuntimeAuthority } from './runtime-state.js';
import { createHash, randomUUID } from 'node:crypto';
import { ModelResourceAuthority } from './model-resources.js';
import { readBoundModelConnection } from './model-connection-binding.js';
import { reserveGoalTokens } from './session-goal-accounting.js';
import { ResourceQuotaAuthority } from './resource-quota.js';
import { dirname } from 'node:path';
import { ExecutionAuthority } from './execution-state.js';
import { HostExecAuthority } from './host-exec-state.js';
import { readUserNetwork } from './net-operations.js';
import * as networkState from './net-state.js';
import {
  EnableNetworkInputSchema,
  GetNetworkInputSchema,
  RevokeNetworkInputSchema,
  type UserNetworkView,
} from '../../contracts/src/net.js';
import {
  CancelScheduleInputSchema,
  CreateScheduleInputSchema,
  GetScheduleInputSchema,
  type Schedule,
} from '../../contracts/src/schedule.js';
import { createSchedule, readSchedule, transitionSchedule } from './schedule-state.js';
import {
  AckScheduledFailureInputSchema,
  CreateScheduledTaskInputSchema,
  DeleteScheduledTaskInputSchema,
  GetScheduledTaskInputSchema,
  type ScheduledRunStatus,
  ListScheduledFailuresInputSchema,
  ListScheduledRunsInputSchema,
  ListScheduledTasksInputSchema,
  RestoreScheduledTaskInputSchema,
  RunScheduledTaskInputSchema,
  SetScheduledTaskStateInputSchema,
  UpdateScheduledTaskInputSchema,
} from '../../contracts/src/scheduled-task.js';
import {
  ackScheduledFailure,
  createScheduledTask,
  deleteScheduledTask,
  listScheduledFailures,
  listScheduledTasks,
  markScheduledRunDispatched,
  markScheduledRunRunning,
  pauseScheduledTask,
  pendingScheduledRuns,
  readScheduledTask,
  resumeScheduledTask,
  restoreScheduledTask,
  runScheduledTaskNow,
  settleScheduledRun,
  tickScheduledTasks,
  updateScheduledTask,
  viewOf,
} from './scheduled-task-state.js';
import { expiredScheduledRun, reconcileScheduledRuns } from './scheduled-recovery.js';
import {
  ArtifactExportInputSchema,
  GetUserQuestionInputSchema,
  type ArtifactExportRecord,
  type Question,
  type UserQuestionView,
} from '../../contracts/src/user-task.js';
import { HostExecRunner, cancelHostExec, hostExecOutput } from './host-exec-runner.js';
import {
  readHostExecGrant,
  revokeHostExecGrant,
  validateHostRoot,
  writeHostExecGrant,
} from './host-exec-grant.js';
import {
  CancelHostExecInputSchema,
  EnableHostExecInputSchema,
  GetHostExecInputSchema,
  HOST_EXEC_POLICY_VERSION,
  RevokeHostExecInputSchema,
  RunHostExecInputSchema,
  type UserHostExecView,
} from '../../contracts/src/host-exec-grant.js';
import type { HostExecRecord } from '../../contracts/src/host-exec.js';
import { JobAuthority } from './background-jobs.js';
import { BackgroundJobRunner, type JobLauncher } from './background-job-runner.js';
import {
  GetBackgroundJobsInputSchema,
  StartBackgroundJobInputSchema,
  StopBackgroundJobInputSchema,
  TailBackgroundJobInputSchema,
  type BackgroundJobRecord,
  type BackgroundJobTail,
  type UserBackgroundJobsView,
} from '../../contracts/src/background-job.js';
import { UserMessageSearchAuthority } from './message-search.js';
import { ResearchAuthority } from './research-state.js';
import { ResearchSourceResolver, listCurrentRootResearchReads } from './research-sources.js';
import { ResearchSourceQueryAuthority } from './research-source-query.js';
import {
  EnableUserResearchInputSchema,
  type UserResearchView,
} from '../../contracts/src/research.js';
import { type ResearchBinding } from '../../contracts/src/research-tool.js';
import { ApprovalAuthority } from './approval-state.js';
import {
  ConfigureUserApprovalInputSchema,
  DecideUserApprovalInputSchema,
  type ApprovalDescriptor,
  type ApprovalRequest,
  type ApprovalDecisionResult,
} from '../../contracts/src/approval.js';
import { ClusterAuthority } from './cluster-state.js';
import { BrowserGrantAuthority } from './browser-state.js';
import { PermissionAuthority } from './permission-state.js';
import { resolveSandbox, type SandboxAction } from './sandbox-policy.js';
import { SetPermissionInputSchema, type PermissionStateView } from '../../contracts/src/sandbox.js';
import { ContextManagementAuthority, type ContextPreparation } from './context-management.js';
import { ContextJobRequestSchema } from '../../contracts/src/context-management.js';
import type { RecallSource } from '../../contracts/src/context-recall.js';
import { readContextRange } from './context-candidates.js';
import { z } from 'zod';
import { rootReasoningConsumer } from './reasoning-start.js';
import { ReasoningAuthority } from './reasoning-state.js';
import {
  type StartUserReasoningInput,
  type UserReasoningView,
  type UserReasoningList,
} from '../../contracts/src/reasoning-assist.js';
import {
  ClusterNextInputSchema,
  DisableUserClusterInputSchema,
  type ClusterScope,
  type ClusterTurn,
  type UserClusterView,
  type ClusterNextResult,
} from '../../contracts/src/cluster.js';
import { KnowledgeAuthority } from './knowledge-state.js';
import { PdfImportAuthority } from './pdf-import-state.js';
import { AttachmentIntakeAuthority } from './attachment-intake-state.js';
import { TaskAttachmentAuthority } from './attachment-state.js';
import {
  AttachmentSelectionsSchema,
  GetUserAttachmentsInputSchema,
  RevokeUserAttachmentInputSchema,
  type AttachmentSelection,
  type AttachmentAssociation,
} from '../../contracts/src/attachments.js';
import {
  BindUserKnowledgeInputSchema,
  RevokeUserKnowledgeInputSchema,
  type UserKnowledgeGrant,
} from '../../contracts/src/user-knowledge.js';
import {
  EnableUserExecutionInputSchema,
  RevokeUserExecutionInputSchema,
  GetUserExecutionsInputSchema,
  CancelUserExecutionInputSchema,
  GetExecutionLogInputSchema,
  ExecutionClaimInputSchema,
  ExecutionObserveInputSchema,
  ExecutionRequestErrorResultSchema,
  type WorkspaceLogToolResult,
  type ExecutionJob,
  type UserExecutionsView,
} from '../../contracts/src/user-execution.js';
import {
  addWorkspaceRoot,
  loadWorkspaceRevision,
  getWorkspaceChanges,
  syncWorkspaceFromDisk,
  readWorkspaceFile,
} from '../../workspaces/src/index.js';
import {
  ListChangeSetsInputSchema,
  RevisionFileInputSchema,
  type ListChangeSetsView,
  type RevertChangeSetView,
} from '../../contracts/src/review.js';
import { ChangeReviewAuthority } from './change-review-state.js';
import { checkpointWorkspace, WorkspaceRewindAuthority } from './session-rewind.js';
import type { SessionRewindResult } from '../../contracts/src/session-api.js';
import { StorageUsageAuthority } from './storage-usage-state.js';
import { ActivityAuthority } from './activity-state.js';
import { ListActivityInputSchema, type ListActivityView } from '../../contracts/src/activity.js';
import type { StorageBreakdown } from '../../contracts/src/storage-breakdown.js';
import {
  CommandSchema,
  HoraeError,
  canonicalJson,
  type Command,
  type EvidenceReceipt,
  type Operation,
  type Task,
  ModelReleaseSchema,
  ModelGetSchema,
  ModelUnknownSchema,
  RealModelBindingSchema,
  type ModelExecutionRecord,
} from '../../contracts/src/index.js';
import { ConnectionRecordSchema, type ConnectionRecord } from '../../contracts/src/connections.js';
import { OFFICIAL_ENDPOINTS } from '../../providers/src/types.js';
import { backendUsesLoopback, hasModelCredentials } from '../../contracts/src/model-backend.js';
import { createPriceProfile, estimateReservation } from '../../providers/src/billing.js';
import { ArtifactStore, type Store } from '../../storage/src/index.js';
import {
  ConfigureUserCollaborationInputSchema,
  DisableUserCollaborationInputSchema,
  CollaborationPlanSchema,
  CollaborationSlotSchema,
  CollaborationModelInputSchema,
  type CollaborationPlan,
  type CollaborationSlot,
  type CollaborationTurn,
  type UserCollaborationView,
  type UserCollaborationStagesPage,
} from '../../contracts/src/collaboration.js';
import {
  AppendUserMessageInputSchema,
  type UserInboxYieldResult,
  type UserSubmissionResult,
  type UserInboxPage,
  CreateUserTaskInputSchema,
  GetUserTaskInputSchema,
  MigrateUserTaskInputSchema,
  UserTaskHandoffSchema,
  type UserTaskHandoff,
  ReviewUserTaskInputSchema,
  requiresWorkspaceReview,
  UserNextTurnInputSchema,
  USER_TASK_LIMITS,
  type HumanReviewReceipt,
  type UserMessageRecord,
  type UserNextTurnResult,
  type UserRunRecord,
  type UserTaskRoot,
  type UserTaskState,
  type UserTaskView,
  type UserTurnRecord,
  BindUserProjectInputSchema,
  RevokeUserProjectInputSchema,
  GetProjectSnapshotInputSchema,
  UserToolBatchInputSchema,
  UserToolNextInputSchema,
  UserToolRecoverInputSchema,
  UserToolResultInputSchema,
  AddUserWorkspaceRootInputSchema,
  EnableUserWorkspaceInputSchema,
  RevokeUserWorkspaceInputSchema,
  ReviewUserWorkspaceInputSchema,
  GetUserWorkspaceInputSchema,
  GetUserWorkspaceFileInputSchema,
  type UserWorkspace,
  type UserWorkspacePage,
  type UserWorkspaceReview,
  ToolCapabilityManifestSchema,
  type UserProjectGrant,
  type UserToolBudget,
  type UserToolRequest,
  type UserToolNextResult,
  type UserToolBatchPlan,
  type ToolCapabilityManifest,
  type ProjectSnapshotPage,
} from '../../contracts/src/user-task.js';
import { buildUserContext } from './user-context.js';
import { ProjectFileQueryAuthority } from './project-file-query.js';
import type { ProjectFileNamesPage } from '../../contracts/src/project-file-query.js';
import { loadProjectInstructions } from './project-instructions.js';
import { stageHistory, recallStagePages } from './stage-recall.js';
import {
  ProjectManifestSchema,
  ProjectSnapshotSummarySchema,
  PROJECT_POLICY_VERSION,
  type ProjectSnapshotSummary,
  type ProjectManifest,
} from '../../contracts/src/project.js';
export type { ModelPrepared, ModelReleased } from './model-lifecycle-types.js';

/** Capabilities a scheduled run may use; everything else is denied while unattended. */
export const SCHEDULED_RESTRICTED_CAPABILITIES = Object.freeze([
  'knowledge.search',
  'knowledge.read',
  'project.list',
  'project.read',
  'project.search',
  'workspace.list',
  'workspace.read',
  'workspace.search',
  'workspace.edit',
  'workspace.run',
]);
const SCHEDULED_CAPABILITY_HASH = createHash('sha256')
  .update(JSON.stringify([...SCHEDULED_RESTRICTED_CAPABILITIES]))
  .digest('hex');

import type { TaskView } from '../../contracts/src/task-view.js';
export type { TaskView } from '../../contracts/src/task-view.js';

export type { ModelResultFacts } from './user-result-types.js';

/** Trusted state actor only. No provider, tool or renderer receives this object. */
export class Engine {
  private readonly publications: WorkspacePublicationAuthority;
  private messageSearchAuthority: UserMessageSearchAuthority | undefined;
  private researchResolver: ResearchSourceResolver | undefined;
  private researchSourceQueryAuthority: ResearchSourceQueryAuthority | undefined;
  constructor(
    private readonly store: Store,
    private readonly artifacts: ArtifactStore,
    private readonly owner: { id: string; epoch: number },
    /** Process seams for background jobs; production uses the detached launcher. */
    private readonly jobOptions: {
      launcher?: JobLauncher;
      alive?: (pid: number) => boolean;
    } = {},
  ) {
    this.publications = new WorkspacePublicationAuthority(store, artifacts, owner);
    this.publications.recover();
  }
  runtimeBind(
    taskId: string,
    architecture: 'SINGLE' | 'ULTRA',
    snapshotId: string,
    modelOnly = false,
  ) {
    const binding = new RuntimeAuthority(this.store, this.artifacts).create(
      taskId,
      architecture,
      snapshotId,
    );
    if (modelOnly) return binding;
    const task = this.task(taskId);
    task.allowedCapabilities = [
      ...new Set([
        ...task.allowedCapabilities,
        'tools.discover',
        'context.inspect',
        'objects.list',
        'objects.read',
        'objects.assess',
        'procedures.read',
        'browser.control',
        ...(!this.store.getRecord('subagent-child', taskId) ? ['agent.delegate'] : []),
      ]),
    ];
    this.store.putRecord('task', taskId, task);
    return binding;
  }

  private messageSearch(): UserMessageSearchAuthority {
    return (this.messageSearchAuthority ??= new UserMessageSearchAuthority(
      this.store,
      this.artifacts,
    ));
  }
  queryUserMessages(raw: unknown) {
    return this.messageSearch().query(raw);
  }
  openUserMessageSearchSource(raw: unknown) {
    return this.messageSearch().openSource(raw);
  }

  private research(): ResearchAuthority {
    return new ResearchAuthority(this.store, this.artifacts, {
      task: (id) => this.task(id),
      state: (id) => this.userState(id),
      quiescent: (task, ignoredToolRequestId) => {
        const state = this.userState(task.id);
        if (
          !ignoredToolRequestId &&
          state.runId &&
          ['ACTIVE', 'PAUSING'].includes(this.userRun(state.runId, task.id).state)
        )
          return 'RUN_ACTIVE';
        if (
          this.operations(task.id).some((op) =>
            ['ADMITTED', 'DISPATCHED', 'UNKNOWN'].includes(op.status),
          )
        )
          return 'UNRESOLVED_OPERATION';
        if (
          this.toolRequests(task.id).some(
            (tool) =>
              tool.id !== ignoredToolRequestId &&
              ['QUEUED', 'DISPATCHED', 'RECOVERY_REQUIRED'].includes(tool.state),
          )
        )
          return 'UNRESOLVED_TOOL';
        if (this.executions().pending(task.id).length) return 'UNRESOLVED_EXECUTION';
        if (this.inboxPending(task.id).length) return 'SUBMISSION_PENDING';
        if (this.reasonings().blocks(task.id)) return 'REASONING_DISPOSITION_REQUIRED';
        if (this.costBoundViolated(task.id) || task.spent > task.budgetLimit)
          return 'BUDGET_EXCEEDED';
        return null;
      },
      save: (task, event, payload) => {
        if (event === 'ResearchEvidenceEnabled')
          task.allowedCapabilities = [
            ...new Set([
              ...task.allowedCapabilities,
              'research.read',
              'research.propose',
              'research.patch',
              'research.check',
            ]),
          ];
        this.save(task, event, payload);
      },
      createResolver: (task) => {
        this.researchResolver = new ResearchSourceResolver(this.store, this.artifacts, task);
        return this.researchResolver;
      },
    });
  }
  private researchBinding(taskId: string): ResearchBinding | undefined {
    const policy = this.research().policy(taskId);
    return policy
      ? { policyRevision: policy.revision, policyArtifactHash: policy.artifactHash }
      : undefined;
  }
  userEnableResearch(raw: unknown): UserResearchView {
    const input = EnableUserResearchInputSchema.parse(raw);
    return this.userWrite(() => this.research().enable(input));
  }
  userProposeResearch(raw: unknown): UserResearchView {
    return this.userWrite(() => this.research().propose(raw));
  }
  userPatchResearch(raw: unknown): UserResearchView {
    return this.userWrite(() => this.research().patch(raw));
  }
  userCheckResearch(raw: unknown): UserResearchView {
    return this.userWrite(() => this.research().check(raw));
  }
  userGetResearch(raw: unknown): UserResearchView {
    return this.research().get(raw);
  }
  userReadResearch(raw: unknown) {
    return this.research().read(raw);
  }
  userResearchSources(raw: unknown) {
    this.researchSourceQueryAuthority ??= new ResearchSourceQueryAuthority(
      (taskId) => {
        const task = this.task(taskId);
        this.userRoot(taskId);
        return {
          task,
          identity: {
            taskId,
            inputVersion: task.inputVersion,
            contractVersion: task.contractVersion,
            authorizationVersion: task.authorizationVersion,
            ownerEpoch: task.ownerEpoch,
            status: task.status,
            allowedCapabilities: task.allowedCapabilities,
            project: this.projectGrant(taskId),
            knowledge: this.knowledge().grant(taskId),
            knowledgeBindings: this.knowledge().authorizedBindings(taskId),
            reads: listCurrentRootResearchReads(this.store, task)
              .map((request) => ({
                id: request.id,
                receipt: request.receiptArtifactHash,
                result: request.resultArtifactHash,
                proposal: request.sourceProposalHash,
              }))
              .sort((a, b) => a.id.localeCompare(b.id)),
          },
        };
      },
      (task, offset, limit) =>
        new ResearchSourceResolver(this.store, this.artifacts, task).listRegisteredSources({
          offset,
          limit,
        }),
    );
    return this.researchSourceQueryAuthority.query(raw);
  }

  private fail(code: string, message: string): never {
    throw new HoraeError(code, message);
  }

  private userRoot(taskId: string): UserTaskRoot {
    return (
      this.store.getRecord<UserTaskRoot>('user-root', taskId) ??
      this.fail('USER_TASK_REQUIRED', 'No user task exists')
    );
  }
  private clusters(): ClusterAuthority {
    return new ClusterAuthority(this.store, this.artifacts, {
      ownerEpoch: this.owner.epoch,
      publishWorkspace: (taskId, commandId, from, to) =>
        this.publications.publish(taskId, commandId, from, to),
      rootReasoningConsumer: (id) => this.reasoningConsumer(id, 'root')?.consumer ?? null,
      requestReasoning: (taskId, scopeId, epoch, turnId, proposal) =>
        this.reasonings().auto().request(taskId, scopeId, epoch, turnId, proposal),
      cancelReasoningConsumer: (taskId, scopeId, epoch) =>
        this.reasonings().cancelConsumer(taskId, scopeId, epoch),
      reasoningHandoffs: (taskId, scopeId) =>
        this.reasonings().handoffsContext(this.task(taskId), scopeId),
      dialogueReports: (taskId, scopeId) =>
        this.reasonings().dialogueReports(this.task(taskId), scopeId),
      dialogueOffer: (taskId, scopeId) =>
        this.reasonings().dialogueOffer(this.task(taskId), scopeId),
      allowLegacyReasoningRequest: (taskId) => this.reasonings().auto().allowsLegacyRequest(taskId),
      issueDialogueReports: (task, scopeId, turnId, prompt) =>
        this.reasonings().issueDialogueReports(task, scopeId, turnId, prompt),
      reportStillCurrent: (task, unit) => this.reasonings().reportStillCurrent(task, unit),
      dialogueTurnCurrent: (task, turn) => this.reasonings().dialogueTurnCurrent(task, turn),
      task: (id) => this.task(id),
      view: (id) => this.view(id),
      root: (id) => this.userRoot(id),
      state: (id) => this.userState(id),
      abandonScopedKnowledge: (task, request) => this.abandonScopedKnowledge(task, request),
      slot: (raw) => this.clusterSlot(raw),
      capabilities: (task, turnId) => [
        ...this.capabilityManifest(task, turnId).allowedTools.filter(
          (name) => !name.startsWith('research.'),
        ),
        ...(task.mode === 'research' &&
        this.researchBinding(task.id) &&
        task.allowedCapabilities.includes('research.read')
          ? [
              'research.view.read',
              ...(task.allowedCapabilities.includes('research.patch')
                ? ['research.patch.propose']
                : []),
            ]
          : []),
      ],
      acceptEvidencePatch: (task, patchId, dossier, provenance) =>
        new EvidenceViewAuthority(this.store, this.artifacts).accept(
          task,
          patchId,
          dossier,
          provenance,
          (input, source) => this.research().patch(input, source),
        ),
      reasoningReservation: (id) => this.reasonings().futureReservation(id),
      verifyReasoningReservation: (id) => this.reasonings().verifyObligations(id),
      reasoningAdmission: (id) => {
        const u =
          this.reasonings()
            .selectedScopes(id)
            .find((u) => ['ACTIVE', 'QUEUED'].includes(u.state)) ?? this.reasonings().selected(id);
        const advisory = this.reasonings()
          .auto()
          .advisories(id)
          .find((a) => a.status === 'PENDING');
        if (advisory)
          return {
            provider:
              this.reasoningConsumer(id, advisory.consumer?.scopeId ?? 'root')?.slot.modelBinding
                .provider ?? this.userRoot(id).modelBinding.provider,
            ready: true,
          };
        return u
          ? {
              provider: this.reasonings().slot(u).modelBinding.provider,
              ready: ['ACTIVE', 'QUEUED'].includes(u.state),
            }
          : null;
      },
      prepare: (task, scope, turn, prompt) => this.prepareClusterTurn(task, scope, turn, prompt),
      event: (task, type, detail) => this.save(task, type, detail),
    });
  }
  private clusterSlot(raw: unknown): CollaborationSlot {
    const input = CollaborationModelInputSchema.parse(raw),
      connection = ConnectionRecordSchema.parse(
        this.store.getRecord('connection', input.connectionId),
      );
    if (
      connection.deleted ||
      connection.revision !== input.connectionRevision ||
      !hasModelCredentials(connection)
    )
      this.fail('CONFIG_CHANGED', 'Selected cluster connection is unavailable');
    const profile = createPriceProfile(input.priceProfile),
      reservation = estimateReservation(profile);
    if (profile.provider !== connection.provider || profile.model !== connection.model)
      this.fail('PROFILE_MISMATCH', 'Role prices differ from connection');
    return CollaborationSlotSchema.parse({
      modelBinding: {
        provider: connection.provider,
        model: connection.model,
        revision: 1,
        connectionId: connection.id,
        connectionRevision: connection.revision,
        endpoint: new URL(
          connection.baseUrl ?? OFFICIAL_ENDPOINTS[connection.provider],
        ).href.replace(/\/$/, ''),
        adapterProfile: profile.requestShape,
        ...(connection.parameters ? { parameters: connection.parameters } : {}),
        priceProfileId: profile.id,
        priceProfileRevision: profile.revision,
        priceProfileHash: reservation.profileHash,
      },
      priceProfile: profile,
      maxOutputTokens: input.maxOutputTokens,
    });
  }
  contextNext(raw: unknown) {
    const input = ContextJobRequestSchema.parse(raw);
    return this.userWrite(() => {
      const task = this.task(input.taskId);
      this.fence(task, input);
      const authority = new ContextManagementAuthority(this.store, this.artifacts);
      if (authority.get(input.jobId).consumer.taskId !== task.id)
        this.fail('CONTEXT_JOB_STALE', 'Management job belongs to another task');
      if (pendingArchitectureSwitch(this.store, task.id)) {
        const job = authority.get(input.jobId);
        if (job.state !== 'MODEL_RUNNING') {
          job.state = 'FALLBACK';
          job.reason = 'RUNTIME_SWITCH';
          this.store.putRecord('context-job', job.id, job);
        }
        return { job, execution: null };
      }
      return authority.next(task, input.jobId, (issued) => this.prepareContextModel(issued));
    });
  }
  memoryMaintenanceNext(raw: unknown) {
    const input = z
      .strictObject({ taskId: z.string(), ownerEpoch: z.number().int().positive() })
      .parse(raw);
    return this.userWrite(() => {
      const task = this.task(input.taskId);
      this.fence(task, input);
      if (pendingArchitectureSwitch(this.store, task.id)) return null;
      const run = this.userState(task.id).runId;
      const active = run ? this.userRun(run, task.id).state === 'ACTIVE' : false;
      return new MemoryMaintenanceAuthority(this.store, this.artifacts).next(
        task,
        this.view(task.id).budget.available,
        active ? this.collaborationRequiredBudget(task) : 0,
      );
    });
  }
  private memoryMaintenanceCurrent(task: Task, jobId: unknown): boolean {
    const job =
      typeof jobId === 'string'
        ? this.store.getRecord<import('../../contracts/src/context-management.js').ContextJob>(
            'context-job',
            jobId,
          )
        : null;
    return (
      !!job &&
      !!job.maintenance &&
      new MemoryMaintenanceAuthority(this.store, this.artifacts).current(task, job)
    );
  }
  contextObserve(raw: unknown) {
    const input = ContextJobRequestSchema.parse(raw);
    return this.userWrite(() => {
      const task = this.task(input.taskId);
      this.fence(task, input);
      const authority = new ContextManagementAuthority(this.store, this.artifacts),
        job = authority.get(input.jobId);
      if (job.consumer.taskId !== task.id)
        this.fail('CONTEXT_JOB_STALE', 'Management job belongs to another task');
      if (job.operationId) authority.observe(task, job.operationId, job);
      return authority.get(job.id);
    });
  }
  contextFail(raw: unknown) {
    const input = ContextJobRequestSchema.extend({ reason: z.string().min(1).max(512) }).parse(raw);
    return this.userWrite(() => {
      const task = this.task(input.taskId);
      this.fence(task, input);
      const authority = new ContextManagementAuthority(this.store, this.artifacts);
      if (authority.get(input.jobId).consumer.taskId !== task.id)
        this.fail('CONTEXT_JOB_STALE', 'Wrong task');
      return authority.abandon(input.jobId, input.reason);
    });
  }
  contextRendered(raw: unknown) {
    const input = ContextJobRequestSchema.extend({
      result: z.strictObject({
        renderId: z.string(),
        originalHash: z.string().regex(/^[a-f0-9]{64}$/),
        pageIndex: z.number().int().nonnegative(),
        pageCount: z.number().int().positive(),
        renderProfileHash: z.string().regex(/^[a-f0-9]{64}$/),
        image: z.strictObject({
          artifactHash: z.string().regex(/^[a-f0-9]{64}$/),
          width: z.number().int().positive(),
          height: z.number().int().positive(),
        }),
      }),
    }).parse(raw);
    return this.userWrite(() => {
      const task = this.task(input.taskId);
      this.fence(task, input);
      return new ContextManagementAuthority(this.store, this.artifacts).rendered(
        task,
        input.jobId,
        input.result,
      );
    });
  }
  private requestPreparation(): ModelRequestPreparation {
    return new ModelRequestPreparation(this.store, this.artifacts, {
      ownerEpoch: this.owner.epoch,
      task: (id) => this.task(id),
      active: (task) => this.active(task),
      run: (id, taskId) => this.userRun(id, taskId),
      state: (id) => this.userState(id),
      contextCurrent: (task, job) =>
        new ContextManagementAuthority(this.store, this.artifacts).isCurrent(task, job),
      connection: (binding) => this.modelConnection(binding),
      clusterView: (input) => this.clusters().view(input),
      view: (id) => this.view(id),
      maxActive: (id) =>
        new ModelResourceAuthority(this.store, this.artifacts).snapshot(id)?.preferences.limits
          .maxActive,
      collaborationBudget: (task) => this.collaborationRequiredBudget(task),
      maintenanceRemaining: (job) =>
        new MemoryMaintenanceAuthority(this.store, this.artifacts).remaining(job),
      runtimeRef: (id) => new RuntimeAuthority(this.store, this.artifacts).ref(id),
      assertRuntimeAdmission: (id) => assertRuntimeAdmission(this.store, id),
      nativePrepare: (input) =>
        new NativeSessionAuthority(this.store, this.artifacts).prepare(input),
      admit: (command) => {
        this.apply(command, true);
      },
      freezeCandidate: (task, execution) =>
        freezeCandidateAttempt(this.store, this.artifacts, task, execution),
    });
  }
  private scopedReasoningTurns(): ScopedReasoningTurns {
    return new ScopedReasoningTurns(this.store, this.artifacts, {
      reasonings: () => this.reasonings(),
      scopeSlot: (taskId, scopeId) => this.reasoningConsumer(taskId, scopeId)!.slot,
      rootReady: (taskId, provider) => this.clusters().rootReady(taskId, provider),
      capability: (task, turnId) => this.capabilityManifest(task, turnId),
      nativePrepare: (input) =>
        new NativeSessionAuthority(this.store, this.artifacts).prepare(input),
      prepare: (input) => this.modelPrepare(input),
    });
  }
  private rootTurnContexts(): RootTurnContexts {
    return new RootTurnContexts(this.store, this.artifacts, {
      taskPlan: (task) => taskPlanContext(this.store, task),
      capability: (task, turnId) => this.capabilityManifest(task, turnId),
      ultra: (id) =>
        new ModelResourceAuthority(this.store, this.artifacts).snapshot(id)?.preferences
          .strategy === 'ULTRA',
      toolSurface: (...args) =>
        new ToolSurfaceAuthority(this.store, this.artifacts).prepare(...args),
      runtimeBinding: (id) => new RuntimeAuthority(this.store, this.artifacts).binding(id),
      policy: (id) => new HarnessPolicyAuthority(this.store, this.artifacts).current(id),
      workPlanEnabled: (id) => new WorkPlanAuthority(this.store, this.artifacts).enabled(id),
      coordination: (...args) => new WorkPlanAuthority(this.store, this.artifacts).view(...args),
      taskMemory: (...args) => new TaskMemoryAuthority(this.store, this.artifacts).view(...args),
      projectMemory: (...args) =>
        new ProjectMemoryAuthority(this.store, this.artifacts).view(...args),
      procedureCatalog: (...args) =>
        new ProcedureAuthority(this.store, this.artifacts).catalog(...args),
      objectDirectory: (...args) =>
        new ObjectAuthority(this.store, this.artifacts).directory(...args),
      indexObject: (...args) => new ObjectAuthority(this.store, this.artifacts).index(...args),
      projectGrant: (id) => this.projectGrant(id),
      projectSummary: (id) => this.projectSummary(id),
      projectManifest: (summary) => this.projectManifest(summary),
      workspace: (id) => this.workspace(id),
      workspaceRevision: (hash) => this.workspaceRevision(hash),
      workspaceObservation: (request, raw) => this.workspaceObservation(request, raw),
      knowledge: () => this.knowledge(),
      knowledgeCatalog: (...args) => this.attachments().catalogPage(...args),
      reasonings: () => this.reasonings(),
      research: () => this.research(),
      executions: () => this.executions(),
      collaborationContext: (task) => this.collaborationContext(task),
      clusterContext: (id) => this.clusterContext(id),
      handoff: (id) => this.userHandoff(id),
      stages: (task) => stageHistory(this.store, task),
      stageRecall: (task, requests, stages) =>
        recallStagePages(this.store, this.artifacts, task, requests, stages),
      loadInstructions: (input) => loadProjectInstructions(this.artifacts, input),
      messages: (id) => this.userMessages(id),
      tools: (id) => this.toolRequests(id),
      disclosable: (task, request) => this.toolResultDisclosable(task, request),
      required: (task, request) => this.toolResultRequired(task, request),
      readRange: (block, offset, maxBytes) =>
        readContextRange(this.artifacts, block, offset, maxBytes),
    });
  }
  private userTurnsAuthority(): UserTurnAuthority {
    return new UserTurnAuthority(this.store, this.artifacts, this.rootTurnContexts(), {
      ownerEpoch: this.owner.epoch,
      task: (id) => this.task(id),
      root: (id) => this.userRoot(id),
      state: (id) => this.userState(id),
      run: (id, taskId) => this.userRun(id, taskId),
      fence: (task, input) => this.fence(task, input),
      view: (id) => this.view(id),
      save: (task, type, detail) => this.save(task, type, detail),
      subagentCurrent: (id) => subagentCurrent(this.store, id),
      runtimeSwitchPending: (id) => !!pendingArchitectureSwitch(this.store, id),
      deadlineExpired: (task) => this.taskDeadlineExpired(task),
      expireDeadline: (task) => this.expireDeadline(task),
      pendingExecutions: (id) => this.executions().pending(id),
      turns: (id) => this.userTurns(id),
      operation: (taskId, id) => this.op(taskId, id),
      modelGet: (input) => this.modelGet(input),
      clusters: () => this.clusters(),
      operations: (id) => this.operations(id),
      costBoundViolated: (id) => this.costBoundViolated(id),
      tools: (id) => this.toolRequests(id),
      refreshWorkspace: (task) => this.refreshWorkspaceFromDisk(task),
      inboxYield: (task) => this.inboxYield(task),
      scopedReasoning: (task, run, state, parallel) =>
        this.nextScopedReasoning(task, run, state, parallel),
      reasonings: () => this.reasonings(),
      collaborationSlot: (task) => this.collaborationSlot(task),
      collaboration: (id) => this.collaboration(id),
      collaborationMarker: (task) => this.collaborationMarker(task),
      collaborationBudget: (task) => this.collaborationRequiredBudget(task),
      manageContext: (...args) =>
        new ContextManagementAuthority(this.store, this.artifacts).prepare(...args),
      knowledgeBindings: (id) => this.knowledge().authorizedBindings(id),
      nativePrepare: (input) =>
        new NativeSessionAuthority(this.store, this.artifacts).prepare(input),
      prepare: (input) => this.modelPrepare(input),
    });
  }
  private prepareContextModel(input: ContextPreparation): ModelExecutionRecord {
    return this.requestPreparation().prepareContext(input);
  }
  private prepareClusterTurn(
    task: Task,
    scope: ClusterScope,
    turn: ClusterTurn,
    prompt: string,
  ): ModelExecutionRecord {
    return this.requestPreparation().prepareCluster(task, scope, turn, prompt);
  }
  userCluster(raw: unknown): UserClusterView {
    return this.clusters().view(raw);
  }
  private approvals() {
    return new ApprovalAuthority(this.store, { task: (id) => this.task(id) });
  }
  /**
   * Decide one root effect under the two permission knobs.
   *
   * The resolver is authoritative: it answers "may this run" and "must we ask"
   * in one pure call, so the legacy `approval-policy` record can no longer wave
   * an effect through that the sandbox wanted a person to see. When the resolver
   * asks, the approval authority only records and settles the question.
   *
   * A refusal comes back as a code the caller turns into a tool error, never into
   * a stalled run.
   */
  private rootEffect(
    task: Task,
    descriptor: ApprovalDescriptor,
    action: SandboxAction,
  ):
    | { status: 'ALLOW'; bypassed: boolean }
    | { status: 'WAIT'; approvalId: string }
    | { status: 'DENY'; code: string } {
    return this.toolApprovals().rootEffect(task, descriptor, action);
  }

  /**
   * Park one call, not the task.
   *
   * The run keeps its previous state for resumption, but `task.stopReason` stays
   * empty: waiting for a person is not a blocked task, and reporting it as one is
   * what made a long run look dead.
   */
  private pauseForApproval(
    task: Task,
    request: UserToolRequest,
    run: UserRunRecord,
    approvalId: string,
  ): void {
    this.toolApprovals().pauseForApproval(task, request, run, approvalId);
  }

  userApprovalList(raw: unknown) {
    return this.approvals().list(raw);
  }
  userApprovalConfigure(raw: unknown) {
    return this.userWrite(() => {
      const input = ConfigureUserApprovalInputSchema.parse(raw),
        policy = this.approvals().configure(input);
      for (const record of this.store
        .recordsForTask<ApprovalRequest>('approval-request', input.taskId)
        .filter((record) => record.status === 'STALE')) {
        this.resumeApprovalRoot(record);
        this.clusters().approvalDecided(record);
      }
      return policy;
    });
  }
  userApprovalDecide(raw: unknown, reviewId?: string): ApprovalDecisionResult {
    return this.userWrite(() => {
      const input = DecideUserApprovalInputSchema.parse(raw),
        result = this.approvals().decide(input, reviewId);
      if (['APPROVED', 'DENIED', 'STALE'].includes(result.request.status)) {
        const resumed = this.resumeApprovalRoot(result.request);
        this.clusters().approvalDecided(result.request);
        if (
          (result.request.status === 'DENIED' &&
            (resumed || result.request.descriptor.scopeId !== 'root')) ||
          (result.request.status === 'STALE' && resumed)
        )
          result.resume = {
            runId: result.request.descriptor.runId,
            scopeId: result.request.descriptor.scopeId,
            scopeEpoch: result.request.descriptor.scopeEpoch,
            planId: result.request.descriptor.planId,
          };
      }
      return result;
    });
  }
  private resumeApprovalRoot(request: ApprovalRequest): boolean {
    return this.toolApprovals().resumeApprovalRoot(request);
  }
  userClusterConfigure(raw: unknown): TaskView {
    return this.userWrite(() => this.clusters().configure(raw));
  }
  userClusterDisable(raw: unknown): TaskView {
    return this.userWrite(() => {
      const input = DisableUserClusterInputSchema.parse(raw),
        task = this.task(input.taskId);
      if (this.store.getRecord('task-resources', task.id))
        this.fail(
          'RESOURCE_STRATEGY_FROZEN',
          'Resource-based execution strategy is frozen for this task',
        );
      this.fence(task, { ownerEpoch: task.ownerEpoch, expectedRevision: input.expectedRevision });
      if (task.status === 'ACCEPTED')
        this.fail('TASK_STOPPED', 'Accepted task state cannot be changed by disabling its cluster');
      if (task.status === 'CANCELLED') {
        const plan = this.clusters().plan(task.id);
        if (plan) {
          plan.state = 'DISABLED';
          this.store.putRecord('cluster-plan', plan.id, plan);
        }
        this.save(task, 'ClusterDisabled', { reason: input.reason, closedTask: true });
        return this.view(task.id);
      }
      if (
        this.operations(task.id).some((o) =>
          ['ADMITTED', 'DISPATCHED', 'UNKNOWN'].includes(o.status),
        )
      )
        this.fail('CLUSTER_NOT_QUIESCENT', 'Reconcile active effects before disabling');
      this.clusters().controlTree(task, 'CANCEL', 'CLUSTER_DISABLED');
      const p = this.clusters().plan(task.id);
      if (p) {
        p.state = 'DISABLED';
        this.store.putRecord('cluster-plan', p.id, p);
      }
      this.stopUserRun(task, 'CLUSTER_DISABLED', true);
      const state = this.userState(task.id);
      state.candidate = null;
      state.runId = null;
      this.store.putRecord('user-state', task.id, state);
      task.contractVersion++;
      task.ownerEpoch++;
      this.save(task, 'ClusterDisabled', { reason: input.reason });
      return this.view(task.id);
    });
  }
  userClusterAction(raw: unknown): UserClusterView {
    return this.userWrite(() => this.clusters().action(raw));
  }
  clusterNext(raw: unknown): ClusterNextResult {
    const input = ClusterNextInputSchema.parse(raw);
    return this.modelTransaction('cluster-next', input, () => this.clusters().next(input));
  }
  clusterObserve(raw: unknown): UserClusterView {
    return this.userWrite(() => this.clusters().observe(raw));
  }
  clusterApprovalDecided(request: import('../../contracts/src/approval.js').ApprovalRequest): void {
    this.clusters().approvalDecided(request);
  }
  coordinationArtifactReferenced(hash: string): boolean {
    return (
      this.store
        .listRecords<{ taskId: string; ref: { version: string } }>('runtime-object')
        .some((o) => o.ref.version === hash && !!this.store.getRecord('user-root', o.taskId)) ||
      this.store
        .listRecords<{ taskId: string; artifactHash: string }>('candidate-attempt')
        .some((a) => a.artifactHash === hash && !!this.store.getRecord('user-root', a.taskId))
    );
  }
  clusterArtifactReferenced(hash: string): boolean {
    return (
      this.reasonings().artifactReferenced(hash) ||
      this.store
        .listRecords<import('../../contracts/src/cluster.js').ClusterPlan>('cluster-plan')
        .some((p) => p.configArtifactHash === hash) ||
      this.store
        .listRecords<ClusterScope>('cluster-scope')
        .some((s) => s.packetArtifactHash === hash || s.candidate?.artifactHash === hash) ||
      this.store
        .listRecords<ClusterTurn>('cluster-turn')
        .some((t) =>
          [t.contextArtifactHash, t.requestArtifactHash, t.responseArtifactHash].includes(hash),
        ) ||
      this.store
        .listRecords<import('../../contracts/src/cluster.js').ClusterMessage>('cluster-message')
        .some((m) => m.artifactHash === hash) ||
      this.store
        .listRecords<{ artifactHash: string }>('cluster-tool-result')
        .some((r) => r.artifactHash === hash)
    );
  }
  private clusterContext(taskId: string) {
    return this.clusters().context(taskId);
  }
  private reasoningConsumer(taskId: string, scopeId: string) {
    if (scopeId !== 'root') return this.clusters().reasoningConsumer(taskId, scopeId);
    return rootReasoningConsumer(
      this.task(taskId),
      this.userRoot(taskId),
      this.workspace(taskId)?.revisionHash ?? null,
    );
  }
  private reasonings() {
    return new ReasoningAuthority(this.store, this.artifacts, {
      ownerEpoch: this.owner.epoch,
      resourceTask: (id) => !!new ModelResourceAuthority(this.store, this.artifacts).snapshot(id),
      ultra: (id) =>
        new ModelResourceAuthority(this.store, this.artifacts).snapshot(id)?.preferences
          .strategy === 'ULTRA',
      defaultAuto: (id) => {
        const snapshot = new ModelResourceAuthority(this.store, this.artifacts).snapshot(id);
        return snapshot?.preferences.strategy === 'ULTRA' && snapshot.preferences.autoReasoning;
      },
      consumer: (id, scopeId) => this.reasoningConsumer(id, scopeId),
      toolDisclosable: (task, request) => this.toolResultDisclosable(task, request),
      consumerWait: (id, consumer, unitId, expectedUnitId, unresolvedReason) => {
        if (consumer.scopeId !== 'root')
          this.clusters().setReasoningWait(id, consumer, unitId, expectedUnitId, unresolvedReason);
      },
      poolSlot: (taskId, scopeId, workUnitId, modelId) => {
        const resources = new ModelResourceAuthority(this.store, this.artifacts),
          snapshot = resources.snapshot(taskId);
        if (!snapshot?.pools.find((p) => p.role === 'REASONING')?.members.length) return null;
        return resources.route({
          taskId,
          scopeId: `reasoning:${scopeId}:${workUnitId}`,
          epoch: 1,
          role: 'REASONING',
          ...(modelId ? { requestedModelEntryId: modelId } : {}),
        }).candidate.slot;
      },
      freezeSlot: (raw) => this.clusterSlot(raw),
      tailCalls: (task) => {
        const pair = this.collaboration(task.id),
          s = pair?.state;
        const paired =
          pair && s
            ? s.phase === 'SOLVE'
              ? 1 + 2 * pair.rounds
              : s.phase === 'REVIEW'
                ? 2 * (pair.rounds - s.round) + 2
                : s.phase === 'REVISE'
                  ? 2 * (pair.rounds - s.round) + 1
                  : 0
            : 0;
        const p = this.clusters().plan(task.id),
          cluster =
            p?.state === 'ACTIVE' && p.contractVersion === task.contractVersion
              ? this.clusters().view({ taskId: task.id }).minimumRootCalls
              : 0;
        return Math.max(1, paired) + Math.max(0, cluster - 1);
      },
      task: (id) => this.task(id),
      root: (id) => this.userRoot(id),
      state: (id) => this.userState(id),
      view: (id) => this.view(id),
      run: (id, taskId) => this.userRun(id, taskId),
      revisionHash: (task) => this.workspace(task.id)?.revisionHash ?? null,
      tailBudget: (task) => {
        const primary = estimateReservation(this.userRoot(task.id).priceProfile).reserveMicroUsd;
        const plan = this.clusters().plan(task.id);
        const cluster =
          plan?.state === 'ACTIVE' &&
          plan.inputVersion === task.inputVersion &&
          plan.contractVersion === task.contractVersion &&
          plan.authorizationVersion === task.authorizationVersion
            ? this.clusters().view({ taskId: task.id }).protectedRootMicroUsd -
              this.clusters().view({ taskId: task.id }).protectedReasoningMicroUsd
            : 0;
        // Root paired phases and current cluster policy are normally exclusive. Deduplicate
        // only the one shared final/root continuation call; preserve distinct merge obligations.
        return (
          Math.max(primary, this.collaborationRequiredBudget(task)) + Math.max(0, cluster - primary)
        );
      },
      authorize: (task, input) => this.authorizeReasoningRun(task, input),
      save: (task, type, payload) => this.save(task, type, payload),
    });
  }
  private authorizeReasoningRun(task: Task, input: StartUserReasoningInput): UserRunRecord {
    const state = this.userState(task.id);
    if (this.inboxPending(task.id).length)
      this.fail('SUBMISSION_PENDING', 'Apply queued user input before starting reasoning');
    const current = state.runId ? this.userRun(state.runId, task.id) : null;
    if (current?.state === 'ACTIVE') {
      if (input.runPolicy?.totalSteps !== undefined)
        this.fail('RUN_AUTH_CONFLICT', 'This active run already has a step grant');
      if (current.runtimeOwnerEpoch !== this.owner.epoch)
        this.fail('RUN_AUTH_EXPIRED', 'Process restart requires explicit resume');
      return current;
    }
    if (current && current.state !== 'STOPPED')
      this.fail('RUN_PAUSED', 'Explicitly resume the source run before starting a work unit');
    if (!input.runPolicy)
      this.fail(
        'RUN_AUTH_REQUIRED',
        'An explicit bounded run policy is required for a stopped task',
      );
    if (
      this.operations(task.id).some((o) =>
        ['ADMITTED', 'DISPATCHED', 'UNKNOWN'].includes(o.status),
      ) ||
      this.executions().pending(task.id).length ||
      this.userToolPending({ taskId: task.id }).length
    )
      this.fail(
        'UNRESOLVED_OPERATION',
        'Reconcile earlier calls, tools and billing before authorizing reasoning',
      );
    if (this.costBoundViolated(task.id))
      this.fail('BUDGET_EXCEEDED', 'A prior cost bound was violated');
    const grant = input.runPolicy.totalSteps;
    if (grant !== undefined) {
      const limits = new ModelResourceAuthority(this.store, this.artifacts).snapshot(task.id)
        ?.preferences.limits;
      if (limits && (grant > limits.maxCalls || input.runPolicy.maxSteps > limits.maxSteps))
        this.fail('REASONING_BUDGET_OR_STEPS_PROTECTED', 'Discussion exceeds the task call grant');
    }
    const run: UserRunRecord = {
      id: randomUUID(),
      taskId: task.id,
      inputVersion: task.inputVersion,
      contractVersion: task.contractVersion,
      state: 'ACTIVE',
      reason: null,
      maxSteps: input.runPolicy.maxSteps,
      ...(grant !== undefined
        ? {
            reasoningAllowance: {
              totalSteps: grant,
              segmentSteps: input.runPolicy.maxSteps,
              completedSteps: 0,
            },
          }
        : {}),
      stepsAllocated: 0,
      runtimeOwnerEpoch: this.owner.epoch,
      reasoningOnlyWorkUnitId: input.workUnitId,
    };
    new HarnessPolicyAuthority(this.store, this.artifacts).freeze(task.id, run.id);
    this.store.putRecord('user-run', run.id, run);
    state.runId = run.id;
    this.store.putRecord('user-state', task.id, state);
    task.status = 'READY';
    task.stopReason = null;
    return run;
  }
  userReasoningStart(raw: unknown): UserReasoningView {
    return this.userWrite(() => this.reasonings().start(raw));
  }
  userReasoningGet(raw: unknown): UserReasoningView {
    return this.reasonings().get(raw);
  }
  userReasoningList(raw: unknown): UserReasoningList {
    return this.reasonings().list(raw);
  }
  userReasoningHistory(raw: unknown) {
    return this.reasonings().history(raw);
  }
  userReasoningControl(raw: unknown): UserReasoningView {
    return this.userWrite(() => this.reasonings().control(raw));
  }
  userReasoningCheck(raw: unknown): UserReasoningView {
    return this.userWrite(() => this.reasonings().check(raw));
  }
  userReasoningHandoff(raw: unknown): UserReasoningView {
    return this.userWrite(() => this.reasonings().handoff(raw));
  }
  userReasoningAdopt(raw: unknown): UserReasoningView {
    return this.userWrite(() => this.reasonings().adopt(raw));
  }
  userReasoningPolicyGet(raw: unknown) {
    return this.reasonings().auto().policyGet(raw);
  }
  userReasoningPolicyConfigure(raw: unknown) {
    return this.userWrite(() => this.reasonings().auto().configure(raw));
  }
  userReasoningTriggers(raw: unknown) {
    return this.reasonings().auto().triggers(raw);
  }
  private userState(taskId: string): UserTaskState {
    return (
      this.store.getRecord<UserTaskState>('user-state', taskId) ??
      this.fail('USER_TASK_REQUIRED', 'No user task state exists')
    );
  }
  private userRun(runId: string, taskId: string): UserRunRecord {
    return requireTaskRun(this.store, taskId, runId);
  }

  private collaborationDomain() {
    return new UserCollaborationAuthority(this.store, this.artifacts, {
      userState: (...args) => this.userState(...args),
      userTurns: (...args) => this.userTurns(...args),
      task: (...args) => this.task(...args),
      userRoot: (...args) => this.userRoot(...args),
      reasonings: (...args) => this.reasonings(...args),
      reasoningConsumer: (...args) => this.reasoningConsumer(...args),
      fail: (...args) => this.fail(...args),
    });
  }
  private collaboration(taskId: string, verifyArtifact = true): CollaborationPlan | null {
    return this.collaborationDomain().collaboration(taskId, verifyArtifact);
  }
  private collaborationView(taskId: string): UserCollaborationView | null {
    return this.collaborationDomain().collaborationView(taskId);
  }
  userCollaborationStages(raw: unknown): UserCollaborationStagesPage {
    return this.collaborationDomain().userCollaborationStages(raw);
  }
  private freshCollaborationState(task: Task, generation: number): CollaborationPlan['state'] {
    return this.collaborationDomain().freshCollaborationState(task, generation);
  }
  private resetCollaboration(task: Task): void {
    return this.collaborationDomain().resetCollaboration(task);
  }
  private collaborationSlot(task: Task, turn?: UserTurnRecord): CollaborationSlot {
    return this.collaborationDomain().collaborationSlot(task, turn);
  }
  private collaborationRequiredBudget(task: Task): number {
    return this.collaborationDomain().collaborationRequiredBudget(task);
  }
  private collaborationMarker(task: Task): CollaborationTurn | undefined {
    return this.collaborationDomain().collaborationMarker(task);
  }
  private collaborationContext(task: Task) {
    return this.collaborationDomain().collaborationContext(task);
  }
  private collaborationProposal(
    task: Task,
    turn: UserTurnRecord,
    proposal: import('../../contracts/src/user-task.js').WorkProposal,
    artifactHash: string,
  ): 'CONTINUE' | 'COMPLETE' | 'ERROR' | null {
    return this.collaborationDomain().collaborationProposal(task, turn, proposal, artifactHash);
  }
  private verifyCollaborationArtifacts(task: Task): void {
    return this.collaborationDomain().verifyCollaborationArtifacts(task);
  }
  private userHandoff(taskId: string): UserTaskHandoff | null {
    const id = this.userState(taskId).lastHandoffId;
    if (!id) return null;
    const handoff = UserTaskHandoffSchema.parse(this.store.getRecord('user-handoff', id));
    if (handoff.taskId !== taskId) this.fail('HANDOFF_CONFLICT', 'Handoff belongs to another task');
    this.artifacts.read(handoff.artifactHash);
    return handoff;
  }
  private userMigrationBlocker(
    task: Task,
    overBudget?: boolean,
    observed?: {
      unresolvedOperation: boolean;
      unresolvedTool: boolean;
      pendingExecution: boolean;
    },
  ): string | null {
    if (['ACCEPTED', 'CANCELLED'].includes(task.status)) return 'TASK_STOPPED';
    const state = this.userState(task.id);
    if (state.runId && ['ACTIVE', 'PAUSING'].includes(this.userRun(state.runId, task.id).state))
      return 'RUN_ACTIVE';
    if (
      observed?.unresolvedOperation ??
      this.operations(task.id).some((op) =>
        ['ADMITTED', 'DISPATCHED', 'UNKNOWN'].includes(op.status),
      )
    )
      return 'UNRESOLVED_OPERATION';
    if (
      observed?.unresolvedTool ??
      this.toolRequests(task.id).some((tool) =>
        ['QUEUED', 'DISPATCHED', 'RECOVERY_REQUIRED'].includes(tool.state),
      )
    )
      return 'UNRESOLVED_TOOL';
    if (observed?.pendingExecution ?? this.executions().pending(task.id).length > 0)
      return 'UNRESOLVED_EXECUTION';
    if ((overBudget ?? this.costBoundViolated(task.id)) || task.spent > task.budgetLimit)
      return 'BUDGET_EXCEEDED';
    return null;
  }
  private userMessages(taskId: string): UserMessageRecord[] {
    return this.store
      .recordsForTask<UserMessageRecord>('user-message', taskId)
      .sort((a, b) => a.sequence - b.sequence);
  }
  private userTurns(taskId: string): UserTurnRecord[] {
    return this.store
      .recordsForTask<UserTurnRecord>('user-turn', taskId)
      .sort((a, b) => a.ordinal - b.ordinal);
  }
  private sourceRecallPages(task: Task, requests: RecallSource[], reasoningWorkUnitId?: string) {
    return this.rootTurnContexts().sourceRecallPages(task, requests, reasoningWorkUnitId);
  }
  private userWrite<T>(action: () => T): T {
    this.publications.recover();
    return this.store.transaction(() => {
      this.store.assertOwner(this.owner.id, this.owner.epoch, Date.now());
      return action();
    });
  }
  private projectSummary(snapshotId: string): ProjectSnapshotSummary {
    const stored = this.store.getRecord('project-snapshot', snapshotId);
    if (!stored)
      this.fail('PROJECT_NOT_FOUND', 'The selected immutable project snapshot is unavailable');
    return ProjectSnapshotSummarySchema.parse(stored);
  }
  private projectManifest(summary: ProjectSnapshotSummary): ProjectManifest {
    const manifest = ProjectManifestSchema.parse(
      JSON.parse(this.artifacts.read(summary.manifestHash).toString('utf8')),
    );
    if (
      manifest.entries.length !== summary.fileCount ||
      manifest.totalBytes !== summary.totalBytes ||
      manifest.createdAt !== summary.createdAt ||
      manifest.excludedCount !== summary.excludedCount ||
      manifest.partial !== summary.partial ||
      manifest.policyVersion !== summary.policyVersion
    )
      this.fail('SNAPSHOT_ERROR', 'Snapshot summary does not match its immutable manifest');
    return manifest;
  }
  projectRegister(raw: unknown): ProjectSnapshotSummary {
    const summary = ProjectSnapshotSummarySchema.parse(raw);
    this.projectManifest(summary);
    const previous = this.store.getRecord<ProjectSnapshotSummary>('project-snapshot', summary.id);
    if (previous && canonicalJson(previous) !== canonicalJson(summary))
      this.fail('ID_CONFLICT', 'Snapshot identity is immutable');
    this.store.putRecord('project-snapshot', summary.id, summary);
    return summary;
  }
  projectList(): ProjectSnapshotSummary[] {
    return this.store
      .listRecords<ProjectSnapshotSummary>('project-snapshot')
      .map((raw) => ProjectSnapshotSummarySchema.parse(raw))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
      .slice(-100);
  }
  /** Desktop preview authority comes from registered immutable snapshots, not a model grant. */
  projectArtifactReferenced(hash: string): boolean {
    for (const raw of this.store.listRecords('project-snapshot')) {
      const summary = ProjectSnapshotSummarySchema.parse(raw);
      // Validate the complete manifest and its content hash before trusting either
      // the manifest itself or any file reference. Corruption must not be skipped.
      const manifest = this.projectManifest(summary);
      if (
        summary.manifestHash === hash ||
        manifest.entries.some((entry) => entry.artifactHash === hash)
      )
        return true;
    }
    return false;
  }
  projectGet(raw: unknown): ProjectSnapshotPage {
    const input = GetProjectSnapshotInputSchema.parse(raw),
      summary = this.projectSummary(input.snapshotId),
      manifest = this.projectManifest(summary);
    const remaining = manifest.entries.filter(
      (entry) => input.afterPath === undefined || entry.path > input.afterPath,
    );
    const entries = remaining.slice(0, input.limit);
    return {
      summary,
      entries,
      exclusions: manifest.exclusions,
      nextAfterPath: remaining.length > entries.length ? (entries.at(-1)?.path ?? null) : null,
      hasMore: remaining.length > entries.length,
    };
  }
  queryProjectFileNames(raw: unknown): ProjectFileNamesPage {
    return new ProjectFileQueryAuthority(this.store, this.artifacts).query(raw);
  }
  private toolRequests(taskId: string): UserToolRequest[] {
    return orderedTaskTools(this.store, taskId);
  }
  private scopedKnowledgePending(taskId: string): UserToolRequest[] {
    const rows = this.store.db
      .prepare(
        "SELECT id FROM records WHERE kind='user-tool-request' AND json_extract(json,'$.taskId')=? AND json_extract(json,'$.call.name') IN ('knowledge.search','knowledge.read') AND json_extract(json,'$.state') IN ('QUEUED','DISPATCHED','RECOVERY_REQUIRED') ORDER BY id LIMIT 1001",
      )
      .all(taskId) as Array<{ id: string }>;
    if (rows.length > 1000)
      this.fail('TOOL_LIMIT', 'Scoped pending knowledge metadata exceeds the task tool limit');
    return rows
      .filter((row) => this.store.getRecord('cluster-tool-scope', row.id))
      .map((row) => this.store.getRecord<UserToolRequest>('user-tool-request', row.id)!);
  }
  private abandonScopedKnowledge(task: Task, request: UserToolRequest): void {
    this.toolAdmission().abandonScopedKnowledge(task, request);
  }
  private toolBudget(taskId: string): UserToolBudget {
    return this.toolAdmission().toolBudget(taskId);
  }
  private executions() {
    return new ExecutionAuthority(this.store, this.artifacts);
  }
  private knowledge() {
    return new KnowledgeAuthority(this.store, this.artifacts);
  }
  private attachments() {
    return new TaskAttachmentAuthority(this.store, this.artifacts, {
      task: (taskId) => this.task(taskId),
      assertOwner: () => this.store.assertOwner(this.owner.id, this.owner.epoch, Date.now()),
    });
  }
  private validateKnowledgeRecall(task: Task, turn: UserTurnRecord, raw: unknown) {
    if (!turn.capabilityManifestHash)
      this.fail('CONTEXT_REFERENCE_INVALID', 'A material recall requires frozen capabilities');
    const capability = ToolCapabilityManifestSchema.parse(
      JSON.parse(this.artifacts.read(turn.capabilityManifestHash).toString('utf8')),
    );
    if (
      capability.authorizationVersion !== task.authorizationVersion ||
      !capability.allowedTools.some(
        (name) => name.startsWith('knowledge.') && task.allowedCapabilities.includes(name),
      )
    )
      this.fail(
        'CONTEXT_REFERENCE_INVALID',
        'Material recall is outside the current frozen knowledge capability',
      );
    return this.attachments().catalogPage(
      task.id,
      raw,
      capability.knowledgeBindings ?? (capability.knowledge ? [capability.knowledge] : []),
    );
  }
  private attachmentIntakes() {
    return new AttachmentIntakeAuthority(this.store, this.artifacts, {
      ownerEpoch: this.owner.epoch,
      validateRegistration: (raw) => this.knowledge().validateRegistration(raw),
      resolveRegisteredDocument: (target) => this.knowledge().resolveRegisteredDocument(target),
    });
  }
  attachmentIntakeGet(raw: unknown) {
    return this.attachmentIntakes().get(raw);
  }
  attachmentIntakeList(raw: unknown) {
    return this.attachmentIntakes().list(raw);
  }
  attachmentIntakeInspect(raw: unknown) {
    return this.attachmentIntakes().inspect(raw);
  }
  attachmentIntakeBegin(raw: unknown) {
    return this.userWrite(() => this.attachmentIntakes().begin(raw));
  }
  attachmentIntakeFromRegistered(raw: unknown) {
    return this.userWrite(() => this.attachmentIntakes().fromRegistered(raw));
  }
  attachmentIntakeClaim(raw: unknown) {
    return this.userWrite(() => this.attachmentIntakes().claim(raw));
  }
  attachmentIntakeCaptured(raw: unknown) {
    return this.userWrite(() => this.attachmentIntakes().captured(raw));
  }
  attachmentIntakeParserStarted(raw: unknown) {
    return this.userWrite(() => this.attachmentIntakes().parserStarted(raw));
  }
  attachmentIntakeParsed(raw: unknown) {
    return this.userWrite(() => this.attachmentIntakes().parsed(raw));
  }
  attachmentIntakeSourceFailed(raw: unknown) {
    return this.userWrite(() => this.attachmentIntakes().sourceFailed(raw));
  }
  attachmentIntakeComplete(raw: unknown) {
    return this.userWrite(() => this.attachmentIntakes().complete(raw));
  }
  attachmentIntakeRequestCancel(raw: unknown) {
    return this.userWrite(() => this.attachmentIntakes().requestCancel(raw));
  }
  attachmentIntakeSettle(raw: unknown) {
    return this.userWrite(() => this.attachmentIntakes().settle(raw));
  }
  attachmentIntakeResume(raw: unknown) {
    return this.userWrite(() => this.attachmentIntakes().resume(raw));
  }
  userAttachmentsGet(raw: unknown) {
    const input = GetUserAttachmentsInputSchema.parse(raw);
    this.userRoot(input.taskId);
    const items = this.attachments().list(input.taskId),
      next = Math.min(items.length, input.offset + input.limit);
    return {
      items: items.slice(input.offset, next),
      total: items.length,
      nextOffset: next < items.length ? next : null,
    };
  }
  /** Root-goal material grant. The caller holds the atomic first-send transaction. */
  userAttachRoot(taskId: string, raw: unknown): TaskView {
    return this.userWrite(() => {
      const task = this.task(taskId),
        state = this.userState(taskId);
      if (state.runId || this.userTurns(taskId).length || this.userMessages(taskId).length)
        this.fail(
          'ATTACHMENT_ROOT_ALREADY_STARTED',
          'Root attachments require the original creation transaction',
        );
      this.activateAttachments(task, AttachmentSelectionsSchema.parse(raw), { kind: 'ROOT_GOAL' });
      return this.view(task.id);
    });
  }
  private activateAttachments(
    task: Task,
    selections: AttachmentSelection[],
    target: AttachmentAssociation['target'],
  ) {
    this.attachments().validateSelections(task.id, selections);
    task.authorizationVersion++;
    task.allowedCapabilities = [
      ...new Set([...task.allowedCapabilities, 'knowledge.search', 'knowledge.read']),
    ];
    this.syncKnowledgeAuthorization(task);
    const project = this.projectGrant(task.id);
    if (project) {
      project.authorizationVersion = task.authorizationVersion;
      this.store.putRecord('user-project-grant', task.id, project);
    }
    const workspace = this.workspace(task.id);
    if (workspace) {
      workspace.authorizationVersion = task.authorizationVersion;
      workspace.review = null;
      this.store.putRecord('user-workspace', task.id, workspace);
    }
    this.executions().authorize(task);
    this.store.putRecord('task', task.id, task);
    const association = this.attachments().activate(task, selections, target);
    this.save(task, 'UserAttachmentsActivated', {
      associationId: association.id,
      target,
      manifestHashes: selections.map((ref) => ref.manifestHash),
    });
    return association;
  }
  userRevokeAttachment(raw: unknown): TaskView {
    const input = RevokeUserAttachmentInputSchema.parse(raw);
    return this.userWrite(() => {
      const task = this.task(input.taskId);
      this.userRoot(task.id);
      this.active(task);
      this.fence(task, { ownerEpoch: task.ownerEpoch, expectedRevision: input.expectedRevision });
      if (task.authorizationVersion !== input.expectedAuthorizationVersion)
        this.fail('AUTHORIZATION_CHANGED', 'Authorization version changed');
      if (
        !this.attachments()
          .list(task.id)
          .some((item) => item.id === input.associationId && item.state === 'ACTIVE')
      )
        this.fail(
          'ATTACHMENT_NOT_FOUND',
          'The active message attachment association is unavailable',
        );
      this.workspaceAuthorizationChanged(task, 'ATTACHMENT_REVOKED');
      this.attachments().revoke(task, input.associationId);
      const workspace = this.workspace(task.id);
      if (workspace) {
        workspace.authorizationVersion = task.authorizationVersion;
        workspace.review = null;
        this.store.putRecord('user-workspace', task.id, workspace);
      }
      this.executions().authorize(task);
      if (
        this.knowledge().grant(task.id)?.state !== 'ACTIVE' &&
        !this.attachments()
          .list(task.id)
          .some((item) => item.state === 'ACTIVE')
      )
        task.allowedCapabilities = task.allowedCapabilities.filter(
          (name) => !name.startsWith('knowledge.'),
        );
      this.save(task, 'UserAttachmentRevoked', { associationId: input.associationId });
      return this.view(task.id);
    });
  }
  private pdfImports() {
    return new PdfImportAuthority(this.store, this.artifacts, {
      ownerEpoch: this.owner.epoch,
      registerKnowledge: (raw) => this.knowledge().register(raw),
    });
  }
  pdfImportGet(raw: unknown) {
    return this.pdfImports().get(raw);
  }
  pdfImportList(raw: unknown) {
    return this.pdfImports().list(raw);
  }
  pdfImportInspect(raw: unknown) {
    return this.pdfImports().inspect(raw);
  }
  pdfImportBegin(raw: unknown) {
    return this.userWrite(() => this.pdfImports().begin(raw));
  }
  pdfImportClaim(raw: unknown) {
    return this.userWrite(() => this.pdfImports().claim(raw));
  }
  pdfImportCaptured(raw: unknown) {
    return this.userWrite(() => this.pdfImports().captured(raw));
  }
  pdfImportParserStarted(raw: unknown) {
    return this.userWrite(() => this.pdfImports().parserStarted(raw));
  }
  pdfImportParsed(raw: unknown) {
    return this.userWrite(() => this.pdfImports().parsed(raw));
  }
  pdfImportComplete(raw: unknown) {
    return this.userWrite(() => this.pdfImports().complete(raw));
  }
  pdfImportRequestCancel(raw: unknown) {
    return this.userWrite(() => this.pdfImports().requestCancel(raw));
  }
  pdfImportSettle(raw: unknown) {
    return this.userWrite(() => this.pdfImports().settle(raw));
  }
  pdfImportResume(raw: unknown) {
    return this.userWrite(() => this.pdfImports().resume(raw));
  }
  knowledgeRegister(raw: unknown) {
    return this.userWrite(() => this.knowledge().register(raw));
  }
  knowledgeGet(raw: unknown) {
    return this.knowledge().page(raw);
  }
  knowledgeDocument(raw: unknown) {
    return this.knowledge().document(raw);
  }
  knowledgeDocumentTextPage(raw: unknown) {
    return this.knowledge().documentTextPage(raw);
  }
  knowledgePdfPageDescriptor(raw: unknown) {
    return this.knowledge().pdfPageDescriptor(raw);
  }
  knowledgeList(raw: unknown) {
    return this.knowledge().list(raw);
  }
  knowledgeArtifactReferenced(hash: string) {
    return this.knowledge().referenced(hash);
  }
  private syncKnowledgeAuthorization(task: Task) {
    this.attachments().syncAuthorization(task);
    const grant = this.knowledge().grant(task.id);
    if (grant) {
      grant.authorizationVersion = task.authorizationVersion;
      if (!task.allowedCapabilities.some((n) => n.startsWith('knowledge.')))
        grant.state = 'REVOKED';
      this.store.putRecord('user-knowledge-grant', task.id, grant);
    }
  }
  userBindKnowledge(raw: unknown): TaskView {
    const input = BindUserKnowledgeInputSchema.parse(raw);
    return this.userWrite(() => {
      const task = this.task(input.taskId);
      this.userRoot(task.id);
      this.fence(task, { ownerEpoch: task.ownerEpoch, expectedRevision: input.expectedRevision });
      this.active(task);
      const binding = this.knowledge().binding(input.collectionId, input.generationHash);
      this.knowledge().load(binding);
      this.workspaceAuthorizationChanged(task, 'KNOWLEDGE_BOUND');
      const workspace = this.workspace(task.id);
      if (workspace) {
        workspace.authorizationVersion = task.authorizationVersion;
        workspace.review = null;
        this.store.putRecord('user-workspace', task.id, workspace);
      }
      this.executions().authorize(task);
      task.allowedCapabilities = [
        ...new Set([...task.allowedCapabilities, 'knowledge.search', 'knowledge.read']),
      ];
      this.store.putRecord('user-knowledge-grant', task.id, {
        taskId: task.id,
        ...binding,
        authorizationVersion: task.authorizationVersion,
        state: 'ACTIVE',
      } satisfies UserKnowledgeGrant);
      this.save(task, 'UserKnowledgeBound', binding);
      return this.view(task.id);
    });
  }
  userRevokeKnowledge(raw: unknown): TaskView {
    const input = RevokeUserKnowledgeInputSchema.parse(raw);
    return this.userWrite(() => {
      const task = this.task(input.taskId),
        grant = this.knowledge().grant(task.id);
      this.fence(task, { ownerEpoch: task.ownerEpoch, expectedRevision: input.expectedRevision });
      this.active(task);
      if (task.authorizationVersion !== input.expectedAuthorizationVersion)
        this.fail('AUTHORIZATION_CHANGED', 'Authorization version changed');
      if (!grant || grant.state !== 'ACTIVE')
        this.fail('KNOWLEDGE_NOT_BOUND', 'No active knowledge grant');
      this.workspaceAuthorizationChanged(task, 'KNOWLEDGE_REVOKED');
      const workspace = this.workspace(task.id);
      if (workspace) {
        workspace.authorizationVersion = task.authorizationVersion;
        workspace.review = null;
        this.store.putRecord('user-workspace', task.id, workspace);
      }
      this.executions().authorize(task);
      if (
        !this.attachments()
          .list(task.id)
          .some((item) => item.state === 'ACTIVE')
      )
        task.allowedCapabilities = task.allowedCapabilities.filter(
          (n) => !n.startsWith('knowledge.'),
        );
      grant.state = 'REVOKED';
      grant.authorizationVersion = task.authorizationVersion;
      this.store.putRecord('user-knowledge-grant', task.id, grant);
      this.save(task, 'UserKnowledgeRevoked', {
        collectionId: grant.collectionId,
        generationHash: grant.generationHash,
      });
      return this.view(task.id);
    });
  }
  executionEnvironmentRegister(raw: unknown) {
    return this.userWrite(() => this.executions().registerProbe(raw));
  }
  executionPending(raw: unknown) {
    const input = GetUserTaskInputSchema.parse(raw);
    return this.executions().pending(input.taskId);
  }
  executionArtifactReferenced(hash: string) {
    return this.store.listRecords<ExecutionJob>('execution-job').some((job) => {
      if (
        [
          job.resultArtifactHash,
          job.output?.stdoutHash,
          job.output?.stderrHash,
          job.output?.artifactManifestHash,
        ].includes(hash)
      )
        return true;
      if (!job.output?.artifactManifestHash) return false;
      const manifest = JSON.parse(
        this.artifacts.read(job.output.artifactManifestHash).toString('utf8'),
      ) as { entries: Array<{ artifactHash: string }> };
      return manifest.entries.some((entry) => entry.artifactHash === hash);
    });
  }
  userEnableExecution(raw: unknown): TaskView {
    const input = EnableUserExecutionInputSchema.parse(raw);
    return this.userWrite(() => {
      const task = this.task(input.taskId),
        workspace = this.workspace(task.id),
        authority = this.executions();
      this.userRoot(task.id);
      this.fence(task, { ownerEpoch: task.ownerEpoch, expectedRevision: input.expectedRevision });
      this.active(task);
      if (!workspace || workspace.state !== 'ACTIVE')
        this.fail('WORKSPACE_NOT_ACTIVE', 'Enable a working copy before execution');
      const probe = authority.probe(input.environmentId, input.environmentRevision);
      if (
        !probe ||
        probe.status !== 'AVAILABLE' ||
        probe.environment.id !== input.environmentId ||
        probe.environment.revision !== input.environmentRevision
      )
        this.fail('ENVIRONMENT_UNAVAILABLE', 'Selected isolated environment is not available');
      if (authority.pending(task.id).length)
        this.fail('UNRESOLVED_EXECUTION', 'Reconcile existing execution before changing its grant');
      this.workspaceAuthorizationChanged(task, 'EXECUTION_ENABLED');
      workspace.authorizationVersion = task.authorizationVersion;
      workspace.review = null;
      this.store.putRecord('user-workspace', task.id, workspace);
      task.allowedCapabilities = [
        ...new Set([
          ...task.allowedCapabilities,
          'workspace.run',
          'workspace.log',
          ...(new RuntimeAuthority(this.store, this.artifacts).binding(task.id)
            ? ['objects.transform', 'procedures.apply']
            : []),
        ]),
      ];
      authority.enable(task, probe);
      this.save(task, 'UserExecutionEnabled', { environmentId: input.environmentId });
      return this.view(task.id);
    });
  }
  userRevokeExecution(raw: unknown): TaskView {
    const input = RevokeUserExecutionInputSchema.parse(raw);
    return this.userWrite(() => {
      const task = this.task(input.taskId);
      const closed = task.status === 'CANCELLED';
      if (task.status === 'ACCEPTED')
        this.fail('TASK_STOPPED', 'Accepted task cannot change execution permission');
      this.fence(task, { ownerEpoch: task.ownerEpoch, expectedRevision: input.expectedRevision });
      if (task.authorizationVersion !== input.expectedAuthorizationVersion)
        this.fail('AUTHORIZATION_CHANGED', 'Execution authorization changed');
      this.workspaceAuthorizationChanged(task, 'EXECUTION_REVOKED');
      if (closed) {
        task.status = 'CANCELLED';
        task.stopReason = 'USER_CANCELLED';
      }
      this.executions().revoke(task.id);
      task.allowedCapabilities = task.allowedCapabilities.filter(
        (n) => !['workspace.run', 'workspace.log'].includes(n),
      );
      const workspace = this.workspace(task.id);
      if (workspace) {
        workspace.authorizationVersion = task.authorizationVersion;
        workspace.review = null;
        this.store.putRecord('user-workspace', task.id, workspace);
      }
      this.save(task, 'UserExecutionRevoked', {});
      return this.view(task.id);
    });
  }
  userExecutions(raw: unknown): UserExecutionsView {
    const input = GetUserExecutionsInputSchema.parse(raw),
      task = this.task(input.taskId),
      authority = this.executions(),
      all = authority.jobs(task.id).toReversed();
    this.userRoot(task.id);
    const start = input.afterJobId ? all.findIndex((j) => j.id === input.afterJobId) + 1 : 0;
    if (input.afterJobId && start === 0)
      this.fail('INVALID_EXECUTION_CURSOR', 'Execution cursor is not in this task');
    const projected: UserExecutionsView['jobs'] = [];
    let pageBytes = 4096;
    for (const { descriptor, ...job } of all.slice(start, start + input.limit)) {
      const { inputEntries, ...bounded } = descriptor,
        item = { ...job, descriptor: bounded };
      const size = Buffer.byteLength(canonicalJson(item));
      if (projected.length && pageBytes + size > 256 * 1024) break;
      projected.push(item);
      pageBytes += size;
    }
    const more = start + projected.length < all.length;
    return {
      grant: authority.grant(task.id),
      jobs: projected,
      budget: authority.budget(task.id),
      totalJobs: all.length,
      nextAfterJobId: more ? projected.at(-1)!.id : null,
      hasMore: more,
      allowedActions: {
        enable:
          !['ACCEPTED', 'CANCELLED'].includes(task.status) &&
          this.workspace(task.id)?.state === 'ACTIVE' &&
          !authority.pending(task.id).length,
        revoke: task.status !== 'ACCEPTED' && authority.grant(task.id)?.state === 'ACTIVE',
        cancel: authority.pending(task.id).length > 0,
        reconcile: authority.pending(task.id).length > 0,
      },
    };
  }
  userCancelExecution(raw: unknown): TaskView {
    const input = CancelUserExecutionInputSchema.parse(raw);
    return this.userWrite(() => {
      const task = this.task(input.taskId);
      this.fence(task, { ownerEpoch: task.ownerEpoch, expectedRevision: input.expectedRevision });
      this.executions().stopJob(task.id, input.jobId);
      this.stopUserRun(task, 'EXECUTION_CANCELLED', true);
      this.save(task, 'UserExecutionCancellationRequested', { jobId: input.jobId });
      return this.view(task.id);
    });
  }
  executionLog(raw: unknown) {
    const input = GetExecutionLogInputSchema.parse(raw);
    this.userRoot(input.taskId);
    return this.executions().log(
      input.taskId,
      input.jobId,
      input.stream,
      input.offsetBytes,
      input.maxBytes,
    );
  }
  executionClaim(raw: unknown) {
    const input = ExecutionClaimInputSchema.parse(raw);
    return this.modelTransaction(
      'execution-claim',
      input,
      () => {
        const task = this.task(input.taskId);
        this.fence(task, input);
        const job = this.executions().job(task.id, input.jobId),
          request = this.store.getRecord<UserToolRequest>('user-tool-request', job.toolRequestId)!;
        return this.executions().claim(
          task.id,
          job.id,
          this.toolCurrent(task, request) && this.toolApprovals().canStartExecution(task, job),
          input.reconcile,
        );
      },
      (value) => ({ ...value, released: false, action: null }),
    );
  }
  executionObserve(raw: unknown): TaskView {
    const input = ExecutionObserveInputSchema.parse(raw);
    return this.modelTransaction('execution-observe', input, () => {
      const task = this.task(input.taskId);
      this.fence(task, input);
      const job = this.executions().observe(
        task.id,
        input.jobId,
        input.actionId,
        input.resultArtifactHash,
      );
      if (job.state === 'CLEANED') this.finishExecutionTool(task, job);
      this.save(task, 'UserExecutionStateChanged', { jobId: job.id, state: job.state });
      return this.view(task.id);
    });
  }
  private finishExecutionTool(task: Task, job: ExecutionJob): void {
    this.toolSettlements().finishExecution(task, job);
  }
  private projectGrant(taskId: string): UserProjectGrant | null {
    return this.store.getRecord<UserProjectGrant>('user-project-grant', taskId) ?? null;
  }
  private workspace(taskId: string): UserWorkspace | null {
    const workspace = this.store.getRecord<UserWorkspace>('user-workspace', taskId) ?? null;
    return workspace ? { ...workspace, ...this.workspaceBudget(taskId) } : null;
  }
  private workspaceBudget(taskId: string): {
    writtenBytesUsed: number;
    writtenBytesReserved: number;
  } {
    return (
      this.store.getRecord('workspace-write-budget', taskId) ?? {
        writtenBytesUsed: 0,
        writtenBytesReserved: 0,
      }
    );
  }
  private workspaceAccount(taskId: string, used: number, reserved: number): void {
    const budget = this.workspaceBudget(taskId);
    budget.writtenBytesUsed += used;
    budget.writtenBytesReserved += reserved;
    if (budget.writtenBytesUsed < 0 || budget.writtenBytesReserved < 0)
      this.fail('WORKSPACE_ACCOUNTING_ERROR', 'Negative workspace accounting');
    this.store.putRecord('workspace-write-budget', taskId, budget);
  }
  private workspaceRevision(hash: string) {
    return loadWorkspaceRevision(dirname(this.artifacts.directory), hash);
  }
  /** Approval covers a complete immutable head, not merely a surviving manifest. */
  private verifyWorkspaceArtifacts(workspace: UserWorkspace): void {
    try {
      const revision = this.workspaceRevision(workspace.revisionHash);
      const manifest = this.projectManifest(revision.project);
      for (const entry of manifest.entries) {
        if (this.artifacts.read(entry.artifactHash).length !== entry.size)
          this.fail('WORKSPACE_ARTIFACT_INVALID', 'Working copy content differs from its manifest');
      }
    } catch {
      this.fail(
        'WORKSPACE_ARTIFACT_INVALID',
        'Working copy evidence is missing or corrupt; repair the stored artifacts before approval',
      );
    }
  }
  private revokeWorkspaceState(task: Task): void {
    this.executions().revoke(task.id);
    const workspace = this.workspace(task.id);
    if (workspace) {
      workspace.state = 'REVOKED';
      workspace.review = null;
      workspace.authorizationVersion = task.authorizationVersion;
      this.store.putRecord('user-workspace', task.id, workspace);
    }
    task.allowedCapabilities = task.allowedCapabilities.filter(
      (name) => !name.startsWith('workspace.'),
    );
  }
  private workspaceAuthorizationChanged(task: Task, reason: string): void {
    this.stopUserRun(task, reason, true);
    this.invalidateTools(task.id, reason);
    task.inputVersion++;
    task.ownerEpoch++;
    task.authorizationVersion++;
    this.syncKnowledgeAuthorization(task);
    task.status = 'READY';
    task.stopReason = null;
    const grant = this.projectGrant(task.id);
    if (grant) {
      grant.authorizationVersion = task.authorizationVersion;
      this.store.putRecord('user-project-grant', task.id, grant);
    }
    const state = this.userState(task.id);
    state.candidate = null;
    state.frontier = null;
    state.frontierSourceMessageId = null;
    state.recallMessageIds = [];
    delete state.recallSources;
    delete state.recallStages;
    delete state.recallToolRequestIds;
    delete state.recallKnowledge;
    delete state.history;
    state.lastProposalHash = null;
    state.repeatedProposals = 0;
    this.store.putRecord('user-state', task.id, state);
  }
  userEnableWorkspace(raw: unknown): TaskView {
    const input = EnableUserWorkspaceInputSchema.parse(raw);
    return this.userWrite(() =>
      new UserWorkspaceEnableAuthority(this.store, dirname(this.artifacts.directory), {
        task: (...args) => this.task(...args),
        projectGrant: (...args) => this.projectGrant(...args),
        userRoot: (...args) => this.userRoot(...args),
        fence: (...args) => this.fence(...args),
        workspace: (...args) => this.workspace(...args),
        projectSummary: (...args) => this.projectSummary(...args),
        workspaceRevision: (...args) => this.workspaceRevision(...args),
        workspaceAuthorizationChanged: (...args) => this.workspaceAuthorizationChanged(...args),
        workspaceBudget: (...args) => this.workspaceBudget(...args),
        save: (...args) => this.save(...args),
        view: (...args) => this.view(...args),
        fail: (...args) => this.fail(...args),
        reauthorize: (workspaceId) => this.publications.reauthorize(workspaceId),
      }).enable(input),
    );
  }
  userRevokeWorkspace(raw: unknown): TaskView {
    const input = RevokeUserWorkspaceInputSchema.parse(raw);
    return this.userWrite(() => {
      const task = this.task(input.taskId),
        workspace = this.workspace(task.id);
      this.fence(task, { ownerEpoch: task.ownerEpoch, expectedRevision: input.expectedRevision });
      if (task.authorizationVersion !== input.expectedAuthorizationVersion)
        this.fail('AUTHORIZATION_CHANGED', 'Workspace authorization changed');
      if (!workspace || workspace.id !== input.workspaceId || workspace.state !== 'ACTIVE')
        this.fail('WORKSPACE_NOT_ACTIVE', 'No matching active working copy');
      if (['CANCELLED', 'ACCEPTED'].includes(task.status))
        this.fail('TASK_STOPPED', 'Closed task cannot change workspace permissions');
      this.workspaceAuthorizationChanged(task, 'WORKSPACE_REVOKED');
      this.revokeWorkspaceState(task);
      this.save(task, 'UserWorkspaceRevoked', { workspaceId: workspace.id });
      return this.view(task.id);
    });
  }
  /**
   * Record external edits as a revision before a model turn.
   *
   * A direct workspace's disk is the person's copy: if they edit a file between
   * turns, the next request must see it, and the next edit's expected hash must
   * match what they left. Without this the model would read a stale snapshot and
   * then fail the edit with a conflict it cannot resolve.
   */
  private refreshWorkspaceFromDisk(task: Task): void {
    this.publications.recover();
    const workspace = this.workspace(task.id);
    if (!workspace || workspace.state !== 'ACTIVE') return;
    if (this.publications.isRootRevalidationRequired(workspace.id)) return;
    const revision = this.workspaceRevision(workspace.revisionHash);
    if (!revision.sourceRoot) return;
    let synced;
    try {
      synced = syncWorkspaceFromDisk(dirname(this.artifacts.directory), workspace.revisionHash);
    } catch {
      return;
    }
    if (!synced) return;
    const from = workspace.revisionHash;
    workspace.revisionHash = synced.revisionHash;
    workspace.sequence = synced.revision.sequence;
    workspace.review = null;
    this.store.putRecord('user-workspace', task.id, workspace);
    this.store.putRecord('workspace-revision', synced.revisionHash, {
      taskId: task.id,
      workspaceId: workspace.id,
      revisionHash: synced.revisionHash,
    });
    const state = this.userState(task.id);
    state.candidate = null;
    this.store.putRecord('user-state', task.id, state);
    this.store.appendEvent({
      taskId: task.id,
      type: 'WorkspaceSyncedFromDisk',
      payload: { from, to: synced.revisionHash, changes: synced.revision.changes.length },
    });
  }
  /**
   * A read issued after the turn packet was built must still see the disk.
   *
   * Reads have no expected revision (unlike edits), so release can fold external
   * changes into a fresh revision and re-authorize the same read tools against it.
   * Edits keep their pinned revision and fail with CONFLICT instead.
   */
  userAddWorkspaceRoot(raw: unknown): TaskView {
    const input = AddUserWorkspaceRootInputSchema.parse(raw);
    return this.userWrite(() => {
      const task = this.task(input.taskId),
        workspace = this.workspace(task.id);
      this.fence(task, { ownerEpoch: task.ownerEpoch, expectedRevision: input.expectedRevision });
      if (!workspace || workspace.state !== 'ACTIVE')
        this.fail('WORKSPACE_NOT_ACTIVE', '没有可添加目录的活动工作区');
      if (['CANCELLED', 'ACCEPTED'].includes(task.status))
        this.fail('TASK_STOPPED', 'Closed task cannot add a directory');
      let added;
      try {
        added = addWorkspaceRoot(
          dirname(this.artifacts.directory),
          workspace.revisionHash,
          input.path,
        );
      } catch (error) {
        const code = error instanceof Error ? error.message : 'WORKSPACE_ROOT_INVALID';
        this.fail(code, '无法添加此目录；请选择项目外、非空且未添加过的目录');
      }
      /*
       * The project read view follows the writable roots: project.* stays a frozen
       * snapshot, so fold the added directory into a new immutable project snapshot
       * and point the grant at it. The workspace keeps its original base.
       */
      const mergedManifest = this.projectManifest(added.revision.project),
        grant = this.projectGrant(task.id);
      if (grant) {
        const merged = ProjectSnapshotSummarySchema.parse({
          ...this.projectSummary(grant.snapshotId),
          id: randomUUID(),
          manifestHash: added.revision.project.manifestHash,
          createdAt: mergedManifest.createdAt,
          fileCount: mergedManifest.entries.length,
          totalBytes: mergedManifest.totalBytes,
          excludedCount: mergedManifest.excludedCount,
          partial: mergedManifest.partial,
          policyVersion: mergedManifest.policyVersion,
          ...(added.revision.roots ? { roots: added.revision.roots } : {}),
        });
        this.projectRegister(merged);
        this.store.putRecord('project-source', merged.id, { sourceRoot: workspace.rootPath });
        grant.snapshotId = merged.id;
        this.store.putRecord('user-project-grant', task.id, grant);
      }
      workspace.revisionHash = added.revisionHash;
      workspace.sequence = added.revision.sequence;
      if (added.revision.roots) workspace.roots = added.revision.roots;
      else delete workspace.roots;
      workspace.review = null;
      this.store.putRecord('user-workspace', task.id, workspace);
      this.store.putRecord('workspace-revision', added.revisionHash, {
        taskId: task.id,
        workspaceId: workspace.id,
        revisionHash: added.revisionHash,
      });
      const state = this.userState(task.id);
      state.candidate = null;
      this.store.putRecord('user-state', task.id, state);
      this.save(task, 'UserWorkspaceRootAdded', {
        workspaceId: workspace.id,
        revisionHash: added.revisionHash,
        roots: workspace.roots,
      });
      return this.view(task.id);
    });
  }
  userWorkspaceGet(raw: unknown): UserWorkspacePage {
    const input = GetUserWorkspaceInputSchema.parse(raw);
    this.userRoot(input.taskId);
    const workspace = this.workspace(input.taskId);
    if (!workspace)
      return { workspace: null, changes: [], totalChanges: 0, hasMore: false, nextAfterPath: null };
    const changes = getWorkspaceChanges(
      dirname(this.artifacts.directory),
      this.projectSummary(workspace.baseSnapshotId),
      workspace.revisionHash,
      input.afterPath,
      input.limit,
    );
    return { ...changes, workspace };
  }
  userReviewWorkspace(raw: unknown): TaskView {
    const input = ReviewUserWorkspaceInputSchema.parse(raw);
    return this.userWrite(() => {
      const task = this.task(input.taskId),
        workspace = this.workspace(task.id);
      this.fence(task, { ownerEpoch: task.ownerEpoch, expectedRevision: input.expectedRevision });
      this.active(task);
      if (
        !workspace ||
        workspace.id !== input.workspaceId ||
        workspace.revisionHash !== input.revisionHash ||
        workspace.state !== 'ACTIVE'
      )
        this.fail('STALE_WORKSPACE', 'Review targets a different working copy revision');
      if (
        this.executions().pending(task.id).length ||
        this.userToolPending({ taskId: task.id }).length ||
        this.operations(task.id).some((op) =>
          ['ADMITTED', 'DISPATCHED', 'UNKNOWN'].includes(op.status),
        )
      )
        this.fail('UNRESOLVED_OPERATION', 'Stop and settle work before reviewing its changes');
      const state = this.userState(task.id);
      if (state.runId && ['ACTIVE', 'PAUSING'].includes(this.userRun(state.runId, task.id).state))
        this.fail('RUN_ACTIVE', 'Pause the run before reviewing changes');
      this.workspaceRevision(workspace.revisionHash);
      if (input.decision === 'APPROVE') this.verifyWorkspaceArtifacts(workspace);
      const review: UserWorkspaceReview = {
        id: randomUUID(),
        taskId: task.id,
        workspaceId: workspace.id,
        revisionHash: workspace.revisionHash,
        decision: input.decision,
        inputVersion: task.inputVersion,
        contractVersion: task.contractVersion,
        authorizationVersion: task.authorizationVersion,
        createdAt: new Date().toISOString(),
        assurance: 'human-review-not-executed',
      };
      workspace.review = review;
      this.store.putRecord('workspace-review', review.id, review);
      this.store.putRecord('user-workspace', task.id, workspace);
      this.save(task, 'UserWorkspaceReviewed', { review });
      return this.view(task.id);
    });
  }
  userWorkspaceFile(raw: unknown) {
    const input = GetUserWorkspaceFileInputSchema.parse(raw),
      workspace = this.workspace(input.taskId);
    this.userRoot(input.taskId);
    if (!workspace || workspace.revisionHash !== input.revisionHash)
      this.fail('STALE_WORKSPACE', 'File page must target the current working copy');
    const { taskId: _taskId, revisionHash, ...fileInput } = input;
    return readWorkspaceFile(dirname(this.artifacts.directory), revisionHash, fileInput);
  }
  /**
   * Change sets for this task's working copy.
   *
   * Read-only: it derives the view from revisions that already exist, so the list
   * cannot disagree with the content it describes.
   */
  private changeReviews(): ChangeReviewAuthority {
    return new ChangeReviewAuthority({
      workspace: (taskId) => {
        const workspace = this.workspace(taskId);
        return workspace
          ? { id: workspace.id, revisionHash: workspace.revisionHash, state: workspace.state }
          : null;
      },
      dataDir: dirname(this.artifacts.directory),
      read: (hash) => this.artifacts.read(hash),
    });
  }
  userListChangeSets(raw: unknown): ListChangeSetsView {
    const input = ListChangeSetsInputSchema.parse(raw);
    this.userRoot(input.taskId);
    return this.changeReviews().list(input);
  }
  /**
   * Read one file at one revision of this task's chain.
   *
   * Reading history is not a new authority: the caller already holds the task,
   * and every byte served here is content that was already shown to it. The
   * ancestry check is what keeps it from becoming a hash-addressed read of
   * somebody else's working copy.
   */
  userRevisionFile(raw: unknown) {
    const input = RevisionFileInputSchema.parse(raw);
    this.userRoot(input.taskId);
    const reviews = this.changeReviews();
    if (!reviews.contains(input.taskId, input.revisionHash))
      this.fail('VERSION_CONFLICT', '该修订不属于当前工作副本的历史');
    return readWorkspaceFile(dirname(this.artifacts.directory), input.revisionHash, {
      path: input.path,
      side: 'HEAD',
      offsetBytes: input.offsetBytes,
      maxBytes: input.maxBytes,
    });
  }
  /**
   * Undo one change set by materialising its content as a new head.
   *
   * A person asked for this by clicking undo, so the approval strategy has
   * nothing to ask: the refusal that still applies is the sandbox's, because
   * `read-only · never` means this profile does not write at all. `read-only ·
   * ask` is allowed through — the click *is* the answer to that question.
   */
  userRevertChangeSet(raw: unknown): RevertChangeSetView {
    return this.userWrite(() => this.workspaceRewinds().changeSet(raw));
  }
  userRewindSession(raw: unknown): SessionRewindResult {
    return this.userWrite(() => this.workspaceRewinds().rewind(raw));
  }
  private workspaceRewinds(): WorkspaceRewindAuthority {
    return new WorkspaceRewindAuthority(this.store, {
      task: (id) => {
        this.userRoot(id);
        return this.task(id);
      },
      active: (task) => this.active(task),
      fence: (task, expectedRevision) =>
        this.fence(task, { ownerEpoch: task.ownerEpoch, expectedRevision }),
      blocked: (task) => {
        if (this.inboxPending(task.id).length) return 'SUBMISSION_PENDING';
        const blocker = this.userMigrationBlocker(task, false);
        return blocker === 'BUDGET_EXCEEDED' ? null : blocker;
      },
      allowWrite: (task) =>
        resolveSandbox(this.permission().context(task.id), { kind: 'workspace-write' }).verdict !==
        'denied',
      state: (id) => this.userState(id),
      workspace: (id) => this.workspace(id),
      revision: (hash) => this.workspaceRevision(hash),
      revert: (input) => this.changeReviews().revert(input),
      publish: (...args) => this.publications.publish(...args),
      save: (task, type, detail) => this.save(task, type, detail),
      availableBudget: (id) => this.view(id).budget.available,
      fork: (input) => this.userFork(input, true).fork.taskId,
    });
  }
  workspaceArtifactReferenced(hash: string): boolean {
    for (const ref of this.store.listRecords<{ revisionHash: string }>('workspace-revision')) {
      const revision = this.workspaceRevision(ref.revisionHash),
        manifest = this.projectManifest(revision.project);
      if (
        ref.revisionHash === hash ||
        revision.project.manifestHash === hash ||
        manifest.entries.some((entry) => entry.artifactHash === hash)
      )
        return true;
    }
    return false;
  }
  private invalidateTools(taskId: string, reason: string): void {
    this.toolAdmission().invalidateTools(taskId, reason);
  }
  private capabilityManifest(task: Task, turnId: string): ToolCapabilityManifest {
    return this.toolAdmission().capabilityManifest(task, turnId);
  }
  userBindProject(raw: unknown): TaskView {
    const input = BindUserProjectInputSchema.parse(raw);
    return this.userWrite(() => {
      const task = this.task(input.taskId),
        state = this.userState(task.id);
      this.userRoot(task.id);
      this.fence(task, { ownerEpoch: task.ownerEpoch, expectedRevision: input.expectedRevision });
      if (task.status === 'CANCELLED')
        this.fail('TASK_STOPPED', 'Cancelled task cannot bind a project');
      const summary = this.projectSummary(input.snapshotId);
      this.projectManifest(summary);
      this.stopUserRun(task, 'PROJECT_BINDING_CHANGED', true);
      this.invalidateTools(task.id, 'PROJECT_BINDING_CHANGED');
      task.inputVersion++;
      task.ownerEpoch++;
      task.authorizationVersion++;
      this.syncKnowledgeAuthorization(task);
      this.revokeWorkspaceState(task);
      task.status = 'READY';
      task.stopReason = null;
      task.allowedCapabilities = [
        ...new Set([...task.allowedCapabilities, 'project.list', 'project.read', 'project.search']),
      ];
      this.store.putRecord('user-project-grant', task.id, {
        taskId: task.id,
        snapshotId: summary.id,
        manifestHash: summary.manifestHash,
        authorizationVersion: task.authorizationVersion,
        state: 'ACTIVE',
        policyVersion: PROJECT_POLICY_VERSION,
      } satisfies UserProjectGrant);
      state.candidate = null;
      state.frontier = null;
      state.frontierSourceMessageId = null;
      state.recallMessageIds = [];
      delete state.recallSources;
      delete state.recallStages;
      delete state.recallToolRequestIds;
      delete state.recallKnowledge;
      delete state.history;
      state.lastProposalHash = null;
      state.repeatedProposals = 0;
      this.store.putRecord('user-state', task.id, state);
      this.save(task, 'UserProjectBound', {
        snapshotId: summary.id,
        manifestHash: summary.manifestHash,
      });
      return this.view(task.id);
    });
  }
  private hostExecAuthority: HostExecAuthority | undefined;

  private hostExec(): HostExecAuthority {
    this.hostExecAuthority ??= new HostExecAuthority(this.store);
    return this.hostExecAuthority;
  }

  private jobAuthority: JobAuthority | undefined;
  private jobRunner: BackgroundJobRunner | undefined;
  private jobsReconciled = false;

  /** One authority and one runner per engine process, so live handles are shared. */
  private jobs(): BackgroundJobRunner {
    if (!this.jobRunner) {
      this.jobAuthority = new JobAuthority(this.store);
      this.jobRunner = new BackgroundJobRunner(this.jobAuthority, this.jobOptions);
    }
    return this.jobRunner;
  }

  private backgroundJobs(): JobAuthority {
    this.jobs();
    return this.jobAuthority!;
  }

  /**
   * Resolve jobs left by the previous kernel exactly once per process.
   *
   * A live process is adopted and stays RUNNING; a missing one becomes UNKNOWN
   * with no settlement time. Listing still works if reconciliation cannot run,
   * because refusing to show the jobs would hide more than it protects.
   */
  private reconcileJobs(): void {
    if (this.jobsReconciled) return;
    this.jobsReconciled = true;
    try {
      this.jobs().reconcile();
    } catch {
      /* a later start or list retries; an unreadable job is not a finished one */
    }
  }

  private jobFor(taskId: string, jobId: string): BackgroundJobRecord {
    this.task(taskId);
    const record = this.backgroundJobs().get(jobId);
    if (record.taskId !== taskId)
      this.fail('BACKGROUND_JOB_NOT_FOUND', 'Background job belongs to another task');
    return record;
  }

  /**
   * The two permission knobs for one task.
   *
   * `grantedRoots` is what a `workspace-write` boundary actually covers: the
   * granted host-exec root, because that is the only real filesystem tree the
   * user has authorised. The content-addressed working copy needs no root — it
   * cannot name a path outside its own manifest.
   */
  private permission(): PermissionAuthority {
    return new PermissionAuthority(this.store, {
      task: (id) => this.task(id),
      grantedRoots: (taskId) => {
        const grant = readHostExecGrant(this.store, taskId);
        return grant && grant.state === 'ACTIVE' ? [grant.rootPath] : [];
      },
      protectedPaths: () => [this.store.dataDir],
    });
  }

  userPermissionGet(raw: unknown): PermissionStateView {
    return this.permission().read(raw);
  }

  userSetPermission(raw: unknown): PermissionStateView {
    return this.userWrite(() => {
      const input = SetPermissionInputSchema.parse(raw);
      const task = this.task(input.taskId);
      this.fence(task, { ownerEpoch: task.ownerEpoch, expectedRevision: task.revision });
      this.active(task);
      const view = this.permission().set(input);
      this.save(task, 'UserPermissionChanged', {
        preset: view.preset,
        sandbox: view.sandbox,
        approval: view.approval,
      });
      return view;
    });
  }

  /**
   * Application-wide storage measurement.
   *
   * Not task-scoped and not a mutation: it aggregates the records table and walks
   * the artifact directory, then returns. Nothing here needs a user root, a fence
   * or an event record.
   */
  private storageUsage(): StorageUsageAuthority {
    return new StorageUsageAuthority(this.store, {
      dataDir: this.store.dataDir,
      artifactDirectory: this.artifacts.directory,
      archivedTasks: () =>
        new Set(
          this.store
            .listRecords<{ taskId: string; archived?: boolean }>('navigation-conversation')
            .filter((record) => record.archived === true)
            .map((record) => record.taskId),
        ),
      now: () => new Date().toISOString(),
    });
  }
  userStorageBreakdown(raw: unknown): StorageBreakdown {
    return this.storageUsage().read(raw);
  }

  /**
   * What actually ran in this task, newest first.
   *
   * Read-only and derived from `user-tool-request` records, so it needs no fence,
   * no transaction and no event: nothing is written.
   */
  userListActivity(raw: unknown): ListActivityView {
    const input = ListActivityInputSchema.parse(raw);
    this.userRoot(input.taskId);
    return new ActivityAuthority(this.store, {
      read: (hash) => this.artifacts.read(hash),
    }).list(input);
  }

  private hostExecView(taskId: string, limit: number): UserHostExecView {
    const task = this.task(taskId);
    return {
      taskId: task.id,
      policyVersion: HOST_EXEC_POLICY_VERSION,
      grant: readHostExecGrant(this.store, task.id),
      records: this.hostExec().list(task.id, limit),
    };
  }

  userEnableHostExec(raw: unknown): UserHostExecView {
    const input = EnableHostExecInputSchema.parse(raw);
    return this.userWrite(() => {
      const task = this.task(input.taskId);
      this.fence(task, { ownerEpoch: task.ownerEpoch, expectedRevision: input.expectedRevision });
      this.active(task);
      const rootPath = validateHostRoot(this.store.dataDir, input.rootPath);
      task.authorizationVersion++;
      task.allowedCapabilities = [...new Set([...task.allowedCapabilities, 'host.exec'])];
      writeHostExecGrant(this.store, task.id, rootPath, task.authorizationVersion);
      this.save(task, 'UserHostExecutionEnabled', { rootPath });
      return this.hostExecView(task.id, 20);
    });
  }

  userRevokeHostExec(raw: unknown): UserHostExecView {
    const input = RevokeHostExecInputSchema.parse(raw);
    return this.userWrite(() => {
      const task = this.task(input.taskId);
      this.fence(task, { ownerEpoch: task.ownerEpoch, expectedRevision: input.expectedRevision });
      task.authorizationVersion++;
      task.allowedCapabilities = task.allowedCapabilities.filter(
        (capability) => capability !== 'host.exec',
      );
      revokeHostExecGrant(this.store, task.id, task.authorizationVersion);
      // Revoking permission must stop work that already started, not only refuse
      // new calls. The abort settles asynchronously and writes its own CANCELLED
      // record once the process actually exits.
      for (const record of this.hostExec().pending())
        if (record.taskId === task.id) cancelHostExec(record.id);
      // Background jobs are separate durable objects, so revoking the grant is
      // an explicit stop: a job must not keep running commands the task can no
      // longer authorize. The kill settles when the exit is observed.
      for (const job of this.backgroundJobs().pending(task.id))
        void this.jobs()
          .stop(task.id, job.id, 'HOST_EXEC_REVOKED')
          .catch(() => {
            /* the record keeps STOPPING until an exit or the next reconcile */
          });
      this.save(task, 'UserHostExecutionRevoked', {});
      return this.hostExecView(task.id, 20);
    });
  }

  recordArtifactExport(raw: unknown): ArtifactExportRecord {
    const input = ArtifactExportInputSchema.parse(raw);
    return this.userWrite(() => {
      const task = this.task(input.taskId);
      if (!this.artifacts.has(input.artifactHash))
        this.fail('ARTIFACT_MISSING', 'Exported artifact is not stored');
      const record: ArtifactExportRecord = {
        id: `export-${input.artifactHash.slice(0, 12)}-${Date.now()}`,
        taskId: task.id,
        artifactHash: input.artifactHash,
        fileName: input.fileName,
        bytes: input.bytes,
        createdAt: new Date().toISOString(),
      };
      this.store.putRecord('artifact-export', record.id, record);
      this.save(task, 'ArtifactExported', {
        artifactHash: input.artifactHash,
        fileName: input.fileName,
        bytes: input.bytes,
      });
      return record;
    });
  }

  userQuestionGet(raw: unknown): UserQuestionView | null {
    const input = GetUserQuestionInputSchema.parse(raw);
    const task = this.task(input.taskId);
    if (task.stopReason !== 'NEEDS_INPUT') return null;
    const record = this.store.getRecord<{
      questionId: string;
      question: Question;
      createdAt: string;
    }>('user-question', task.id);
    if (!record) return null;
    return {
      taskId: task.id,
      questionId: record.questionId,
      question: record.question,
      createdAt: record.createdAt,
    };
  }

  userCreateSchedule(raw: unknown): Schedule {
    const input = CreateScheduleInputSchema.parse(raw);
    return this.userWrite(() => {
      const task = this.task(input.taskId);
      this.fence(task, { ownerEpoch: task.ownerEpoch, expectedRevision: input.expectedRevision });
      this.active(task);
      const schedule = createSchedule(
        this.store,
        {
          taskId: task.id,
          intervalMinutes: input.intervalMinutes,
          maxRuns: input.maxRuns,
          authorizationVersion: task.authorizationVersion,
        },
        new Date(),
      );
      this.save(task, 'UserScheduleCreated', {
        intervalMinutes: input.intervalMinutes,
        maxRuns: input.maxRuns,
      });
      return schedule;
    });
  }

  userCancelSchedule(raw: unknown): Schedule {
    const input = CancelScheduleInputSchema.parse(raw);
    return this.userWrite(() => {
      const task = this.task(input.taskId);
      this.fence(task, { ownerEpoch: task.ownerEpoch, expectedRevision: input.expectedRevision });
      const schedule = transitionSchedule(
        this.store,
        task.id,
        'CANCELLED',
        'USER_CANCELLED',
        new Date(),
      );
      this.save(task, 'UserScheduleCancelled', {});
      return schedule;
    });
  }

  userGetSchedule(raw: unknown): Schedule | null {
    const input = GetScheduleInputSchema.parse(raw);
    return readSchedule(this.store, input.taskId);
  }

  // --- scheduled tasks -----------------------------------------------------
  private scheduledEvent(type: string, payload: unknown, taskId: string | null = null): void {
    this.store.appendEvent({ taskId, type, payload });
  }

  scheduledList(raw: unknown) {
    const input = ListScheduledTasksInputSchema.parse(raw);
    const query = input.query?.toLocaleLowerCase();
    const rows = listScheduledTasks(this.store, input.includeDeleted).filter((task) => {
      if (input.states && !input.states.includes(task.state)) return false;
      if (query && !task.title.toLocaleLowerCase().includes(query)) return false;
      return true;
    });
    const start = input.cursor ? rows.findIndex((task) => task.id === input.cursor) + 1 : 0;
    const page = rows.slice(start, start + input.limit);
    return {
      items: page.map(viewOf),
      total: rows.length,
      nextCursor: start + input.limit < rows.length ? (page[page.length - 1]?.id ?? null) : null,
    };
  }

  scheduledGet(raw: unknown) {
    const input = GetScheduledTaskInputSchema.parse(raw);
    const task = readScheduledTask(this.store, input.id);
    if (!task) this.fail('SCHEDULED_NOT_FOUND', 'No scheduled task exists');
    return viewOf(task);
  }

  scheduledCreate(raw: unknown) {
    const input = CreateScheduledTaskInputSchema.parse(raw);
    return this.userWrite(() => {
      const task = createScheduledTask(
        this.store,
        { ...input, capabilityHash: SCHEDULED_CAPABILITY_HASH },
        new Date(),
      );
      this.scheduledEvent(
        'ScheduledCreated',
        { scheduleId: task.id, title: task.title },
        input.origin.taskId ?? null,
      );
      return viewOf(task);
    });
  }

  scheduledUpdate(raw: unknown) {
    const input = UpdateScheduledTaskInputSchema.parse(raw);
    return this.userWrite(() => {
      const task = updateScheduledTask(this.store, input, new Date());
      this.scheduledEvent('ScheduledUpdated', { scheduleId: task.id });
      return viewOf(task);
    });
  }

  scheduledPause(raw: unknown) {
    const input = SetScheduledTaskStateInputSchema.parse(raw);
    return this.userWrite(() => {
      const task = pauseScheduledTask(this.store, input, new Date());
      this.scheduledEvent('ScheduledPaused', { scheduleId: task.id, reason: task.pauseReason });
      return viewOf(task);
    });
  }

  scheduledResume(raw: unknown) {
    const input = SetScheduledTaskStateInputSchema.parse(raw);
    return this.userWrite(() => {
      const task = resumeScheduledTask(this.store, input, new Date());
      this.scheduledEvent('ScheduledResumed', { scheduleId: task.id });
      return viewOf(task);
    });
  }

  scheduledDelete(raw: unknown) {
    const input = DeleteScheduledTaskInputSchema.parse(raw);
    return this.userWrite(() => {
      const task = deleteScheduledTask(this.store, input, new Date());
      this.scheduledEvent('ScheduledDeleted', { scheduleId: task.id });
      return viewOf(task);
    });
  }

  scheduledRestore(raw: unknown) {
    const input = RestoreScheduledTaskInputSchema.parse(raw);
    return this.userWrite(() => {
      const task = restoreScheduledTask(this.store, input, new Date());
      this.scheduledEvent('ScheduledRestored', { scheduleId: task.id });
      return viewOf(task);
    });
  }

  scheduledRunNow(raw: unknown) {
    const input = RunScheduledTaskInputSchema.parse(raw);
    return this.userWrite(() =>
      runScheduledTaskNow(this.store, input, new Date(), (run) =>
        this.scheduledEvent('ScheduledRunRequested', { scheduleId: run.scheduleId, runId: run.id }),
      ),
    );
  }

  scheduledRuns(raw: unknown) {
    return scheduledRunPage(this.store, ListScheduledRunsInputSchema.parse(raw));
  }

  scheduledBindThread(raw: unknown) {
    const input = raw as { id: string; taskId: string };
    return this.userWrite(() => {
      const task = readScheduledTask(this.store, input.id);
      if (!task) this.fail('SCHEDULED_NOT_FOUND', 'No scheduled task exists');
      return viewOf(
        updateScheduledTask(
          this.store,
          { id: task.id, expectedRevision: task.revision, threadTaskId: input.taskId },
          new Date(),
        ),
      );
    });
  }

  scheduledTick(raw: unknown) {
    const payload = (raw ?? {}) as { now?: unknown };
    const now = typeof payload.now === 'string' ? new Date(payload.now) : new Date();
    if (Number.isNaN(now.getTime())) this.fail('INVALID_TIMESTAMP', 'Invalid schedule tick time');
    const result = tickScheduledTasks(this.store, now);
    for (const run of result.dispatched)
      this.scheduledEvent('ScheduledDispatched', {
        scheduleId: run.scheduleId,
        runId: run.id,
        trigger: run.trigger,
        missedCount: run.missedCount,
      });
    for (const run of result.missed)
      this.scheduledEvent('ScheduledMissed', {
        scheduleId: run.scheduleId,
        runId: run.id,
        code: run.errorCode,
        missedCount: run.missedCount,
      });
    return result;
  }

  scheduledFailures(raw: unknown) {
    const input = ListScheduledFailuresInputSchema.parse(raw);
    const recoveryIssues = scheduledRecoveryIssues(this.store).filter(
      (issue) =>
        !input.scheduleId || issue.scheduleId === input.scheduleId || issue.scheduleId === null,
    );
    return {
      recoveryIssues: recoveryIssues.slice(0, input.limit),
      recoveryIssueCount: recoveryIssues.length,
      items: listScheduledFailures(this.store, {
        ...(input.scheduleId ? { scheduleId: input.scheduleId } : {}),
        includeAcked: input.includeAcked,
        limit: input.limit,
      }),
    };
  }

  scheduledFailureAck(raw: unknown) {
    const input = AckScheduledFailureInputSchema.parse(raw);
    return this.userWrite(() => {
      const failure = ackScheduledFailure(this.store, input, new Date());
      this.scheduledEvent('ScheduledFailureAcknowledged', {
        scheduleId: failure.scheduleId,
        failureId: failure.id,
        signature: failure.signature,
      });
      return failure;
    });
  }

  scheduledPending() {
    return pendingScheduledRuns(this.store);
  }

  scheduledReconcile() {
    return this.userWrite(() =>
      reconcileScheduledRuns(this.store, new Date(), (task, runId) =>
        this.runControl().expireScheduled(task, runId),
      ),
    );
  }

  scheduledRunDispatched(raw: unknown) {
    const input = raw as { scheduledRunId: string; taskId: string; runId: string | null };
    return this.userWrite(() => markScheduledRunDispatched(this.store, input, new Date()));
  }

  scheduledRunRunning(raw: unknown) {
    const input = raw as { scheduledRunId: string; taskId: string; runId: string };
    return this.userWrite(() => markScheduledRunRunning(this.store, input, new Date()));
  }

  scheduledRunSettle(raw: unknown) {
    const input = raw as {
      scheduledRunId: string;
      status: ScheduledRunStatus;
      errorCode?: string | null;
      errorMessage?: string | null;
      summary?: string | null;
    };
    return this.userWrite(() => {
      const result = settleScheduledRun(
        this.store,
        {
          runId: input.scheduledRunId,
          status: input.status,
          errorCode: input.errorCode,
          errorMessage: input.errorMessage,
          summary: input.summary,
        },
        new Date(),
      );
      this.scheduledEvent('ScheduledRunFinished', {
        scheduleId: result.run.scheduleId,
        runId: result.run.id,
        status: result.run.status,
      });
      return result;
    });
  }

  hostExecOutput(raw: unknown): { record: HostExecRecord; text: string; live: boolean } {
    const input = CancelHostExecInputSchema.parse(raw);
    const record = this.hostExec().get(input.recordId);
    if (record.taskId !== input.taskId)
      this.fail('HOST_EXEC_NOT_FOUND', 'Host execution does not belong to this task');
    const output = hostExecOutput(record.id);
    if (output.live) return { record, text: output.text, live: true };
    const text = record.stdoutArtifact
      ? this.artifacts.read(record.stdoutArtifact, 1_048_576).toString('utf8')
      : '';
    return { record, text, live: false };
  }

  hostExecCancel(raw: unknown): HostExecRecord {
    const input = CancelHostExecInputSchema.parse(raw);
    const record = this.hostExec().get(input.recordId);
    if (record.taskId !== input.taskId)
      this.fail('HOST_EXEC_NOT_FOUND', 'Host execution does not belong to this task');
    if (record.status !== 'ADMITTED' && record.status !== 'RUNNING') return record;
    cancelHostExec(record.id);
    return this.hostExec().get(record.id);
  }

  userHostExecGet(raw: unknown): UserHostExecView {
    const input = GetHostExecInputSchema.parse(raw);
    return this.hostExecView(input.taskId, input.limit);
  }

  hostExecStart(raw: unknown): HostExecRecord {
    const input = RunHostExecInputSchema.parse(raw);
    this.store.assertOwner(this.owner.id, this.owner.epoch, Date.now());
    const task = this.task(input.taskId);
    if (!task.allowedCapabilities.includes('host.exec'))
      this.fail('HOST_EXEC_NOT_GRANTED', 'Host execution is not enabled for this task');
    const grant = readHostExecGrant(this.store, task.id);
    if (!grant || grant.state !== 'ACTIVE')
      this.fail('HOST_EXEC_NOT_GRANTED', 'Host execution grant is not active');
    if (grant.authorizationVersion !== task.authorizationVersion)
      this.fail('HOST_EXEC_GRANT_STALE', 'Authorization changed; read the task again');
    const runner = new HostExecRunner(this.hostExec(), this.artifacts, {
      projectRoot: grant.rootPath,
    });
    const started = runner.start({
      taskId: task.id,
      ownerEpoch: task.ownerEpoch,
      operationId: input.operationId,
      call: {
        argv: input.argv,
        cwd: input.cwd,
        ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
        ...(input.maxOutputBytes === undefined ? {} : { maxOutputBytes: input.maxOutputBytes }),
        ...(input.stdin === undefined ? {} : { stdin: input.stdin }),
      },
    });
    void started.done.catch((error: unknown) => {
      try {
        this.hostExec().markUnknown(
          started.record.id,
          new Date().toISOString(),
          error instanceof Error ? error.message : String(error),
        );
      } catch {
        /* the record already reached a terminal state */
      }
    });
    return started.record;
  }

  /**
   * Start a background job.
   *
   * It reuses the host-exec grant and policy but not its lifecycle: the job has
   * its own durable record, budget reservation and settlement, and it outlives
   * both the turn and the task. The record is committed before the process
   * exists, so a crash leaves a job that was supposed to run rather than a
   * process nobody can find.
   */
  userStartJob(raw: unknown): BackgroundJobRecord {
    const input = StartBackgroundJobInputSchema.parse(raw);
    this.store.assertOwner(this.owner.id, this.owner.epoch, Date.now());
    const task = this.task(input.taskId);
    if (!task.allowedCapabilities.includes('host.exec'))
      this.fail('HOST_EXEC_NOT_GRANTED', 'Host execution is not enabled for this task');
    const grant = readHostExecGrant(this.store, task.id);
    if (!grant || grant.state !== 'ACTIVE')
      this.fail('HOST_EXEC_NOT_GRANTED', 'Host execution grant is not active');
    if (grant.authorizationVersion !== task.authorizationVersion)
      this.fail('HOST_EXEC_GRANT_STALE', 'Authorization changed; read the task again');
    this.reconcileJobs();
    const started = this.jobs().start({
      taskId: task.id,
      ownerEpoch: task.ownerEpoch,
      operationId: input.operationId,
      call: {
        argv: input.argv,
        cwd: input.cwd,
        ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
        // A background job's log is its only output channel; 1 MiB matches the
        // host-exec output ceiling instead of the smaller foreground default.
        maxOutputBytes: input.maxOutputBytes ?? 1_048_576,
      },
      plan: { projectRoot: grant.rootPath },
    });
    return started.record;
  }

  userJobs(raw: unknown): UserBackgroundJobsView {
    const input = GetBackgroundJobsInputSchema.parse(raw);
    const task = this.task(input.taskId);
    this.reconcileJobs();
    return {
      taskId: task.id,
      jobs: this.backgroundJobs().records(task.id, input.limit ?? 20),
    };
  }

  userJobTail(raw: unknown): BackgroundJobTail {
    const input = TailBackgroundJobInputSchema.parse(raw);
    const job = this.jobFor(input.taskId, input.jobId);
    return this.backgroundJobs().tail(job.id, {
      ...(input.offsetBytes === undefined ? {} : { offsetBytes: input.offsetBytes }),
      ...(input.maxBytes === undefined ? {} : { maxBytes: input.maxBytes }),
    });
  }

  async userJobStop(raw: unknown): Promise<BackgroundJobRecord> {
    const input = StopBackgroundJobInputSchema.parse(raw);
    this.store.assertOwner(this.owner.id, this.owner.epoch, Date.now());
    const job = this.jobFor(input.taskId, input.jobId);
    this.reconcileJobs();
    return this.jobs().stop(input.taskId, job.id, 'USER_CANCELLED');
  }

  private networkView(taskId: string, limit: number): UserNetworkView {
    return readUserNetwork(this.store, this.task(taskId).id, limit);
  }

  userEnableNetwork(raw: unknown): UserNetworkView {
    const input = EnableNetworkInputSchema.parse(raw);
    return this.userWrite(() => {
      const task = this.task(input.taskId);
      this.fence(task, { ownerEpoch: task.ownerEpoch, expectedRevision: input.expectedRevision });
      this.active(task);
      task.authorizationVersion++;
      const grant = networkState.writeNetGrant(
        this.store,
        task.id,
        input.domains,
        task.authorizationVersion,
      );
      task.allowedCapabilities = networkState.networkCapabilities(
        task.allowedCapabilities,
        grant.domains,
      );
      this.save(task, 'UserNetworkEnabled', { domains: grant.domains });
      return this.networkView(task.id, 20);
    });
  }

  userRevokeNetwork(raw: unknown): UserNetworkView {
    const input = RevokeNetworkInputSchema.parse(raw);
    return this.userWrite(() => {
      const task = this.task(input.taskId);
      this.fence(task, { ownerEpoch: task.ownerEpoch, expectedRevision: input.expectedRevision });
      task.authorizationVersion++;
      task.allowedCapabilities = task.allowedCapabilities.filter(
        (capability) => capability !== 'net.fetch' && capability !== 'net.search',
      );
      networkState.revokeNetGrant(this.store, task.id, task.authorizationVersion);
      this.save(task, 'UserNetworkRevoked', {});
      return this.networkView(task.id, 20);
    });
  }

  userNetworkGet(raw: unknown): UserNetworkView {
    const input = GetNetworkInputSchema.parse(raw);
    return this.networkView(input.taskId, input.limit);
  }

  userRevokeProject(raw: unknown): TaskView {
    const input = RevokeUserProjectInputSchema.parse(raw);
    return this.userWrite(() => {
      const task = this.task(input.taskId),
        state = this.userState(task.id),
        grant = this.projectGrant(task.id);
      this.fence(task, { ownerEpoch: task.ownerEpoch, expectedRevision: input.expectedRevision });
      if (task.authorizationVersion !== input.expectedAuthorizationVersion)
        this.fail('AUTHORIZATION_CHANGED', 'Authorization version changed');
      if (!grant || grant.state !== 'ACTIVE')
        this.fail('PROJECT_NOT_BOUND', 'No active project grant');
      if (task.status === 'CANCELLED')
        this.fail('TASK_STOPPED', 'Cancelled task cannot change permissions');
      this.stopUserRun(task, 'PROJECT_ACCESS_REVOKED', true);
      this.invalidateTools(task.id, 'PROJECT_ACCESS_REVOKED');
      task.inputVersion++;
      task.ownerEpoch++;
      task.authorizationVersion++;
      this.syncKnowledgeAuthorization(task);
      this.revokeWorkspaceState(task);
      task.status = 'READY';
      task.stopReason = null;
      task.allowedCapabilities = task.allowedCapabilities.filter(
        (name) => !name.startsWith('project.'),
      );
      grant.state = 'REVOKED';
      grant.authorizationVersion = task.authorizationVersion;
      this.store.putRecord('user-project-grant', task.id, grant);
      state.candidate = null;
      state.frontier = null;
      state.frontierSourceMessageId = null;
      state.recallMessageIds = [];
      delete state.recallSources;
      delete state.recallStages;
      delete state.recallToolRequestIds;
      delete state.recallKnowledge;
      delete state.history;
      state.lastProposalHash = null;
      state.repeatedProposals = 0;
      this.store.putRecord('user-state', task.id, state);
      this.save(task, 'UserProjectRevoked', {
        snapshotId: grant.snapshotId,
        priorDisclosureCannotBeRecalled: true,
      });
      return this.view(task.id);
    });
  }
  programActive(raw: unknown): boolean {
    return this.programTools().active(raw);
  }
  programTool(raw: unknown): ProgramBrokerResponse {
    return this.programTools().tool(raw);
  }
  private releaseObjectTool(
    task: Task,
    request: UserToolRequest,
    recover: boolean,
  ): UserToolNextResult {
    return this.objectTools().release(task, request, recover);
  }
  private toolCurrent(task: Task, request: UserToolRequest): boolean {
    return this.toolAdmission().toolCurrent(task, request);
  }
  userToolPending(raw: unknown): UserToolRequest[] {
    const input = GetUserTaskInputSchema.parse(raw);
    return this.toolAdmission().pending(input.taskId);
  }
  private toolResultRequired(task: Task, request: UserToolRequest, priorContract = false): boolean {
    return this.toolAdmission().toolResultRequired(task, request, priorContract);
  }
  private toolResultDisclosable(task: Task, request: UserToolRequest): boolean {
    return this.toolAdmission().toolResultDisclosable(task, request);
  }
  private workspaceObservation(request: UserToolRequest, raw: unknown) {
    return workspaceObservation(request, raw);
  }
  /** Prior summary disclosure is not permission to reveal the rest of an obsolete stream. */
  private logSource(task: Task, request: UserToolRequest): ExecutionJob | null {
    return readWorkspaceLogSource(
      this.store,
      {
        executionGrant: (id) => this.executions().grant(id),
        workspace: (id) => this.workspace(id),
      },
      task,
      request,
    );
  }
  private localToolResult(
    task: Task,
    request: UserToolRequest,
    result: WorkspaceLogToolResult | ReturnType<typeof ExecutionRequestErrorResultSchema.parse>,
  ): void {
    this.localToolSettlement().settle(task, request, result);
  }
  private abandonToolReservation(taskId: string, request: UserToolRequest): void {
    this.toolAdmission().abandonToolReservation(taskId, request);
  }
  /** Research operations are synchronous actor work. No external executor can settle them. */
  private researchCheckScanReservation(task: Task): number {
    return this.researchTools().checkScanReservation(task);
  }
  private releaseResearchTool(
    task: Task,
    request: UserToolRequest,
    recover: boolean,
  ): UserToolNextResult {
    return this.researchTools().release(task, request, recover);
  }
  /**
   * The next lane of one batch, before anything is released.
   *
   * Reading the plan is a read: it reserves nothing and releases nothing. The
   * caller then releases the members one by one, so every reservation, approval
   * and refusal still happens inside the actor's own transaction, in batch
   * order. A stale plan can only release less, never more.
   */
  userToolBatch(raw: unknown): UserToolBatchPlan {
    const input = UserToolBatchInputSchema.parse(raw);
    return this.toolAdmission().batch(input.taskId);
  }
  userToolNext(raw: unknown, recover = false): UserToolNextResult {
    const input = recover
      ? UserToolRecoverInputSchema.parse(raw)
      : UserToolNextInputSchema.parse(raw);
    return this.modelTransaction(
      recover ? 'tool-recover' : 'tool-next',
      input,
      () => this.toolAdmission().executeNext(input, recover),
      (value) => ({ ...value, released: false, descriptor: null }),
    );
  }

  private localToolSettlement(): LocalToolSettlement {
    return new LocalToolSettlement(this.store, this.artifacts, {
      budget: (id) => this.toolBudget(id),
      state: (id) => this.userState(id),
      run: (id, taskId) => this.userRun(id, taskId),
      save: (task, type, detail) => this.save(task, type, detail),
    });
  }
  private objectTools(): ObjectToolAuthority {
    return new ObjectToolAuthority(this.store, this.artifacts, {
      view: (id) => this.view(id),
      current: (task, request) => this.toolCurrent(task, request),
      budget: (id) => this.toolBudget(id),
      turns: (id) => this.userTurns(id),
      run: (id, taskId) => this.userRun(id, taskId),
      workspace: (id) => this.workspace(id),
      workspaceRevision: (hash) => this.workspaceRevision(hash),
      objects: () => new ObjectAuthority(this.store, this.artifacts),
      compileProcedure: (...args) =>
        new ProcedureAuthority(this.store, this.artifacts).compile(...args),
      readProcedure: (...args) => new ProcedureAuthority(this.store, this.artifacts).read(...args),
      inspectContext: (...args) =>
        new ContextInspectionAuthority(this.store, this.artifacts).inspect(...args),
      expandTools: (...args) =>
        new ToolSurfaceAuthority(this.store, this.artifacts).expand(...args),
      executionGrant: (id) => this.executions().grant(id),
      createExecution: (...args) => this.executions().create(...args),
      rootEffect: (task, descriptor, action) => this.rootEffect(task, descriptor, action),
      pauseForApproval: (task, request, run, id) => this.pauseForApproval(task, request, run, id),
      markReleased: (task, descriptor) => {
        this.approvals().markReleased(task, descriptor);
      },
      save: (task, type, detail) => this.save(task, type, detail),
    });
  }
  private researchTools(): ResearchToolAuthority {
    return new ResearchToolAuthority(this.store, this.artifacts, {
      task: (id) => this.task(id),
      view: (id) => this.view(id),
      state: (id) => this.userState(id),
      run: (id, taskId) => this.userRun(id, taskId),
      budget: (id) => this.toolBudget(id),
      binding: (id) => this.researchBinding(id),
      operation: (taskId, id) => this.op(taskId, id),
      isClusterOperation: (id) => !!this.clusters().turn(id),
      abandonReservation: (id, request) => this.abandonToolReservation(id, request),
      stopRun: (task, reason, cancelAdmitted) => this.stopUserRun(task, reason, cancelAdmitted),
      research: () => this.research(),
      resetResolver: () => {
        this.researchResolver = undefined;
      },
      usage: () => this.researchResolver?.stats(),
      knowledgeBindings: (id) => this.knowledge().authorizedBindings(id),
      loadKnowledge: (binding) => this.knowledge().load(binding),
      save: (task, type, detail) => this.save(task, type, detail),
    });
  }
  private programTools(): ProgramToolAuthority {
    return new ProgramToolAuthority(this.store, this.artifacts, {
      write: (action) => this.userWrite(action),
      task: (id) => this.task(id),
      state: (id) => this.userState(id),
      run: (id, taskId) => this.userRun(id, taskId),
      current: (task, request) => this.toolCurrent(task, request),
      job: (taskId, id) => this.executions().job(taskId, id),
      capability: (task, turnId) => this.capabilityManifest(task, turnId),
      objectGet: (...args) => new ObjectAuthority(this.store, this.artifacts).get(...args),
      releaseObject: (task, request, recover) => this.releaseObjectTool(task, request, recover),
      scopeResult: (id, result) => putScopeToolResult(this.store, id, result),
    });
  }
  private toolApprovals(): ToolApprovalControl {
    return new ToolApprovalControl(this.store, {
      task: (id) => this.task(id),
      state: (id) => this.userState(id),
      run: (id, taskId) => this.userRun(id, taskId),
      permission: (id) => this.permission().get(id),
      sandboxContext: (id) => this.permission().context(id),
      guard: (...args) => this.approvals().guard(...args),
      revalidateReleased: (...args) => this.approvals().revalidateReleased(...args),
      save: (task, type, detail) => this.save(task, type, detail),
    });
  }
  private toolAdmission(): UserToolAdmission {
    return new UserToolAdmission(this.store, this.artifacts, {
      task: (id) => this.task(id),
      userState: (id) => this.userState(id),
      userRun: (id, taskId) => this.userRun(id, taskId),
      userTurns: (id) => this.userTurns(id),
      toolRequests: (id) => this.toolRequests(id),
      scopedKnowledgePending: (id) => this.scopedKnowledgePending(id),
      operations: (id) => this.operations(id),
      op: (taskId, id) => this.op(taskId, id),
      view: (id) => this.view(id),
      fence: (task, input) => this.fence(task, input),
      save: (task, type, detail) => this.save(task, type, detail),
      subagentCurrent: (id) => subagentCurrent(this.store, id),
      pendingArchitectureSwitch: (id) => !!pendingArchitectureSwitch(this.store, id),
      workDeadlineExpired: (task) => this.taskDeadlineExpired(task),
      expireWorkDeadline: (task) => this.expireDeadline(task),
      costBoundViolated: (id) => this.costBoundViolated(id),
      runtimeCurrent: (origin, id) =>
        new RuntimeAuthority(this.store, this.artifacts).current(origin, id),
      inspectionAllowed: (id) =>
        !!toolSurfacePolicy(
          new HarnessPolicyAuthority(this.store, this.artifacts).current(id).manifest,
        ),
      projectGrant: (id) => this.projectGrant(id),
      workspace: (id) => this.workspace(id),
      workspaceRevision: (hash) => this.workspaceRevision(hash),
      workspaceAccount: (id, used, reserved) => this.workspaceAccount(id, used, reserved),
      projectSummary: (id) => this.projectSummary(id),
      projectManifest: (summary) => this.projectManifest(summary),
      refreshWorkspaceFromDisk: (task) => this.refreshWorkspaceFromDisk(task),
      researchBinding: (id) => this.researchBinding(id),
      researchCheckScanReservation: (task) => this.researchCheckScanReservation(task),
      logSource: (task, request) => this.logSource(task, request),
      workspaceObservation: (request, raw) => this.workspaceObservation(request, raw),
      loadProjectInstructions: (input) => loadProjectInstructions(this.artifacts, input),
      localToolResult: (task, request, result) => this.localToolResult(task, request, result),
      releaseObjectTool: (task, request, recover) => this.releaseObjectTool(task, request, recover),
      releaseResearchTool: (task, request, recover) =>
        this.releaseResearchTool(task, request, recover),
      stopUserRun: (task, reason, cancelAdmitted) => this.stopUserRun(task, reason, cancelAdmitted),
      rootEffect: (task, descriptor, action) => this.rootEffect(task, descriptor, action),
      pauseForApproval: (task, request, run, id) => this.pauseForApproval(task, request, run, id),
      executions: () => this.executions(),
      knowledge: () => this.knowledge(),
      clusters: () => this.clusters(),
      reasonings: () => this.reasonings(),
      subagents: () => this.subagents(),
      approvals: () => this.approvals(),
      permission: () => this.permission(),
      browserGrants: () => new BrowserGrantAuthority(this.store),
    });
  }
  private toolProposals(): ToolProposalAdmission {
    return new ToolProposalAdmission(this.store, this.artifacts, {
      projectGrant: (id) => this.projectGrant(id),
      workspace: (id) => this.workspace(id),
      workspaceRevision: (hash) => this.workspaceRevision(hash),
      researchBinding: (id) => this.researchBinding(id),
      resolveKnowledge: (...args) => this.knowledge().resolveTaskBinding(...args),
      knowledgeAuthorized: (id, binding) => this.knowledge().bindingAuthorized(id, binding),
      ultra: (id) =>
        new ModelResourceAuthority(this.store, this.artifacts).snapshot(id)?.preferences
          .strategy === 'ULTRA',
      modelExecution: (taskId, operationId) => this.modelGet({ taskId, operationId }),
      save: (task, type, detail) => this.save(task, type, detail),
    });
  }
  private toolSettlements(): UserToolSettlement {
    const proofs = new SnapshotToolProofs(this.artifacts, dirname(this.artifacts.directory), {
      summary: (id) => this.projectSummary(id),
      manifest: (summary) => this.projectManifest(summary),
      revision: (hash) => this.workspaceRevision(hash),
    });
    return new UserToolSettlement(
      this.store,
      this.artifacts,
      proofs,
      {
        task: (id) => this.task(id),
        state: (id) => this.userState(id),
        run: (id, taskId) => this.userRun(id, taskId),
        budget: (id) => this.toolBudget(id),
        current: (task, request) => this.toolCurrent(task, request),
        workspace: (id) => this.workspace(id),
        tools: (id) => this.toolRequests(id),
        pendingTools: (id) => this.userToolPending({ taskId: id }),
        operations: (id) => this.operations(id),
        costBoundViolated: (id) => this.costBoundViolated(id),
        verifyKnowledgeResult: (binding, call, result) =>
          this.knowledge().verifyResult(binding, call, result),
        view: (id) => this.view(id),
      },
      {
        fence: (task, input) => this.fence(task, input),
        finishObjects: (task, job) =>
          new ObjectAuthority(this.store, this.artifacts).finish(task, job),
        finishProcedure: (task, job) =>
          new ProcedureValidationAuthority(this.store, this.artifacts).finish(task, job),
        finishClusterJob: (task, job) => this.clusters().finishJob(task, job),
        workspaceAccount: (id, used, reserved) => this.workspaceAccount(id, used, reserved),
        materialize: (previous, next, taskId, requestId) => {
          this.publications.publish(taskId, requestId, previous, next);
        },
        save: (task, type, detail) => this.save(task, type, detail),
      },
    );
  }
  userToolResult(raw: unknown): TaskView {
    const input = UserToolResultInputSchema.parse(raw);
    return this.modelTransaction('tool-result', input, () => this.toolSettlements().settle(input));
  }
  private taskDeadlineExpired(task: Task): boolean {
    if (expiredScheduledRun(this.store, task.id)) return true;
    const plan = new WorkPlanAuthority(this.store, this.artifacts);
    return plan.enabled(task.id) && plan.clock(task).remainingMs === 0;
  }
  private expireDeadline(task: Task): void {
    const scheduled = expiredScheduledRun(this.store, task.id);
    if (scheduled && this.runControl().expireScheduled(task, scheduled)) return;
    yieldUnreleasedTaskActions(
      this.store,
      task.id,
      (id, request) => this.abandonToolReservation(id, request),
      'WORK_DEADLINE_NOT_EXECUTED',
    );
    const pending =
      this.operations(task.id).some((o) => ['DISPATCHED', 'UNKNOWN'].includes(o.status)) ||
      this.store
        .listRecords<UserToolRequest>('user-tool-request')
        .some(
          (r) => r.taskId === task.id && ['DISPATCHED', 'RECOVERY_REQUIRED'].includes(r.state),
        ) ||
      this.executions().pending(task.id).length > 0;
    if (!pending) this.stopUserRun(task, 'WORK_DEADLINE_REACHED', false);
    task.stopReason = 'WORK_DEADLINE_REACHED';
    if (!pending) task.status = this.userState(task.id).candidate ? 'VERIFYING' : 'READY';
    this.save(task, 'WorkDeadlineReached', { pendingActionsPreserved: pending });
  }
  private runControl(): UserRunControl {
    return new UserRunControl(
      this.store,
      {
        task: (id) => this.task(id),
        root: (id) => this.userRoot(id),
        state: (id) => this.userState(id),
        run: (id, taskId) => this.userRun(id, taskId),
        turns: (id) => this.userTurns(id),
        operations: (id) => this.operations(id),
        operation: (taskId, id) => this.op(taskId, id),
        tools: (id) => this.toolRequests(id),
        collaboration: (id) => this.collaboration(id),
        view: (id) => this.view(id),
      },
      {
        ownerEpoch: this.owner.epoch,
        write: (action) => this.userWrite(action),
        fence: (task, input) => this.fence(task, input),
        active: (task) => this.active(task),
        inboxPending: (id) => this.inboxPending(id).length > 0,
        reasoningBlocks: (id) => !!this.reasonings().blocks(id),
        advisoryPending: (id) => !!this.reasonings().auto().pending(id),
        executionsPending: (id) => this.executions().pending(id).length > 0,
        costBoundViolated: (id) => this.costBoundViolated(id),
        runtimeArchitecture: (id) =>
          new RuntimeAuthority(this.store, this.artifacts).binding(id)?.architecture,
        configureDeferredReview: (input) => {
          this.userCollaborationConfigure(input, true, true);
        },
        requiredBudget: (task) => this.collaborationRequiredBudget(task),
        workspaceCheckpoint: (task) => checkpointWorkspace(this.store, task),
        freezePolicyAllowsInspection: (taskId, runId) => {
          const policies = new HarnessPolicyAuthority(this.store, this.artifacts);
          const frozen = policies.freeze(taskId, runId);
          return !!(frozen && toolSurfacePolicy(policies.get(frozen.policyHash).manifest));
        },
        save: (task, type, detail) => this.save(task, type, detail),
        controlTree: (task, action, reason) => this.clusters().controlTree(task, action, reason),
        clusterTurn: (id) => !!this.clusters().turn(id),
        pauseArchitectureSwitch: (id) => {
          this.architectureSwitches().pause(id);
        },
        invalidateTools: (id, reason) => this.invalidateTools(id, reason),
        cancelTask: (task) =>
          this.command({
            id: randomUUID(),
            protocolVersion: 1,
            type: 'task.cancel',
            payload: {
              taskId: task.id,
              ownerEpoch: task.ownerEpoch,
              expectedRevision: task.revision,
            },
          }),
      },
    );
  }
  private stopUserRun(task: Task, reason: string, cancelAdmitted: boolean): void {
    this.runControl().stopRun(task, reason, cancelAdmitted);
  }

  userCollaborationConfigure(
    raw: unknown,
    resourceAuthority = false,
    preserveTask = false,
  ): TaskView {
    const input = ConfigureUserCollaborationInputSchema.parse(raw);
    if (!resourceAuthority && this.store.getRecord('task-resources', input.taskId))
      this.fail(
        'RESOURCE_STRATEGY_FROZEN',
        'Resource-based review must use the frozen task recipe',
      );
    return this.userWrite(() => {
      const task = this.task(input.taskId),
        root = this.userRoot(task.id),
        state = this.userState(task.id);
      this.fence(task, { ownerEpoch: task.ownerEpoch, expectedRevision: input.expectedRevision });
      const blocker = this.userMigrationBlocker(task);
      if (blocker) this.fail(blocker, 'Pause and reconcile before configuring collaboration');
      const connection = this.store.getRecord<ConnectionRecord>(
        'connection',
        input.reviewer.connectionId,
      );
      if (
        !connection ||
        connection.deleted ||
        connection.revision !== input.reviewer.connectionRevision
      )
        this.fail('CONFIG_CHANGED', 'Selected reviewer connection is unavailable');
      ConnectionRecordSchema.parse(connection);
      const profile = createPriceProfile(input.reviewer.priceProfile),
        reservation = estimateReservation(profile);
      if (profile.unit !== task.budgetUnit)
        this.fail('BUDGET_UNIT_MISMATCH', 'Reviewer accounting must use the root task unit');
      if (profile.provider !== connection.provider || profile.model !== connection.model)
        this.fail('PROFILE_MISMATCH', 'Reviewer price profile and connection differ');
      const primary = CollaborationSlotSchema.parse({
        modelBinding: root.modelBinding,
        priceProfile: root.priceProfile,
        maxOutputTokens: root.maxOutputTokens,
      });
      const reviewer = CollaborationSlotSchema.parse({
        modelBinding: {
          provider: connection.provider,
          model: connection.model,
          revision: 1,
          connectionId: connection.id,
          connectionRevision: connection.revision,
          endpoint: new URL(
            connection.baseUrl ?? OFFICIAL_ENDPOINTS[connection.provider],
          ).href.replace(/\/$/, ''),
          adapterProfile: profile.requestShape,
          ...(connection.parameters ? { parameters: connection.parameters } : {}),
          priceProfileId: profile.id,
          priceProfileRevision: profile.revision,
          priceProfileHash: reservation.profileHash,
        },
        priceProfile: profile,
        maxOutputTokens: input.reviewer.maxOutputTokens,
      });
      const previous = this.collaboration(task.id, false),
        id = randomUUID(),
        createdAt = new Date().toISOString();
      const config = {
        version: 1,
        kind: 'user-collaboration-config',
        id,
        taskId: task.id,
        createdAt,
        reason: input.reason,
        policyVersion: 'sequential-review-v1',
        primary,
        reviewer,
        rounds: input.rounds,
        sourceRevision: task.revision,
        previousConfigArtifactHash: previous?.configArtifactHash ?? null,
        assurance: 'role-configuration-not-verification',
      };
      const artifact = this.artifacts.put(canonicalJson(config));
      this.stopUserRun(task, 'COLLABORATION_CONFIGURED', true);
      state.runId = null;
      if (!preserveTask) state.candidate = null;
      state.collaborationId = id;
      if (!preserveTask) {
        task.contractVersion++;
        task.ownerEpoch++;
      }
      task.status = 'READY';
      task.stopReason = 'COLLABORATION_CONFIGURED';
      const workspace = this.workspace(task.id);
      if (workspace && !preserveTask) {
        workspace.review = null;
        this.store.putRecord('user-workspace', task.id, workspace);
      }
      const plan = CollaborationPlanSchema.parse({
        id,
        taskId: task.id,
        revision: 1,
        policyVersion: 'sequential-review-v1',
        configArtifactHash: artifact.hash,
        createdAt,
        reason: input.reason,
        primary,
        reviewer,
        rounds: input.rounds,
        state: this.freshCollaborationState(task, 1),
      });
      this.store.putRecord('user-collaboration', id, plan);
      this.store.putRecord('user-state', task.id, state);
      this.save(task, 'UserCollaborationConfigured', {
        planId: id,
        configArtifactHash: artifact.hash,
      });
      return this.view(task.id);
    });
  }
  userCollaborationDisable(raw: unknown): TaskView {
    const input = DisableUserCollaborationInputSchema.parse(raw);
    if (this.store.getRecord('task-resources', input.taskId))
      this.fail('RESOURCE_STRATEGY_FROZEN', 'Resource-based review is frozen for this task');
    return this.userWrite(() => {
      const task = this.task(input.taskId),
        state = this.userState(task.id);
      this.fence(task, { ownerEpoch: task.ownerEpoch, expectedRevision: input.expectedRevision });
      const blocker = this.userMigrationBlocker(task);
      if (blocker) this.fail(blocker, 'Pause and reconcile before disabling collaboration');
      const plan = this.collaboration(task.id, false);
      if (!plan) this.fail('COLLABORATION_REQUIRED', 'No collaboration is configured');
      // A quiescent review recipe change does not change the user's contract,
      // workspace, candidate or already granted run allowance.
      delete state.collaborationId;
      task.ownerEpoch++;
      task.status = state.candidate ? 'VERIFYING' : 'READY';
      task.stopReason = state.candidate ? 'HUMAN_REVIEW_REQUIRED' : 'COLLABORATION_DISABLED';
      this.store.putRecord('user-state', task.id, state);
      this.save(task, 'UserCollaborationDisabled', { planId: plan.id, reason: input.reason });
      return this.view(task.id);
    });
  }

  private subagents() {
    return new SubagentAuthority(this, this.store, this.artifacts);
  }
  userSubagents(raw: unknown) {
    const input = ListSubagentsInputSchema.parse(raw);
    this.task(input.taskId);
    return this.subagents().listViews(input.taskId);
  }
  userSubagent(raw: unknown) {
    const input = GetSubagentInputSchema.parse(raw);
    return this.subagents().getView(input.taskId, input.subagentId);
  }
  userSubagentCurrent(raw: unknown) {
    const record = this.userSubagent(raw);
    return { current: subagentCurrent(this.store, record.childTaskId), record };
  }
  userSubagentSettle(raw: unknown) {
    const input = GetSubagentInputSchema.extend({
      id: IdentifierSchema,
      stopReason: z
        .enum(['DELEGATE_CANCELLED', 'DELEGATE_TIMEOUT', 'DELEGATE_EXECUTOR_ERROR'])
        .optional(),
    }).parse(raw);
    return this.modelTransaction('subagent-settle', input, () => {
      const task = this.task(input.taskId);
      const record = input.stopReason
        ? this.subagents().stop(task, input.subagentId, input.stopReason)
        : this.subagents().settle(task, input.subagentId);
      this.save(task, 'SubagentReconciled', { subagentId: record.id, state: record.state });
      return record;
    });
  }
  userFork(raw: unknown, historyBound = false): ForkUserTaskResult {
    const input = ForkUserTaskCommandSchema.parse(raw);
    return this.modelTransaction(
      historyBound ? 'user-rewind-history' : 'user-fork',
      { ...input, id: input.requestId },
      () => {
        const parent = this.task(input.taskId);
        if ('expectedRevision' in input)
          this.fence(parent, {
            ownerEpoch: parent.ownerEpoch,
            expectedRevision: input.expectedRevision,
          });
        if (this.store.getRecord('subagent-child', parent.id))
          this.fail('SUBAGENT_SCOPE_FIXED', 'Delegates cannot fork independent tasks');
        const root = this.userRoot(parent.id);
        const source = createReadOnlyBranch(this, this.store, this.artifacts, {
          parent,
          taskId: input.forkTaskId,
          goal: ('goal' in input && input.goal) || root.goal,
          title: ('title' in input && input.title) || 'Fork: ' + parent.title.slice(0, 100),
          budgetLimit: input.budgetLimit ?? parent.budgetLimit,
          throughSequence: 'boundary' in input ? input.boundary : input.throughSequence,
          ...(historyBound && {
            rewindAttachments: {
              assertOwner: () =>
                this.store.assertOwner(this.owner.id, this.owner.epoch, Date.now()),
            },
          }),
        });
        const fork: TaskForkRecord = {
          taskId: input.forkTaskId,
          parentTaskId: parent.id,
          parentRevision: parent.revision,
          ...source,
          createdAt: new Date().toISOString(),
          inheritance: 'public-history-and-readonly-sources-v1',
        };
        this.store.putRecord('task-fork', fork.taskId, fork);
        this.store.appendEvent({ taskId: fork.taskId, type: 'UserTaskForked', payload: fork });
        const projectId = this.store.getRecord<{ projectId: string | null }>(
          'navigation-conversation',
          parent.id,
        )?.projectId;
        new NavigationAuthority(this.store, this.artifacts, this.owner).attachTask(
          fork.taskId,
          projectId ? { projectId } : {},
        );
        return { view: this.view(fork.taskId), fork };
      },
    );
  }

  userCreate(taskId: string, raw: unknown, modelOnly = false): TaskView {
    const input = CreateUserTaskInputSchema.parse(raw);
    return this.userWrite(() => {
      const connection = this.store.getRecord<ConnectionRecord>('connection', input.connectionId);
      if (!connection || connection.deleted || connection.revision !== input.connectionRevision)
        this.fail('CONFIG_CHANGED', 'Selected model connection is unavailable');
      ConnectionRecordSchema.parse(connection);
      const profile = createPriceProfile(input.priceProfile);
      if (profile.provider !== connection.provider || profile.model !== connection.model)
        this.fail('PROFILE_MISMATCH', 'Price profile and selected connection differ');
      const reserve = estimateReservation(profile);
      const binding = RealModelBindingSchema.parse({
        provider: connection.provider,
        model: connection.model,
        revision: 1,
        connectionId: connection.id,
        connectionRevision: connection.revision,
        endpoint: new URL(
          connection.baseUrl ?? OFFICIAL_ENDPOINTS[connection.provider],
        ).href.replace(/\/$/, ''),
        adapterProfile: profile.requestShape,
        ...(connection.parameters ? { parameters: connection.parameters } : {}),
        priceProfileId: profile.id,
        priceProfileRevision: profile.revision,
        priceProfileHash: reserve.profileHash,
      });
      const root: UserTaskRoot = {
        taskId,
        goal: input.goal,
        hardConstraints: input.hardConstraints,
        acceptanceCriteria: input.acceptanceCriteria?.length
          ? input.acceptanceCriteria
          : [
              {
                id: 'human-delivery',
                text: 'The requested result is delivered in the form and location required by the user.',
              },
            ],
        acceptancePolicy: 'delivery',
        modelBinding: binding,
        priceProfile: profile,
        maxOutputTokens: input.maxOutputTokens,
      };
      const snapshot = input.projectSnapshotId
        ? this.projectSummary(input.projectSnapshotId)
        : null;
      if (snapshot) this.projectManifest(snapshot);
      buildUserContext({
        taskId,
        turnId: 'preflight',
        turnOrdinal: 1,
        mode: input.mode,
        inputVersion: 1,
        contractVersion: 1,
        root: {
          goal: root.goal,
          hardConstraints: root.hardConstraints,
          acceptanceCriteria: root.acceptanceCriteria,
        },
        messages: [],
      });
      const creation = {
        id: randomUUID(),
        protocolVersion: 1,
        type: 'task.create',
        payload: {
          taskId,
          title: input.title ?? defaultConversationTitle(input.goal),
          mode: input.mode,
          budgetLimit: input.budgetMicroUsd,
          budgetUnit: profile.unit,
          modelBinding: binding,
          allowedCapabilities: modelOnly
            ? ['model.generate']
            : snapshot
              ? [
                  'model.generate',
                  'project.list',
                  'project.read',
                  'project.search',
                  'browser.control',
                  'agent.delegate',
                ]
              : ['model.generate', 'browser.control', 'agent.delegate'],
          criteria: root.acceptanceCriteria
            .map((c) => ({ ...c, description: c.text, checkerId: 'human.review' }))
            .map(({ id, description, checkerId }) => ({ id, description, checkerId })),
        },
      };
      this.command(creation, backendUsesLoopback(connection.backend));
      this.store.putRecord('user-root', taskId, root);
      if (snapshot)
        this.store.putRecord('user-project-grant', taskId, {
          taskId,
          snapshotId: snapshot.id,
          manifestHash: snapshot.manifestHash,
          authorizationVersion: 1,
          state: 'ACTIVE',
          policyVersion: PROJECT_POLICY_VERSION,
        } satisfies UserProjectGrant);
      this.store.putRecord('user-state', taskId, {
        taskId,
        runId: null,
        nextMessageSequence: 1,
        nextTurnOrdinal: 1,
        candidate: null,
        frontier: null,
        frontierSourceMessageId: null,
        recallMessageIds: [],
        lastProposalHash: null,
        repeatedProposals: 0,
      } satisfies UserTaskState);
      return this.view(taskId);
    });
  }

  userMigrate(raw: unknown, resourceAuthority = false): TaskView {
    const input = MigrateUserTaskInputSchema.parse(raw);
    if (!resourceAuthority && this.store.getRecord('task-resources', input.taskId))
      this.fail(
        'RESOURCE_HANDOFF_REQUIRED',
        'Resource tasks must select a frozen pool member through the resource handoff contract',
      );
    return this.userWrite(() => {
      const task = this.task(input.taskId),
        root = this.userRoot(task.id),
        state = this.userState(task.id);
      this.fence(task, { ownerEpoch: task.ownerEpoch, expectedRevision: input.expectedRevision });
      const blocker = this.userMigrationBlocker(task);
      if (blocker)
        this.fail(blocker, 'Pause and reconcile the current task before changing its strategy');
      const connection = this.store.getRecord<ConnectionRecord>('connection', input.connectionId);
      if (!connection || connection.deleted || connection.revision !== input.connectionRevision)
        this.fail('CONFIG_CHANGED', 'Selected model connection is unavailable');
      ConnectionRecordSchema.parse(connection);
      const profile = createPriceProfile(input.priceProfile),
        reservation = estimateReservation(profile);
      if (profile.unit !== task.budgetUnit)
        this.fail('BUDGET_UNIT_MISMATCH', 'Handoff cannot change the task accounting unit');
      if (profile.provider !== connection.provider || profile.model !== connection.model)
        this.fail('PROFILE_MISMATCH', 'Price profile and selected connection differ');
      const binding = RealModelBindingSchema.parse({
        provider: connection.provider,
        model: connection.model,
        revision: root.modelBinding.revision + 1,
        connectionId: connection.id,
        connectionRevision: connection.revision,
        endpoint: new URL(
          connection.baseUrl ?? OFFICIAL_ENDPOINTS[connection.provider],
        ).href.replace(/\/$/, ''),
        adapterProfile: profile.requestShape,
        ...(connection.parameters ? { parameters: connection.parameters } : {}),
        priceProfileId: profile.id,
        priceProfileRevision: profile.revision,
        priceProfileHash: reservation.profileHash,
      });
      const previous = this.userHandoff(task.id),
        messages = this.userMessages(task.id),
        turns = this.userTurns(task.id),
        tools = this.toolRequests(task.id);
      const carriedTools = tools
        .filter(
          (tool) =>
            this.toolResultRequired(task, tool) ||
            (state.handoffToolRequestIds?.includes(tool.id) &&
              this.toolResultRequired(task, tool, true)),
        )
        .map((tool) => tool.id);
      const transition = {
        id: randomUUID(),
        taskId: task.id,
        createdAt: new Date().toISOString(),
        reason: input.reason,
        from: { mode: task.mode, modelBinding: root.modelBinding },
        to: { mode: input.mode, modelBinding: binding },
        inputVersion: task.inputVersion,
        contractVersion: task.contractVersion + 1,
        authorizationVersion: task.authorizationVersion,
        sourceRevision: task.revision,
        committedRevision: task.revision + 1,
        ownerEpoch: task.ownerEpoch + 1,
      };
      // Freeze auditable references, never synthesize verified facts from model prose.
      // Artifacts publish before the SQLite commit; rollback may leave only an unreferenced blob.
      const refs = new Set<string>(messages.map((message) => message.artifactHash));
      for (const turn of turns) {
        refs.add(turn.contextArtifactHash);
        refs.add(turn.requestArtifactHash);
        if (turn.responseArtifactHash) refs.add(turn.responseArtifactHash);
        if (turn.capabilityManifestHash) refs.add(turn.capabilityManifestHash);
      }
      for (const tool of tools) {
        if (tool.resultArtifactHash) refs.add(tool.resultArtifactHash);
        if (tool.receiptArtifactHash) refs.add(tool.receiptArtifactHash);
      }
      if (state.candidate) refs.add(state.candidate.artifactHash);
      for (const hash of refs) this.artifacts.read(hash);
      const workspace = this.workspace(task.id);
      if (workspace) this.verifyWorkspaceArtifacts(workspace);
      const artifact = this.artifacts.put(
        canonicalJson({
          version: 1,
          kind: 'user-task-handoff',
          transition,
          assurance: 'authority-snapshot-not-verification',
          previousHandoffArtifactHash: previous?.artifactHash ?? null,
          eventCursor: this.store.lastTaskEventSequence(task.id),
          task,
          root,
          state,
          nextPricing: { priceProfile: profile, maxOutputTokens: input.maxOutputTokens },
          budget: this.view(task.id).budget,
          projectGrant: this.projectGrant(task.id),
          knowledgeGrant: this.knowledge().grant(task.id),
          workspace,
          executionGrant: this.executions().grant(task.id),
          toolBudget: this.toolBudget(task.id),
          executionBudget: this.executions().budget(task.id),
          messages,
          turns,
          tools,
          artifactReferences: [...refs],
          carriedToolRequestIds: carriedTools,
          reviews: this.store.recordsForTask<HumanReviewReceipt>('human-review', task.id),
        }),
      );
      const handoff = UserTaskHandoffSchema.parse({ ...transition, artifactHash: artifact.hash });
      if (state.runId) {
        const run = this.userRun(state.runId, task.id);
        run.state = 'STOPPED';
        run.reason = 'STRATEGY_MIGRATED';
        this.store.putRecord('user-run', run.id, run);
      }
      state.runId = null;
      state.candidate = null;
      state.recallMessageIds = [];
      delete state.recallSources;
      delete state.recallStages;
      delete state.recallToolRequestIds;
      delete state.recallKnowledge;
      delete state.history;
      state.lastProposalHash = null;
      state.repeatedProposals = 0;
      state.lastHandoffId = handoff.id;
      delete state.collaborationId;
      state.handoffToolRequestIds = carriedTools;
      task.mode = input.mode;
      task.modelBinding = binding;
      task.contractVersion = handoff.contractVersion;
      task.ownerEpoch = handoff.ownerEpoch;
      task.status = 'READY';
      task.stopReason = 'STRATEGY_MIGRATED';
      root.modelBinding = binding;
      root.priceProfile = profile;
      root.maxOutputTokens = input.maxOutputTokens;
      if (workspace) {
        workspace.review = null;
        this.store.putRecord('user-workspace', task.id, workspace);
      }
      this.store.putRecord('user-root', task.id, root);
      this.store.putRecord('user-state', task.id, state);
      this.store.putRecord('user-handoff', handoff.id, handoff);
      this.save(task, 'UserStrategyMigrated', handoff);
      return this.view(task.id);
    });
  }

  selectedTaskView(taskId: string): TaskView {
    const task = this.task(taskId);
    if (!this.store.getRecord('user-root', taskId)) return this.view(taskId);
    // Accepted reads must still verify all historical acceptance artifacts.
    if (task.status === 'ACCEPTED') {
      const view = this.view(taskId);
      const operations = recentTurnOperations(this.store, taskId);
      return {
        ...view,
        operations: view.operations.filter((operation) => operations.has(operation.id)),
      };
    }
    return {
      task,
      ...selectedTaskLedger(this.store, task),
      evidence: this.evidence(taskId),
    };
  }
  userGet(raw: unknown): UserTaskView | null {
    const input = GetUserTaskInputSchema.parse(raw);
    if (!this.store.getRecord('user-root', input.taskId)) return null;
    const view = this.selectedTaskView(input.taskId),
      root = this.userRoot(input.taskId),
      state = this.userState(input.taskId);
    const run = state.runId ? this.userRun(state.runId, input.taskId) : null;
    const attachmentAssociations = this.attachments().list(input.taskId);
    const readArtifacts = userReadArtifacts(this.artifacts);
    // Local reasoning shares sequence allocation, not the root's public page.
    // Select the tail only after filtering; sequence subtraction is not a count.
    const { page, messagePage, hasMore, totalMessages } = publicMessagePage(this.store, input);
    const messages = presentUserMessages(readArtifacts, view.task, page, attachmentAssociations, {
      turn: (id) => this.store.getRecord<UserTurnRecord>('user-turn', id),
      execution: (taskId, operationId) => this.modelGet({ taskId, operationId }),
      operation: (taskId, operationId) => this.op(taskId, operationId),
      fail: (code, message) => this.fail(code, message),
    });
    const unknown = taskHasUnresolvedOperation(this.store, input.taskId);
    const overBudget = this.costBoundViolated(input.taskId);
    const bounded =
      overBudget || view.budget.available < this.collaborationRequiredBudget(view.task);
    const { turns, total: totalTurns } = recentUserTurns(this.store, input.taskId);
    const toolRequests = this.toolRequests(input.taskId),
      scopedKnowledgePending = this.scopedKnowledgePending(input.taskId),
      grant = this.projectGrant(input.taskId),
      toolBudget = this.toolBudget(input.taskId);
    const pendingExecution = this.executions().pending(input.taskId).length > 0;
    const canMigrate =
      this.userMigrationBlocker(view.task, overBudget, {
        unresolvedOperation: taskHasUnresolvedOperation(this.store, input.taskId, true),
        unresolvedTool: toolRequests.some((tool) =>
          ['QUEUED', 'DISPATCHED', 'RECOVERY_REQUIRED'].includes(tool.state),
        ),
        pendingExecution,
      }) === null;
    const pendingTools = [...toolRequests, ...scopedKnowledgePending].some(
      (request) =>
        request.inputVersion === view.task.inputVersion &&
        request.authorizationVersion === view.task.authorizationVersion &&
        ['QUEUED', 'DISPATCHED', 'RECOVERY_REQUIRED'].includes(request.state),
    );
    const pendingReserved = run && runHasAdmittedTurn(this.store, input.taskId, run.id);
    const { reviews, total: totalReviews } = recentHumanReviews(this.store, input.taskId);
    const shownOperations = new Set(turns.slice(-20).map((t) => t.operationId));
    const lastTurn = turns.at(-1);
    const paymentRequired =
      view.task.stopReason === 'UNKNOWN_EFFECT_OR_BILL' &&
      run?.state === 'STOPPED' &&
      lastTurn?.runId === run.id &&
      lastTurn.inputVersion === view.task.inputVersion &&
      lastTurn.contractVersion === view.task.contractVersion &&
      this.op(input.taskId, lastTurn.operationId).status === 'UNKNOWN' &&
      this.store.getRecord<ModelResultFacts>('model-result', lastTurn.operationId)?.paymentRequired;
    const shownTools = presentTaskTools(readArtifacts, view.task, toolRequests);
    const instructionManifest = presentInstructionManifest(
      readArtifacts,
      input.taskId,
      turns.at(-1),
    );
    return {
      runtime: new RuntimeAuthority(this.store, this.artifacts).projection(input.taskId),
      ...(new WorkPlanAuthority(this.store, this.artifacts).enabled(input.taskId) ||
      new WorkPlanAuthority(this.store, this.artifacts).current(input.taskId)
        ? {
            coordination: new WorkPlanAuthority(this.store, this.artifacts).view(
              this.task(input.taskId),
            ),
          }
        : {}),
      candidatePortfolio: new CandidateAuthority(this.store, this.artifacts).portfolio(
        this.task(input.taskId),
      ),
      instructionManifest,
      reasoningAdvisories: this.reasonings().auto().advisories(input.taskId),
      collaboration: this.collaborationView(input.taskId),
      view: { ...view, operations: view.operations.filter((o) => shownOperations.has(o.id)) },
      handoff: this.userHandoff(input.taskId),
      ...(paymentRequired && { paymentRequired }),
      root,
      state,
      run,
      messages: withDialogueMessageSources(this.store, input.taskId, messages, {
        run,
        turn: lastTurn,
        previous: turns.at(-2),
        correction: state.dialogueAttributionCorrection,
        manifest: instructionManifest,
      }),
      messagePage,
      nextSequence: page.at(-1)?.sequence ?? messagePage.afterSequence,
      hasMore,
      turns: turns.slice(-20),
      reviews: reviews.slice(-20),
      totalMessages,
      totalTurns,
      totalReviews,
      projectGrant: grant,
      projectSnapshot: grant ? this.projectSummary(grant.snapshotId) : null,
      workspace: this.workspace(input.taskId),
      executionGrant: this.executions().grant(input.taskId),
      knowledgeGrant: this.knowledge().grant(input.taskId),
      knowledgeCollection: this.knowledge().grant(input.taskId)
        ? this.knowledge().summary(
            this.knowledge().grant(input.taskId)!.collectionId,
            this.knowledge().grant(input.taskId)!.generationHash,
          )
        : null,
      ...(attachmentAssociations.some((item) => item.target.kind === 'ROOT_GOAL')
        ? {
            rootAttachments: attachmentAssociations.filter(
              (item) => item.target.kind === 'ROOT_GOAL',
            ),
          }
        : {}),
      toolBudget,
      totalTools: toolRequests.filter(
        (request) => !['browser.control', 'agent.delegate'].includes(request.call.name),
      ).length,
      toolRequests: shownTools,
      allowedActions: userReadActions(
        {
          task: view.task,
          run,
          unknown,
          overBudget,
          bounded,
          canMigrate,
          pendingExecution,
          pendingTools,
          pendingReserved: !!pendingReserved,
          candidate: state.candidate !== null,
          projectActive: grant?.state === 'ACTIVE',
          recoveryRequired: [...toolRequests, ...scopedKnowledgePending].some((r) =>
            ['DISPATCHED', 'RECOVERY_REQUIRED'].includes(r.state),
          ),
        },
        {
          reasoningBlocked: () => this.reasonings().blocks(input.taskId),
          automaticReasoningPending: () => !!this.reasonings().auto().pending(input.taskId),
          inboxPending: () => this.inboxPending(input.taskId).length > 0,
          collaborationComplete: () => this.collaboration(input.taskId)?.state.phase === 'COMPLETE',
          collaborationAllowsReview: () => {
            const plan = this.collaboration(input.taskId);
            return !plan || plan.state.phase === 'COMPLETE';
          },
          workspaceState: () => this.workspace(input.taskId)?.state,
          knowledgeActive: () => this.knowledge().grant(input.taskId)?.state === 'ACTIVE',
        },
      ),
    };
  }

  private architectureSwitches() {
    return new RuntimeSwitchAuthority(this.store, this.artifacts, {
      ownerEpoch: this.owner.epoch,
      capabilities: (task) => [
        ...this.capabilityManifest(task, 'cluster-config').allowedTools.filter(
          (n) => !n.startsWith('research.'),
        ),
        ...(task.allowedCapabilities.includes('research.read') ? ['research.view.read'] : []),
        ...(task.allowedCapabilities.includes('research.patch') ? ['research.patch.propose'] : []),
      ],
      configureCluster: (input) => {
        this.clusters().configure(input, true);
      },
      configureReview: (input) => {
        this.userCollaborationConfigure(input, true, true);
      },
      abandonTool: (taskId, request) => {
        this.abandonToolReservation(taskId, request);
      },
    });
  }
  advanceRuntimeSwitches(): void {
    this.userWrite(() => {
      for (const taskId of pendingRuntimeSwitchTaskIds(this.store))
        this.architectureSwitches().advance(taskId);
    });
  }
  runtimeControl(raw: unknown): TaskView {
    const command = RuntimeControlCommandSchema.parse(raw),
      input = { id: command.commandId, ...command };
    return this.modelTransaction('runtime-control', input, () => {
      const task = this.task(command.runtime.taskId),
        authority = new RuntimeAuthority(this.store, this.artifacts);
      authority.assertCurrent(
        command.runtime,
        task.id,
        command.action === 'pause' || command.action === 'cancel',
      );
      if (authority.binding(task.id)!.revision !== command.expectedBindingRevision)
        this.fail(
          'RUNTIME_BINDING_CHANGED',
          'Runtime control targets an obsolete binding revision',
        );
      this.fence(task, {
        ownerEpoch: task.ownerEpoch,
        expectedRevision: command.expectedTaskRevision,
      });
      const ref = { taskId: task.id, expectedRevision: task.revision };
      switch (command.action) {
        case 'switch_architecture':
          this.architectureSwitches().request(task, command);
          return this.view(task.id);
        case 'cancel_architecture_switch':
          this.architectureSwitches().cancel(task.id);
          return this.view(task.id);
        case 'start':
          return this.userStart({ ...ref, maxSteps: command.maxSteps });
        case 'pause':
          return this.userPause(ref);
        case 'resume':
          return this.userResume({ ...ref, runId: command.runId });
        case 'cancel':
          return this.userStop({
            ...ref,
            expectedOwnerEpoch: task.ownerEpoch,
            expectedRunId: this.userState(task.id).runId,
            action: 'CANCEL',
          });
      }
    });
  }
  userStart(raw: unknown, fromInbox = false): TaskView {
    return this.runControl().start(raw, fromInbox);
  }

  private inboxAuthority(): UserInboxAuthority {
    return new UserInboxAuthority(
      this.store,
      this.artifacts,
      {
        task: (id) => this.task(id),
        root: (id) => this.userRoot(id),
        state: (id) => this.userState(id),
        run: (id, taskId) => this.userRun(id, taskId),
        turns: (id) => this.userTurns(id),
        messages: (id) => this.userMessages(id),
        operations: (id) => this.operations(id),
        operation: (taskId, id) => this.op(taskId, id),
        tools: (id) => this.toolRequests(id),
        scopedKnowledgePending: (id) => this.scopedKnowledgePending(id),
        view: (id) => this.view(id),
      },
      {
        ownerEpoch: this.owner.epoch,
        write: (action) => this.userWrite(action),
        pendingExecutions: (id) => this.executions().pending(id),
        yieldUnreleased: (task, reason) => this.clusters().yieldUnreleased(task, reason),
        save: (task, type, detail) => this.save(task, type, detail),
        attachmentCount: (id) => this.attachments().list(id).length,
        materialsHash: (id) => this.attachments().materialsHash(id),
        validateAttachments: (id, selections) => {
          this.attachments().validateSelections(id, selections);
        },
        activateAttachments: (task, selections, target) =>
          this.activateAttachments(task, selections, target),
        stopRun: (task, reason, cancelAdmitted) => this.stopUserRun(task, reason, cancelAdmitted),
        invalidateTools: (id, reason) => this.invalidateTools(id, reason),
        appendContent: (task, root, state, text) => this.appendUserContent(task, root, state, text),
        start: (input, fromInbox) => this.userStart(input, fromInbox),
      },
    );
  }
  private inboxPending(taskId: string): UserInboxRecord[] {
    return this.inboxAuthority().pending(taskId);
  }
  private inboxReject(record: UserInboxRecord, reason: string): void {
    this.inboxAuthority().reject(record, reason);
  }
  private inboxYield(task: Task): boolean {
    return this.inboxAuthority().shouldYield(task);
  }
  userInboxYield(raw: unknown): UserInboxYieldResult {
    return this.inboxAuthority().yield(raw);
  }
  userInboxGet(raw: unknown): UserInboxPage {
    return this.inboxAuthority().get(raw);
  }
  userSubmissionGet(raw: unknown): UserSubmissionResult | null {
    return this.inboxAuthority().submission(raw);
  }
  userSubmitMessage(raw: unknown): UserSubmissionResult {
    return this.inboxAuthority().submit(raw);
  }
  userInboxResume(raw: unknown): UserSubmissionResult | null {
    return this.inboxAuthority().resume(raw);
  }
  userInboxApply(raw: unknown): UserSubmissionResult | null {
    return this.inboxAuthority().apply(raw);
  }
  userStop(raw: unknown): TaskView {
    return this.runControl().stop(raw);
  }
  userAppend(raw: unknown): TaskView {
    const input = AppendUserMessageInputSchema.parse(raw);
    return this.userWrite(() => {
      const task = this.task(input.taskId),
        root = this.userRoot(task.id),
        state = this.userState(task.id);
      this.fence(task, { ownerEpoch: task.ownerEpoch, expectedRevision: input.expectedRevision });
      this.appendUserContent(task, root, state, input.message);
      return this.view(task.id);
    });
  }

  private appendUserContent(
    task: Task,
    root: UserTaskRoot,
    state: UserTaskState,
    text: string,
    internal = false,
  ): void {
    if (task.status === 'CANCELLED')
      this.fail('TASK_STOPPED', 'Cancelled tasks cannot accept new input');
    if (
      state.nextMessageSequence > USER_TASK_LIMITS.messages ||
      Buffer.byteLength(text) > USER_TASK_LIMITS.messageBytes
    )
      this.fail('TASK_LIMIT', 'Message hard limit reached');
    const artifact = this.artifacts.put(text);
    const checkpoint = internal ? undefined : checkpointWorkspace(this.store, task);
    const reportId = internal ? undefined : this.reasonings().continuationReportId(task);
    const message: UserMessageRecord = {
      id: randomUUID(),
      taskId: task.id,
      sequence: state.nextMessageSequence,
      role: 'user',
      inputVersion: task.inputVersion + 1,
      contractVersion: task.contractVersion,
      artifactHash: artifact.hash,
      operationId: null,
      turnId: null,
      kind: 'supplement',
      ...(internal ? { internal: true } : {}),
      ...(checkpoint ? { workspaceCheckpoint: checkpoint } : {}),
    };
    const history = [...this.userMessages(task.id), message].map((m) => ({
      id: m.id,
      sequence: m.sequence,
      role: m.role,
      text: this.artifacts.read(m.artifactHash).toString('utf8'),
      artifactHash: m.artifactHash,
      inputVersion: m.inputVersion,
      contractVersion: m.contractVersion,
    }));
    buildUserContext({
      taskId: task.id,
      turnId: 'preflight',
      turnOrdinal: state.nextTurnOrdinal,
      mode: task.mode,
      inputVersion: task.inputVersion + 1,
      contractVersion: task.contractVersion,
      root: {
        goal: root.goal,
        hardConstraints: root.hardConstraints,
        acceptanceCriteria: root.acceptanceCriteria,
      },
      messages: history,
    });
    this.stopUserRun(task, 'INPUT_SUPERSEDED', true);
    this.invalidateTools(task.id, 'INPUT_SUPERSEDED');
    const workspace = this.workspace(task.id);
    if (workspace) {
      workspace.review = null;
      this.store.putRecord('user-workspace', task.id, workspace);
    }
    task.inputVersion++;
    task.ownerEpoch++;
    task.status = 'READY';
    task.stopReason = null;
    state.nextMessageSequence++;
    if (reportId) state.continuedDialogueReportId = reportId;
    else delete state.continuedDialogueReportId;
    state.candidate = null;
    state.frontier = null;
    state.frontierSourceMessageId = null;
    state.recallMessageIds = [];
    delete state.recallSources;
    delete state.recallStages;
    delete state.recallToolRequestIds;
    delete state.recallKnowledge;
    delete state.history;
    state.lastProposalHash = null;
    state.repeatedProposals = 0;
    this.store.putRecord('user-message', message.id, message);
    this.store.putRecord('user-state', task.id, state);
    this.save(task, 'UserMessageAppended', { messageId: message.id, source: 'desktop-user' });
  }

  userPause(raw: unknown): TaskView {
    return this.runControl().pause(raw);
  }

  userResume(raw: unknown): TaskView {
    return this.runControl().resume(raw);
  }

  private nextScopedReasoning(
    task: Task,
    run: UserRunRecord,
    state: UserTaskState,
    parallel: boolean,
  ): UserNextTurnResult | null {
    return this.scopedReasoningTurns().next(task, run, state, parallel);
  }
  userNextTurn(raw: unknown): UserNextTurnResult {
    const input = UserNextTurnInputSchema.parse(raw);
    return this.modelTransaction('user-next-turn', input, () =>
      this.userTurnsAuthority().next(input),
    );
  }

  private applyUserResult(taskId: string, operationId: string, facts: ModelResultFacts): void {
    new UserResultSettlement(this.store, this.artifacts, {
      clusters: (...args) => this.clusters(...args),
      task: (...args) => this.task(...args),
      userState: (...args) => this.userState(...args),
      userTurns: (...args) => this.userTurns(...args),
      fail: (...args) => this.fail(...args),
      userRun: (...args) => this.userRun(...args),
      op: (...args) => this.op(...args),
      reasonings: (...args) => this.reasonings(...args),
      save: (...args) => this.save(...args),
      toolProposals: (...args) => this.toolProposals(...args),
      sourceRecallPages: (...args) => this.sourceRecallPages(...args),
      validateKnowledgeRecall: (...args) => this.validateKnowledgeRecall(...args),
      toolResultDisclosable: (...args) => this.toolResultDisclosable(...args),
      costBoundViolated: (...args) => this.costBoundViolated(...args),
      workspace: (...args) => this.workspace(...args),
      collaborationProposal: (...args) => this.collaborationProposal(...args),
      reasoningConsumer: (...args) => this.reasoningConsumer(...args),
    }).apply(taskId, operationId, facts);
  }

  private learningDomain() {
    return new UserLearningAuthority(this.store, this.artifacts, {
      task: (...args) => this.task(...args),
      operations: (...args) => this.operations(...args),
      fail: (...args) => this.fail(...args),
      userWrite: (...args) => this.userWrite(...args),
      save: (...args) => this.save(...args),
      fence: (...args) => this.fence(...args),
      active: (...args) => this.active(...args),
    });
  }
  userRuntimeLearning(raw: unknown): RuntimeLearningView {
    return this.learningDomain().userRuntimeLearning(raw);
  }
  userMemoryControl(raw: unknown): RuntimeLearningView {
    return this.learningDomain().userMemoryControl(raw);
  }
  userExperience(raw: unknown): RuntimeLearningView {
    return this.learningDomain().userExperience(raw);
  }
  userPublishPolicy(raw: unknown) {
    return this.learningDomain().userPublishPolicy(raw);
  }
  userSelectPolicy(raw: unknown): RuntimeLearningView {
    return this.learningDomain().userSelectPolicy(raw);
  }

  userSelectCandidate(raw: unknown): TaskView {
    const input = SelectCandidateSchema.parse(raw);
    return this.userWrite(() => {
      const task = this.task(input.taskId),
        state = this.userState(task.id);
      this.fence(task, { ownerEpoch: task.ownerEpoch, expectedRevision: input.expectedRevision });
      this.active(task);
      if (this.inboxPending(task.id).length || this.reasonings().blocks(task.id))
        this.fail(
          'CANDIDATE_SELECTION_BUSY',
          'Resolve queued input and reasoning work before selecting a retained candidate',
        );
      if (
        this.operations(task.id).some((o) =>
          ['ADMITTED', 'DISPATCHED', 'UNKNOWN'].includes(o.status),
        ) ||
        this.executions().pending(task.id).length ||
        this.userToolPending({ taskId: task.id }).length ||
        this.clusters().unresolved(task.id).length
      )
        this.fail(
          'CANDIDATE_SELECTION_BUSY',
          'Settle pending work before selecting a retained candidate',
        );
      const authority = new CandidateAuthority(this.store, this.artifacts),
        candidate = authority.selectable(task, input.candidateId, input.artifactHash);
      const workspace = this.workspace(task.id);
      if (candidate.workspaceRevisionHash && workspace) {
        const revision = this.workspaceRevision(candidate.workspaceRevisionHash);
        if (revision.workspaceId !== workspace.id)
          this.fail('CANDIDATE_WORKSPACE_MISMATCH', 'Candidate belongs to another workspace');
        workspace.revisionHash = candidate.workspaceRevisionHash;
        workspace.sequence = revision.sequence;
        if (workspace.review?.revisionHash !== workspace.revisionHash) workspace.review = null;
        this.store.putRecord('user-workspace', task.id, workspace);
      }
      state.candidate = {
        turnId: candidate.turnId,
        artifactHash: candidate.artifactHash,
        inputVersion: candidate.inputVersion,
        contractVersion: candidate.contractVersion,
      };
      if (state.runId) {
        const run = this.userRun(state.runId, task.id);
        run.state = 'STOPPED';
        run.reason = 'HUMAN_REVIEW_REQUIRED';
        this.store.putRecord('user-run', run.id, run);
      }
      this.store.putRecord('user-state', task.id, state);
      const receipt = {
        id: randomUUID(),
        taskId: task.id,
        candidateId: candidate.id,
        artifactHash: candidate.artifactHash,
        reason: input.reason,
        previousRevision: task.revision,
      };
      this.store.putRecord('candidate-selection', receipt.id, receipt);
      task.status = 'VERIFYING';
      task.stopReason = 'HUMAN_REVIEW_REQUIRED';
      this.save(task, 'CandidateSelected', receipt);
      return this.view(task.id);
    });
  }
  userReview(raw: unknown): TaskView {
    const input = ReviewUserTaskInputSchema.parse(raw);
    return this.userWrite(() => {
      const task = this.task(input.taskId),
        state = this.userState(task.id);
      this.fence(task, { ownerEpoch: task.ownerEpoch, expectedRevision: input.expectedRevision });
      this.active(task);
      if (this.reasonings().blocks(task.id))
        this.fail(
          'REASONING_DISPOSITION_REQUIRED',
          'Dispose or cancel the linked reasoning result before final acceptance',
        );
      if (this.inboxPending(task.id).length)
        this.fail(
          'SUBMISSION_PENDING',
          'Apply or resolve queued input before reviewing a candidate',
        );
      if (
        this.collaboration(task.id, false) &&
        this.collaboration(task.id, false)!.state.phase !== 'COMPLETE'
      )
        this.fail('COLLABORATION_INCOMPLETE', 'Only the final revised candidate can be accepted');
      if (this.executions().pending(task.id).length)
        this.fail(
          'UNRESOLVED_EXECUTION',
          'All execution containers and cleanup must settle before acceptance',
        );
      const candidate = state.candidate;
      if (
        !candidate ||
        candidate.turnId !== input.turnId ||
        candidate.artifactHash !== input.artifactHash ||
        candidate.inputVersion !== task.inputVersion ||
        candidate.contractVersion !== task.contractVersion
      )
        this.fail('STALE_INPUT', 'Review does not target the current candidate');
      if (
        this.operations(task.id).some((o) =>
          ['ADMITTED', 'DISPATCHED', 'UNKNOWN'].includes(o.status),
        )
      )
        this.fail('UNRESOLVED_OPERATION', 'All effects and costs must be resolved before review');
      if (this.costBoundViolated(task.id) || task.spent > task.budgetLimit)
        this.fail('BUDGET_EXCEEDED', 'Cannot approve a task with a cost-bound violation');
      if (this.userToolPending({ taskId: task.id }).length)
        this.fail('UNRESOLVED_TOOL', 'Tool work must settle before acceptance');
      if (input.decision === 'APPROVE') {
        const gaps = new WorkPlanAuthority(this.store, this.artifacts).deliveryGaps(task, false);
        if (gaps.length)
          this.fail(
            'ROOT_OBLIGATION_UNCLOSED',
            'Resolve the remaining obligations: ' + gaps.join(', '),
          );
        const version = new CandidateAuthority(this.store, this.artifacts)
          .versions(task.id)
          .find((c) => c.turnId === candidate.turnId && c.artifactHash === candidate.artifactHash);
        if (
          new CoordinationValidationAuthority(this.store, this.artifacts).checks(task, version)
            .missing.length
        )
          this.fail(
            'COMPOSITION_VALIDATION_REQUIRED',
            'Validate the exact candidate combination before acceptance',
          );
      }
      const workspace = this.workspace(task.id);
      if (
        input.decision === 'APPROVE' &&
        new IntegrationAuthority(this.store, this.artifacts).required(
          task,
          workspace?.revisionHash ?? null,
        )
      )
        this.fail(
          'INTEGRATION_VALIDATION_REQUIRED',
          'Run combined checks against the current assembled workspace before final acceptance',
        );
      if (input.decision === 'APPROVE' && workspace) this.verifyWorkspaceArtifacts(workspace);
      if (input.decision === 'APPROVE' && requiresWorkspaceReview(task, workspace))
        this.fail(
          'WORKSPACE_REVIEW_REQUIRED',
          'The current working copy changes require separate human review',
        );
      this.artifacts.read(candidate.artifactHash);
      if (input.decision === 'APPROVE') this.verifyCollaborationArtifacts(task);
      if (input.decision === 'APPROVE') this.clusters().verify(task);
      if (input.decision === 'APPROVE') this.reasonings().verify(task);
      const researchDelivery =
        input.decision === 'APPROVE'
          ? this.research().verifyDelivery(task, candidate, input.researchAcknowledgment)
          : null;
      const receipt: HumanReviewReceipt = {
        ...(researchDelivery ? { researchDelivery } : {}),
        unverifiedReasoningReportHashes: this.reasonings().auto().reportHashes(task.id),
        id: randomUUID(),
        taskId: task.id,
        decision: input.decision,
        turnId: input.turnId,
        artifactHash: input.artifactHash,
        inputVersion: task.inputVersion,
        contractVersion: task.contractVersion,
        source: 'desktop-user',
        assurance: 'human-review-not-automated-proof',
        createdAt: new Date().toISOString(),
      };
      this.store.putRecord('human-review', receipt.id, receipt);
      new CandidateAuthority(this.store, this.artifacts).refresh(task);
      if (input.decision === 'REJECT') {
        this.appendUserContent(
          task,
          this.userRoot(task.id),
          state,
          `The user explicitly rejected candidate artifact ${candidate.artifactHash} from turn ${candidate.turnId}. Continue improving the work against the unchanged root goal, constraints, and acceptance criteria; this candidate was not accepted.`,
          true,
        );
      }
      task.status = input.decision === 'APPROVE' ? 'ACCEPTED' : 'READY';
      task.stopReason = input.decision === 'APPROVE' ? null : 'HUMAN_REJECTED';
      this.save(task, 'HumanReviewRecorded', {
        receiptId: receipt.id,
        decision: receipt.decision,
        adjudicator: 'human-review-v1',
        assurance: receipt.assurance,
        ...(researchDelivery
          ? {
              researchVerificationUsage: researchDelivery.verificationUsage,
              researchCheckId: researchDelivery.checkId,
              researchDossier: researchDelivery.dossier,
            }
          : {}),
      });
      return this.view(task.id);
    });
  }

  recoverUserRuns(): void {
    // Host commands first, and outside `userWrite`: a record still ADMITTED or
    // RUNNING belongs to a process this instance cannot identify, so it becomes
    // an explicit UNKNOWN instead of a permanent spinner. Left unreconciled, the
    // panel polls it every 800ms for the lifetime of the install.
    const recoveredAt = new Date().toISOString();
    for (const record of this.hostExec().pending())
      this.hostExec().markUnknown(record.id, recoveredAt, 'PROCESS_RESTART');
    this.userWrite(() => {
      /*
       * Release tasks the old review gate left in VERIFYING. There is no reviewer
       * to answer them any more, so leaving them parked would strand the chat.
       * Tasks with unresolved effects keep their current state: releasing those
       * would claim a result nobody has accounted for.
       */
      for (const legacy of tasksWithLegacyReviewGate(this.store)) {
        if (taskHasUnresolvedOperation(this.store, legacy.id, true)) continue;
        if (this.userToolPending({ taskId: legacy.id }).length) continue;
        const legacyState = this.store.getRecord<UserTaskState>('user-state', legacy.id);
        if (legacyState?.candidate) {
          legacyState.candidate = null;
          this.store.putRecord('user-state', legacy.id, legacyState);
        }
        legacy.status = 'READY';
        legacy.stopReason = null;
        this.store.putRecord('task', legacy.id, legacy);
        this.store.appendEvent({ taskId: legacy.id, type: 'ReviewGateRemoved', payload: {} });
      }
      this.subagents().recover();
      this.attachmentIntakes().recover();
      this.pdfImports().recover();
      this.clusters().recover();
      for (const run of unfinishedUserRuns(this.store)) {
        const task = this.task(run.taskId);
        run.state = 'PAUSED';
        run.reason = 'PROCESS_RESTART';
        this.architectureSwitches().pause(task.id);
        this.store.putRecord('user-run', run.id, run);
        for (const turn of this.userTurns(task.id).filter((t) => t.runId === run.id)) {
          const op = this.op(task.id, turn.operationId);
          if (op.status === 'DISPATCHED') {
            op.status = 'UNKNOWN';
            op.effectOutcome = 'UNKNOWN';
            this.store.putRecord('operation', op.id, op);
          }
        }
        if (!['CANCELLED', 'ACCEPTED'].includes(task.status)) {
          const unknown = this.operations(task.id).some((op) => op.status === 'UNKNOWN');
          task.status = unknown ? 'BLOCKED' : 'READY';
          task.stopReason = unknown ? 'UNKNOWN_EFFECT_OR_BILL' : 'PROCESS_RESTART';
          this.save(task, 'UserRunRecoveryPaused', { runId: run.id });
        }
      }
      this.toolAdmission().recover();
    });
  }

  private task(id: string): Task {
    return this.store.getRecord<Task>('task', id) ?? this.fail('NOT_FOUND', `Task ${id} not found`);
  }

  private operations(taskId: string): Operation[] {
    return this.store.recordsForTask<Operation>('operation', taskId);
  }

  private evidence(taskId: string): EvidenceReceipt[] {
    return orderedTaskEvidence(this.store, taskId);
  }

  view(taskId: string): TaskView {
    const task = this.task(taskId);
    if (task.status === 'ACCEPTED') {
      this.clusters().verify(task);
      const user = this.store.getRecord<UserTaskState>('user-state', taskId);
      if (user) {
        this.verifyCollaborationArtifacts(task);
        const reviews = this.store
          .recordsForTask<HumanReviewReceipt>('human-review', taskId)
          .filter(
            (r) =>
              r.taskId === taskId &&
              r.decision === 'APPROVE' &&
              r.inputVersion === task.inputVersion &&
              r.contractVersion === task.contractVersion,
          );
        if (!reviews.length)
          this.fail('EVIDENCE_REQUIRED', 'Accepted user task has no current human review');
        for (const review of reviews) this.artifacts.read(review.artifactHash);
      }
      // Acceptance is historical; a fresh read must not present missing evidence as usable delivery.
      for (const receipt of this.evidence(taskId)) {
        if (
          receipt.status === 'PASS' &&
          receipt.contractVersion === task.contractVersion &&
          receipt.inputVersion === task.inputVersion
        )
          this.artifacts.read(receipt.artifactHash);
      }
    }
    const operations = this.operations(taskId);
    let reserved = 0;
    let unknown = 0;
    for (const op of operations) {
      if (op.actualCost !== null) continue;
      if (op.status === 'UNKNOWN') unknown += op.reserve;
      else reserved += op.reserve;
    }
    return {
      task,
      operations,
      evidence: this.evidence(taskId),
      budget: {
        limit: task.budgetLimit,
        spent: task.spent,
        reserved,
        unknown,
        available: task.budgetLimit - task.spent - reserved - unknown,
      },
    };
  }

  list(): TaskView[] {
    return this.store.listRecords<Task>('task').map((task) => this.view(task.id));
  }

  runtimeError(
    taskId: string,
    expected: { expectedInputVersion?: number; expectedContractVersion?: number } = {},
  ): TaskView {
    return this.store.transaction(() => {
      this.store.assertOwner(this.owner.id, this.owner.epoch, Date.now());
      const task = this.task(taskId);
      if (
        (expected.expectedInputVersion !== undefined &&
          task.inputVersion !== expected.expectedInputVersion) ||
        (expected.expectedContractVersion !== undefined &&
          task.contractVersion !== expected.expectedContractVersion)
      )
        return this.view(taskId);
      if (task.status !== 'CANCELLED' && task.status !== 'ACCEPTED') {
        const user = this.store.getRecord<UserTaskState>('user-state', taskId);
        if (user?.runId) {
          const run = this.userRun(user.runId, taskId);
          if (run.state === 'ACTIVE' || run.state === 'PAUSING') {
            run.state = 'PAUSED';
            run.reason = 'EXECUTOR_ERROR';
            this.store.putRecord('user-run', run.id, run);
          }
        }
        task.status = 'BLOCKED';
        task.stopReason = 'EXECUTOR_ERROR';
        this.save(task, 'ExecutorError', {
          source: 'trusted-runtime',
          recovery: 'Inspect preserved operations and evidence before retrying',
        });
      }
      return this.view(taskId);
    });
  }

  /** Admission, effects accounting, event and command receipt commit together. */
  command(raw: unknown, useBoundLocalConnection = false): TaskView {
    this.publications.recover();
    // Validate identity before schema transforms; undefined/coercive objects cannot alias retries.
    canonicalJson(raw);
    const parsed = (
      useBoundLocalConnection ? BoundTaskCreateCommandSchema : CommandSchema
    ).safeParse(raw);
    if (!parsed.success) this.fail('INVALID_COMMAND', parsed.error.message);
    const command = parsed.data;
    const hash = createHash('sha256').update(canonicalJson(command)).digest('hex');
    return this.store.transaction(() => {
      this.store.assertOwner(this.owner.id, this.owner.epoch, Date.now());
      const previous = this.store.getReceipt(command.id);
      if (previous) {
        if (previous.hash !== hash)
          this.fail('ID_CONFLICT', 'Command ID already has another payload');
        return previous.result as TaskView;
      }
      this.apply(command);
      const result = this.view(command.payload.taskId);
      this.store.putReceipt(command.id, hash, result);
      return result;
    });
  }

  private save(task: Task, type: string, payload: unknown): void {
    commitTask(
      this.store,
      {
        subagents: (current) => this.subagents().sync(current),
        context: (current) =>
          new ContextManagementAuthority(this.store, this.artifacts).sync(current),
        authorizationChanged: (current, event) =>
          this.clusters().authorizationChanged(current, event),
        cluster: (current) => this.clusters().sync(current),
        reasoning: (current) => {
          if (this.store.getRecord('user-root', current.id)) this.reasonings().sync(current);
        },
        cancelledInbox: (current) => {
          for (const record of this.inboxPending(current.id))
            this.inboxReject(record, 'TASK_STOPPED');
        },
        collaboration: (current) => this.resetCollaboration(current),
        runtime: (current, sequence) =>
          new RuntimeAuthority(this.store, this.artifacts).observe(current, sequence),
        evaluation: (taskId) =>
          new EvaluationTrialAuthority(this.store, this.artifacts).observeTerminal(taskId),
      },
      task,
      type,
      payload,
    );
  }

  private fence(task: Task, payload: { ownerEpoch: number; expectedRevision?: number }): void {
    if (task.ownerEpoch !== payload.ownerEpoch) this.fail('STALE_OWNER', 'Owner epoch is stale');
    if (payload.expectedRevision !== undefined && task.revision !== payload.expectedRevision) {
      this.fail('VERSION_CONFLICT', 'Task changed; read current state before proposing again');
    }
  }

  private active(task: Task): void {
    if (task.status === 'CANCELLED' || task.status === 'ACCEPTED') {
      this.fail('TASK_STOPPED', `Task is ${task.status}`);
    }
  }

  private costBoundViolated(taskId: string): boolean {
    return taskCostBoundViolated(this.store, taskId);
  }

  private op(taskId: string, operationId: string): Operation {
    const op = this.store.getRecord<Operation>('operation', operationId);
    if (!op || op.taskId !== taskId) this.fail('NOT_FOUND', 'Operation not found in task');
    return op;
  }

  private modelTransaction<T>(
    kind: string,
    raw: { id: string },
    action: () => T,
    replay?: (value: T) => T,
  ): T {
    this.publications.recover();
    const logicalHash = createHash('sha256')
      .update(canonicalJson({ kind, input: raw }))
      .digest('hex');
    return this.store.transaction(() => {
      this.store.assertOwner(this.owner.id, this.owner.epoch, Date.now());
      const id = `model:${raw.id}`;
      const receipt = this.store.getReceipt(id);
      if (receipt) {
        if (receipt.hash !== logicalHash)
          this.fail('ID_CONFLICT', 'Model RPC identity has another payload');
        return replay ? replay(receipt.result as T) : (receipt.result as T);
      }
      const value = action();
      this.store.putReceipt(id, logicalHash, value);
      return value;
    });
  }

  modelGet(raw: unknown): ModelExecutionRecord | null {
    const input = ModelGetSchema.parse(raw);
    const execution = this.store.getRecord<ModelExecutionRecord>(
      'model-execution',
      input.operationId,
    );
    if (execution && execution.taskId !== input.taskId)
      this.fail('NOT_FOUND', 'Operation not in task');
    return execution ?? null;
  }

  private modelConnection(
    binding: ReturnType<typeof RealModelBindingSchema.parse>,
  ): ConnectionRecord {
    return readBoundModelConnection(
      new ModelResourceAuthority(this.store, this.artifacts),
      binding,
    );
  }

  modelPrepare(raw: unknown): ModelPrepared {
    return new ModelPreparation(this.store, this.artifacts, {
      ownerEpoch: this.owner.epoch,
      modelTransaction: (...args) => this.modelTransaction(...args),
      task: (...args) => this.task(...args),
      fence: (...args) => this.fence(...args),
      active: (...args) => this.active(...args),
      userTurns: (...args) => this.userTurns(...args),
      collaborationSlot: (...args) => this.collaborationSlot(...args),
      userRoot: (...args) => this.userRoot(...args),
      userRun: (...args) => this.userRun(...args),
      userState: (...args) => this.userState(...args),
      fail: (...args) => this.fail(...args),
      modelGet: (...args) => this.modelGet(...args),
      view: (...args) => this.view(...args),
      modelConnection: (...args) => this.modelConnection(...args),
      apply: (...args) => this.apply(...args),
    }).modelPrepare(raw);
  }

  modelRelease(raw: unknown): ModelReleased {
    canonicalJson(raw);
    const input = ModelReleaseSchema.parse(raw);
    return this.modelTransaction(
      'release',
      input,
      () => {
        const task = this.task(input.taskId);
        this.fence(task, input);
        const execution = this.modelGet({ taskId: input.taskId, operationId: input.operationId });
        if (!execution) this.fail('NOT_FOUND', 'Prepared model operation not found');
        if (!subagentCurrent(this.store, task.id))
          return { released: false, view: this.view(task.id), execution };
        if (!this.memoryMaintenanceCurrent(task, execution.contextJobId)) this.active(task);
        new RuntimeAuthority(this.store, this.artifacts).assertCurrent(
          execution.originRuntime,
          task.id,
        );
        assertRuntimeAdmission(this.store, task.id);
        if (this.taskDeadlineExpired(task)) {
          this.expireDeadline(task);
          return { released: false, view: this.view(task.id), execution };
        }
        const op = this.op(task.id, input.operationId);
        if (op.status !== 'ADMITTED')
          return { released: false, view: this.view(task.id), execution };
        const clusterTurn = this.clusters().turn(execution.operationId);
        const userTurn =
          !clusterTurn && !execution.contextJobId && execution.turnId
            ? this.store.getRecord<UserTurnRecord>('user-turn', execution.turnId)
            : undefined;
        const issuedTurn = clusterTurn ?? userTurn;
        if (
          issuedTurn &&
          (issuedTurn.dialogueReportWorkUnitId ||
            issuedTurn.legacyDialogueReportWorkUnitId ||
            ('reasoning' in issuedTurn && issuedTurn.reasoning?.dialogue)) &&
          !this.reasonings().dialogueTurnCurrent(task, issuedTurn)
        ) {
          if (clusterTurn)
            this.clusters().yieldUnreleased(task, 'REASONING_SOURCE_CHANGED', clusterTurn);
          else if (userTurn) yieldUnreleasedUserTurn(this.store, userTurn);
          return { released: false, view: this.view(task.id), execution };
        }
        if (!reserveGoalTokens(this.store, execution)) {
          this.clusters().yieldUnreleased(task, 'GOAL_BUDGET_EXHAUSTED');
          this.runControl().stopRun(task, 'GOAL_BUDGET_EXHAUSTED', true);
          task.status = 'READY';
          task.stopReason = 'GOAL_BUDGET_EXHAUSTED';
          this.save(task, 'UserRunStopped', {
            runId: this.userState(task.id).runId,
            reason: task.stopReason,
          });
          return { released: false, view: this.view(task.id), execution };
        }
        if (execution.contextJobId)
          new ContextManagementAuthority(this.store, this.artifacts).assertRelease(task, execution);
        if (clusterTurn) this.clusters().release(execution);
        if (this.store.getRecord('user-root', task.id) && !clusterTurn && !execution.contextJobId) {
          if (!userTurn) this.fail('TRUSTED_USER_TURN_REQUIRED', 'No issued user turn');
          if (userTurn.capabilityManifestHash) {
            const capabilities = ToolCapabilityManifestSchema.parse(
              JSON.parse(this.artifacts.read(userTurn.capabilityManifestHash).toString('utf8')),
            );
            if (capabilities.authorizationVersion !== task.authorizationVersion)
              this.fail('AUTHORIZATION_CHANGED', 'Turn capabilities changed before model release');
          }
          const run = this.userRun(userTurn.runId, task.id);
          if (
            run.state !== 'ACTIVE' ||
            run.runtimeOwnerEpoch !== this.owner.epoch ||
            this.userState(task.id).runId !== run.id ||
            run.inputVersion !== task.inputVersion ||
            run.contractVersion !== task.contractVersion
          )
            this.fail('RUN_PAUSED', 'User run is no longer authorized to release work');
        }
        this.modelConnection(execution.binding);
        this.artifacts.read(execution.requestArtifactHash);
        const expectedBinding =
          clusterTurn || execution.contextJobId
            ? execution.binding
            : userTurn
              ? this.collaborationSlot(task, userTurn).modelBinding
              : task.modelBinding;
        if (canonicalJson(expectedBinding) !== canonicalJson(execution.binding))
          this.fail('CONFIG_CHANGED', 'Task model binding changed before release');
        new ResourceQuotaAuthority(
          this.store,
          new ModelResourceAuthority(this.store, this.artifacts),
        ).acquire(execution, input.credentialLease);
        this.apply(
          CommandSchema.parse({
            id: input.id,
            protocolVersion: 1,
            type: 'operation.dispatch',
            payload: {
              taskId: task.id,
              ownerEpoch: input.ownerEpoch,
              operationId: input.operationId,
            },
          }),
          true,
        );
        if (userTurn) {
          userTurn.status = 'DISPATCHED';
          this.store.putRecord('user-turn', userTurn.id, userTurn);
        }
        return { released: true, view: this.view(task.id), execution };
      },
      (value) => ({ ...value, released: false }),
    );
  }

  modelResult(raw: unknown, facts: ModelResultFacts): TaskView {
    return new ModelResultSettlement(this.store, this.artifacts, {
      modelTransaction: (...args) => this.modelTransaction(...args),
      task: (...args) => this.task(...args),
      fence: (...args) => this.fence(...args),
      modelGet: (...args) => this.modelGet(...args),
      fail: (...args) => this.fail(...args),
      view: (...args) => this.view(...args),
      apply: (...args) => this.apply(...args),
      expireScheduled: (taskId) => {
        const run = expiredScheduledRun(this.store, taskId);
        return !!run && this.runControl().expireScheduled(this.task(taskId), run);
      },
      applyUserResult: (...args) => this.applyUserResult(...args),
      clusters: (...args) => this.clusters(...args),
      userState: (...args) => this.userState(...args),
      userRun: (...args) => this.userRun(...args),
      operations: (...args) => this.operations(...args),
      costBoundViolated: (...args) => this.costBoundViolated(...args),
      save: (...args) => this.save(...args),
      toolRequests: (...args) => this.toolRequests(...args),
    }).modelResult(raw, facts);
  }

  modelUnknown(raw: unknown): TaskView {
    canonicalJson(raw);
    const input = ModelUnknownSchema.parse(raw);
    return this.modelTransaction('unknown', input, () => {
      const task = this.task(input.taskId);
      this.fence(task, input);
      if (!this.modelGet({ taskId: task.id, operationId: input.operationId }))
        this.fail('NOT_FOUND', 'Prepared model operation not found');
      const op = this.op(task.id, input.operationId);
      if (['SUCCEEDED', 'FAILED', 'CANCELLED'].includes(op.status)) return this.view(task.id);
      this.apply(
        CommandSchema.parse({
          id: input.id,
          protocolVersion: 1,
          type: 'operation.settle',
          payload: {
            taskId: task.id,
            ownerEpoch: input.ownerEpoch,
            operationId: input.operationId,
            outcome: op.effectOutcome ?? 'UNKNOWN',
            actualCost: op.actualCost,
          },
        }),
        true,
      );
      this.store.appendEvent({
        taskId: task.id,
        type: 'ModelResultUnconfirmed',
        payload: { operationId: op.id, reasonCode: input.reasonCode },
      });
      if (this.store.getRecord('user-root', task.id)) {
        const state = this.userState(task.id);
        const turn = this.userTurns(task.id).find((t) => t.operationId === op.id);
        if (turn && state.runId === turn.runId) {
          const run = this.userRun(turn.runId, task.id);
          run.state = 'STOPPED';
          run.reason = input.reasonCode;
          this.store.putRecord('user-run', run.id, run);
        }
      }
      return this.view(task.id);
    });
  }

  private apply(command: Command, modelAuthority = false): void {
    return new TaskCommandTransitions(this.store, this.artifacts, {
      fail: (...args) => this.fail(...args),
      save: (...args) => this.save(...args),
      task: (...args) => this.task(...args),
      executions: (...args) => this.executions(...args),
      stopUserRun: (...args) => this.stopUserRun(...args),
      operations: (...args) => this.operations(...args),
      fence: (...args) => this.fence(...args),
      active: (...args) => this.active(...args),
      invalidateTools: (...args) => this.invalidateTools(...args),
      syncKnowledgeAuthorization: (...args) => this.syncKnowledgeAuthorization(...args),
      projectGrant: (...args) => this.projectGrant(...args),
      workspace: (...args) => this.workspace(...args),
      clusters: (...args) => this.clusters(...args),
      memoryMaintenanceCurrent: (...args) => this.memoryMaintenanceCurrent(...args),
      costBoundViolated: (...args) => this.costBoundViolated(...args),
      view: (...args) => this.view(...args),
      op: (...args) => this.op(...args),
      evidence: (...args) => this.evidence(...args),
    }).apply(command, modelAuthority);
  }
}
