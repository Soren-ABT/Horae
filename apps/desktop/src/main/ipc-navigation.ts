import type { DesktopController, MainHandlers } from './ipc-types.js';
export function navigationHandlers(
  controller: Pick<
    DesktopController,
    | 'queryNavigationIndex'
    | 'queryProjectFileNames'
    | 'queryUserMessages'
    | 'openUserMessageSearchSource'
    | 'listNavigation'
    | 'createNavigationProject'
    | 'updateNavigationProject'
    | 'deleteNavigationProject'
    | 'updateConversation'
    | 'saveRunPreset'
    | 'getRunPreset'
    | 'deleteRunPreset'
    | 'updateNavigationPreferences'
  >,
): MainHandlers<
  | 'queryNavigationIndex'
  | 'queryProjectFileNames'
  | 'queryUserMessages'
  | 'openUserMessageSearchSource'
  | 'listNavigation'
  | 'createNavigationProject'
  | 'updateNavigationProject'
  | 'deleteNavigationProject'
  | 'updateConversation'
  | 'saveRunPreset'
  | 'getRunPreset'
  | 'deleteRunPreset'
  | 'updateNavigationPreferences'
> {
  return {
    queryNavigationIndex: async (call) => {
      return await controller.queryNavigationIndex(call.args);
    },
    queryProjectFileNames: async (call) => {
      return await controller.queryProjectFileNames(call.args);
    },
    queryUserMessages: async (call) => {
      return await controller.queryUserMessages(call.args);
    },
    openUserMessageSearchSource: async (call) => {
      return await controller.openUserMessageSearchSource(call.args);
    },
    listNavigation: async (call) => {
      return await controller.listNavigation(call.args);
    },
    createNavigationProject: async (call) => {
      return await controller.createNavigationProject(call.args);
    },
    updateNavigationProject: async (call) => {
      return await controller.updateNavigationProject(call.args);
    },
    deleteNavigationProject: async (call) => {
      return await controller.deleteNavigationProject(call.args);
    },
    updateConversation: async (call) => {
      return await controller.updateConversation(call.args);
    },
    saveRunPreset: async (call) => {
      return await controller.saveRunPreset(call.args);
    },
    getRunPreset: async (call) => {
      return await controller.getRunPreset(call.args);
    },
    deleteRunPreset: async (call) => {
      return await controller.deleteRunPreset(call.args);
    },
    updateNavigationPreferences: async (call) => {
      return await controller.updateNavigationPreferences(call.args);
    },
  };
}
