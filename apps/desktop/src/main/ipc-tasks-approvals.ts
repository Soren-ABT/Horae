import type { DesktopController, MainHandlers } from './ipc-types.js';
export function approvalsEndpointHandlers(
  controller: Pick<
    DesktopController,
    'getUserApprovals' | 'configureUserApproval' | 'decideUserApproval'
  >,
): MainHandlers<'getUserApprovals' | 'configureUserApproval' | 'decideUserApproval'> {
  return {
    getUserApprovals: async (call) => {
      return await controller.getUserApprovals(call.args);
    },
    configureUserApproval: async (call) => {
      return await controller.configureUserApproval(call.args);
    },
    decideUserApproval: async (call) => {
      return await controller.decideUserApproval(call.args);
    },
  };
}
