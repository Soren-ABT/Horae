import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { StdioDaemonClient } from './transport.js';
import { PipeDaemonClient } from './pipe-client.js';
import { CredentialVault } from './vault.js';
import type { DesktopApi, DesktopHostApi } from './types.js';
import { backendTasks, type BackendTaskApi } from './backend-tasks.js';
import { hasUnixControl } from './unix-control.js';
import { endpointPath } from './pipe-server.js';
import { markUpgradeBackup } from '../../storage/src/upgrade-backup-origin.js';
export type { BackendTaskApi } from './backend-tasks.js';
export type * from './types.js';

import { integrationController } from './integration-controller.js';
import { reasoningViewReader } from './reasoning-view-reader.js';

export interface DesktopController extends DesktopApi, DesktopHostApi {
  readonly integrations: import('./integration-controller.js').IntegrationController;
  backendTasks: BackendTaskApi;
  close(): Promise<void>;
  shutdown(): Promise<void>;
  backupForUpdate(destination: string): Promise<void>;
}

interface DesktopControllerOptions {
  dataDir?: string;
  nodePath?: string;
  daemonPath?: string;
  backend?: 'auto' | 'stdio' | 'native';
}

async function connectDesktop(options: DesktopControllerOptions) {
  const nodePath =
    options.nodePath ??
    (hasUnixControl() ? process.execPath : resolve('.tools/node-v24.22.2-win-x64/node.exe'));
  const daemonPath = options.daemonPath ?? resolve('dist/apps/daemon/src/main.js');
  if (!existsSync(nodePath) || !existsSync(daemonPath))
    throw new Error('Runtime unavailable: prepare the project Node runtime and run pnpm build');
  const dataDir = resolve(options.dataDir ?? '.horae/desktop');
  const nativeAvailable =
    options.backend !== 'stdio' &&
    (hasUnixControl() || (await new CredentialVault(dataDir).available()));
  if (options.backend === 'native' && !nativeAvailable) throw new Error('WINDOWS_HOST_UNAVAILABLE');
  const transport = nativeAvailable
    ? await PipeDaemonClient.connect({ nodePath, daemonPath, dataDir })
    : new StdioDaemonClient({ nodePath, daemonPath, dataDir });
  if (transport instanceof StdioDaemonClient) {
    try {
      await transport.ready;
    } catch (error) {
      await transport.close();
      throw error;
    }
  }
  return transport;
}

function userInboxApi(
  transport: Awaited<ReturnType<typeof connectDesktop>>,
): Pick<
  DesktopApi,
  | 'submitUserMessage'
  | 'stopUserTask'
  | 'getUserInbox'
  | 'sessionGoal'
  | 'getUserSubmission'
  | 'applyUserInbox'
  | 'editUserInboxQueue'
> {
  return {
    submitUserMessage: (input) => transport.request('desktop.submitUserMessage', input),
    stopUserTask: (input) => transport.request('desktop.stopUserTask', input),
    getUserInbox: (input) => transport.request('desktop.userInbox', input),
    sessionGoal: (command) =>
      transport.request('desktop.orchestration', { resource: 'goal', command }),
    getUserSubmission: (input) => transport.request('desktop.userSubmission', input),
    applyUserInbox: (input) => transport.request('desktop.applyUserInbox', input),
    editUserInboxQueue: (input) => transport.request('desktop.editUserInboxQueue', input),
  };
}

export async function createDesktopController(
  options: DesktopControllerOptions = {},
): Promise<DesktopController> {
  const transport = await connectDesktop(options);
  const reasoningViews = reasoningViewReader(transport);
  return {
    readDesktop: (input) => transport.request('desktop.read', input),
    integrations: integrationController(transport),
    backendTasks: backendTasks(transport),
    controlTaskArchitecture: (input) => transport.request('desktop.controlTaskArchitecture', input),
    initializeModelResources: () => transport.request('desktop.initializeModelResources'),
    listModelResources: () => transport.request('desktop.listModelResources'),
    handoffTaskModelResources: (input) =>
      transport.request('desktop.handoffTaskModelResources', input),
    getTaskModelResources: (input) => transport.request('desktop.getTaskModelResources', input),
    refreshTaskModelResources: (input) =>
      transport.request('desktop.refreshTaskModelResources', input),
    attemptCreateAndStartResourceTask: (input) =>
      transport.request('desktop.attemptCreateAndStartResourceTask', input),
    saveApiConnection: (input) => transport.request('desktop.saveApiConnection', input),
    deleteApiConnection: (input) => transport.request('desktop.deleteApiConnection', input),
    saveModelEntry: (input) => transport.request('desktop.saveModelEntry', input),
    deleteModelEntry: (input) => transport.request('desktop.deleteModelEntry', input),
    importModelEntries: (input) => transport.request('desktop.importModelEntries', input),
    saveRolePool: (input) => transport.request('desktop.saveRolePool', input),
    saveResourcePreferences: (input) => transport.request('desktop.saveResourcePreferences', input),
    fetchModelCatalog: (input) => transport.request('desktop.fetchModelCatalog', input),
    testModelEntry: (input) => transport.request('desktop.testModelEntry', input),
    cancelModelEntryTest: (input) => transport.request('desktop.cancelModelEntryTest', input),
    getKnowledgeDocument: (input) => transport.request('desktop.getKnowledgeDocument', input),
    prepareAttachments: (input) => transport.request('desktop.prepareAttachments', input),
    prepareRegisteredAttachments: (input) =>
      transport.request('desktop.prepareRegisteredAttachments', input),
    getAttachmentPreparation: (input) =>
      transport.request('desktop.getAttachmentPreparation', input),
    cancelAttachmentPreparation: (input) =>
      transport.request('desktop.cancelAttachmentPreparation', input),
    resumeAttachmentPreparation: (input) =>
      transport.request('desktop.resumeAttachmentPreparation', input),
    revokeUserAttachment: (input) => transport.request('desktop.revokeUserAttachment', input),
    importKnowledgePdfs: (input) => transport.request('desktop.importKnowledgePdfs', input),
    getKnowledgePdfImport: (input) => transport.request('desktop.getKnowledgePdfImport', input),
    listKnowledgePdfImports: (input) =>
      transport.request('desktop.listKnowledgePdfImports', input ?? {}),
    cancelKnowledgePdfImport: (input) =>
      transport.request('desktop.cancelKnowledgePdfImport', input),
    resumeKnowledgePdfImport: (input) =>
      transport.request('desktop.resumeKnowledgePdfImport', input),
    getKnowledgeDocumentTextPage: (input) =>
      transport.request('desktop.getKnowledgeDocumentTextPage', input),
    getKnowledgePdfPage: (input) => transport.request('desktop.getKnowledgePdfPage', input),
    configureUserReasoningPolicy: (input) =>
      transport.request('desktop.configureUserReasoningPolicy', input),
    enableUserResearch: (input) => transport.request('desktop.enableUserResearch', input),
    getUserResearch: (input) => transport.request('desktop.getUserResearch', input),
    proposeUserResearch: (input) => transport.request('desktop.proposeUserResearch', input),
    patchUserResearch: (input) => transport.request('desktop.patchUserResearch', input),
    checkUserResearch: (input) => transport.request('desktop.checkUserResearch', input),
    readUserResearch: (input) => transport.request('desktop.readUserResearch', input),
    getUserResearchSources: (input) => transport.request('desktop.getUserResearchSources', input),
    getUserReasoningPolicy: (input) => transport.request('desktop.getUserReasoningPolicy', input),
    getUserReasoningTriggers: (input) =>
      transport.request('desktop.getUserReasoningTriggers', input),
    startUserReasoning: (input) => reasoningViews.invoke('desktop.startUserReasoning', input),
    getUserReasoning: (input) => reasoningViews.invoke('desktop.getUserReasoning', input),
    getUserReasoningChanges: reasoningViews.changes,
    listUserReasoning: (input) => transport.request('desktop.listUserReasoning', input),
    getUserReasoningHistory: (input) => transport.request('desktop.getUserReasoningHistory', input),
    controlUserReasoning: (input) => reasoningViews.invoke('desktop.controlUserReasoning', input),
    handoffUserReasoning: (input) => reasoningViews.invoke('desktop.handoffUserReasoning', input),
    adoptUserReasoning: (input) => reasoningViews.invoke('desktop.adoptUserReasoning', input),
    queryKnowledgeLibrary: (input) => transport.request('desktop.queryKnowledgeLibrary', input),
    queryNavigationIndex: (input) => transport.request('desktop.queryNavigationIndex', input),
    queryProjectFileNames: (input) => transport.request('desktop.queryProjectFileNames', input),
    queryUserMessages: (input) => transport.request('desktop.queryUserMessages', input),
    openUserMessageSearchSource: (input) =>
      transport.request('desktop.openUserMessageSearchSource', input),
    getUserApprovals: (input) => transport.request('desktop.getUserApprovals', input),
    getApprovalEditPreview: (input) => transport.request('desktop.getApprovalEditPreview', input),
    configureUserApproval: (input) => transport.request('desktop.configureUserApproval', input),
    decideUserApproval: (input) => transport.request('desktop.decideUserApproval', input),
    createAndStartUserTask: (input) => transport.request('desktop.createAndStartUserTask', input),
    attemptCreateAndStartUserTask: (input) =>
      transport.request('desktop.attemptCreateAndStartUserTask', input),
    listNavigation: (input) => transport.request('desktop.listNavigation', input),
    createNavigationProject: (input) => transport.request('desktop.createNavigationProject', input),
    updateNavigationProject: (input) => transport.request('desktop.updateNavigationProject', input),
    deleteNavigationProject: (input) => transport.request('desktop.deleteNavigationProject', input),
    updateConversation: (input) => transport.request('desktop.updateConversation', input),
    saveRunPreset: (input) => transport.request('desktop.saveRunPreset', input),
    getRunPreset: (input) => transport.request('desktop.getRunPreset', input),
    deleteRunPreset: (input) => transport.request('desktop.deleteRunPreset', input),
    updateNavigationPreferences: (input) =>
      transport.request('desktop.updateNavigationPreferences', input),
    configureUserCluster: (input) => transport.request('desktop.configureUserCluster', input),
    disableUserCluster: (input) => transport.request('desktop.disableUserCluster', input),
    userClusterAction: (input) => transport.request('desktop.userClusterAction', input),
    getUserCluster: (input) => transport.request('desktop.userCluster', input),
    listKnowledgeCollections: (input) =>
      transport.request('desktop.listKnowledgeCollections', input ?? {}),
    importKnowledgeCollection: (input) =>
      transport.request('desktop.importKnowledgeCollection', input),
    getKnowledgeCollection: (input) => transport.request('desktop.knowledgeCollection', input),
    bindUserKnowledge: (input) => transport.request('desktop.bindUserKnowledge', input),
    revokeUserKnowledge: (input) => transport.request('desktop.revokeUserKnowledge', input),
    getExecutionEnvironment: () => transport.request('desktop.executionEnvironment'),
    enableUserExecution: (input) => transport.request('desktop.enableUserExecution', input),
    revokeUserExecution: (input) => transport.request('desktop.revokeUserExecution', input),
    enableUserHostExec: (input) => transport.request('desktop.enableUserHostExec', input),
    revokeUserHostExec: (input) => transport.request('desktop.revokeUserHostExec', input),
    getUserHostExec: (input) => transport.request('desktop.userHostExec', input),
    getPermissionState: (input) => transport.request('desktop.getPermissionState', input),
    setPermission: (input) => transport.request('desktop.setPermission', input),
    listChangeSets: (input) => transport.request('desktop.listChangeSets', input),
    getRevisionFile: (input) => transport.request('desktop.getRevisionFile', input),
    getStorageBreakdown: (input) => transport.request('desktop.getStorageBreakdown', input),
    listActivity: (input) => transport.request('desktop.listActivity', input),
    revertChangeSet: (input) => transport.request('desktop.revertChangeSet', input),
    startHostExec: (input) => transport.request('desktop.startHostExec', input),
    cancelHostExec: (input) => transport.request('desktop.hostExecCancel', input),
    hostExecOutput: (input) => transport.request('desktop.hostExecOutput', input),
    startBackgroundJob: (input) => transport.request('desktop.startJob', input),
    stopBackgroundJob: (input) => transport.request('desktop.stopJob', input),
    getUserJobs: (input) => transport.request('desktop.userJobs', input),
    jobTail: (input) => transport.request('desktop.jobTail', input),
    createUserSchedule: (input) => transport.request('desktop.userCreateSchedule', input),
    cancelUserSchedule: (input) => transport.request('desktop.userCancelSchedule', input),
    getUserSchedule: (input) => transport.request('desktop.userSchedule', input),
    scheduledTasks: (input) => transport.request('desktop.scheduledTasks', input),
    scheduledTask: (input) => transport.request('desktop.scheduledTask', input),
    scheduledRuns: (input) => transport.request('desktop.scheduledRuns', input),
    scheduledFailures: (input) => transport.request('desktop.scheduledFailures', input),
    scheduledFailureAck: (input) => transport.request('desktop.scheduledFailureAck', input),
    scheduledTaskCreate: (input) => transport.request('desktop.scheduledTaskCreate', input),
    scheduledTaskUpdate: (input) => transport.request('desktop.scheduledTaskUpdate', input),
    scheduledTaskPause: (input) => transport.request('desktop.scheduledTaskPause', input),
    scheduledTaskResume: (input) => transport.request('desktop.scheduledTaskResume', input),
    scheduledTaskDelete: (input) => transport.request('desktop.scheduledTaskDelete', input),
    scheduledTaskRestore: (input) => transport.request('desktop.scheduledTaskRestore', input),
    scheduledTaskRun: (input) => transport.request('desktop.scheduledTaskRun', input),
    enableUserNetwork: (input) => transport.request('desktop.enableUserNetwork', input),
    getWebSearchSettings: () => transport.request('desktop.getWebSearchSettings'),
    configureWebSearch: (input) => transport.request('desktop.configureWebSearch', input),
    revokeUserNetwork: (input) => transport.request('desktop.revokeUserNetwork', input),
    getUserNetwork: (input) => transport.request('desktop.userNetwork', input),
    startNetFetch: (input) => transport.request('desktop.startNetFetch', input),
    getUserQuestion: (input) => transport.request('desktop.userQuestion', input),
    recordArtifactExport: (input) => transport.request('desktop.artifactExport', input),
    getUserExecutions: (input) => transport.request('desktop.userExecutions', input),
    cancelUserExecution: (input) => transport.request('desktop.cancelUserExecution', input),
    reconcileUserExecution: (input) => transport.request('desktop.reconcileUserExecution', input),
    getExecutionLog: (input) => transport.request('desktop.executionLog', input),
    importProjectSnapshot: (input) => transport.request('desktop.importProjectSnapshot', input),
    enableUserWorkspace: (input) => transport.request('desktop.enableUserWorkspace', input),
    addUserWorkspaceRoot: (input) => transport.request('desktop.addUserWorkspaceRoot', input),
    revokeUserWorkspace: (input) => transport.request('desktop.revokeUserWorkspace', input),
    reviewUserWorkspace: (input) => transport.request('desktop.reviewUserWorkspace', input),
    getUserWorkspace: (input) => transport.request('desktop.userWorkspace', input),
    getUserWorkspaceFile: (input) => transport.request('desktop.userWorkspaceFile', input),
    getProjectSnapshot: (input) => transport.request('desktop.projectSnapshot', input),
    bindUserProject: (input) => transport.request('desktop.bindUserProject', input),
    revokeUserProject: (input) => transport.request('desktop.revokeUserProject', input),
    getSnapshot: () => transport.request('desktop.snapshot'),
    createTask: (input) => transport.request('desktop.createTask', input),
    createModelTask: (input) => transport.request('desktop.createModelTask', input),
    getModelTaskPlan: (taskId) => transport.request('desktop.modelTaskPlan', taskId),
    createUserTask: (input) => transport.request('desktop.createUserTask', input),
    migrateUserTask: (input) => transport.request('desktop.migrateUserTask', input),
    getUserTask: (input) => transport.request('desktop.userTask', input),
    getUserCollaborationStages: (input) =>
      transport.request('desktop.userCollaborationStages', input),
    startUserTask: (input) => transport.request('desktop.startUserTask', input),
    appendUserMessage: (input) => transport.request('desktop.appendUserMessage', input),
    ...userInboxApi(transport),
    pauseUserTask: (input) => transport.request('desktop.pauseUserTask', input),
    resumeUserTask: (input) => transport.request('desktop.resumeUserTask', input),
    getRuntimeLearning: (input) => transport.request('desktop.getRuntimeLearning', input),
    controlMemory: (input) => transport.request('desktop.controlMemory', input),
    reviewExperience: (input) => transport.request('desktop.reviewExperience', input),
    publishHarnessPolicy: (input) => transport.request('desktop.publishHarnessPolicy', input),
    selectHarnessPolicy: (input) => transport.request('desktop.selectHarnessPolicy', input),
    selectCandidate: (input) => transport.request('desktop.selectCandidate', input),
    reconcileUserTask: (input) => transport.request('desktop.reconcileUserTask', input),
    runTask: (taskId) => transport.request('desktop.runTask', taskId),
    reconcileModelTask: (taskId) => transport.request('desktop.reconcileModelTask', taskId),
    cancelTask: (taskId) => transport.request('desktop.cancelTask', taskId),
    reviseTask: (taskId) => transport.request('desktop.reviseTask', taskId),
    getEvents: (taskId) => transport.request('desktop.events', taskId),
    getArtifact: (hash) => transport.request('desktop.artifact', hash),
    listConnections: () => transport.request('desktop.connections'),
    saveConnection: (input) => transport.request('desktop.saveConnection', input),
    testConnection: (input) => transport.request('desktop.testConnection', input),
    cancelConnectionTest: (input) => transport.request('desktop.cancelConnectionTest', input),
    deleteConnection: (id) => transport.request('desktop.deleteConnection', id),
    browserClaim: (input) => transport.request('desktop.browserClaim', input),
    browserSettle: (input) => transport.request('desktop.browserSettle', input),
    onChange: (callback) => transport.onChange(callback),
    close: () => transport.close(),
    backupForUpdate: async (destination) => {
      if (transport instanceof PipeDaemonClient) {
        await transport.request('profile.prepareUpdate', destination);
        await transport.close();
        const path = endpointPath(resolve(options.dataDir ?? '.horae/desktop'));
        const deadline = Date.now() + 18000;
        while (existsSync(path)) {
          if (Date.now() >= deadline) throw new Error('UPDATE_DAEMON_STILL_RUNNING');
          await delay(50);
        }
      } else {
        await transport.request('stopActive');
        await transport.request('backup', destination);
        markUpgradeBackup(destination, resolve(options.dataDir ?? '.horae/desktop'));
        await transport.close();
      }
    },
    shutdown: async () => {
      if (transport instanceof PipeDaemonClient) return transport.shutdown();
      // Explicit stop differs from a normal UI disconnect/drain. If quiescence
      // is unknown, keep the daemon queryable rather than hiding it by closing.
      await transport.request('stopActive');
      await transport.close();
    },
  };
}
