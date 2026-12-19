import type { DesktopController, MainHandlers } from './ipc-types.js';
export function approvalsEndpointHandlers(
  controller: Pick<
    DesktopController,
    'getUserApprovals' | 'getApprovalEditPreview' | 'configureUserApproval' | 'decideUserApproval'
  >,
): MainHandlers<
  'getUserApprovals' | 'getApprovalEditPreview' | 'configureUserApproval' | 'decideUserApproval'
> {
  return {
    getApprovalEditPreview: (call) => controller.getApprovalEditPreview(call.args),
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
