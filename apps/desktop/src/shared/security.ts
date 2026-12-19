import { reasoningCallSchemas } from './ipc-schemas/reasoning.js';
import { isExternalHttpsUrl } from './renderer-security.js';

import { RuntimeArchitectureControlSchema } from '../../../../packages/contracts/src/runtime.js';
import { DesktopUpdateCommandSchema } from '../../../../packages/contracts/src/desktop-update.js';
import {
  ExperienceControlSchema,
  PublishHarnessPolicySchema,
  SelectHarnessPolicySchema,
} from '../../../../packages/contracts/src/runtime-learning.js';
import { MemoryControlSchema } from '../../../../packages/contracts/src/memory-control.js';
import { SelectCandidateSchema } from '../../../../packages/contracts/src/candidates.js';
import {
  GetTaskModelResourcesInputSchema,
  RefreshTaskModelResourcesInputSchema,
} from '../../../../packages/contracts/src/model-resources.js';
import {
  CreateAndStartResourceTaskInputSchema,
  TaskResourceHandoffInputSchema,
} from '../../../../packages/contracts/src/user-open.js';
import {
  SaveApiConnectionInputSchema,
  SaveModelEntryInputSchema,
  SaveRolePoolInputSchema,
  SaveResourcePreferencesInputSchema,
  ResourceDeleteInputSchema,
  ImportModelEntriesInputSchema,
  FetchModelCatalogInputSchema,
  TestModelEntryInputSchema,
} from '../../../../packages/contracts/src/model-resources.js';
import { z } from 'zod';
import { DesktopGoalCommandSchema } from '../../../../packages/contracts/src/session-goal.js';
import { DesktopReadInputSchema } from '../../../../packages/contracts/src/desktop-read.js';
import { IdentifierSchema as id } from '../../../../packages/contracts/src/index.js';
import { TaskDiagnosticsInputSchema } from '../../../../packages/contracts/src/task-diagnostics.js';
import {
  BrowserPageInputSchema,
  BrowserWorkspaceInputSchema,
} from '../../../../packages/contracts/src/browser-workspace.js';
import { SideBrowserInputSchema } from '../../../../packages/contracts/src/side-browser.js';
import { TerminalSessionInputSchema } from '../../../../packages/contracts/src/terminal-session.js';
import { WorkspaceDiagnosticsInputSchema } from '../../../../packages/contracts/src/workspace-diagnostics.js';
import {
  ApplyTaskPlanInputSchema,
  GetTaskPlanInputSchema,
} from '../../../../packages/contracts/src/task-plan.js';
import {
  GetSubagentInputSchema,
  ListSubagentsInputSchema,
} from '../../../../packages/contracts/src/subagent.js';
import { SettingsPatchInputSchema } from '../../../../packages/contracts/src/settings.js';
import {
  PrepareAttachmentsInputSchema,
  PrepareRegisteredAttachmentsInputSchema,
  GetAttachmentPreparationInputSchema,
  ControlAttachmentPreparationInputSchema,
  RevokeUserAttachmentInputSchema,
} from '../../../../packages/contracts/src/attachments.js';
import {
  ImportKnowledgePdfsInputSchema,
  GetKnowledgePdfImportInputSchema,
  ListKnowledgePdfImportsInputSchema,
  ControlKnowledgePdfImportInputSchema,
  GetKnowledgeDocumentTextPageInputSchema,
  GetKnowledgeDocumentInputSchema,
  GetKnowledgePdfPageInputSchema,
} from '../../../../packages/contracts/src/pdf-api.js';
import {
  EnableUserResearchInputSchema,
  GetUserResearchInputSchema,
  ProposeUserResearchInputSchema,
  PatchUserResearchInputSchema,
  CheckUserResearchInputSchema,
  ReadUserResearchInputSchema,
} from '../../../../packages/contracts/src/research.js';
import { GetUserResearchSourcesInputSchema } from '../../../../packages/contracts/src/research-source-query.js';
import {
  QueryUserMessagesInputSchema,
  OpenUserMessageSearchSourceInputSchema,
} from '../../../../packages/contracts/src/message-search.js';
import { QueryNavigationIndexInputSchema } from '../../../../packages/contracts/src/navigation-query.js';
import { QueryProjectFileNamesInputSchema } from '../../../../packages/contracts/src/project-file-query.js';
import { QueryKnowledgeLibraryInputSchema } from '../../../../packages/contracts/src/knowledge-library.js';
import {
  GetUserApprovalsInputSchema,
  GetApprovalEditPreviewInputSchema,
  ConfigureUserApprovalInputSchema,
  DecideUserApprovalInputSchema,
} from '../../../../packages/contracts/src/approval.js';
import { UserOpenReplayInputSchema } from '../../../../packages/contracts/src/user-open.js';
import { ForkUserTaskInputSchema } from '../../../../packages/contracts/src/task-branch.js';
import { ReadAssistantPreviewSchema } from '../../../../packages/contracts/src/assistant-preview.js';

import {
  ListNavigationInputSchema,
  CreateNavigationProjectInputSchema,
  UpdateNavigationProjectInputSchema,
  DeleteNavigationProjectInputSchema,
  UpdateConversationInputSchema,
  SaveRunPresetInputSchema,
  GetRunPresetInputSchema,
  DeleteRunPresetInputSchema,
  UpdateNavigationPreferencesInputSchema,
} from '../../../../packages/contracts/src/navigation.js';
import {
  ConfigureUserClusterInputSchema,
  DisableUserClusterInputSchema,
  UserClusterActionInputSchema,
  GetUserClusterInputSchema,
} from '../../../../packages/contracts/src/cluster.js';
import {
  BindUserKnowledgeInputSchema,
  RevokeUserKnowledgeInputSchema,
  GetKnowledgeCollectionInputSchema,
  ListKnowledgeCollectionsInputSchema,
} from '../../../../packages/contracts/src/user-knowledge.js';
import {
  EnableUserExecutionInputSchema,
  RevokeUserExecutionInputSchema,
  GetUserExecutionsInputSchema,
  CancelUserExecutionInputSchema,
  ReconcileUserExecutionInputSchema,
  GetExecutionLogInputSchema,
} from '../../../../packages/contracts/src/user-execution.js';
import {
  CancelHostExecInputSchema,
  EnableHostExecInputSchema,
  GetHostExecInputSchema,
  RevokeHostExecInputSchema,
  RunHostExecInputSchema,
} from '../../../../packages/contracts/src/host-exec-grant.js';
import {
  GetBackgroundJobsInputSchema,
  StartBackgroundJobInputSchema,
  StopBackgroundJobInputSchema,
  TailBackgroundJobInputSchema,
} from '../../../../packages/contracts/src/background-job.js';
import {
  GetPermissionStateInputSchema,
  SetPermissionInputSchema,
} from '../../../../packages/contracts/src/sandbox.js';
import {
  ListChangeSetsInputSchema,
  RevertChangeSetInputSchema,
  RevisionFileInputSchema,
} from '../../../../packages/contracts/src/review.js';
import { StorageBreakdownInputSchema } from '../../../../packages/contracts/src/storage-breakdown.js';
import { ListActivityInputSchema } from '../../../../packages/contracts/src/activity.js';
import {
  CancelScheduleInputSchema,
  CreateScheduleInputSchema,
  GetScheduleInputSchema,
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
} from '../../../../packages/contracts/src/scheduled-task.js';
import {
  EnableNetworkInputSchema,
  GetNetworkInputSchema,
  RevokeNetworkInputSchema,
  RunNetFetchInputSchema,
} from '../../../../packages/contracts/src/net.js';
import { ConfigureWebSearchSchema } from '../../../../packages/contracts/src/web-search.js';
import {
  ConnectionInputSchema,
  TestConnectionInputSchema,
} from '../../../../packages/contracts/src/connections.js';
import { CreateModelTaskInputSchema } from '../../../../packages/contracts/src/model-task-plan.js';
import {
  CreateUserTaskInputSchema,
  MigrateUserTaskInputSchema,
  GetUserCollaborationStagesInputSchema,
  StartUserTaskInputSchema,
  AppendUserMessageInputSchema,
  SubmitUserMessageInputSchema,
  StopUserTaskInputSchema,
  GetUserInboxInputSchema,
  EditUserInboxQueueInputSchema,
  GetUserSubmissionInputSchema,
  ApplyUserInboxInputSchema,
  PauseUserTaskInputSchema,
  ResumeUserTaskInputSchema,
  GetUserTaskInputSchema,
  GetProjectSnapshotInputSchema,
  BindUserProjectInputSchema,
  RevokeUserProjectInputSchema,
  AddUserWorkspaceRootInputSchema,
  EnableUserWorkspaceInputSchema,
  RevokeUserWorkspaceInputSchema,
  ReviewUserWorkspaceInputSchema,
  GetUserWorkspaceInputSchema,
  GetUserWorkspaceFileInputSchema,
  GetUserQuestionInputSchema,
} from '../../../../packages/contracts/src/user-task.js';

const connection = ConnectionInputSchema;
import { PaperCardsQuery, PaperHeadersQuery, SavePaperSchema } from '../../../../packages/contracts/src/paper-search.js';
import { SaveMcpServerSchema, McpServerRevisionSchema, McpServerRefSchema, McpTaskScopeSchema, McpGrantChangeSchema } from '../../../../packages/contracts/src/mcp-registry.js';
export const DesktopCallSchema = z.discriminatedUnion('method', [
  z.strictObject({method:z.literal('paperCards'), args:PaperCardsQuery}),
  z.strictObject({method:z.literal('paperCardHeaders'), args:PaperHeadersQuery}),
  z.strictObject({method:z.enum(['savePaper','attachPaperPdf']), args:SavePaperSchema}),
  z.strictObject({method:z.literal('documentWorkbench'),args:DocumentCommandSchema}),
  z.strictObject({method:z.literal('checkPaper'),args:PaperSelectionSchema}),
  z.strictObject({method:z.literal('mcpServers')}),
  z.strictObject({method:z.literal('agentMd'),args:AgentMdCommandSchema}),
  z.strictObject({method:z.literal('globalMemory'),args:GlobalMemoryCommandSchema}),
  z.strictObject({method:z.literal('contextSummary'),args:ContextSummaryQuery}),
  z.strictObject({method:z.literal('saveMcpServer'), args:SaveMcpServerSchema}),
  z.strictObject({method:z.enum(['disableMcpServer','refreshMcpServer','authorizeMcpServer']), args:McpServerRevisionSchema}),
  z.strictObject({method:z.literal('mcpAuthorization'), args:McpServerRefSchema}),
  z.strictObject({method:z.literal('mcpTaskGrants'), args:McpTaskScopeSchema}),
  z.strictObject({method:z.literal('changeMcpGrant'), args:McpGrantChangeSchema}),
  z.strictObject({
    method: z.literal('windowEdit'),
    args: z.strictObject({
      action: z.enum(['undo', 'redo', 'cut', 'copy', 'paste', 'selectAll']),
    }),
  }),
  z.strictObject({
    method: z.literal('windowZoom'),
    args: z.strictObject({ action: z.enum(['in', 'out', 'reset']) }),
  }),
  z.strictObject({
    method: z.literal('windowChrome'),
    args: z.strictObject({
      caption: z.enum(['default', 'dimmed']),
      scheme: z.enum(['light', 'dark']).optional(),
      style: z.enum(['daylight', 'paper', 'prism']).optional(),
    }),
  }),
  z.strictObject({
    method: z.literal('prepareAttachments'),
    args: PrepareAttachmentsInputSchema,
  }),
  z.strictObject({
    method: z.literal('prepareDroppedAttachments'),
    args: PrepareAttachmentsInputSchema.extend({
      filePaths: z.array(z.string().min(1).max(32_768)).min(1).max(16),
    }),
  }),
  z.strictObject({
    method: z.literal('prepareRegisteredAttachments'),
    args: PrepareRegisteredAttachmentsInputSchema,
  }),
  z.strictObject({
    method: z.literal('getAttachmentPreparation'),
    args: GetAttachmentPreparationInputSchema,
  }),
  z.strictObject({
    method: z.literal('cancelAttachmentPreparation'),
    args: ControlAttachmentPreparationInputSchema,
  }),
  z.strictObject({
    method: z.literal('resumeAttachmentPreparation'),
    args: ControlAttachmentPreparationInputSchema,
  }),
  z.strictObject({
    method: z.literal('revokeUserAttachment'),
    args: RevokeUserAttachmentInputSchema,
  }),
  z.strictObject({
    method: z.literal('getKnowledgeDocument'),
    args: GetKnowledgeDocumentInputSchema,
  }),
  z.strictObject({
    method: z.literal('importKnowledgePdfs'),
    args: ImportKnowledgePdfsInputSchema,
  }),
  z.strictObject({
    method: z.literal('getKnowledgePdfImport'),
    args: GetKnowledgePdfImportInputSchema,
  }),
  z.strictObject({
    method: z.literal('listKnowledgePdfImports'),
    args: ListKnowledgePdfImportsInputSchema,
  }),
  z.strictObject({
    method: z.literal('cancelKnowledgePdfImport'),
    args: ControlKnowledgePdfImportInputSchema,
  }),
  z.strictObject({
    method: z.literal('resumeKnowledgePdfImport'),
    args: ControlKnowledgePdfImportInputSchema,
  }),
  z.strictObject({
    method: z.literal('getKnowledgeDocumentTextPage'),
    args: GetKnowledgeDocumentTextPageInputSchema,
  }),
  z.strictObject({
    method: z.literal('getKnowledgePdfPage'),
    args: GetKnowledgePdfPageInputSchema,
  }),
  ...reasoningCallSchemas,
  z.strictObject({
    method: z.literal('copyText'),
    args: z.strictObject({ text: z.string().max(1_000_000) }),
  }),
  z.strictObject({
    method: z.literal('openExternalUrl'),
    args: z.strictObject({
      url: z.string().max(4096).refine(isExternalHttpsUrl),
    }),
  }),
  z.strictObject({
    method: z.literal('queryKnowledgeLibrary'),
    args: QueryKnowledgeLibraryInputSchema,
  }),
  z.strictObject({
    method: z.literal('queryNavigationIndex'),
    args: QueryNavigationIndexInputSchema,
  }),
  z.strictObject({
    method: z.literal('queryProjectFileNames'),
    args: QueryProjectFileNamesInputSchema,
  }),
  z.strictObject({
    method: z.literal('getApprovalEditPreview'),
    args: GetApprovalEditPreviewInputSchema,
  }),
  z.strictObject({
    method: z.literal('getUserApprovals'),
    args: GetUserApprovalsInputSchema,
  }),
  z.strictObject({
    method: z.literal('queryUserMessages'),
    args: QueryUserMessagesInputSchema,
  }),
  z.strictObject({
    method: z.literal('enableUserResearch'),
    args: EnableUserResearchInputSchema,
  }),
  z.strictObject({
    method: z.literal('getUserResearch'),
    args: GetUserResearchInputSchema,
  }),
  z.strictObject({
    method: z.literal('proposeUserResearch'),
    args: ProposeUserResearchInputSchema,
  }),
  z.strictObject({
    method: z.literal('patchUserResearch'),
    args: PatchUserResearchInputSchema,
  }),
  z.strictObject({
    method: z.literal('checkUserResearch'),
    args: CheckUserResearchInputSchema,
  }),
  z.strictObject({
    method: z.literal('readUserResearch'),
    args: ReadUserResearchInputSchema,
  }),
  z.strictObject({
    method: z.literal('getUserResearchSources'),
    args: GetUserResearchSourcesInputSchema,
  }),
  z.strictObject({
    method: z.literal('openUserMessageSearchSource'),
    args: OpenUserMessageSearchSourceInputSchema,
  }),
  z.strictObject({
    method: z.literal('configureUserApproval'),
    args: ConfigureUserApprovalInputSchema,
  }),
  z.strictObject({
    method: z.literal('decideUserApproval'),
    args: DecideUserApprovalInputSchema,
  }),
  z.strictObject({
    method: z.literal('createAndStartUserTask'),
    args: UserOpenReplayInputSchema,
  }),
  z.strictObject({
    method: z.literal('attemptCreateAndStartUserTask'),
    args: UserOpenReplayInputSchema,
  }),
  z.strictObject({ method: z.literal('importNavigationProjectRoot') }),
  z.strictObject({ method: z.literal('closeWindow') }),
  z.strictObject({
    method: z.literal('listNavigation'),
    args: ListNavigationInputSchema,
  }),
  z.strictObject({
    method: z.literal('createNavigationProject'),
    args: CreateNavigationProjectInputSchema,
  }),
  z.strictObject({
    method: z.literal('updateNavigationProject'),
    args: UpdateNavigationProjectInputSchema,
  }),
  z.strictObject({
    method: z.literal('deleteNavigationProject'),
    args: DeleteNavigationProjectInputSchema,
  }),
  z.strictObject({
    method: z.literal('updateConversation'),
    args: UpdateConversationInputSchema,
  }),
  z.strictObject({
    method: z.literal('saveRunPreset'),
    args: SaveRunPresetInputSchema,
  }),
  z.strictObject({
    method: z.literal('getRunPreset'),
    args: GetRunPresetInputSchema,
  }),
  z.strictObject({
    method: z.literal('deleteRunPreset'),
    args: DeleteRunPresetInputSchema,
  }),
  z.strictObject({
    method: z.literal('updateNavigationPreferences'),
    args: UpdateNavigationPreferencesInputSchema,
  }),
  z.strictObject({
    method: z.literal('configureUserCluster'),
    args: ConfigureUserClusterInputSchema,
  }),
  z.strictObject({
    method: z.literal('disableUserCluster'),
    args: DisableUserClusterInputSchema,
  }),
  z.strictObject({
    method: z.literal('userClusterAction'),
    args: UserClusterActionInputSchema,
  }),
  z.strictObject({
    method: z.literal('getUserCluster'),
    args: GetUserClusterInputSchema,
  }),
  z.strictObject({ method: z.literal('importKnowledgeCollection') }),
  z.strictObject({
    method: z.literal('listKnowledgeCollections'),
    args: ListKnowledgeCollectionsInputSchema,
  }),
  z.strictObject({
    method: z.literal('getKnowledgeCollection'),
    args: GetKnowledgeCollectionInputSchema,
  }),
  z.strictObject({
    method: z.literal('bindUserKnowledge'),
    args: BindUserKnowledgeInputSchema,
  }),
  z.strictObject({
    method: z.literal('revokeUserKnowledge'),
    args: RevokeUserKnowledgeInputSchema,
  }),
  z.strictObject({ method: z.literal('getExecutionEnvironment') }),
  z.strictObject({ method: z.literal('pickHostExecRoot') }),
  z.strictObject({
    method: z.literal('enableUserHostExec'),
    args: EnableHostExecInputSchema,
  }),
  z.strictObject({
    method: z.literal('revokeUserHostExec'),
    args: RevokeHostExecInputSchema,
  }),
  z.strictObject({
    method: z.literal('getUserHostExec'),
    args: GetHostExecInputSchema,
  }),
  z.strictObject({
    method: z.literal('getPermissionState'),
    args: GetPermissionStateInputSchema,
  }),
  z.strictObject({
    method: z.literal('setPermission'),
    args: SetPermissionInputSchema,
  }),
  z.strictObject({
    method: z.literal('listChangeSets'),
    args: ListChangeSetsInputSchema,
  }),
  z.strictObject({
    method: z.literal('getRevisionFile'),
    args: RevisionFileInputSchema,
  }),
  z.strictObject({
    method: z.literal('getStorageBreakdown'),
    args: StorageBreakdownInputSchema,
  }),
  z.strictObject({
    method: z.literal('listActivity'),
    args: ListActivityInputSchema,
  }),
  z.strictObject({
    method: z.literal('revertChangeSet'),
    args: RevertChangeSetInputSchema,
  }),
  z.strictObject({
    method: z.literal('startHostExec'),
    args: RunHostExecInputSchema,
  }),
  z.strictObject({
    method: z.literal('hostExecCancel'),
    args: CancelHostExecInputSchema,
  }),
  z.strictObject({
    method: z.literal('hostExecOutput'),
    args: CancelHostExecInputSchema,
  }),
  z.strictObject({
    method: z.literal('startBackgroundJob'),
    args: StartBackgroundJobInputSchema,
  }),
  z.strictObject({
    method: z.literal('stopBackgroundJob'),
    args: StopBackgroundJobInputSchema,
  }),
  z.strictObject({
    method: z.literal('getUserJobs'),
    args: GetBackgroundJobsInputSchema,
  }),
  z.strictObject({
    method: z.literal('jobTail'),
    args: TailBackgroundJobInputSchema,
  }),
  z.strictObject({
    method: z.literal('userSchedule'),
    args: GetScheduleInputSchema,
  }),
  z.strictObject({
    method: z.literal('userCreateSchedule'),
    args: CreateScheduleInputSchema,
  }),
  z.strictObject({
    method: z.literal('userCancelSchedule'),
    args: CancelScheduleInputSchema,
  }),
  z.strictObject({
    method: z.literal('scheduledTasks'),
    args: ListScheduledTasksInputSchema,
  }),
  z.strictObject({
    method: z.literal('scheduledTask'),
    args: GetScheduledTaskInputSchema,
  }),
  z.strictObject({
    method: z.literal('scheduledRuns'),
    args: ListScheduledRunsInputSchema,
  }),
  z.strictObject({
    method: z.literal('scheduledFailures'),
    args: ListScheduledFailuresInputSchema,
  }),
  z.strictObject({
    method: z.literal('scheduledFailureAck'),
    args: AckScheduledFailureInputSchema,
  }),
  z.strictObject({
    method: z.literal('scheduledTaskCreate'),
    args: CreateScheduledTaskInputSchema,
  }),
  z.strictObject({
    method: z.literal('scheduledTaskUpdate'),
    args: UpdateScheduledTaskInputSchema,
  }),
  z.strictObject({
    method: z.literal('scheduledTaskPause'),
    args: SetScheduledTaskStateInputSchema,
  }),
  z.strictObject({
    method: z.literal('scheduledTaskResume'),
    args: SetScheduledTaskStateInputSchema,
  }),
  z.strictObject({
    method: z.literal('scheduledTaskDelete'),
    args: DeleteScheduledTaskInputSchema,
  }),
  z.strictObject({
    method: z.literal('scheduledTaskRestore'),
    args: RestoreScheduledTaskInputSchema,
  }),
  z.strictObject({
    method: z.literal('scheduledTaskRun'),
    args: RunScheduledTaskInputSchema,
  }),
  z.strictObject({
    method: z.literal('enableUserNetwork'),
    args: EnableNetworkInputSchema,
  }),
  z.strictObject({ method: z.literal('getWebSearchSettings') }),
  z.strictObject({
    method: z.literal('configureWebSearch'),
    args: ConfigureWebSearchSchema,
  }),
  z.strictObject({
    method: z.literal('revokeUserNetwork'),
    args: RevokeNetworkInputSchema,
  }),
  z.strictObject({
    method: z.literal('getUserNetwork'),
    args: GetNetworkInputSchema,
  }),
  z.strictObject({
    method: z.literal('startNetFetch'),
    args: RunNetFetchInputSchema,
  }),
  z.strictObject({
    method: z.literal('getUserQuestion'),
    args: GetUserQuestionInputSchema,
  }),
  z.strictObject({
    method: z.literal('exportArtifact'),
    args: z.strictObject({
      taskId: id,
      artifactHash: z.string().regex(/^[a-f0-9]{64}$/),
      fileName: z.string().trim().min(1).max(200),
    }),
  }),
  z.strictObject({
    method: z.literal('enableUserExecution'),
    args: EnableUserExecutionInputSchema,
  }),
  z.strictObject({
    method: z.literal('revokeUserExecution'),
    args: RevokeUserExecutionInputSchema,
  }),
  z.strictObject({
    method: z.literal('getUserExecutions'),
    args: GetUserExecutionsInputSchema,
  }),
  z.strictObject({
    method: z.literal('cancelUserExecution'),
    args: CancelUserExecutionInputSchema,
  }),
  z.strictObject({
    method: z.literal('reconcileUserExecution'),
    args: ReconcileUserExecutionInputSchema,
  }),
  z.strictObject({
    method: z.literal('getExecutionLog'),
    args: GetExecutionLogInputSchema,
  }),
  z.strictObject({ method: z.literal('getSnapshot') }),
  z.strictObject({ method: z.literal('readDesktop'), args: DesktopReadInputSchema }),
  z.strictObject({ method: z.literal('importProjectSnapshot') }),
  z.strictObject({
    method: z.literal('getProjectSnapshot'),
    args: GetProjectSnapshotInputSchema,
  }),
  z.strictObject({
    method: z.literal('bindUserProject'),
    args: BindUserProjectInputSchema,
  }),
  z.strictObject({
    method: z.literal('revokeUserProject'),
    args: RevokeUserProjectInputSchema,
  }),
  z.strictObject({
    method: z.literal('enableUserWorkspace'),
    args: EnableUserWorkspaceInputSchema,
  }),
  z.strictObject({
    method: z.literal('addUserWorkspaceRoot'),
    args: AddUserWorkspaceRootInputSchema.omit({ path: true }),
  }),
  z.strictObject({
    method: z.literal('revokeUserWorkspace'),
    args: RevokeUserWorkspaceInputSchema,
  }),
  z.strictObject({
    method: z.literal('reviewUserWorkspace'),
    args: ReviewUserWorkspaceInputSchema,
  }),
  z.strictObject({
    method: z.literal('getUserWorkspace'),
    args: GetUserWorkspaceInputSchema,
  }),
  z.strictObject({
    method: z.literal('getUserWorkspaceFile'),
    args: GetUserWorkspaceFileInputSchema,
  }),
  z.strictObject({ method: z.literal('shutdownAndExit') }),
  z.strictObject({
    method: z.literal('createUserTask'),
    args: CreateUserTaskInputSchema,
  }),
  z.strictObject({
    method: z.literal('migrateUserTask'),
    args: MigrateUserTaskInputSchema,
  }),
  z.strictObject({ method: z.literal('getUserTask'), args: GetUserTaskInputSchema }),
  z.strictObject({ method: z.literal('readAssistantPreview'), args: ReadAssistantPreviewSchema }),
  z.strictObject({ method: z.literal('exportTaskDiagnostics'), args: TaskDiagnosticsInputSchema }),
  z.strictObject({ method: z.literal('browserWorkspace'), args: BrowserWorkspaceInputSchema }),
  z.strictObject({ method: z.literal('browserPage'), args: BrowserPageInputSchema }),
  z.strictObject({ method: z.literal('sideBrowser'), args: SideBrowserInputSchema }),
  z.strictObject({ method: z.literal('terminalSession'), args: TerminalSessionInputSchema }),
  z.strictObject({
    method: z.literal('getWorkspaceDiagnostics'),
    args: WorkspaceDiagnosticsInputSchema,
  }),
  z.strictObject({ method: z.literal('listUserSubagents'), args: ListSubagentsInputSchema }),
  z.strictObject({ method: z.literal('getUserSubagent'), args: GetSubagentInputSchema }),
  z.strictObject({ method: z.literal('getTaskPlan'), args: GetTaskPlanInputSchema }),
  z.strictObject({ method: z.literal('applyTaskPlan'), args: ApplyTaskPlanInputSchema }),
  z.strictObject({ method: z.literal('forkUserTask'), args: ForkUserTaskInputSchema }),
  z.strictObject({
    method: z.literal('getUserCollaborationStages'),
    args: GetUserCollaborationStagesInputSchema,
  }),
  z.strictObject({
    method: z.literal('appendUserMessage'),
    args: AppendUserMessageInputSchema,
  }),
  z.strictObject({
    method: z.literal('submitUserMessage'),
    args: SubmitUserMessageInputSchema,
  }),
  z.strictObject({
    method: z.literal('stopUserTask'),
    args: StopUserTaskInputSchema,
  }),
  z.strictObject({
    method: z.literal('getUserInbox'),
    args: GetUserInboxInputSchema,
  }),
  z.strictObject({
    method: z.literal('sessionGoal'),
    args: DesktopGoalCommandSchema,
  }),
  z.strictObject({
    method: z.literal('editUserInboxQueue'),
    args: EditUserInboxQueueInputSchema,
  }),
  z.strictObject({
    method: z.literal('getUserSubmission'),
    args: GetUserSubmissionInputSchema,
  }),
  z.strictObject({
    method: z.literal('applyUserInbox'),
    args: ApplyUserInboxInputSchema,
  }),
  z.strictObject({
    method: z.literal('startUserTask'),
    args: StartUserTaskInputSchema,
  }),
  z.strictObject({
    method: z.literal('pauseUserTask'),
    args: PauseUserTaskInputSchema,
  }),
  z.strictObject({
    method: z.literal('resumeUserTask'),
    args: ResumeUserTaskInputSchema,
  }),
  z.strictObject({ method: z.literal('getRuntimeLearning'), args: GetUserTaskInputSchema }),
  z.strictObject({
    method: z.literal('controlMemory'),
    args: MemoryControlSchema,
  }),
  z.strictObject({
    method: z.literal('reviewExperience'),
    args: ExperienceControlSchema,
  }),
  z.strictObject({
    method: z.literal('publishHarnessPolicy'),
    args: PublishHarnessPolicySchema,
  }),
  z.strictObject({
    method: z.literal('selectHarnessPolicy'),
    args: SelectHarnessPolicySchema,
  }),
  z.strictObject({
    method: z.literal('selectCandidate'),
    args: SelectCandidateSchema,
  }),
  z.strictObject({
    method: z.literal('reconcileUserTask'),
    args: z.strictObject({ taskId: id }),
  }),
  z.strictObject({
    method: z.literal('createModelTask'),
    args: CreateModelTaskInputSchema,
  }),
  z.strictObject({ method: z.literal('getModelTaskPlan'), args: id }),
  z.strictObject({ method: z.literal('reconcileModelTask'), args: id }),
  z.strictObject({
    method: z.literal('createTask'),
    args: z.strictObject({
      mode: z.enum(['coding', 'research', 'reasoning', 'general']),
      title: z.string().trim().min(1).max(512).optional(),
      budgetLimit: z.number().int().min(1).max(1_000_000_000_000),
    }),
  }),
  ...(['runTask', 'cancelTask', 'reviseTask', 'getEvents', 'deleteConnection'] as const).map(
    (method) => z.strictObject({ method: z.literal(method), args: id }),
  ),
  z.strictObject({
    method: z.literal('getArtifact'),
    args: z.string().regex(/^[a-f0-9]{64}$/),
  }),
  z.strictObject({
    method: z.literal('attemptCreateAndStartResourceTask'),
    args: CreateAndStartResourceTaskInputSchema,
  }),
  z.strictObject({
    method: z.literal('getTaskModelResources'),
    args: GetTaskModelResourcesInputSchema,
  }),
  z.strictObject({
    method: z.literal('refreshTaskModelResources'),
    args: RefreshTaskModelResourcesInputSchema,
  }),
  z.strictObject({
    method: z.literal('handoffTaskModelResources'),
    args: TaskResourceHandoffInputSchema,
  }),
  z.strictObject({
    method: z.literal('controlTaskArchitecture'),
    args: RuntimeArchitectureControlSchema,
  }),
  z.strictObject({ method: z.literal('initializeModelResources') }),
  z.strictObject({ method: z.literal('listModelResources') }),
  z.strictObject({
    method: z.literal('saveApiConnection'),
    args: SaveApiConnectionInputSchema,
  }),
  z.strictObject({
    method: z.literal('deleteApiConnection'),
    args: ResourceDeleteInputSchema,
  }),
  z.strictObject({
    method: z.literal('saveModelEntry'),
    args: SaveModelEntryInputSchema,
  }),
  z.strictObject({
    method: z.literal('deleteModelEntry'),
    args: ResourceDeleteInputSchema,
  }),
  z.strictObject({
    method: z.literal('importModelEntries'),
    args: ImportModelEntriesInputSchema,
  }),
  z.strictObject({
    method: z.literal('saveRolePool'),
    args: SaveRolePoolInputSchema,
  }),
  z.strictObject({
    method: z.literal('saveResourcePreferences'),
    args: SaveResourcePreferencesInputSchema,
  }),
  z.strictObject({
    method: z.literal('fetchModelCatalog'),
    args: FetchModelCatalogInputSchema,
  }),
  z.strictObject({
    method: z.literal('testModelEntry'),
    args: TestModelEntryInputSchema,
  }),
  z.strictObject({
    method: z.literal('cancelModelEntryTest'),
    args: TestModelEntryInputSchema,
  }),
  z.strictObject({
    method: z.enum(['getSettings', 'exportSettings', 'resetSettings', 'appInfo', 'storageUsage']),
  }),
  z.strictObject({ method: z.literal('desktopUpdate'), args: DesktopUpdateCommandSchema }),
  z.strictObject({
    method: z.literal('openDataDirectory'),
    args: z.strictObject({ target: z.enum(['userData', 'dataDir']) }),
  }),
  z.strictObject({ method: z.literal('clearCache') }),
  z.strictObject({ method: z.literal('notificationSupport') }),
  z.strictObject({
    method: z.literal('showNotification'),
    args: z.strictObject({
      title: z.string().trim().min(1).max(120),
      body: z.string().trim().max(500),
    }),
  }),
  z.strictObject({
    method: z.literal('patchSettings'),
    args: SettingsPatchInputSchema,
  }),
  z.strictObject({ method: z.literal('listConnections') }),
  z.strictObject({ method: z.literal('saveConnection'), args: connection }),
  z.strictObject({
    method: z.literal('testConnection'),
    args: TestConnectionInputSchema,
  }),
  z.strictObject({
    method: z.literal('cancelConnectionTest'),
    args: TestConnectionInputSchema,
  }),
]);

export { isTrustedDocument, rendererCsp } from './renderer-security.js';
import { DocumentCommandSchema } from './document-workbench.js';
import { PaperSelectionSchema } from '../../../../packages/contracts/src/paper-search.js';
import { AgentMdCommandSchema } from '../../../../packages/contracts/src/agent-md.js';
import { ContextSummaryQuery, GlobalMemoryCommandSchema } from '../../../../packages/contracts/src/global-memory.js';
