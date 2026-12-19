import type { DesktopController, MainHandlers } from './ipc-types.js';
export function executionHandlers(
  controller: Pick<
    DesktopController,
    | 'getExecutionEnvironment'
    | 'enableUserExecution'
    | 'revokeUserExecution'
    | 'enableUserHostExec'
    | 'revokeUserHostExec'
    | 'getUserHostExec'
    | 'getPermissionState'
    | 'setPermission'
    | 'listChangeSets'
    | 'getRevisionFile'
    | 'getStorageBreakdown'
    | 'listActivity'
    | 'revertChangeSet'
    | 'startHostExec'
    | 'cancelHostExec'
    | 'hostExecOutput'
    | 'startBackgroundJob'
    | 'stopBackgroundJob'
    | 'getUserJobs'
    | 'jobTail'
    | 'enableUserNetwork'
    | 'getWebSearchSettings'
    | 'configureWebSearch'
    | 'revokeUserNetwork'
    | 'getUserNetwork'
    | 'getUserExecutions'
    | 'cancelUserExecution'
    | 'reconcileUserExecution'
    | 'getExecutionLog'
  >,
): MainHandlers<
  | 'getExecutionEnvironment'
  | 'enableUserExecution'
  | 'revokeUserExecution'
  | 'enableUserHostExec'
  | 'revokeUserHostExec'
  | 'getUserHostExec'
  | 'getPermissionState'
  | 'setPermission'
  | 'listChangeSets'
  | 'getRevisionFile'
  | 'getStorageBreakdown'
  | 'listActivity'
  | 'revertChangeSet'
  | 'startHostExec'
  | 'hostExecCancel'
  | 'hostExecOutput'
  | 'startBackgroundJob'
  | 'stopBackgroundJob'
  | 'getUserJobs'
  | 'jobTail'
  | 'enableUserNetwork'
  | 'getWebSearchSettings'
  | 'configureWebSearch'
  | 'revokeUserNetwork'
  | 'getUserNetwork'
  | 'getUserExecutions'
  | 'cancelUserExecution'
  | 'reconcileUserExecution'
  | 'getExecutionLog'
> {
  return {
    getExecutionEnvironment: async () => {
      return await controller.getExecutionEnvironment();
    },
    enableUserExecution: async (call) => {
      return await controller.enableUserExecution(call.args);
    },
    revokeUserExecution: async (call) => {
      return await controller.revokeUserExecution(call.args);
    },
    enableUserHostExec: async (call) => {
      return await controller.enableUserHostExec(call.args);
    },
    revokeUserHostExec: async (call) => {
      return await controller.revokeUserHostExec(call.args);
    },
    getUserHostExec: async (call) => {
      return await controller.getUserHostExec(call.args);
    },
    getPermissionState: async (call) => {
      return await controller.getPermissionState(call.args);
    },
    setPermission: async (call) => {
      return await controller.setPermission(call.args);
    },
    listChangeSets: async (call) => {
      return await controller.listChangeSets(call.args);
    },
    getRevisionFile: async (call) => {
      return await controller.getRevisionFile(call.args);
    },
    getStorageBreakdown: async (call) => {
      return await controller.getStorageBreakdown(call.args);
    },
    listActivity: async (call) => {
      return await controller.listActivity(call.args);
    },
    revertChangeSet: async (call) => {
      return await controller.revertChangeSet(call.args);
    },
    startHostExec: async (call) => {
      return await controller.startHostExec(call.args);
    },
    hostExecCancel: async (call) => {
      return await controller.cancelHostExec(call.args);
    },
    hostExecOutput: async (call) => {
      return await controller.hostExecOutput(call.args);
    },
    startBackgroundJob: async (call) => {
      return await controller.startBackgroundJob(call.args);
    },
    stopBackgroundJob: async (call) => {
      return await controller.stopBackgroundJob(call.args);
    },
    getUserJobs: async (call) => {
      return await controller.getUserJobs(call.args);
    },
    jobTail: async (call) => {
      return await controller.jobTail(call.args);
    },
    enableUserNetwork: async (call) => {
      return await controller.enableUserNetwork(call.args);
    },
    getWebSearchSettings: async () => controller.getWebSearchSettings(),
    configureWebSearch: async (call) => controller.configureWebSearch(call.args),
    revokeUserNetwork: async (call) => {
      return await controller.revokeUserNetwork(call.args);
    },
    getUserNetwork: async (call) => {
      return await controller.getUserNetwork(call.args);
    },
    getUserExecutions: async (call) => {
      return await controller.getUserExecutions(call.args);
    },
    cancelUserExecution: async (call) => {
      return await controller.cancelUserExecution(call.args);
    },
    reconcileUserExecution: async (call) => {
      return await controller.reconcileUserExecution(call.args);
    },
    getExecutionLog: async (call) => {
      return await controller.getExecutionLog(call.args);
    },
  };
}
