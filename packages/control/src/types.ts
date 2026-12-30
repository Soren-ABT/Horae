import type {
  GetUserReasoningChangesInputSchema,
  UserReasoningChanges,
} from '../../contracts/src/reasoning-view-read.js';
import { RuntimeArchitectureControlSchema } from '../../contracts/src/runtime.js';
import type {
  GetUserReasoningHistoryInputSchema,
  UserReasoningHistory,
} from '../../contracts/src/reasoning-history-index.js';
import type { DesktopReadApi } from '../../contracts/src/desktop-read.js';
import {
  ExperienceControlSchema,
  PublishHarnessPolicySchema,
  SelectHarnessPolicySchema,
  type RuntimeLearningView,
  type HarnessPolicyVersion,
} from '../../contracts/src/runtime-learning.js';
import { MemoryControlSchema } from '../../contracts/src/memory-control.js';
import { SelectCandidateSchema } from '../../contracts/src/candidates.js';
import type {
  GetTaskModelResourcesInputSchema,
  RefreshTaskModelResourcesInputSchema,
  TaskResourceSnapshot,
  SaveApiConnectionInputSchema,
  SaveModelEntryInputSchema,
  SaveRolePoolInputSchema,
  SaveResourcePreferencesInputSchema,
  ResourceDeleteInputSchema,
  ImportModelEntriesInputSchema,
  FetchModelCatalogInputSchema,
  TestModelEntryInputSchema,
  ModelResourceCatalog,
  ModelCatalogResult,
  ModelEntryProbeResult,
} from '../../contracts/src/model-resources.js';
import type {
  CreateAndStartResourceTaskInputSchema,
  TaskResourceHandoffInputSchema,
} from '../../contracts/src/user-open.js';
import type { TaskView } from '../../kernel/src/index.js';
import type {
  GetKnowledgePdfImportInputSchema,
  ListKnowledgePdfImportsInputSchema,
  ControlKnowledgePdfImportInputSchema,
  GetKnowledgeDocumentTextPageInputSchema,
  GetKnowledgeDocumentInputSchema,
  GetKnowledgePdfPageInputSchema,
  KnowledgePdfImport,
  KnowledgePdfImportsPage,
  KnowledgeDocumentTextPage,
  KnowledgePdfPage,
} from '../../contracts/src/pdf-api.js';
import type { KnowledgeDocument } from '../../contracts/src/knowledge.js';
import type { Mode } from '../../contracts/src/index.js';
import type { StoredEvent } from '../../storage/src/index.js';
import type {
  ConnectionInput,
  ConnectionSummary,
  TestConnectionInput,
  ConnectionProbeResult,
} from '../../contracts/src/connections.js';
import type { CreateModelTaskInput, ModelTaskPlan } from '../../contracts/src/model-task-plan.js';
import type { z } from 'zod';
import type { DesktopGoalCommand, SessionGoal } from '../../contracts/src/session-goal.js';
import {
  BrowserClaimInputSchema,
  BrowserSettleInputSchema,
  type BrowserCommandEnvelope,
} from '../../contracts/src/browser.js';
import type {
  EnableUserResearchInputSchema,
  GetUserResearchInputSchema,
  ProposeUserResearchInputSchema,
  PatchUserResearchInputSchema,
  CheckUserResearchInputSchema,
  ReadUserResearchInputSchema,
  UserResearchView,
  UserResearchReadPage,
} from '../../contracts/src/research.js';
import type {
  GetUserResearchSourcesInputSchema,
  UserResearchSourcesPage,
} from '../../contracts/src/research-source-query.js';
import type {
  QueryUserMessagesInputSchema,
  UserMessageSearchPage,
  OpenUserMessageSearchSourceInputSchema,
  UserMessageSearchSourceView,
} from '../../contracts/src/message-search.js';
import type {
  QueryNavigationIndexInputSchema,
  NavigationIndexPage,
} from '../../contracts/src/navigation-query.js';
import type {
  QueryProjectFileNamesInputSchema,
  ProjectFileNamesPage,
} from '../../contracts/src/project-file-query.js';
import type {
  QueryKnowledgeLibraryInputSchema,
  KnowledgeLibraryPage,
} from '../../contracts/src/knowledge-library.js';
import type {
  GetUserApprovalsInputSchema,
  GetApprovalEditPreviewInputSchema,
  ApprovalEditPreview,
  ConfigureUserApprovalInputSchema,
  DecideUserApprovalInputSchema,
  UserApprovalView,
  ApprovalPolicy,
  ApprovalDecisionResult,
} from '../../contracts/src/approval.js';
import type { UserOpenReplayInputSchema } from '../../contracts/src/user-open.js';
import type {
  StartUserReasoningInputSchema,
  GetUserReasoningInputSchema,
  ListUserReasoningInputSchema,
  ControlUserReasoningInputSchema,
  HandoffUserReasoningInputSchema,
  AdoptUserReasoningInputSchema,
  UserReasoningView,
  UserReasoningList,
  ConfigureUserReasoningPolicyInputSchema,
  GetUserReasoningPolicyInputSchema,
  GetUserReasoningTriggersInputSchema,
  UserReasoningPolicyView,
  UserReasoningTriggersPage,
} from '../../contracts/src/reasoning-assist.js';
import type {
  ListNavigationInputSchema,
  CreateNavigationProjectInputSchema,
  UpdateNavigationProjectInputSchema,
  DeleteNavigationProjectInputSchema,
  UpdateConversationInputSchema,
  SaveRunPresetInputSchema,
  GetRunPresetInputSchema,
  DeleteRunPresetInputSchema,
  UpdateNavigationPreferencesInputSchema,
  NavigationSnapshot,
  NavigationProject,
  ConversationRecord,
  RunPresetVersion,
  NavigationPreferences,
} from '../../contracts/src/navigation.js';
import type {
  ConfigureUserClusterInputSchema,
  DisableUserClusterInputSchema,
  UserClusterActionInputSchema,
  GetUserClusterInputSchema,
  UserClusterView,
} from '../../contracts/src/cluster.js';
import type {
  CreateUserTaskInput,
  MigrateUserTaskInputSchema,
  GetUserCollaborationStagesInputSchema,
  UserCollaborationStagesPage,
  UserTaskView,
  GetUserTaskInputSchema,
  StartUserTaskInputSchema,
  AppendUserMessageInputSchema,
  SubmitUserMessageInputSchema,
  StopUserTaskInputSchema,
  GetUserInboxInputSchema,
  EditUserInboxQueueInputSchema,
  GetUserSubmissionInputSchema,
  ApplyUserInboxInputSchema,
  UserSubmissionResult,
  UserInboxPage,
  UserInboxQueueView,
  PauseUserTaskInputSchema,
  ResumeUserTaskInputSchema,
  BindUserProjectInputSchema,
  RevokeUserProjectInputSchema,
  GetProjectSnapshotInputSchema,
  ProjectSnapshotPage,
  AddUserWorkspaceRootInputSchema,
  EnableUserWorkspaceInputSchema,
  RevokeUserWorkspaceInputSchema,
  ReviewUserWorkspaceInputSchema,
  GetUserWorkspaceInputSchema,
  UserWorkspacePage,
  GetUserWorkspaceFileInputSchema,
} from '../../contracts/src/user-task.js';
import type { ProjectSnapshotSummary } from '../../contracts/src/project.js';
import type { WorkspaceFilePage } from '../../contracts/src/workspace.js';
import type {
  StorageBreakdown,
  StorageBreakdownInputSchema,
} from '../../contracts/src/storage-breakdown.js';
import type { ListActivityInputSchema, ListActivityView } from '../../contracts/src/activity.js';
import type { KnowledgeSummary } from '../../contracts/src/knowledge.js';
import type {
  BindUserKnowledgeInputSchema,
  RevokeUserKnowledgeInputSchema,
  GetKnowledgeCollectionInputSchema,
  KnowledgeCollectionPage,
} from '../../contracts/src/user-knowledge.js';
import type {
  ListKnowledgeCollectionsInputSchema,
  KnowledgeCollectionsPage,
} from '../../contracts/src/user-knowledge.js';
import type { ExecutionProbe } from '../../contracts/src/execution.js';
import type {
  EnableUserExecutionInputSchema,
  RevokeUserExecutionInputSchema,
  GetUserExecutionsInputSchema,
  CancelUserExecutionInputSchema,
  ReconcileUserExecutionInputSchema,
  GetExecutionLogInputSchema,
  UserExecutionsView,
  ExecutionLogPage,
} from '../../contracts/src/user-execution.js';
import type {
  CancelHostExecInputSchema,
  EnableHostExecInputSchema,
  RevokeHostExecInputSchema,
  GetHostExecInputSchema,
  RunHostExecInputSchema,
  UserHostExecView,
} from '../../contracts/src/host-exec-grant.js';
import type { HostExecRecord } from '../../contracts/src/host-exec.js';
import type {
  BackgroundJobRecord,
  BackgroundJobTail,
  GetBackgroundJobsInputSchema,
  StartBackgroundJobInputSchema,
  StopBackgroundJobInputSchema,
  TailBackgroundJobInputSchema,
  UserBackgroundJobsView,
} from '../../contracts/src/background-job.js';
import type {
  GetPermissionStateInputSchema,
  PermissionStateView,
  SetPermissionInputSchema,
} from '../../contracts/src/sandbox.js';
import type {
  ListChangeSetsInputSchema,
  ListChangeSetsView,
  RevertChangeSetInputSchema,
  RevertChangeSetView,
  RevisionFileInputSchema,
} from '../../contracts/src/review.js';
import type {
  CancelScheduleInputSchema,
  CreateScheduleInputSchema,
  GetScheduleInputSchema,
  Schedule,
} from '../../contracts/src/schedule.js';
import {
  AckScheduledFailureInputSchema,
  CreateScheduledTaskInputSchema,
  DeleteScheduledTaskInputSchema,
  GetScheduledTaskInputSchema,
  ListScheduledFailuresInputSchema,
  ListScheduledRunsInputSchema,
  ListScheduledTasksInputSchema,
  RestoreScheduledTaskInputSchema,
  RunScheduledTaskInputSchema,
  SetScheduledTaskStateInputSchema,
  UpdateScheduledTaskInputSchema,
  type ScheduledFailure,
  type ScheduledFailurePage,
  type ScheduledRun,
  type ScheduledRunPage,
  type ScheduledTaskView,
} from '../../contracts/src/scheduled-task.js';
import type {
  ArtifactExportInputSchema,
  ArtifactExportRecord,
  GetUserQuestionInputSchema,
  UserQuestionView,
} from '../../contracts/src/user-task.js';
import type {
  EnableNetworkInputSchema,
  GetNetworkInputSchema,
  RevokeNetworkInputSchema,
  RunNetFetchInputSchema,
  NetFetchRecord,
  UserNetworkView,
} from '../../contracts/src/net.js';
import type { ConfigureWebSearch, WebSearchSettings } from '../../contracts/src/web-search.js';
import type {
  PrepareRegisteredAttachmentsInputSchema,
  GetAttachmentPreparationInputSchema,
  ControlAttachmentPreparationInputSchema,
  RevokeUserAttachmentInputSchema,
  AttachmentPreparation,
} from '../../contracts/src/attachments.js';
export type FirstSendAttemptResult =
  | { outcome: 'OPENED'; view: TaskView; runId?: string }
  | {
      outcome: 'RESOURCE_REJECTED';
      requestId: string;
      taskId: string;
      code:
        | 'RESOURCE_VERSION_CONFLICT'
        | 'RESOURCE_POOL_EMPTY'
        | 'ROLE_POOL_UNAVAILABLE'
        | 'LOCKED_MODEL_UNAVAILABLE'
        | 'RESOURCE_REVOKED'
        | 'INVALID_MODEL_PARAMETERS';
      proof: 'DURABLE_REFUSAL';
    }
  | {
      outcome: 'PROJECT_REJECTED';
      requestId: string;
      taskId: string;
      code: 'PROJECT_VERSION_CONFLICT' | 'PROJECT_NOT_FOUND';
      proof: 'DURABLE_REFUSAL';
    }
  | {
      outcome: 'ATTACHMENT_REJECTED';
      requestId: string;
      taskId: string;
      code: 'ATTACHMENT_INVALID' | 'ATTACHMENT_LIMIT';
      proof: 'DURABLE_REFUSAL';
    };
export type {
  ConnectionInput,
  ConnectionSummary,
  TestConnectionInput,
  ConnectionProbeResult,
  TaskView,
  StoredEvent,
};
export type { CreateModelTaskInput, ModelTaskPlan };

export interface DesktopSnapshot {
  tasks: TaskView[];
  runtime: { node: string; sqlite: string; protocolVersion: number; ownerEpoch: number };
  capabilities: {
    modelExecution: boolean;
    codeExecution: boolean;
    ultra: boolean;
    background: boolean;
    credentials: boolean;
  };
  connectionCount: number;
  backend: 'stdio-preview' | 'native-pipe';
  notice: string;
}

export interface DesktopApi extends DesktopReadApi {
  controlTaskArchitecture(
    input: z.input<typeof RuntimeArchitectureControlSchema>,
  ): Promise<TaskView>;
  handoffTaskModelResources(
    input: z.input<typeof TaskResourceHandoffInputSchema>,
  ): Promise<TaskView>;
  getTaskModelResources(
    input: z.input<typeof GetTaskModelResourcesInputSchema>,
  ): Promise<TaskResourceSnapshot | null>;
  refreshTaskModelResources(
    input: z.input<typeof RefreshTaskModelResourcesInputSchema>,
  ): Promise<TaskResourceSnapshot>;
  attemptCreateAndStartResourceTask(
    input: z.input<typeof CreateAndStartResourceTaskInputSchema>,
  ): Promise<FirstSendAttemptResult>;
  initializeModelResources(): Promise<ModelResourceCatalog>;
  listModelResources(): Promise<ModelResourceCatalog>;
  saveApiConnection(
    input: z.input<typeof SaveApiConnectionInputSchema>,
  ): Promise<ModelResourceCatalog>;
  deleteApiConnection(
    input: z.input<typeof ResourceDeleteInputSchema>,
  ): Promise<ModelResourceCatalog>;
  saveModelEntry(input: z.input<typeof SaveModelEntryInputSchema>): Promise<ModelResourceCatalog>;
  deleteModelEntry(input: z.input<typeof ResourceDeleteInputSchema>): Promise<ModelResourceCatalog>;
  importModelEntries(
    input: z.input<typeof ImportModelEntriesInputSchema>,
  ): Promise<ModelResourceCatalog>;
  saveRolePool(input: z.input<typeof SaveRolePoolInputSchema>): Promise<ModelResourceCatalog>;
  saveResourcePreferences(
    input: z.input<typeof SaveResourcePreferencesInputSchema>,
  ): Promise<ModelResourceCatalog>;
  fetchModelCatalog(
    input: z.input<typeof FetchModelCatalogInputSchema>,
  ): Promise<ModelCatalogResult>;
  testModelEntry(input: z.input<typeof TestModelEntryInputSchema>): Promise<ModelEntryProbeResult>;
  cancelModelEntryTest(input: z.input<typeof TestModelEntryInputSchema>): Promise<null>;

  prepareAttachments(input: {
    requestId: string;
    filePaths?: string[];
  }): Promise<AttachmentPreparation>;
  prepareRegisteredAttachments(
    input: z.input<typeof PrepareRegisteredAttachmentsInputSchema>,
  ): Promise<AttachmentPreparation>;
  getAttachmentPreparation(
    input: z.input<typeof GetAttachmentPreparationInputSchema>,
  ): Promise<AttachmentPreparation | null>;
  cancelAttachmentPreparation(
    input: z.input<typeof ControlAttachmentPreparationInputSchema>,
  ): Promise<AttachmentPreparation>;
  resumeAttachmentPreparation(
    input: z.input<typeof ControlAttachmentPreparationInputSchema>,
  ): Promise<AttachmentPreparation>;
  revokeUserAttachment(input: z.input<typeof RevokeUserAttachmentInputSchema>): Promise<TaskView>;
  getKnowledgeDocument(
    input: z.input<typeof GetKnowledgeDocumentInputSchema>,
  ): Promise<KnowledgeDocument & { collectionId: string; generationHash: string }>;
  importKnowledgePdfs(input: {
    requestId: string;
    filePaths?: string[];
    label?: string;
  }): Promise<KnowledgePdfImport>;
  getKnowledgePdfImport(
    input: z.input<typeof GetKnowledgePdfImportInputSchema>,
  ): Promise<KnowledgePdfImport | null>;
  listKnowledgePdfImports(
    input?: z.input<typeof ListKnowledgePdfImportsInputSchema>,
  ): Promise<KnowledgePdfImportsPage>;
  cancelKnowledgePdfImport(
    input: z.input<typeof ControlKnowledgePdfImportInputSchema>,
  ): Promise<KnowledgePdfImport>;
  resumeKnowledgePdfImport(
    input: z.input<typeof ControlKnowledgePdfImportInputSchema>,
  ): Promise<KnowledgePdfImport>;
  getKnowledgeDocumentTextPage(
    input: z.input<typeof GetKnowledgeDocumentTextPageInputSchema>,
  ): Promise<KnowledgeDocumentTextPage>;
  getKnowledgePdfPage(
    input: z.input<typeof GetKnowledgePdfPageInputSchema>,
  ): Promise<KnowledgePdfPage>;
  enableUserResearch(
    input: z.input<typeof EnableUserResearchInputSchema>,
  ): Promise<UserResearchView>;
  getUserResearch(input: z.input<typeof GetUserResearchInputSchema>): Promise<UserResearchView>;
  proposeUserResearch(
    input: z.input<typeof ProposeUserResearchInputSchema>,
  ): Promise<UserResearchView>;
  patchUserResearch(input: z.input<typeof PatchUserResearchInputSchema>): Promise<UserResearchView>;
  checkUserResearch(input: z.input<typeof CheckUserResearchInputSchema>): Promise<UserResearchView>;
  readUserResearch(
    input: z.input<typeof ReadUserResearchInputSchema>,
  ): Promise<UserResearchReadPage>;
  getUserResearchSources(
    input: z.input<typeof GetUserResearchSourcesInputSchema>,
  ): Promise<UserResearchSourcesPage>;
  configureUserReasoningPolicy(
    input: z.input<typeof ConfigureUserReasoningPolicyInputSchema>,
  ): Promise<UserReasoningPolicyView>;
  getUserReasoningPolicy(
    input: z.input<typeof GetUserReasoningPolicyInputSchema>,
  ): Promise<UserReasoningPolicyView>;
  getUserReasoningTriggers(
    input: z.input<typeof GetUserReasoningTriggersInputSchema>,
  ): Promise<UserReasoningTriggersPage>;
  startUserReasoning(
    input: z.input<typeof StartUserReasoningInputSchema>,
  ): Promise<UserReasoningView>;
  getUserReasoning(input: z.input<typeof GetUserReasoningInputSchema>): Promise<UserReasoningView>;
  getUserReasoningChanges(
    input: z.input<typeof GetUserReasoningChangesInputSchema>,
  ): Promise<UserReasoningChanges>;
  listUserReasoning(
    input: z.input<typeof ListUserReasoningInputSchema>,
  ): Promise<UserReasoningList>;
  getUserReasoningHistory(
    input: z.input<typeof GetUserReasoningHistoryInputSchema>,
  ): Promise<UserReasoningHistory>;
  controlUserReasoning(
    input: z.input<typeof ControlUserReasoningInputSchema>,
  ): Promise<UserReasoningView>;
  handoffUserReasoning(
    input: z.input<typeof HandoffUserReasoningInputSchema>,
  ): Promise<UserReasoningView>;
  adoptUserReasoning(
    input: z.input<typeof AdoptUserReasoningInputSchema>,
  ): Promise<UserReasoningView>;
  queryKnowledgeLibrary(
    input: z.input<typeof QueryKnowledgeLibraryInputSchema>,
  ): Promise<KnowledgeLibraryPage>;
  queryNavigationIndex(
    input: z.input<typeof QueryNavigationIndexInputSchema>,
  ): Promise<NavigationIndexPage>;
  queryProjectFileNames(
    input: z.input<typeof QueryProjectFileNamesInputSchema>,
  ): Promise<ProjectFileNamesPage>;
  getUserApprovals(input: z.input<typeof GetUserApprovalsInputSchema>): Promise<UserApprovalView>;
  getApprovalEditPreview(
    input: z.input<typeof GetApprovalEditPreviewInputSchema>,
  ): Promise<ApprovalEditPreview>;
  queryUserMessages(
    input: z.input<typeof QueryUserMessagesInputSchema>,
  ): Promise<UserMessageSearchPage>;
  openUserMessageSearchSource(
    input: z.input<typeof OpenUserMessageSearchSourceInputSchema>,
  ): Promise<UserMessageSearchSourceView>;
  configureUserApproval(
    input: z.input<typeof ConfigureUserApprovalInputSchema>,
  ): Promise<ApprovalPolicy>;
  decideUserApproval(
    input: z.input<typeof DecideUserApprovalInputSchema>,
  ): Promise<ApprovalDecisionResult>;
  enableUserHostExec(input: z.input<typeof EnableHostExecInputSchema>): Promise<UserHostExecView>;
  revokeUserHostExec(input: z.input<typeof RevokeHostExecInputSchema>): Promise<UserHostExecView>;
  getUserHostExec(input: z.input<typeof GetHostExecInputSchema>): Promise<UserHostExecView>;
  getPermissionState(
    input: z.input<typeof GetPermissionStateInputSchema>,
  ): Promise<PermissionStateView>;
  setPermission(input: z.input<typeof SetPermissionInputSchema>): Promise<PermissionStateView>;
  listChangeSets(input: z.input<typeof ListChangeSetsInputSchema>): Promise<ListChangeSetsView>;
  getRevisionFile(input: z.input<typeof RevisionFileInputSchema>): Promise<WorkspaceFilePage>;
  getStorageBreakdown(
    input: z.input<typeof StorageBreakdownInputSchema>,
  ): Promise<StorageBreakdown>;
  listActivity(input: z.input<typeof ListActivityInputSchema>): Promise<ListActivityView>;
  revertChangeSet(input: z.input<typeof RevertChangeSetInputSchema>): Promise<RevertChangeSetView>;
  startHostExec(input: z.input<typeof RunHostExecInputSchema>): Promise<HostExecRecord>;
  cancelHostExec(input: z.input<typeof CancelHostExecInputSchema>): Promise<HostExecRecord>;
  startBackgroundJob(
    input: z.input<typeof StartBackgroundJobInputSchema>,
  ): Promise<BackgroundJobRecord>;
  stopBackgroundJob(
    input: z.input<typeof StopBackgroundJobInputSchema>,
  ): Promise<BackgroundJobRecord>;
  getUserJobs(input: z.input<typeof GetBackgroundJobsInputSchema>): Promise<UserBackgroundJobsView>;
  jobTail(input: z.input<typeof TailBackgroundJobInputSchema>): Promise<BackgroundJobTail>;
  createUserSchedule(input: z.input<typeof CreateScheduleInputSchema>): Promise<Schedule>;
  cancelUserSchedule(input: z.input<typeof CancelScheduleInputSchema>): Promise<Schedule>;
  getUserSchedule(input: z.input<typeof GetScheduleInputSchema>): Promise<Schedule | null>;
  scheduledTasks(
    input: z.input<typeof ListScheduledTasksInputSchema>,
  ): Promise<{ items: ScheduledTaskView[]; total: number; nextCursor: string | null }>;
  scheduledTask(input: z.input<typeof GetScheduledTaskInputSchema>): Promise<ScheduledTaskView>;
  scheduledRuns(input: z.input<typeof ListScheduledRunsInputSchema>): Promise<ScheduledRunPage>;
  scheduledFailures(
    input: z.input<typeof ListScheduledFailuresInputSchema>,
  ): Promise<ScheduledFailurePage>;
  scheduledFailureAck(
    input: z.input<typeof AckScheduledFailureInputSchema>,
  ): Promise<ScheduledFailure>;
  scheduledTaskCreate(
    input: z.input<typeof CreateScheduledTaskInputSchema>,
  ): Promise<ScheduledTaskView>;
  scheduledTaskUpdate(
    input: z.input<typeof UpdateScheduledTaskInputSchema>,
  ): Promise<ScheduledTaskView>;
  scheduledTaskPause(
    input: z.input<typeof SetScheduledTaskStateInputSchema>,
  ): Promise<ScheduledTaskView>;
  scheduledTaskResume(
    input: z.input<typeof SetScheduledTaskStateInputSchema>,
  ): Promise<ScheduledTaskView>;
  scheduledTaskDelete(
    input: z.input<typeof DeleteScheduledTaskInputSchema>,
  ): Promise<ScheduledTaskView>;
  scheduledTaskRestore(
    input: z.input<typeof RestoreScheduledTaskInputSchema>,
  ): Promise<ScheduledTaskView>;
  scheduledTaskRun(input: z.input<typeof RunScheduledTaskInputSchema>): Promise<ScheduledRun>;
  hostExecOutput(input: z.input<typeof CancelHostExecInputSchema>): Promise<{
    record: HostExecRecord;
    text: string;
    live: boolean;
  }>;
  enableUserNetwork(input: z.input<typeof EnableNetworkInputSchema>): Promise<UserNetworkView>;
  getWebSearchSettings(): Promise<WebSearchSettings>;
  configureWebSearch(input: ConfigureWebSearch): Promise<WebSearchSettings>;
  revokeUserNetwork(input: z.input<typeof RevokeNetworkInputSchema>): Promise<UserNetworkView>;
  getUserNetwork(input: z.input<typeof GetNetworkInputSchema>): Promise<UserNetworkView>;
  startNetFetch(input: z.input<typeof RunNetFetchInputSchema>): Promise<NetFetchRecord>;
  getUserQuestion(
    input: z.input<typeof GetUserQuestionInputSchema>,
  ): Promise<UserQuestionView | null>;
  recordArtifactExport(
    input: z.input<typeof ArtifactExportInputSchema>,
  ): Promise<ArtifactExportRecord>;
  createAndStartUserTask(input: z.input<typeof UserOpenReplayInputSchema>): Promise<TaskView>;
  attemptCreateAndStartUserTask(
    input: z.input<typeof UserOpenReplayInputSchema>,
  ): Promise<FirstSendAttemptResult>;
  listNavigation(input: z.input<typeof ListNavigationInputSchema>): Promise<NavigationSnapshot>;
  createNavigationProject(
    input: z.input<typeof CreateNavigationProjectInputSchema>,
  ): Promise<NavigationProject>;
  updateNavigationProject(
    input: z.input<typeof UpdateNavigationProjectInputSchema>,
  ): Promise<NavigationProject>;
  deleteNavigationProject(
    input: z.input<typeof DeleteNavigationProjectInputSchema>,
  ): Promise<NavigationProject>;
  updateConversation(
    input: z.input<typeof UpdateConversationInputSchema>,
  ): Promise<ConversationRecord>;
  saveRunPreset(input: z.input<typeof SaveRunPresetInputSchema>): Promise<RunPresetVersion>;
  getRunPreset(input: z.input<typeof GetRunPresetInputSchema>): Promise<RunPresetVersion>;
  deleteRunPreset(input: z.input<typeof DeleteRunPresetInputSchema>): Promise<null>;
  updateNavigationPreferences(
    input: z.input<typeof UpdateNavigationPreferencesInputSchema>,
  ): Promise<NavigationPreferences>;
  configureUserCluster(input: z.input<typeof ConfigureUserClusterInputSchema>): Promise<TaskView>;
  disableUserCluster(input: z.input<typeof DisableUserClusterInputSchema>): Promise<TaskView>;
  userClusterAction(input: z.input<typeof UserClusterActionInputSchema>): Promise<UserClusterView>;
  getUserCluster(input: z.input<typeof GetUserClusterInputSchema>): Promise<UserClusterView>;
  listKnowledgeCollections(
    input?: z.input<typeof ListKnowledgeCollectionsInputSchema>,
  ): Promise<KnowledgeCollectionsPage>;
  importKnowledgeCollection(input: { rootPath: string; label: string }): Promise<KnowledgeSummary>;
  getKnowledgeCollection(
    input: z.input<typeof GetKnowledgeCollectionInputSchema>,
  ): Promise<KnowledgeCollectionPage>;
  bindUserKnowledge(input: z.input<typeof BindUserKnowledgeInputSchema>): Promise<TaskView>;
  revokeUserKnowledge(input: z.input<typeof RevokeUserKnowledgeInputSchema>): Promise<TaskView>;
  getExecutionEnvironment(): Promise<ExecutionProbe>;
  enableUserExecution(input: z.input<typeof EnableUserExecutionInputSchema>): Promise<TaskView>;
  revokeUserExecution(input: z.input<typeof RevokeUserExecutionInputSchema>): Promise<TaskView>;
  getUserExecutions(
    input: z.input<typeof GetUserExecutionsInputSchema>,
  ): Promise<UserExecutionsView>;
  cancelUserExecution(input: z.input<typeof CancelUserExecutionInputSchema>): Promise<TaskView>;
  reconcileUserExecution(
    input: z.input<typeof ReconcileUserExecutionInputSchema>,
  ): Promise<TaskView>;
  getExecutionLog(input: z.input<typeof GetExecutionLogInputSchema>): Promise<ExecutionLogPage>;
  enableUserWorkspace(input: z.input<typeof EnableUserWorkspaceInputSchema>): Promise<TaskView>;
  addUserWorkspaceRoot(input: z.input<typeof AddUserWorkspaceRootInputSchema>): Promise<TaskView>;
  revokeUserWorkspace(input: z.input<typeof RevokeUserWorkspaceInputSchema>): Promise<TaskView>;
  reviewUserWorkspace(input: z.input<typeof ReviewUserWorkspaceInputSchema>): Promise<TaskView>;
  getUserWorkspace(input: z.input<typeof GetUserWorkspaceInputSchema>): Promise<UserWorkspacePage>;
  getUserWorkspaceFile(
    input: z.input<typeof GetUserWorkspaceFileInputSchema>,
  ): Promise<WorkspaceFilePage>;
  importProjectSnapshot(input: { rootPath: string }): Promise<ProjectSnapshotSummary>;
  getProjectSnapshot(
    input: z.input<typeof GetProjectSnapshotInputSchema>,
  ): Promise<ProjectSnapshotPage>;
  bindUserProject(input: z.input<typeof BindUserProjectInputSchema>): Promise<TaskView>;
  revokeUserProject(input: z.input<typeof RevokeUserProjectInputSchema>): Promise<TaskView>;
  getSnapshot(): Promise<DesktopSnapshot>;
  createTask(input: { mode: Mode; title?: string; budgetLimit: number }): Promise<TaskView>;
  createModelTask(input: CreateModelTaskInput): Promise<TaskView>;
  getModelTaskPlan(taskId: string): Promise<ModelTaskPlan | null>;
  createUserTask(input: CreateUserTaskInput): Promise<TaskView>;
  migrateUserTask(input: z.input<typeof MigrateUserTaskInputSchema>): Promise<TaskView>;
  getUserTask(input: z.input<typeof GetUserTaskInputSchema>): Promise<UserTaskView | null>;
  getUserCollaborationStages(
    input: z.input<typeof GetUserCollaborationStagesInputSchema>,
  ): Promise<UserCollaborationStagesPage>;
  startUserTask(input: z.input<typeof StartUserTaskInputSchema>): Promise<TaskView>;
  appendUserMessage(input: z.input<typeof AppendUserMessageInputSchema>): Promise<TaskView>;
  submitUserMessage(
    input: z.input<typeof SubmitUserMessageInputSchema>,
  ): Promise<UserSubmissionResult>;
  stopUserTask(input: z.input<typeof StopUserTaskInputSchema>): Promise<TaskView>;
  getUserInbox(input: z.input<typeof GetUserInboxInputSchema>): Promise<UserInboxPage>;
  sessionGoal(input: DesktopGoalCommand): Promise<SessionGoal | null>;
  editUserInboxQueue(
    input: z.input<typeof EditUserInboxQueueInputSchema>,
  ): Promise<UserInboxQueueView>;
  getUserSubmission(
    input: z.input<typeof GetUserSubmissionInputSchema>,
  ): Promise<UserSubmissionResult | null>;
  applyUserInbox(
    input: z.input<typeof ApplyUserInboxInputSchema>,
  ): Promise<UserSubmissionResult | null>;
  pauseUserTask(input: z.input<typeof PauseUserTaskInputSchema>): Promise<TaskView>;
  resumeUserTask(input: z.input<typeof ResumeUserTaskInputSchema>): Promise<TaskView>;
  getRuntimeLearning(input: { taskId: string }): Promise<RuntimeLearningView>;
  controlMemory(input: z.input<typeof MemoryControlSchema>): Promise<RuntimeLearningView>;
  reviewExperience(input: z.input<typeof ExperienceControlSchema>): Promise<RuntimeLearningView>;
  publishHarnessPolicy(
    input: z.input<typeof PublishHarnessPolicySchema>,
  ): Promise<HarnessPolicyVersion>;
  selectHarnessPolicy(
    input: z.input<typeof SelectHarnessPolicySchema>,
  ): Promise<RuntimeLearningView>;
  selectCandidate(input: z.input<typeof SelectCandidateSchema>): Promise<TaskView>;
  reconcileUserTask(input: { taskId: string }): Promise<TaskView>;
  runTask(taskId: string): Promise<TaskView>;
  reconcileModelTask(taskId: string): Promise<TaskView>;
  cancelTask(taskId: string): Promise<TaskView>;
  reviseTask(taskId: string): Promise<TaskView>;
  getEvents(taskId: string): Promise<StoredEvent[]>;
  getArtifact(hash: string): Promise<{ content: string; hash: string; size: number }>;
  listConnections(): Promise<ConnectionSummary[]>;
  saveConnection(input: ConnectionInput): Promise<ConnectionSummary>;
  testConnection(input: TestConnectionInput): Promise<ConnectionProbeResult>;
  cancelConnectionTest(input: TestConnectionInput): Promise<void>;
  deleteConnection(id: string): Promise<void>;
  onChange(callback: () => void): () => void;
}

/**
 * Desktop-host-only methods.
 *
 * These never cross the renderer boundary: the main process claims browser
 * commands from the daemon and settles them. Keeping them out of DesktopApi is
 * what lets the preload bridge stay byte-for-byte unchanged.
 */
export interface DesktopHostApi {
  browserClaim(
    input: z.input<typeof BrowserClaimInputSchema>,
  ): Promise<BrowserCommandEnvelope | null>;
  browserSettle(input: z.input<typeof BrowserSettleInputSchema>): Promise<void>;
}
