import type { DesktopEnvelope } from '../../../../packages/contracts/src/desktop-envelope.js';
import type {
  GetUserReasoningChangesInputSchema,
  UserReasoningChanges,
} from '../../../../packages/contracts/src/reasoning-view-read.js';
import type {
  GetUserReasoningHistoryInputSchema,
  UserReasoningHistory,
} from '../../../../packages/contracts/src/reasoning-history-index.js';
import { RuntimeArchitectureControlSchema } from '../../../../packages/contracts/src/runtime.js';
import type {
  BrowserPageInput,
  BrowserPageReply,
  BrowserWorkspaceInput,
  BrowserWorkspaceView,
} from '../../../../packages/contracts/src/browser-workspace.js';
import type { DesktopReadApi } from '../../../../packages/contracts/src/desktop-read.js';
import type { TaskDiagnosticsInput } from '../../../../packages/contracts/src/task-diagnostics.js';
import type {
  TerminalSessionInput,
  TerminalSessionView,
} from '../../../../packages/contracts/src/terminal-session.js';
import type {
  WorkspaceDiagnosticsRequest,
  WorkspaceDiagnosticsPage,
} from '../../../../packages/contracts/src/workspace-diagnostics.js';
import type {
  SideBrowserInput,
  SideBrowserState,
} from '../../../../packages/contracts/src/side-browser.js';
import type { UserSubagentView } from '../../../../packages/contracts/src/subagent.js';
import type { TaskPlan, ApplyTaskPlanInput } from '../../../../packages/contracts/src/task-plan.js';
import {
  ExperienceControlSchema,
  PublishHarnessPolicySchema,
  SelectHarnessPolicySchema,
  type RuntimeLearningView,
  type HarnessPolicyVersion,
} from '../../../../packages/contracts/src/runtime-learning.js';
import { MemoryControlSchema } from '../../../../packages/contracts/src/memory-control.js';
import { SelectCandidateSchema } from '../../../../packages/contracts/src/candidates.js';
import type {
  GetTaskModelResourcesInputSchema,
  RefreshTaskModelResourcesInputSchema,
  TaskResourceSnapshot,
} from '../../../../packages/contracts/src/model-resources.js';
import type {
  CreateAndStartResourceTaskInputSchema,
  TaskResourceHandoffInputSchema,
} from '../../../../packages/contracts/src/user-open.js';
import type {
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
} from '../../../../packages/contracts/src/model-resources.js';
import type {
  ImportKnowledgePdfsInputSchema,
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
} from '../../../../packages/contracts/src/pdf-api.js';
import type { KnowledgeDocument } from '../../../../packages/contracts/src/knowledge.js';
import type {
  EnableUserResearchInputSchema,
  GetUserResearchInputSchema,
  ProposeUserResearchInputSchema,
  PatchUserResearchInputSchema,
  CheckUserResearchInputSchema,
  ReadUserResearchInputSchema,
  UserResearchView,
  UserResearchReadPage,
} from '../../../../packages/contracts/src/research.js';
import type {
  GetUserResearchSourcesInputSchema,
  UserResearchSourcesPage,
} from '../../../../packages/contracts/src/research-source-query.js';
import type { Mode } from '../../../../packages/contracts/src/index.js';
import type {
  QueryUserMessagesInputSchema,
  UserMessageSearchPage,
  OpenUserMessageSearchSourceInputSchema,
  UserMessageSearchSourceView,
} from '../../../../packages/contracts/src/message-search.js';
import type { z } from 'zod';
import type {
  DesktopGoalCommand,
  SessionGoal,
} from '../../../../packages/contracts/src/session-goal.js';
import type {
  SettingsPatch,
  SettingsResetResult,
  SettingsSnapshot,
} from '../../../../packages/contracts/src/settings.js';
import type { DesktopEvent } from '../../../../packages/contracts/src/desktop-events.js';
import type { StorageUsage } from '../../../../packages/contracts/src/storage.js';
import type {
  QueryNavigationIndexInputSchema,
  NavigationIndexPage,
} from '../../../../packages/contracts/src/navigation-query.js';
import type {
  QueryProjectFileNamesInputSchema,
  ProjectFileNamesPage,
} from '../../../../packages/contracts/src/project-file-query.js';
import type {
  QueryKnowledgeLibraryInputSchema,
  KnowledgeLibraryPage,
} from '../../../../packages/contracts/src/knowledge-library.js';
import type {
  GetUserApprovalsInputSchema,
  GetApprovalEditPreviewInputSchema,
  ApprovalEditPreview,
  ConfigureUserApprovalInputSchema,
  DecideUserApprovalInputSchema,
  UserApprovalView,
  ApprovalPolicy,
  ApprovalDecisionResult,
} from '../../../../packages/contracts/src/approval.js';
import type { UserOpenReplayInputSchema } from '../../../../packages/contracts/src/user-open.js';
/** Confirmed actor rejection is separate from a missing transport acknowledgement. */
export type { FirstSendAttemptResult } from '../../../../packages/control/src/types.js';
import type { FirstSendAttemptResult } from '../../../../packages/control/src/types.js';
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
} from '../../../../packages/contracts/src/reasoning-assist.js';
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
} from '../../../../packages/contracts/src/navigation.js';
import type {
  ConfigureUserClusterInputSchema,
  DisableUserClusterInputSchema,
  UserClusterActionInputSchema,
  GetUserClusterInputSchema,
  UserClusterView,
} from '../../../../packages/contracts/src/cluster.js';
import type { KnowledgeSummary } from '../../../../packages/contracts/src/knowledge.js';
import type {
  BindUserKnowledgeInputSchema,
  RevokeUserKnowledgeInputSchema,
  GetKnowledgeCollectionInputSchema,
  KnowledgeCollectionPage,
  ListKnowledgeCollectionsInputSchema,
  KnowledgeCollectionsPage,
} from '../../../../packages/contracts/src/user-knowledge.js';
import type {
  CreateUserTaskInput,
  MigrateUserTaskInputSchema,
  GetUserCollaborationStagesInputSchema,
  UserCollaborationStagesPage,
  UserTaskView,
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
  GetUserTaskInputSchema,
  GetProjectSnapshotInputSchema,
  BindUserProjectInputSchema,
  RevokeUserProjectInputSchema,
  ProjectSnapshotPage,
  AddUserWorkspaceRootInputSchema,
  EnableUserWorkspaceInputSchema,
  RevokeUserWorkspaceInputSchema,
  ReviewUserWorkspaceInputSchema,
  GetUserWorkspaceInputSchema,
  GetUserWorkspaceFileInputSchema,
  UserWorkspacePage,
  GetUserQuestionInputSchema,
  UserQuestionView,
} from '../../../../packages/contracts/src/user-task.js';
import type { WorkspaceFilePage } from '../../../../packages/contracts/src/workspace.js';
import type { ExecutionProbe } from '../../../../packages/contracts/src/execution.js';
import type {
  EnableUserExecutionInputSchema,
  RevokeUserExecutionInputSchema,
  GetUserExecutionsInputSchema,
  CancelUserExecutionInputSchema,
  ReconcileUserExecutionInputSchema,
  GetExecutionLogInputSchema,
  UserExecutionsView,
  ExecutionLogPage,
} from '../../../../packages/contracts/src/user-execution.js';
import type {
  CancelHostExecInputSchema,
  EnableHostExecInputSchema,
  RevokeHostExecInputSchema,
  GetHostExecInputSchema,
  RunHostExecInputSchema,
  UserHostExecView,
} from '../../../../packages/contracts/src/host-exec-grant.js';
import type { HostExecRecord } from '../../../../packages/contracts/src/host-exec.js';
import type {
  BackgroundJobRecord,
  BackgroundJobTail,
  GetBackgroundJobsInputSchema,
  StartBackgroundJobInputSchema,
  StopBackgroundJobInputSchema,
  TailBackgroundJobInputSchema,
  UserBackgroundJobsView,
} from '../../../../packages/contracts/src/background-job.js';
import type {
  GetPermissionStateInputSchema,
  PermissionStateView,
  SetPermissionInputSchema,
} from '../../../../packages/contracts/src/sandbox.js';
import type {
  ListChangeSetsInputSchema,
  ListChangeSetsView,
  RevertChangeSetInputSchema,
  RevertChangeSetView,
  RevisionFileInputSchema,
} from '../../../../packages/contracts/src/review.js';
import type {
  StorageBreakdown,
  StorageBreakdownInputSchema,
} from '../../../../packages/contracts/src/storage-breakdown.js';
import type {
  ListActivityInputSchema,
  ListActivityView,
} from '../../../../packages/contracts/src/activity.js';
import type {
  CancelScheduleInputSchema,
  CreateScheduleInputSchema,
  GetScheduleInputSchema,
  Schedule,
} from '../../../../packages/contracts/src/schedule.js';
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
} from '../../../../packages/contracts/src/scheduled-task.js';
import type {
  EnableNetworkInputSchema,
  GetNetworkInputSchema,
  RevokeNetworkInputSchema,
  RunNetFetchInputSchema,
  NetFetchRecord,
  UserNetworkView,
} from '../../../../packages/contracts/src/net.js';
import type {
  ConfigureWebSearch,
  WebSearchSettings,
} from '../../../../packages/contracts/src/web-search.js';
import type { ProjectSnapshotSummary } from '../../../../packages/contracts/src/project.js';
import type {
  AssistantPreviewPage,
  ReadAssistantPreview,
} from '../../../../packages/contracts/src/assistant-preview.js';
import type {
  ForkUserTaskInput,
  ForkUserTaskResult,
} from '../../../../packages/contracts/src/task-branch.js';
import type { TaskView } from '../../../../packages/kernel/src/index.js';
import type { StoredEvent } from '../../../../packages/storage/src/index.js';
import type {
  CreateModelTaskInput,
  ModelTaskPlan,
} from '../../../../packages/contracts/src/model-task-plan.js';
import type {
  DesktopSnapshot,
  ConnectionSummary,
  ConnectionInput,
  TestConnectionInput,
  ConnectionProbeResult,
} from '../../../../packages/control/src/index.js';
export type { Mode, TaskView, StoredEvent, DesktopSnapshot, ConnectionSummary, ConnectionInput };

export type DesktopForkResult =
  | { outcome: 'FORKED'; result: ForkUserTaskResult }
  | {
      outcome: 'REJECTED';
      code: 'VERSION_CONFLICT' | 'FORK_BOUNDARY_INVALID' | 'FORK_HISTORY_LIMIT';
    };

export interface DesktopApi
  extends
    DesktopReadApi,
    Pick<
      import('../../../../packages/control/src/integration-controller.js').IntegrationController,
      | 'skillProfile'
      | 'skillCatalog'
      | 'activateSkill'
      | 'deactivateSkill'
      | 'agentMd'
      | 'paperCards'
      | 'paperCardHeaders'
      | 'savePaper'
      | 'mcpServers'
      | 'saveMcpServer'
      | 'disableMcpServer'
      | 'refreshMcpServer'
      | 'authorizeMcpServer'
      | 'mcpAuthorization'
      | 'mcpTaskGrants'
      | 'changeMcpGrant'
    > {
  globalMemory: import('../../../../packages/control/src/integration-controller.js').IntegrationController['globalMemory'];
  contextSummary: import('../../../../packages/control/src/integration-controller.js').IntegrationController['contextSummary'];
  documentWorkbench(
    input: import('./document-workbench.js').DocumentCommand,
  ): Promise<import('./document-workbench.js').DocumentReply>;
  checkPaper: import('../../../../packages/control/src/integration-controller.js').IntegrationController['checkPaper'];
  attachPaperPdf(
    input: import('../../../../packages/contracts/src/paper-search.js').SavePaper,
  ): Promise<import('../../../../packages/contracts/src/paper-search.js').PaperReceipt | null>;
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
  prepareAttachments(
    input: z.input<typeof PrepareAttachmentsInputSchema> & { source?: 'drop' },
  ): Promise<AttachmentPreparation | null>;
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
  importKnowledgePdfs(
    input: z.input<typeof ImportKnowledgePdfsInputSchema>,
  ): Promise<KnowledgePdfImport | null>;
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
  copyText(input: { text: string }): Promise<void>;
  openExternalUrl(input: { url: string }): Promise<void>;
  browserPage(input: BrowserPageInput): Promise<BrowserPageReply>;
  browserWorkspace(input: BrowserWorkspaceInput): Promise<BrowserWorkspaceView>;
  sideBrowser(input: SideBrowserInput): Promise<SideBrowserState | null>;
  terminalSession(input: TerminalSessionInput): Promise<TerminalSessionView | null>;
  getWorkspaceDiagnostics(input: WorkspaceDiagnosticsRequest): Promise<WorkspaceDiagnosticsPage>;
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
  createAndStartUserTask(input: z.input<typeof UserOpenReplayInputSchema>): Promise<TaskView>;
  attemptCreateAndStartUserTask(
    input: z.input<typeof UserOpenReplayInputSchema>,
  ): Promise<FirstSendAttemptResult>;
  importNavigationProjectRoot(): Promise<
    import('../../../../packages/contracts/src/navigation.js').NavigationRoot | null
  >;
  closeWindow(): Promise<void>;
  windowEdit(input: {
    action: 'undo' | 'redo' | 'cut' | 'copy' | 'paste' | 'selectAll';
  }): Promise<void>;
  windowZoom(input: { action: 'in' | 'out' | 'reset' }): Promise<void>;
  /**
   * Native caption buttons are drawn by the OS above the page, so a full-window
   * scrim cannot dim them. 'dimmed' asks the main process to paint them to match.
   */
  windowChrome(input: {
    caption: 'default' | 'dimmed';
    scheme?: 'light' | 'dark';
    style?: 'daylight' | 'paper' | 'prism';
  }): Promise<void>;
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
  importKnowledgeCollection(): Promise<KnowledgeSummary | null>;
  getKnowledgeCollection(
    input: z.input<typeof GetKnowledgeCollectionInputSchema>,
  ): Promise<KnowledgeCollectionPage>;
  bindUserKnowledge(input: z.input<typeof BindUserKnowledgeInputSchema>): Promise<TaskView>;
  revokeUserKnowledge(input: z.input<typeof RevokeUserKnowledgeInputSchema>): Promise<TaskView>;
  getExecutionEnvironment(): Promise<ExecutionProbe>;
  enableUserExecution(input: z.input<typeof EnableUserExecutionInputSchema>): Promise<TaskView>;
  revokeUserExecution(input: z.input<typeof RevokeUserExecutionInputSchema>): Promise<TaskView>;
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
  startBackgroundJob(
    input: z.input<typeof StartBackgroundJobInputSchema>,
  ): Promise<BackgroundJobRecord>;
  stopBackgroundJob(
    input: z.input<typeof StopBackgroundJobInputSchema>,
  ): Promise<BackgroundJobRecord>;
  getUserJobs(input: z.input<typeof GetBackgroundJobsInputSchema>): Promise<UserBackgroundJobsView>;
  jobTail(input: z.input<typeof TailBackgroundJobInputSchema>): Promise<BackgroundJobTail>;
  pickHostExecRoot(): Promise<string | null>;
  enableUserNetwork(input: z.input<typeof EnableNetworkInputSchema>): Promise<UserNetworkView>;
  getWebSearchSettings(): Promise<WebSearchSettings>;
  configureWebSearch(input: ConfigureWebSearch): Promise<WebSearchSettings>;
  revokeUserNetwork(input: z.input<typeof RevokeNetworkInputSchema>): Promise<UserNetworkView>;
  getUserNetwork(input: z.input<typeof GetNetworkInputSchema>): Promise<UserNetworkView>;
  startNetFetch(input: z.input<typeof RunNetFetchInputSchema>): Promise<NetFetchRecord>;
  getUserQuestion(
    input: z.input<typeof GetUserQuestionInputSchema>,
  ): Promise<UserQuestionView | null>;
  exportArtifact(input: {
    taskId: string;
    artifactHash: string;
    fileName: string;
  }): Promise<{ path: string } | null>;
  getUserExecutions(
    input: z.input<typeof GetUserExecutionsInputSchema>,
  ): Promise<UserExecutionsView>;
  cancelUserExecution(input: z.input<typeof CancelUserExecutionInputSchema>): Promise<TaskView>;
  reconcileUserExecution(
    input: z.input<typeof ReconcileUserExecutionInputSchema>,
  ): Promise<TaskView>;
  getExecutionLog(input: z.input<typeof GetExecutionLogInputSchema>): Promise<ExecutionLogPage>;
  getSnapshot(): Promise<DesktopSnapshot>;
  importProjectSnapshot(): Promise<ProjectSnapshotSummary | null>;
  getProjectSnapshot(
    input: z.input<typeof GetProjectSnapshotInputSchema>,
  ): Promise<ProjectSnapshotPage>;
  bindUserProject(input: z.input<typeof BindUserProjectInputSchema>): Promise<TaskView>;
  revokeUserProject(input: z.input<typeof RevokeUserProjectInputSchema>): Promise<TaskView>;
  enableUserWorkspace(input: z.input<typeof EnableUserWorkspaceInputSchema>): Promise<TaskView>;
  addUserWorkspaceRoot(
    input: Omit<z.input<typeof AddUserWorkspaceRootInputSchema>, 'path'>,
  ): Promise<TaskView | null>;
  revokeUserWorkspace(input: z.input<typeof RevokeUserWorkspaceInputSchema>): Promise<TaskView>;
  reviewUserWorkspace(input: z.input<typeof ReviewUserWorkspaceInputSchema>): Promise<TaskView>;
  getUserWorkspace(input: z.input<typeof GetUserWorkspaceInputSchema>): Promise<UserWorkspacePage>;
  getUserWorkspaceFile(
    input: z.input<typeof GetUserWorkspaceFileInputSchema>,
  ): Promise<WorkspaceFilePage>;
  createTask(input: { mode: Mode; title?: string; budgetLimit: number }): Promise<TaskView>;
  createUserTask(input: CreateUserTaskInput): Promise<TaskView>;
  forkUserTask(input: ForkUserTaskInput): Promise<DesktopForkResult>;
  migrateUserTask(input: z.input<typeof MigrateUserTaskInputSchema>): Promise<TaskView>;
  getUserTask(input: z.input<typeof GetUserTaskInputSchema>): Promise<UserTaskView | null>;
  readAssistantPreview(input: ReadAssistantPreview): Promise<AssistantPreviewPage | null>;
  exportTaskDiagnostics(input: TaskDiagnosticsInput): Promise<{ path: string } | null>;
  listUserSubagents(input: { taskId: string }): Promise<UserSubagentView[]>;
  getUserSubagent(input: { taskId: string; subagentId: string }): Promise<UserSubagentView>;
  getTaskPlan(input: { taskId: string }): Promise<TaskPlan | null>;
  applyTaskPlan(input: ApplyTaskPlanInput): Promise<TaskPlan>;
  getUserCollaborationStages(
    input: z.input<typeof GetUserCollaborationStagesInputSchema>,
  ): Promise<UserCollaborationStagesPage>;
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
  startUserTask(input: z.input<typeof StartUserTaskInputSchema>): Promise<TaskView>;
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
  createModelTask(input: CreateModelTaskInput): Promise<TaskView>;
  getModelTaskPlan(taskId: string): Promise<ModelTaskPlan | null>;
  reconcileModelTask(taskId: string): Promise<TaskView>;
  runTask(taskId: string): Promise<TaskView>;
  cancelTask(taskId: string): Promise<TaskView>;
  reviseTask(taskId: string): Promise<TaskView>;
  getEvents(taskId: string): Promise<StoredEvent[]>;
  getArtifact(hash: string): Promise<{ content: string; hash: string; size: number }>;
  listConnections(): Promise<ConnectionSummary[]>;
  saveConnection(input: ConnectionInput): Promise<ConnectionSummary>;
  testConnection(input: TestConnectionInput): Promise<ConnectionProbeResult>;
  cancelConnectionTest(input: TestConnectionInput): Promise<void>;
  deleteConnection(id: string): Promise<void>;
  /** Settings captured by the main process before the window loads (no IPC round-trip). */
  bootstrapSettings: Record<string, unknown>;
  appInfo(): Promise<{ version: string; electron: string; chrome: string; node: string }>;
  desktopUpdate(
    input: import('../../../../packages/contracts/src/desktop-update.js').DesktopUpdateCommand,
  ): Promise<import('../../../../packages/contracts/src/desktop-update.js').DesktopUpdateStatus>;
  storageUsage(): Promise<StorageUsage>;
  openDataDirectory(target: 'userData' | 'dataDir'): Promise<void>;
  clearCache(): Promise<void>;
  notificationSupport(): Promise<boolean>;
  showNotification(input: { title: string; body: string }): Promise<void>;
  getSettings(): Promise<SettingsSnapshot>;
  exportSettings(): Promise<{ path: string }>;
  /**
   * Restore defaults. `clearLocalKeys` names the `localStorage` mirrors the
   * renderer must clear itself — the main process cannot reach them, and
   * leaving them behind makes "恢复默认" visibly incomplete.
   */
  resetSettings(): Promise<SettingsResetResult>;
  /**
   * Merge one patch. Pass `expectedRevision` (the revision the caller read) to
   * make the write a compare-and-swap; a mismatch rejects with
   * `SETTINGS_VERSION_CONFLICT` instead of silently overwriting.
   */
  patchSettings(patch: SettingsPatch, expectedRevision?: number): Promise<SettingsSnapshot>;
  shutdownAndExit(): Promise<void>;
  onChange(callback: () => void): () => void;
  /** Typed push channel. Notification only; state still comes from read methods. */
  onEvent(callback: (event: DesktopEvent) => void): () => void;
}

/** Only RPC methods cross the isolated-world bridge as envelopes. */
export type DesktopBridgeApi = {
  [K in keyof DesktopApi]: DesktopApi[K] extends (...args: infer A) => Promise<unknown>
    ? (...args: A) => Promise<DesktopEnvelope>
    : DesktopApi[K];
};

declare global {
  interface Window {
    horae: DesktopApi;
  }
}
import type {
  PrepareAttachmentsInputSchema,
  PrepareRegisteredAttachmentsInputSchema,
  GetAttachmentPreparationInputSchema,
  ControlAttachmentPreparationInputSchema,
  RevokeUserAttachmentInputSchema,
  AttachmentPreparation,
} from '../../../../packages/contracts/src/attachments.js';
