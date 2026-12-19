import type { DesktopController, MainHandlers } from './ipc-types.js';
export function collaborationEndpointHandlers(
  controller: Pick<
    DesktopController,
    | 'getUserCollaborationStages'
    | 'controlTaskArchitecture'
  >,
): MainHandlers<
  | 'getUserCollaborationStages'
  | 'controlTaskArchitecture'
> {
  return {
    getUserCollaborationStages: async (call) => {
      return await controller.getUserCollaborationStages(call.args);
    },
    controlTaskArchitecture: async (call) => {
      return await controller.controlTaskArchitecture(call.args);
    },
  };
}
