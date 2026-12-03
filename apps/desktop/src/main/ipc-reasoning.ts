import type { DesktopController, MainHandlers } from './ipc-types.js';
export function reasoningHandlers(
  controller: Pick<
    DesktopController,
    | 'configureUserCluster'
    | 'startUserReasoning'
    | 'configureUserReasoningPolicy'
    | 'getUserReasoningPolicy'
    | 'getUserReasoningTriggers'
    | 'getUserReasoning'
    | 'getUserReasoningChanges'
    | 'listUserReasoning'
    | 'getUserReasoningHistory'
    | 'controlUserReasoning'
    | 'checkUserReasoning'
    | 'handoffUserReasoning'
    | 'adoptUserReasoning'
    | 'disableUserCluster'
    | 'userClusterAction'
    | 'getUserCluster'
  >,
): MainHandlers<
  | 'configureUserCluster'
  | 'startUserReasoning'
  | 'configureUserReasoningPolicy'
  | 'getUserReasoningPolicy'
  | 'getUserReasoningTriggers'
  | 'getUserReasoning'
  | 'getUserReasoningChanges'
  | 'listUserReasoning'
  | 'getUserReasoningHistory'
  | 'controlUserReasoning'
  | 'checkUserReasoning'
  | 'handoffUserReasoning'
  | 'adoptUserReasoning'
  | 'disableUserCluster'
  | 'userClusterAction'
  | 'getUserCluster'
> {
  return {
    configureUserCluster: async (call) => {
      return await controller.configureUserCluster(call.args);
    },
    startUserReasoning: async (call) => {
      return await controller.startUserReasoning(call.args);
    },
    configureUserReasoningPolicy: async (call) => {
      return await controller.configureUserReasoningPolicy(call.args);
    },
    getUserReasoningPolicy: async (call) => {
      return await controller.getUserReasoningPolicy(call.args);
    },
    getUserReasoningTriggers: async (call) => {
      return await controller.getUserReasoningTriggers(call.args);
    },
    getUserReasoning: async (call) => {
      return await controller.getUserReasoning(call.args);
    },
    getUserReasoningChanges: (call) => controller.getUserReasoningChanges(call.args),
    listUserReasoning: async (call) => {
      return await controller.listUserReasoning(call.args);
    },
    getUserReasoningHistory: (call) => controller.getUserReasoningHistory(call.args),
    controlUserReasoning: async (call) => {
      return await controller.controlUserReasoning(call.args);
    },
    checkUserReasoning: async (call) => {
      return await controller.checkUserReasoning(call.args);
    },
    handoffUserReasoning: async (call) => {
      return await controller.handoffUserReasoning(call.args);
    },
    adoptUserReasoning: async (call) => {
      return await controller.adoptUserReasoning(call.args);
    },
    disableUserCluster: async (call) => {
      return await controller.disableUserCluster(call.args);
    },
    userClusterAction: async (call) => {
      return await controller.userClusterAction(call.args);
    },
    getUserCluster: async (call) => {
      return await controller.getUserCluster(call.args);
    },
  };
}
