import { contextBridge, ipcRenderer, webUtils } from 'electron';
import type {
  DesktopEnvelope,
  DesktopInvokeError,
} from '../../../../packages/contracts/src/desktop-envelope.js';
import type { DesktopEvent } from '../../../../packages/contracts/src/desktop-events.js';
// Runtime channel names come from the zod-free module on purpose: importing them
// from `desktop-events.js` pulls `zod` into this sandboxed bundle, and the whole
// preload script then fails to load with "module not found: zod".
import {
  HORAE_CHANGED_CHANNEL,
  HORAE_EVENT_CHANNEL,
  HORAE_INVOKE_CHANNEL,
} from '../../../../packages/contracts/src/desktop-channels.js';
import type { DesktopBridgeApi } from '../shared/types.js';

const invoke = (method: string, args?: unknown): Promise<DesktopEnvelope> =>
  ipcRenderer.invoke(HORAE_INVOKE_CHANNEL, args === undefined ? { method } : { method, args });

// Only a native drop can supply local paths. The renderer receives no path and
// can consume the selection once, during the drop event.
let droppedPaths: string[] | undefined;
window.addEventListener(
  'drop',
  (event) => {
    if (
      !event.isTrusted ||
      !(event.target instanceof Element) ||
      !event.target.closest('[data-horae-attachment-drop]')
    )
      return;
    const files = event.dataTransfer?.files;
    if (!files?.length || files.length > 16) return;
    const paths = Array.from(files, (file) => webUtils.getPathForFile(file)).filter(Boolean);
    if (paths.length !== files.length) return;
    droppedPaths = paths;
    setTimeout(() => {
      if (droppedPaths === paths) droppedPaths = undefined;
    }, 0);
  },
  true,
);
function readBootstrapSettings(): Record<string, unknown> {
  const prefix = '--horae-settings=';
  const argument = process.argv.find((value) => value.startsWith(prefix));
  if (!argument) return {};
  try {
    const parsed = JSON.parse(decodeURIComponent(argument.slice(prefix.length))) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

const api: DesktopBridgeApi = {
  paperCards: (input) => invoke('paperCards', input),
  paperCardHeaders: (input) => invoke('paperCardHeaders', input),
  savePaper: (input) => invoke('savePaper', input),
  attachPaperPdf: (input) => invoke('attachPaperPdf', input),
  documentWorkbench: (input) => invoke('documentWorkbench', input),
  checkPaper: (input) => invoke('checkPaper', input),
  mcpServers: () => invoke('mcpServers'),
  skillProfile: () => invoke('skillProfile'),
  skillCatalog: (input) => invoke('skillCatalog', input),
  activateSkill: (input) => invoke('activateSkill', input),
  deactivateSkill: (input) => invoke('deactivateSkill', input),
  agentMd: (command) => invoke('agentMd', command),
  globalMemory: (command) => invoke('globalMemory', command),
  contextSummary: (input) => invoke('contextSummary', input),
  saveMcpServer: (input) => invoke('saveMcpServer', input),
  disableMcpServer: (input) => invoke('disableMcpServer', input),
  refreshMcpServer: (input) => invoke('refreshMcpServer', input),
  authorizeMcpServer: (input) => invoke('authorizeMcpServer', input),
  mcpAuthorization: (serverId) => invoke('mcpAuthorization', { serverId }),
  mcpTaskGrants: (taskId) => invoke('mcpTaskGrants', { taskId }),
  changeMcpGrant: (input) => invoke('changeMcpGrant', input),
  readDesktop: (input) => invoke('readDesktop', input),
  bootstrapSettings: readBootstrapSettings(),
  controlTaskArchitecture: (input) => invoke('controlTaskArchitecture', input),
  handoffTaskModelResources: (input) => invoke('handoffTaskModelResources', input),
  getTaskModelResources: (input) => invoke('getTaskModelResources', input),
  refreshTaskModelResources: (input) => invoke('refreshTaskModelResources', input),
  attemptCreateAndStartResourceTask: (input) => invoke('attemptCreateAndStartResourceTask', input),
  initializeModelResources: () => invoke('initializeModelResources'),
  listModelResources: () => invoke('listModelResources'),
  saveApiConnection: (input) => invoke('saveApiConnection', input),
  deleteApiConnection: (input) => invoke('deleteApiConnection', input),
  saveModelEntry: (input) => invoke('saveModelEntry', input),
  deleteModelEntry: (input) => invoke('deleteModelEntry', input),
  importModelEntries: (input) => invoke('importModelEntries', input),
  saveRolePool: (input) => invoke('saveRolePool', input),
  saveResourcePreferences: (input) => invoke('saveResourcePreferences', input),
  fetchModelCatalog: (input) => invoke('fetchModelCatalog', input),
  testModelEntry: (input) => invoke('testModelEntry', input),
  cancelModelEntryTest: (input) => invoke('cancelModelEntryTest', input),
  prepareAttachments: ({ requestId, source }) => {
    if (source !== 'drop') return invoke('prepareAttachments', { requestId });
    const filePaths = droppedPaths;
    droppedPaths = undefined;
    if (filePaths) return invoke('prepareDroppedAttachments', { requestId, filePaths });
    return Promise.resolve({
      ok: false,
      error: {
        code: 'ATTACHMENT_DROP_UNREADABLE',
        message: '无法读取拖入的文件，请重新拖入或选择文件。',
      },
    });
  },
  prepareRegisteredAttachments: (input) => invoke('prepareRegisteredAttachments', input),
  getAttachmentPreparation: (input) => invoke('getAttachmentPreparation', input),
  cancelAttachmentPreparation: (input) => invoke('cancelAttachmentPreparation', input),
  resumeAttachmentPreparation: (input) => invoke('resumeAttachmentPreparation', input),
  revokeUserAttachment: (input) => invoke('revokeUserAttachment', input),
  getKnowledgeDocument: (input) => invoke('getKnowledgeDocument', input),
  importKnowledgePdfs: (input) => invoke('importKnowledgePdfs', input),
  getKnowledgePdfImport: (input) => invoke('getKnowledgePdfImport', input),
  listKnowledgePdfImports: (input) => invoke('listKnowledgePdfImports', input ?? {}),
  cancelKnowledgePdfImport: (input) => invoke('cancelKnowledgePdfImport', input),
  resumeKnowledgePdfImport: (input) => invoke('resumeKnowledgePdfImport', input),
  getKnowledgeDocumentTextPage: (input) => invoke('getKnowledgeDocumentTextPage', input),
  getKnowledgePdfPage: (input) => invoke('getKnowledgePdfPage', input),
  configureUserReasoningPolicy: (input) => invoke('configureUserReasoningPolicy', input),
  enableUserResearch: (input) => invoke('enableUserResearch', input),
  getUserResearch: (input) => invoke('getUserResearch', input),
  proposeUserResearch: (input) => invoke('proposeUserResearch', input),
  patchUserResearch: (input) => invoke('patchUserResearch', input),
  checkUserResearch: (input) => invoke('checkUserResearch', input),
  readUserResearch: (input) => invoke('readUserResearch', input),
  getUserResearchSources: (input) => invoke('getUserResearchSources', input),
  getUserReasoningPolicy: (input) => invoke('getUserReasoningPolicy', input),
  getUserReasoningTriggers: (input) => invoke('getUserReasoningTriggers', input),
  startUserReasoning: (input) => invoke('startUserReasoning', input),
  getUserReasoning: (input) => invoke('getUserReasoning', input),
  getUserReasoningChanges: (input) => invoke('getUserReasoningChanges', input),
  listUserReasoning: (input) => invoke('listUserReasoning', input),
  getUserReasoningHistory: (input) => invoke('getUserReasoningHistory', input),
  controlUserReasoning: (input) => invoke('controlUserReasoning', input),
  handoffUserReasoning: (input) => invoke('handoffUserReasoning', input),
  adoptUserReasoning: (input) => invoke('adoptUserReasoning', input),
  copyText: (input) => invoke('copyText', input),
  openExternalUrl: (input) => invoke('openExternalUrl', input),
  browserPage: (input) => invoke('browserPage', input),
  browserWorkspace: (input) => invoke('browserWorkspace', input),
  sideBrowser: (input) => invoke('sideBrowser', input),
  terminalSession: (input) => invoke('terminalSession', input),
  getWorkspaceDiagnostics: (input) => invoke('getWorkspaceDiagnostics', input),
  queryKnowledgeLibrary: (input) => invoke('queryKnowledgeLibrary', input),
  queryNavigationIndex: (input) => invoke('queryNavigationIndex', input),
  queryProjectFileNames: (input) => invoke('queryProjectFileNames', input),
  queryUserMessages: (input) => invoke('queryUserMessages', input),
  openUserMessageSearchSource: (input) => invoke('openUserMessageSearchSource', input),
  getUserApprovals: (input) => invoke('getUserApprovals', input),
  getApprovalEditPreview: (input) => invoke('getApprovalEditPreview', input),
  configureUserApproval: (input) => invoke('configureUserApproval', input),
  decideUserApproval: (input) => invoke('decideUserApproval', input),
  createAndStartUserTask: (input) => invoke('createAndStartUserTask', input),
  attemptCreateAndStartUserTask: (input) => invoke('attemptCreateAndStartUserTask', input),
  importNavigationProjectRoot: () => invoke('importNavigationProjectRoot'),
  closeWindow: () => invoke('closeWindow'),
  windowEdit: (input) => invoke('windowEdit', input),
  windowZoom: (input) => invoke('windowZoom', input),
  windowChrome: (input) => invoke('windowChrome', input),
  listNavigation: (input) => invoke('listNavigation', input),
  createNavigationProject: (input) => invoke('createNavigationProject', input),
  updateNavigationProject: (input) => invoke('updateNavigationProject', input),
  deleteNavigationProject: (input) => invoke('deleteNavigationProject', input),
  updateConversation: (input) => invoke('updateConversation', input),
  saveRunPreset: (input) => invoke('saveRunPreset', input),
  getRunPreset: (input) => invoke('getRunPreset', input),
  deleteRunPreset: (input) => invoke('deleteRunPreset', input),
  updateNavigationPreferences: (input) => invoke('updateNavigationPreferences', input),
  configureUserCluster: (input) => invoke('configureUserCluster', input),
  disableUserCluster: (input) => invoke('disableUserCluster', input),
  userClusterAction: (input) => invoke('userClusterAction', input),
  getUserCluster: (input) => invoke('getUserCluster', input),
  listKnowledgeCollections: (input) => invoke('listKnowledgeCollections', input ?? {}),
  importKnowledgeCollection: () => invoke('importKnowledgeCollection'),
  getKnowledgeCollection: (input) => invoke('getKnowledgeCollection', input),
  bindUserKnowledge: (input) => invoke('bindUserKnowledge', input),
  revokeUserKnowledge: (input) => invoke('revokeUserKnowledge', input),
  getExecutionEnvironment: () => invoke('getExecutionEnvironment'),
  enableUserExecution: (input) => invoke('enableUserExecution', input),
  revokeUserExecution: (input) => invoke('revokeUserExecution', input),
  enableUserHostExec: (input) => invoke('enableUserHostExec', input),
  revokeUserHostExec: (input) => invoke('revokeUserHostExec', input),
  getUserHostExec: (input) => invoke('getUserHostExec', input),
  getPermissionState: (input) => invoke('getPermissionState', input),
  setPermission: (input) => invoke('setPermission', input),
  listChangeSets: (input) => invoke('listChangeSets', input),
  getRevisionFile: (input) => invoke('getRevisionFile', input),
  getStorageBreakdown: (input) => invoke('getStorageBreakdown', input),
  listActivity: (input) => invoke('listActivity', input),
  revertChangeSet: (input) => invoke('revertChangeSet', input),
  startHostExec: (input) => invoke('startHostExec', input),
  cancelHostExec: (input) => invoke('hostExecCancel', input),
  hostExecOutput: (input) => invoke('hostExecOutput', input),
  startBackgroundJob: (input) => invoke('startBackgroundJob', input),
  stopBackgroundJob: (input) => invoke('stopBackgroundJob', input),
  getUserJobs: (input) => invoke('getUserJobs', input),
  jobTail: (input) => invoke('jobTail', input),
  getUserSchedule: (input) => invoke('userSchedule', input),
  createUserSchedule: (input) => invoke('userCreateSchedule', input),
  cancelUserSchedule: (input) => invoke('userCancelSchedule', input),
  scheduledTasks: (input) => invoke('scheduledTasks', input),
  scheduledTask: (input) => invoke('scheduledTask', input),
  scheduledRuns: (input) => invoke('scheduledRuns', input),
  scheduledFailures: (input) => invoke('scheduledFailures', input),
  scheduledFailureAck: (input) => invoke('scheduledFailureAck', input),
  scheduledTaskCreate: (input) => invoke('scheduledTaskCreate', input),
  scheduledTaskUpdate: (input) => invoke('scheduledTaskUpdate', input),
  scheduledTaskPause: (input) => invoke('scheduledTaskPause', input),
  scheduledTaskResume: (input) => invoke('scheduledTaskResume', input),
  scheduledTaskDelete: (input) => invoke('scheduledTaskDelete', input),
  scheduledTaskRestore: (input) => invoke('scheduledTaskRestore', input),
  scheduledTaskRun: (input) => invoke('scheduledTaskRun', input),
  pickHostExecRoot: () => invoke('pickHostExecRoot'),
  enableUserNetwork: (input) => invoke('enableUserNetwork', input),
  getWebSearchSettings: () => invoke('getWebSearchSettings'),
  configureWebSearch: (input) => invoke('configureWebSearch', input),
  revokeUserNetwork: (input) => invoke('revokeUserNetwork', input),
  getUserNetwork: (input) => invoke('getUserNetwork', input),
  startNetFetch: (input) => invoke('startNetFetch', input),
  getUserQuestion: (input) => invoke('getUserQuestion', input),
  exportArtifact: (input) => invoke('exportArtifact', input),
  getUserExecutions: (input) => invoke('getUserExecutions', input),
  cancelUserExecution: (input) => invoke('cancelUserExecution', input),
  reconcileUserExecution: (input) => invoke('reconcileUserExecution', input),
  getExecutionLog: (input) => invoke('getExecutionLog', input),
  getSnapshot: () => invoke('getSnapshot'),
  importProjectSnapshot: () => invoke('importProjectSnapshot'),
  getProjectSnapshot: (input) => invoke('getProjectSnapshot', input),
  bindUserProject: (input) => invoke('bindUserProject', input),
  revokeUserProject: (input) => invoke('revokeUserProject', input),
  enableUserWorkspace: (input) => invoke('enableUserWorkspace', input),
  addUserWorkspaceRoot: (input) => invoke('addUserWorkspaceRoot', input),
  revokeUserWorkspace: (input) => invoke('revokeUserWorkspace', input),
  reviewUserWorkspace: (input) => invoke('reviewUserWorkspace', input),
  getUserWorkspace: (input) => invoke('getUserWorkspace', input),
  getUserWorkspaceFile: (input) => invoke('getUserWorkspaceFile', input),
  createTask: (input) => invoke('createTask', input),
  createUserTask: (input) => invoke('createUserTask', input),
  migrateUserTask: (input) => invoke('migrateUserTask', input),
  getUserTask: (input) => invoke('getUserTask', input),
  getUserCollaborationStages: (input) => invoke('getUserCollaborationStages', input),
  appendUserMessage: (input) => invoke('appendUserMessage', input),
  submitUserMessage: (input) => invoke('submitUserMessage', input),
  forkUserTask: (input) => invoke('forkUserTask', input),
  readAssistantPreview: (input) => invoke('readAssistantPreview', input),
  exportTaskDiagnostics: (input) => invoke('exportTaskDiagnostics', input),
  listUserSubagents: (input) => invoke('listUserSubagents', input),
  getUserSubagent: (input) => invoke('getUserSubagent', input),
  getTaskPlan: (input) => invoke('getTaskPlan', input),
  applyTaskPlan: (input) => invoke('applyTaskPlan', input),
  stopUserTask: (input) => invoke('stopUserTask', input),
  getUserInbox: (input) => invoke('getUserInbox', input),
  sessionGoal: (input) => invoke('sessionGoal', input),
  getUserSubmission: (input) => invoke('getUserSubmission', input),
  applyUserInbox: (input) => invoke('applyUserInbox', input),
  editUserInboxQueue: (input) => invoke('editUserInboxQueue', input),
  startUserTask: (input) => invoke('startUserTask', input),
  pauseUserTask: (input) => invoke('pauseUserTask', input),
  resumeUserTask: (input) => invoke('resumeUserTask', input),
  getRuntimeLearning: (input) => invoke('getRuntimeLearning', input),
  controlMemory: (input) => invoke('controlMemory', input),
  reviewExperience: (input) => invoke('reviewExperience', input),
  publishHarnessPolicy: (input) => invoke('publishHarnessPolicy', input),
  selectHarnessPolicy: (input) => invoke('selectHarnessPolicy', input),
  selectCandidate: (input) => invoke('selectCandidate', input),
  reconcileUserTask: (input) => invoke('reconcileUserTask', input),
  createModelTask: (input) => invoke('createModelTask', input),
  getModelTaskPlan: (id) => invoke('getModelTaskPlan', id),
  reconcileModelTask: (id) => invoke('reconcileModelTask', id),
  runTask: (id) => invoke('runTask', id),
  cancelTask: (id) => invoke('cancelTask', id),
  reviseTask: (id) => invoke('reviseTask', id),
  getEvents: (id) => invoke('getEvents', id),
  getArtifact: (hash) => invoke('getArtifact', hash),
  listConnections: () => invoke('listConnections'),
  saveConnection: (input) => invoke('saveConnection', input),
  testConnection: (input) => invoke('testConnection', input),
  cancelConnectionTest: (input) => invoke('cancelConnectionTest', input),
  deleteConnection: (id) => invoke('deleteConnection', id),
  appInfo: () => invoke('appInfo'),
  desktopUpdate: (args) => invoke('desktopUpdate', args),
  storageUsage: () => invoke('storageUsage'),
  openDataDirectory: (target) => invoke('openDataDirectory', { target }),
  clearCache: () => invoke('clearCache'),
  notificationSupport: () => invoke('notificationSupport'),
  showNotification: (input) => invoke('showNotification', input),
  getSettings: () => invoke('getSettings'),
  exportSettings: () => invoke('exportSettings'),
  resetSettings: () => invoke('resetSettings'),
  patchSettings: (patch, expectedRevision) =>
    invoke(
      'patchSettings',
      expectedRevision === undefined ? { patch } : { patch, expectedRevision },
    ),
  shutdownAndExit: () => invoke('shutdownAndExit'),
  onChange: (callback) => {
    const listener = () => callback();
    ipcRenderer.on(HORAE_CHANGED_CHANNEL, listener);
    return () => ipcRenderer.removeListener(HORAE_CHANGED_CHANNEL, listener);
  },
  /**
   * Typed push channel. Events are notifications only: a dropped event must
   * degrade to a slower refresh, never to stale state that never updates.
   */
  onEvent: (callback) => {
    const listener = (_event: unknown, payload: unknown) => callback(payload as DesktopEvent);
    ipcRenderer.on(HORAE_EVENT_CHANNEL, listener);
    return () => ipcRenderer.removeListener(HORAE_EVENT_CHANNEL, listener);
  },
};
// Install synchronously, before page scripts can observe a partially initialized API.
// Electron copies this function into the page; it must not capture preload variables.
contextBridge.executeInMainWorld({
  func: (bridge: DesktopBridgeApi) => {
    function unwrapCall(call: (...args: never[]) => Promise<DesktopEnvelope>) {
      return async (...args: never[]) => {
        const result = await call(...args);
        if (result.ok) return result.data;
        const error: DesktopInvokeError = new Error(result.error.message);
        error.name = 'DesktopInvokeError';
        error.code = result.error.code;
        if (result.error.details !== undefined) error.details = result.error.details;
        throw error;
      };
    }
    const { bootstrapSettings, onChange, onEvent, ...calls } = bridge;
    const methods = Object.entries(calls).map(([name, call]) => [name, unwrapCall(call)]);
    Object.defineProperty(window, 'horae', {
      enumerable: true,
      value: Object.freeze({
        ...Object.fromEntries(methods),
        bootstrapSettings,
        onChange,
        onEvent,
      }),
    });
  },
  args: [Object.freeze(api)],
});
