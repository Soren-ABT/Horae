import type { DesktopController, MainHandlers } from './ipc-types.js';
export function learningEndpointHandlers(
  controller: Pick<
    DesktopController,
    | 'getRuntimeLearning'
    | 'controlMemory'
    | 'reviewExperience'
    | 'publishHarnessPolicy'
    | 'selectHarnessPolicy'
  >,
): MainHandlers<
  | 'getRuntimeLearning'
  | 'controlMemory'
  | 'reviewExperience'
  | 'publishHarnessPolicy'
  | 'selectHarnessPolicy'
> {
  return {
    getRuntimeLearning: async (call) => {
      return await controller.getRuntimeLearning(call.args);
    },
    controlMemory: async (call) => {
      return await controller.controlMemory(call.args);
    },
    reviewExperience: async (call) => {
      return await controller.reviewExperience(call.args);
    },
    publishHarnessPolicy: async (call) => {
      return await controller.publishHarnessPolicy(call.args);
    },
    selectHarnessPolicy: async (call) => {
      return await controller.selectHarnessPolicy(call.args);
    },
  };
}
