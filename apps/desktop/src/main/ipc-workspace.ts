import type { DesktopController, MainHandlers } from './ipc-types.js';
export function workspaceHandlers(
  controller: Pick<
    DesktopController,
    | 'getProjectSnapshot'
    | 'bindUserProject'
    | 'revokeUserProject'
    | 'enableUserWorkspace'
    | 'revokeUserWorkspace'
    | 'reviewUserWorkspace'
    | 'getUserWorkspace'
    | 'getUserWorkspaceFile'
  >,
): MainHandlers<
  | 'getProjectSnapshot'
  | 'bindUserProject'
  | 'revokeUserProject'
  | 'enableUserWorkspace'
  | 'revokeUserWorkspace'
  | 'reviewUserWorkspace'
  | 'getUserWorkspace'
  | 'getUserWorkspaceFile'
> {
  return {
    getProjectSnapshot: async (call) => {
      return await controller.getProjectSnapshot(call.args);
    },
    bindUserProject: async (call) => {
      return await controller.bindUserProject(call.args);
    },
    revokeUserProject: async (call) => {
      return await controller.revokeUserProject(call.args);
    },
    enableUserWorkspace: async (call) => {
      return await controller.enableUserWorkspace(call.args);
    },
    revokeUserWorkspace: async (call) => {
      return await controller.revokeUserWorkspace(call.args);
    },
    reviewUserWorkspace: async (call) => {
      return await controller.reviewUserWorkspace(call.args);
    },
    getUserWorkspace: async (call) => {
      return await controller.getUserWorkspace(call.args);
    },
    getUserWorkspaceFile: async (call) => {
      return await controller.getUserWorkspaceFile(call.args);
    },
  };
}
