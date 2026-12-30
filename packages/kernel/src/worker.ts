import { RuntimeMutations } from './worker-mutations/runtime.js';
import { LearningMutations } from './worker-mutations/learning.js';
import { UserRunMutations } from './worker-mutations/user-run.js';
import { AttachmentsMutations } from './worker-mutations/attachments.js';
import { DocumentsMutations } from './worker-mutations/documents.js';
import { ResearchMutations } from './worker-mutations/research.js';
import { UserOpenMutations } from './worker-mutations/user-open.js';
import { CollaborationMutations } from './worker-mutations/collaboration.js';
import { PermissionMutations } from './worker-mutations/permission.js';
import { ReasoningMutations } from './worker-mutations/reasoning.js';
import { WorkspaceMutations } from './worker-mutations/workspace.js';
import { KnowledgeMutations } from './worker-mutations/knowledge.js';
import { HostExecMutations } from './worker-mutations/host-exec.js';
import { ScheduledMutations } from './worker-mutations/scheduled.js';
import { NetworkMutations } from './worker-mutations/network.js';
import { ExecutionMutations } from './worker-mutations/execution.js';
import { ReadsRequests } from './worker-endpoints/reads.js';
import { ResourcesRequests } from './worker-endpoints/resources.js';
import { SubagentsRequests } from './worker-endpoints/subagents.js';
import { ModelRequests, recoverChatRequestFailures } from './worker-endpoints/model.js';
import { ContextRequests } from './worker-endpoints/context.js';
import { LearningRequests } from './worker-endpoints/learning.js';
import { EvaluationRequests } from './worker-endpoints/evaluation.js';
import { CollaborationRequests } from './worker-endpoints/collaboration.js';
import { ReasoningRequests } from './worker-endpoints/reasoning.js';
import { ResearchRequests } from './worker-endpoints/research.js';
import { ExecutionRequests } from './worker-endpoints/execution.js';
import { NavigationRequests } from './worker-endpoints/navigation.js';
import { KnowledgeRequests } from './worker-endpoints/knowledge.js';
import { DocumentsRequests } from './worker-endpoints/documents.js';
import { AttachmentsRequests } from './worker-endpoints/attachments.js';
import { HostExecRequests } from './worker-endpoints/host-exec.js';
import { PermissionRequests } from './worker-endpoints/permission.js';
import { WorkspaceRequests } from './worker-endpoints/workspace.js';
import { NetworkRequests } from './worker-endpoints/network.js';
import { McpRequests } from './worker-endpoints/mcp.js';
import { McpAppAuthority } from './mcp-app-authority.js';
import { ExtensionAuthority } from './extensions.js';
import { SkillAuthority } from './skills.js';
import { manageAgentMd } from './agent-md-library.js';
import { manageGlobalMemory } from './global-memory.js';
import { readContextSummary } from './context-summary.js';
import { ExperienceReview } from './experience-review.js';
import { LifecycleHooks } from './lifecycle-hooks.js';
import { extensionTools } from './extension-tools.js';
import { extensionProvider } from './extension-providers.js';
import { stageVideoInput } from './video-input.js';
import { ExtensionRequests } from './worker-endpoints/extensions.js';
import { OrchestrationRequests } from './worker-endpoints/orchestration.js';
import { GoalAuthority } from './session-goal.js';
import { HistoryImportAuthority } from './history-import.js';
import { CompanionAuthority } from './companion-state.js';
import { CompanionRequests } from './worker-endpoints/companion.js';
import { GatewayRequests } from './worker-endpoints/gateway.js';
import { GatewayAuthority } from './gateway-authority.js';
import { ExecutionLocationState } from './execution-location-state.js';
import { HistoryImportRequests } from './worker-endpoints/history-import.js';
import { IdleTicketAuthority } from './idle-ticket.js';
import { WorkboardAuthority } from './workboard.js';
import { TeamMailbox } from './team-mailbox.js';
import { WorkflowRecords } from './workflow-records.js';
import { WorkflowAuthority } from './workflow-authority.js';
import { WorkflowExecution } from './workflow-execution.js';
import { McpRegistry } from './mcp-registry.js';
import { PaperLibrary } from './paper-library.js';
import { McpTaskGrants } from './mcp-task-grants.js';
import { WebSearchAuthority } from './web-search-state.js';
import { ScheduledRequests } from './worker-endpoints/scheduled.js';
import { UserRunRequests } from './worker-endpoints/user-run.js';
import { ControlMutationsRequests } from './worker-endpoints/control-mutations.js';
import { ArtifactsRequests } from './worker-endpoints/artifacts.js';
import { RuntimeRequests } from './worker-endpoints/runtime.js';
import {
  bindWorkerEndpoints,
  type WorkerRequestKind,
  type WorkerEndpoint,
} from './worker-endpoint-types.js';
import {
  bindWorkerMutations,
  type ControlMutationKind,
  type ControlMutationHandler,
  type ControlMutationInput,
} from './worker-mutation-types.js';
import { controlReceipt as readControlReceipt } from './worker-control-receipts.js';
import { readModelTaskPlan } from './worker-model-plan.js';
import { importSessionArchive } from './session-transfer.js';
import { importSessionBundle } from './session-bundle.js';

import { NetOperationAuthority } from './net-operations.js';

import { DesktopReadModel } from './desktop-read.js';
import { applyTaskPlan } from './task-plan-state.js';

import { parentPort, workerData } from 'node:worker_threads';
import { setImmediate as nextEventLoopTurn } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';

import { ArtifactStore, openStore } from '../../storage/src/index.js';
import { Engine } from './engine.js';

import { decideUserTaskOpen } from './user-open.js';
import {
  createAndStartResourceTask,
  decideResourceTaskOpen,
  refreshTaskModelResources,
  handoffTaskModelResources,
} from './task-resource-open.js';

import { ApprovalAuthority } from './approval-state.js';
import { ApprovalReviews } from './approval-review.js';
import { workspaceLanguageSource } from './workspace-language-source.js';
import { AutomaticApprovalReviews } from './automatic-approval-reviews.js';
import { NavigationAuthority } from './navigation-state.js';
import { ModelResourceAuthority } from './model-resources.js';

import { ResourceQuotaAuthority } from './resource-quota.js';

const port = parentPort;
if (!port) throw new Error('State actor requires a parent channel');
const data = workerData as { dataDir: string; leaseMs: number };
if (!Number.isInteger(data.leaseMs) || data.leaseMs < 250 || data.leaseMs > 60000)
  throw new Error('Invalid owner lease');
const store = openStore(data.dataDir);
const artifacts = new ArtifactStore(data.dataDir);
const ownerId = randomUUID();
const owner = { id: ownerId, epoch: store.claimOwner(ownerId, Date.now(), data.leaseMs) };
const engine = new Engine(store, artifacts, owner);
const network = new NetOperationAuthority(store, artifacts, owner);
const webSearch = new WebSearchAuthority(store, owner, (id) => engine.view(id).task);
network.recover();
const navigation = new NavigationAuthority(store, artifacts, owner);
const desktopRead = new DesktopReadModel(store, {
  view: (taskId) => engine.selectedTaskView(taskId),
  preset: (input) => navigation.presetGet(input),
});
const resources = new ModelResourceAuthority(store, artifacts);
const approvals = new ApprovalAuthority(store, { task: (taskId) => engine.view(taskId).task });
const approvalWrite = <T>(action: () => T) =>
  store.transaction(() => {
    store.assertOwner(owner.id, owner.epoch, Date.now());
    return action();
  });
const approvalReviews = new ApprovalReviews(store, artifacts, approvals, (review) => {
  const { runId } = createAndStartResourceTask(
    engine,
    navigation,
    {
      taskId: review.taskId,
      requestId: review.taskId,
      goal: review.goal,
      mode: 'general',
      pinnedModelEntryId: review.modelEntryId,
      strategy: 'SINGLE',
      extraReview: false,
      autoReasoning: false,
      runMaxSteps: 1,
    },
    approvals,
    resources,
    'APPROVAL_REVIEW',
  );
  return runId;
});
const automaticReviews = new AutomaticApprovalReviews(
  store,
  approvalReviews,
  approvals,
  engine.userApprovalDecide.bind(engine),
);
const resourceQuota = new ResourceQuotaAuthority(store, resources);
engine.recoverUserRuns();
resources.ensureConversationDefaults();
let publishedSequence = (
  store.db.prepare('SELECT COALESCE(MAX(seq),0) AS seq FROM events').get() as { seq: number }
).seq;
const controlReceipt = (raw: unknown) => readControlReceipt(store, raw);
const modelTaskPlan = (taskId: string) => readModelTaskPlan(store, taskId);
let closed = false;
const heartbeat = setInterval(
  () => {
    if (closed) return;
    try {
      if (!store.heartbeat(owner.id, owner.epoch, Date.now(), data.leaseMs)) {
        throw new Error('OWNER_LEASE_LOST');
      }
    } catch (error) {
      clearInterval(heartbeat);
      closed = true;
      store.close();
      port.close();
      throw error;
    }
  },
  Math.max(50, Math.floor(data.leaseMs / 3)),
);

const mutations: Record<ControlMutationKind, ControlMutationHandler> = {
  ...bindWorkerMutations(RuntimeMutations, {
    applyTaskPlan: (input) => applyTaskPlan(store, engine.userStart.bind(engine), input),
    resourceTaskOpen: (input: unknown) =>
      decideResourceTaskOpen(store, engine, navigation, input, approvals, resources, owner),
    refreshTaskResources: (input: unknown) =>
      refreshTaskModelResources(store, artifacts, engine, resources, input),
    handoffTaskResources: (input: unknown) =>
      handoffTaskModelResources(store, artifacts, engine, resources, input),
    engine: { runtimeControl: engine.runtimeControl.bind(engine) },
  }),
  ...bindWorkerMutations(LearningMutations, {
    engine: {
      userExperience: engine.userExperience.bind(engine),
      userMemoryControl: engine.userMemoryControl.bind(engine),
      userPublishPolicy: engine.userPublishPolicy.bind(engine),
      userSelectPolicy: engine.userSelectPolicy.bind(engine),
    },
  }),
  ...bindWorkerMutations(UserRunMutations, {
    engine: {
      userSelectCandidate: engine.userSelectCandidate.bind(engine),
      userStart: engine.userStart.bind(engine),
      userSubmitMessage: engine.userSubmitMessage.bind(engine),
      userStop: engine.userStop.bind(engine),
      userInboxResume: engine.userInboxResume.bind(engine),
      userInboxEditQueue: engine.userInboxEditQueue.bind(engine),
      userAppend: engine.userAppend.bind(engine),
      userPause: engine.userPause.bind(engine),
      userResume: engine.userResume.bind(engine),
      userGet: engine.userGet.bind(engine),
      view: engine.view.bind(engine),
    },
  }),
  ...bindWorkerMutations(AttachmentsMutations, {
    engine: {
      attachmentIntakeBegin: engine.attachmentIntakeBegin.bind(engine),
      attachmentIntakeFromRegistered: engine.attachmentIntakeFromRegistered.bind(engine),
      attachmentIntakeClaim: engine.attachmentIntakeClaim.bind(engine),
      attachmentIntakeCaptured: engine.attachmentIntakeCaptured.bind(engine),
      attachmentIntakeParserStarted: engine.attachmentIntakeParserStarted.bind(engine),
      attachmentIntakeParsed: engine.attachmentIntakeParsed.bind(engine),
      attachmentIntakeSourceFailed: engine.attachmentIntakeSourceFailed.bind(engine),
      attachmentIntakeComplete: engine.attachmentIntakeComplete.bind(engine),
      attachmentIntakeRequestCancel: engine.attachmentIntakeRequestCancel.bind(engine),
      attachmentIntakeSettle: engine.attachmentIntakeSettle.bind(engine),
      attachmentIntakeResume: engine.attachmentIntakeResume.bind(engine),
      userRevokeAttachment: engine.userRevokeAttachment.bind(engine),
    },
  }),
  ...bindWorkerMutations(DocumentsMutations, {
    engine: {
      pdfImportBegin: engine.pdfImportBegin.bind(engine),
      pdfImportClaim: engine.pdfImportClaim.bind(engine),
      pdfImportCaptured: engine.pdfImportCaptured.bind(engine),
      pdfImportParserStarted: engine.pdfImportParserStarted.bind(engine),
      pdfImportParsed: engine.pdfImportParsed.bind(engine),
      pdfImportComplete: engine.pdfImportComplete.bind(engine),
      pdfImportRequestCancel: engine.pdfImportRequestCancel.bind(engine),
      pdfImportSettle: engine.pdfImportSettle.bind(engine),
      pdfImportResume: engine.pdfImportResume.bind(engine),
    },
  }),
  ...bindWorkerMutations(ResearchMutations, {
    engine: {
      userEnableResearch: engine.userEnableResearch.bind(engine),
      userProposeResearch: engine.userProposeResearch.bind(engine),
      userPatchResearch: engine.userPatchResearch.bind(engine),
      userCheckResearch: engine.userCheckResearch.bind(engine),
    },
  }),
  ...bindWorkerMutations(UserOpenMutations, {
    userTaskOpen: (input: unknown) =>
      decideUserTaskOpen(store, engine, navigation, input, approvals),
    importSessionArchive: (input: unknown) =>
      importSessionArchive(store, artifacts, engine, navigation, approvals, resources, input),
    importSessionBundle: (input: unknown) =>
      importSessionBundle({ store, artifacts, engine, navigation, approvals, resources }, input),
    engine: {
      userCreate: engine.userCreate.bind(engine),
      userMigrate: engine.userMigrate.bind(engine),
    },
  }),
  ...bindWorkerMutations(CollaborationMutations, {
    engine: {
      userClusterConfigure: engine.userClusterConfigure.bind(engine),
      userClusterDisable: engine.userClusterDisable.bind(engine),
      userClusterAction: engine.userClusterAction.bind(engine),
    },
  }),
  ...bindWorkerMutations(PermissionMutations, {
    engine: {
      userApprovalConfigure: engine.userApprovalConfigure.bind(engine),
      userApprovalDecide: engine.userApprovalDecide.bind(engine),
      userSetPermission: engine.userSetPermission.bind(engine),
    },
  }),
  ...bindWorkerMutations(ReasoningMutations, {
    engine: {
      userReasoningStart: engine.userReasoningStart.bind(engine),
      userReasoningControl: engine.userReasoningControl.bind(engine),
      userReasoningHandoff: engine.userReasoningHandoff.bind(engine),
      userReasoningAdopt: engine.userReasoningAdopt.bind(engine),
      userReasoningPolicyConfigure: engine.userReasoningPolicyConfigure.bind(engine),
    },
  }),
  ...bindWorkerMutations(WorkspaceMutations, {
    engine: {
      userBindProject: engine.userBindProject.bind(engine),
      userRevokeProject: engine.userRevokeProject.bind(engine),
      userEnableWorkspace: engine.userEnableWorkspace.bind(engine),
      userAddWorkspaceRoot: engine.userAddWorkspaceRoot.bind(engine),
      userRevokeWorkspace: engine.userRevokeWorkspace.bind(engine),
      userReviewWorkspace: engine.userReviewWorkspace.bind(engine),
      userRevertChangeSet: engine.userRevertChangeSet.bind(engine),
      userRewindSession: engine.userRewindSession.bind(engine),
    },
  }),
  ...bindWorkerMutations(KnowledgeMutations, {
    engine: {
      userBindKnowledge: engine.userBindKnowledge.bind(engine),
      userRevokeKnowledge: engine.userRevokeKnowledge.bind(engine),
    },
  }),
  ...bindWorkerMutations(HostExecMutations, {
    engine: {
      userEnableHostExec: engine.userEnableHostExec.bind(engine),
      userRevokeHostExec: engine.userRevokeHostExec.bind(engine),
    },
  }),
  ...bindWorkerMutations(ScheduledMutations, {
    engine: {
      userCreateSchedule: engine.userCreateSchedule.bind(engine),
      userCancelSchedule: engine.userCancelSchedule.bind(engine),
    },
  }),
  ...bindWorkerMutations(NetworkMutations, {
    engine: {
      userEnableNetwork: engine.userEnableNetwork.bind(engine),
      userRevokeNetwork: engine.userRevokeNetwork.bind(engine),
    },
  }),
  ...bindWorkerMutations(ExecutionMutations, {
    engine: {
      userEnableExecution: engine.userEnableExecution.bind(engine),
      userRevokeExecution: engine.userRevokeExecution.bind(engine),
      userCancelExecution: engine.userCancelExecution.bind(engine),
      executionPending: engine.executionPending.bind(engine),
      view: engine.view.bind(engine),
    },
  }),
};
function applyControlMutation(kind: ControlMutationKind, input: ControlMutationInput): unknown {
  return mutations[kind](input);
}
const workflowRecords = new WorkflowRecords(store, artifacts);
const gateway = new GatewayAuthority(store, approvalWrite, owner.epoch);
const executionLocations = new ExecutionLocationState(
  store,
  approvalWrite,
  engine.projectRegister.bind(engine),
  navigation,
);
const workflow = new WorkflowAuthority(
  workflowRecords,
  approvalWrite,
  gateway.schedule.bind(gateway),
);
const endpoints: Record<WorkerRequestKind, WorkerEndpoint> = {
  'execution.location': (raw) => executionLocations.handle(raw),
  'execution.locationSnapshot': (raw) => executionLocations.snapshot(raw),
  ...bindWorkerEndpoints(GatewayRequests, { gateway }),
  ...bindWorkerEndpoints(CompanionRequests, {
    companion: new CompanionAuthority(store, artifacts, approvalWrite, engine),
  }),
  ...bindWorkerEndpoints(HistoryImportRequests, {
    history: new HistoryImportAuthority(
      { store, artifacts, engine, navigation, approvals, resources },
      approvalWrite,
    ),
  }),
  ...bindWorkerEndpoints(OrchestrationRequests, {
    goals: new GoalAuthority(store, approvalWrite, engine),
    idle: new IdleTicketAuthority(store, approvalWrite, engine),
    board: new WorkboardAuthority(store, artifacts, approvalWrite),
    team: new TeamMailbox(store, artifacts, approvalWrite, engine),
    workflow,
    workflowExecution: new WorkflowExecution(
      workflowRecords,
      workflow.schedules,
      approvalWrite,
      owner.epoch,
      engine,
    ),
  }),
  ...bindWorkerEndpoints(ReadsRequests, {
    store,
    artifacts,
    owner,
    desktopRead: { read: desktopRead.read.bind(desktopRead) },
    network: { releasedIds: network.releasedIds.bind(network) },
    controlReceipt,
    engine: {
      command: engine.command.bind(engine),
      userNextTurn: engine.userNextTurn.bind(engine),
      userInboxApply: engine.userInboxApply.bind(engine),
      userInboxYield: engine.userInboxYield.bind(engine),
      userToolNext: engine.userToolNext.bind(engine),
      userToolBatch: engine.userToolBatch.bind(engine),
      userToolResult: engine.userToolResult.bind(engine),
      userToolPending: engine.userToolPending.bind(engine),
      executionLog: engine.executionLog.bind(engine),
      recordArtifactExport: engine.recordArtifactExport.bind(engine),
      userQuestionGet: engine.userQuestionGet.bind(engine),
      userGet: engine.userGet.bind(engine),
      userSubmissionGet: engine.userSubmissionGet.bind(engine),
      queryUserMessages: engine.queryUserMessages.bind(engine),
      openUserMessageSearchSource: engine.openUserMessageSearchSource.bind(engine),
      view: engine.view.bind(engine),
      list: engine.list.bind(engine),
    },
  }),
  ...bindWorkerEndpoints(ResourcesRequests, {
    store,
    owner,
    resources: {
      migrateLegacy: resources.migrateLegacy.bind(resources),
      catalog: resources.catalog.bind(resources),
      api: resources.api.bind(resources),
      model: resources.model.bind(resources),
      saveApi: resources.saveApi.bind(resources),
      deleteApi: resources.deleteApi.bind(resources),
      saveModel: resources.saveModel.bind(resources),
      deleteModel: resources.deleteModel.bind(resources),
      importModels: resources.importModels.bind(resources),
      savePool: resources.savePool.bind(resources),
      savePreferences: resources.savePreferences.bind(resources),
      materialize: resources.materialize.bind(resources),
      snapshot: resources.snapshot.bind(resources),
      credential: resources.credential.bind(resources),
      referencedCredential: resources.referencedCredential.bind(resources),
      retiredCredentials: resources.retiredCredentials.bind(resources),
      connection: resources.connection.bind(resources),
      markTest: resources.markTest.bind(resources),
      legacySaved: resources.legacySaved.bind(resources),
    },
    resourceQuota: {
      acquire: resourceQuota.acquire.bind(resourceQuota),
      settleExternal: resourceQuota.settleExternal.bind(resourceQuota),
      cooldown: resourceQuota.cooldown.bind(resourceQuota),
      retry: resourceQuota.retry.bind(resourceQuota),
    },
    controlReceipt,
  }),
  ...bindWorkerEndpoints(SubagentsRequests, {
    engine: {
      userFork: engine.userFork.bind(engine),
      userSubagents: engine.userSubagents.bind(engine),
      userSubagent: engine.userSubagent.bind(engine),
      userSubagentCurrent: engine.userSubagentCurrent.bind(engine),
      userSubagentSettle: engine.userSubagentSettle.bind(engine),
    },
  }),
  ...bindWorkerEndpoints(ModelRequests, {
    store,
    artifacts,
    owner,
    controlReceipt,
    modelTaskPlan,
    dataDir: data.dataDir,
    engine: {
      modelPrepare: engine.modelPrepare.bind(engine),
      modelRelease: engine.modelRelease.bind(engine),
      modelGet: engine.modelGet.bind(engine),
      modelUnknown: engine.modelUnknown.bind(engine),
      modelResult: engine.modelResult.bind(engine),
      command: engine.command.bind(engine),
      view: engine.view.bind(engine),
    },
  }),
  ...bindWorkerEndpoints(ContextRequests, {
    engine: {
      contextNext: engine.contextNext.bind(engine),
      contextRendered: engine.contextRendered.bind(engine),
      contextObserve: engine.contextObserve.bind(engine),
      contextFail: engine.contextFail.bind(engine),
    },
  }),
  ...bindWorkerEndpoints(LearningRequests, {
    store,
    artifacts,
    engine: {
      memoryMaintenanceNext: engine.memoryMaintenanceNext.bind(engine),
      userRuntimeLearning: engine.userRuntimeLearning.bind(engine),
    },
  }),
  ...bindWorkerEndpoints(EvaluationRequests, {
    store,
    artifacts,
    engine: { userGet: engine.userGet.bind(engine), userStop: engine.userStop.bind(engine) },
  }),
  ...bindWorkerEndpoints(CollaborationRequests, {
    engine: {
      clusterNext: engine.clusterNext.bind(engine),
      clusterObserve: engine.clusterObserve.bind(engine),
      userCluster: engine.userCluster.bind(engine),
      userCollaborationStages: engine.userCollaborationStages.bind(engine),
    },
  }),
  ...bindWorkerEndpoints(ReasoningRequests, {
    engine: {
      userReasoningGet: engine.userReasoningGet.bind(engine),
      userReasoningList: engine.userReasoningList.bind(engine),
      userReasoningHistory: engine.userReasoningHistory.bind(engine),
      userReasoningPolicyGet: engine.userReasoningPolicyGet.bind(engine),
      userReasoningTriggers: engine.userReasoningTriggers.bind(engine),
    },
  }),
  ...bindWorkerEndpoints(ResearchRequests, {
    engine: {
      userGetResearch: engine.userGetResearch.bind(engine),
      userReadResearch: engine.userReadResearch.bind(engine),
      userResearchSources: engine.userResearchSources.bind(engine),
    },
  }),
  ...bindWorkerEndpoints(ExecutionRequests, {
    engine: {
      executionEnvironmentRegister: engine.executionEnvironmentRegister.bind(engine),
      programTool: engine.programTool.bind(engine),
      programActive: engine.programActive.bind(engine),
      executionPending: engine.executionPending.bind(engine),
      executionClaim: engine.executionClaim.bind(engine),
      executionObserve: engine.executionObserve.bind(engine),
      userExecutions: engine.userExecutions.bind(engine),
    },
  }),
  ...bindWorkerEndpoints(NavigationRequests, {
    store,
    owner,
    navigation: {
      list: navigation.list.bind(navigation),
      query: navigation.query.bind(navigation),
      presetGet: navigation.presetGet.bind(navigation),
      projectCreate: navigation.projectCreate.bind(navigation),
      projectUpdate: navigation.projectUpdate.bind(navigation),
      projectDelete: navigation.projectDelete.bind(navigation),
      conversationUpdate: navigation.conversationUpdate.bind(navigation),
      presetSave: navigation.presetSave.bind(navigation),
      presetDelete: navigation.presetDelete.bind(navigation),
      preferencesUpdate: navigation.preferencesUpdate.bind(navigation),
    },
    controlReceipt,
  }),
  ...bindWorkerEndpoints(KnowledgeRequests, {
    store,
    artifacts,
    owner,
    controlReceipt,
    engine: {
      knowledgeGet: engine.knowledgeGet.bind(engine),
      knowledgeList: engine.knowledgeList.bind(engine),
      knowledgeRegister: engine.knowledgeRegister.bind(engine),
    },
  }),
  ...bindWorkerEndpoints(DocumentsRequests, {
    engine: {
      knowledgeDocument: engine.knowledgeDocument.bind(engine),
      pdfImportGet: engine.pdfImportGet.bind(engine),
      pdfImportList: engine.pdfImportList.bind(engine),
      pdfImportInspect: engine.pdfImportInspect.bind(engine),
      knowledgeDocumentTextPage: engine.knowledgeDocumentTextPage.bind(engine),
      knowledgePdfPageDescriptor: engine.knowledgePdfPageDescriptor.bind(engine),
    },
  }),
  ...bindWorkerEndpoints(AttachmentsRequests, {
    engine: {
      attachmentIntakeGet: engine.attachmentIntakeGet.bind(engine),
      attachmentIntakeList: engine.attachmentIntakeList.bind(engine),
      attachmentIntakeInspect: engine.attachmentIntakeInspect.bind(engine),
      userAttachmentsGet: engine.userAttachmentsGet.bind(engine),
    },
  }),
  ...bindWorkerEndpoints(HostExecRequests, {
    engine: {
      userHostExecGet: engine.userHostExecGet.bind(engine),
      hostExecStart: engine.hostExecStart.bind(engine),
      hostExecOutput: engine.hostExecOutput.bind(engine),
      hostExecCancel: engine.hostExecCancel.bind(engine),
      userStartJob: engine.userStartJob.bind(engine),
      userJobs: engine.userJobs.bind(engine),
      userJobTail: engine.userJobTail.bind(engine),
      userJobStop: engine.userJobStop.bind(engine),
    },
  }),
  ...bindWorkerEndpoints(PermissionRequests, {
    engine: {
      userPermissionGet: engine.userPermissionGet.bind(engine),
      userApprovalEditPreview: engine.userApprovalEditPreview.bind(engine),
      userApprovalList: engine.userApprovalList.bind(engine),
    },
  }),
  ...bindWorkerEndpoints(WorkspaceRequests, {
    store,
    owner,
    controlReceipt,
    engine: {
      userListChangeSets: engine.userListChangeSets.bind(engine),
      userRevisionFile: engine.userRevisionFile.bind(engine),
      userStorageBreakdown: engine.userStorageBreakdown.bind(engine),
      userListActivity: engine.userListActivity.bind(engine),
      projectList: engine.projectList.bind(engine),
      projectGet: engine.projectGet.bind(engine),
      queryProjectFileNames: engine.queryProjectFileNames.bind(engine),
      userWorkspaceGet: engine.userWorkspaceGet.bind(engine),
      userWorkspaceFile: engine.userWorkspaceFile.bind(engine),
      projectRegister: engine.projectRegister.bind(engine),
    },
  }),
  ...bindWorkerEndpoints(NetworkRequests, {
    network: {
      prepare: network.prepare.bind(network),
      release: network.release.bind(network),
      settle: network.settle.bind(network),
      inspect: network.inspect.bind(network),
    },
    search: webSearch,
    engine: { userNetworkGet: engine.userNetworkGet.bind(engine) },
  }),
  ...bindWorkerEndpoints(McpRequests, {
    mcp: new McpRegistry(store, owner),
    papers: new PaperLibrary(store, artifacts, owner),
    grants: new McpTaskGrants(store, owner, (id) => engine.view(id).task),
    apps: new McpAppAuthority(store, owner, (id) => engine.view(id).task),
  }),
  ...bindWorkerEndpoints(ExtensionRequests, {
    globalMemory: (raw) => approvalWrite(() => manageGlobalMemory(store, artifacts, raw)),
    contextSummary: (raw) => readContextSummary(store, artifacts, raw),
    agentMd: (raw) => manageAgentMd(store, artifacts, raw),
    extensions: new ExtensionAuthority(store, artifacts, owner),
    skills: new SkillAuthority(store, artifacts, owner, (id) => engine.view(id).task),
    experienceReview: new ExperienceReview(store, artifacts, (id) => engine.view(id).task),
    hooks: new LifecycleHooks(store, artifacts, owner, (id) => engine.view(id).task),
    tools: (raw) => extensionTools(store, artifacts, raw),
    provider: (raw) => extensionProvider(store, artifacts, raw),
    stageVideo: (raw) => stageVideoInput(store, artifacts, owner, raw),
  }),
  ...bindWorkerEndpoints(ScheduledRequests, {
    engine: {
      userGetSchedule: engine.userGetSchedule.bind(engine),
      scheduledList: engine.scheduledList.bind(engine),
      scheduledGet: engine.scheduledGet.bind(engine),
      scheduledCreate: engine.scheduledCreate.bind(engine),
      scheduledUpdate: engine.scheduledUpdate.bind(engine),
      scheduledPause: engine.scheduledPause.bind(engine),
      scheduledResume: engine.scheduledResume.bind(engine),
      scheduledDelete: engine.scheduledDelete.bind(engine),
      scheduledRestore: engine.scheduledRestore.bind(engine),
      scheduledRunNow: engine.scheduledRunNow.bind(engine),
      scheduledRuns: engine.scheduledRuns.bind(engine),
      scheduledFailures: engine.scheduledFailures.bind(engine),
      scheduledFailureAck: engine.scheduledFailureAck.bind(engine),
      scheduledBindThread: engine.scheduledBindThread.bind(engine),
      scheduledTick: engine.scheduledTick.bind(engine),
      scheduledPending: engine.scheduledPending.bind(engine),
      scheduledReconcile: engine.scheduledReconcile.bind(engine),
      scheduledRunDispatched: engine.scheduledRunDispatched.bind(engine),
      scheduledRunRunning: engine.scheduledRunRunning.bind(engine),
      scheduledRunSettle: engine.scheduledRunSettle.bind(engine),
    },
  }),
  ...bindWorkerEndpoints(UserRunRequests, {
    engine: { userInboxGet: engine.userInboxGet.bind(engine) },
  }),
  ...bindWorkerEndpoints(ControlMutationsRequests, {
    store,
    owner,
    controlReceipt,
    applyControlMutation,
    engine: {
      userApprovalDecide: engine.userApprovalDecide.bind(engine),
      userApprovalList: engine.userApprovalList.bind(engine),
      userSubmissionGet: engine.userSubmissionGet.bind(engine),
    },
  }),
  ...bindWorkerEndpoints(ArtifactsRequests, {
    store,
    artifacts,
    engine: {
      coordinationArtifactReferenced: engine.coordinationArtifactReferenced.bind(engine),
      clusterArtifactReferenced: engine.clusterArtifactReferenced.bind(engine),
      projectArtifactReferenced: engine.projectArtifactReferenced.bind(engine),
      executionArtifactReferenced: engine.executionArtifactReferenced.bind(engine),
      knowledgeArtifactReferenced: engine.knowledgeArtifactReferenced.bind(engine),
      workspaceArtifactReferenced: engine.workspaceArtifactReferenced.bind(engine),
    },
  }),
  ...bindWorkerEndpoints(RuntimeRequests, {
    workspaceLanguageSource: (input) => workspaceLanguageSource(store, input),
    approvalReviews: {
      start: (input) => approvalWrite(() => approvalReviews.start(input)),
      get: (input) => approvalWrite(() => approvalReviews.get(input)),
    },
    automaticReviews: {
      policy: (input) => automaticReviews.policy(input),
      configure: (input) => approvalWrite(() => automaticReviews.configure(input)),
      enabled: () => automaticReviews.enabled(),
      tick: () => approvalWrite(() => automaticReviews.tick()),
    },
    engine: {
      runtimeControl: engine.runtimeControl.bind(engine),
      userGet: engine.userGet.bind(engine),
      runtimeError: engine.runtimeError.bind(engine),
    },
  }),
  ready: () => true,
  info: () => ({
    node: process.version,
    sqlite: store.sqliteVersion,
    ownerEpoch: owner.epoch,
    protocolVersion: 1,
  }),
  backup: (payload?: unknown) => store.backup(String(payload)),
  close: () => {
    clearInterval(heartbeat);
    store.releaseOwner(owner.id, owner.epoch);
    store.close();
    closed = true;
    return true;
  },
};
let queue = recoverChatRequestFailures(store, endpoints['model.result']);
let nextYield = performance.now() + 25;
port.on('message', (message: { id: string; kind: string; payload?: unknown }) => {
  queue = queue.then(async () => {
    try {
      // A burst of queued requests must leave time for the ownership heartbeat.
      if (performance.now() >= nextYield) {
        await nextEventLoopTurn();
        nextYield = performance.now() + 25;
      }
      if (closed) throw new Error('ACTOR_STOPPED');
      let result: unknown;
      if (!Object.hasOwn(endpoints, message.kind)) throw new Error('UNKNOWN_REQUEST');
      result = await endpoints[message.kind as WorkerRequestKind](message.payload);
      if (!closed) {
        engine.advanceRuntimeSwitches();
        const sequence = (
          store.db.prepare('SELECT COALESCE(MAX(seq),0) AS seq FROM events').get() as {
            seq: number;
          }
        ).seq;
        if (sequence !== publishedSequence) {
          publishedSequence = sequence;
          port.postMessage({ eventSequence: sequence });
        }
      }
      port.postMessage({ id: message.id, result });
    } catch (error) {
      const code =
        typeof error === 'object' && error !== null && 'code' in error
          ? String(error.code)
          : 'HARNESS_ERROR';
      port.postMessage({
        id: message.id,
        error: { code, message: error instanceof Error ? error.message : String(error) },
      });
    }
  });
});
