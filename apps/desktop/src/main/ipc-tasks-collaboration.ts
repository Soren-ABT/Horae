import type { DesktopController, MainHandlers } from './ipc-types.js';
export function collaborationEndpointHandlers(
  controller: Pick<
    DesktopController,
    | 'configureUserCollaboration'
    | 'disableUserCollaboration'
    | 'getUserCollaborationStages'
    | 'controlTaskArchitecture'
  >,
): MainHandlers<
  | 'configureUserCollaboration'
  | 'disableUserCollaboration'
  | 'getUserCollaborationStages'
  | 'controlTaskArchitecture'
> {
  return {
    configureUserCollaboration: async (call) => {
      return await controller.configureUserCollaboration(call.args);
    },
    disableUserCollaboration: async (call) => {
      return await controller.disableUserCollaboration(call.args);
    },
    getUserCollaborationStages: async (call) => {
      return await controller.getUserCollaborationStages(call.args);
    },
    controlTaskArchitecture: async (call) => {
      return await controller.controlTaskArchitecture(call.args);
    },
  };
}
