import type { DesktopController, MainHandlers } from './ipc-types.js';
export function researchHandlers(
  controller: Pick<
    DesktopController,
    | 'enableUserResearch'
    | 'getUserResearch'
    | 'proposeUserResearch'
    | 'patchUserResearch'
    | 'checkUserResearch'
    | 'readUserResearch'
    | 'getUserResearchSources'
  >,
): MainHandlers<
  | 'enableUserResearch'
  | 'getUserResearch'
  | 'proposeUserResearch'
  | 'patchUserResearch'
  | 'checkUserResearch'
  | 'readUserResearch'
  | 'getUserResearchSources'
> {
  return {
    enableUserResearch: async (call) => {
      return await controller.enableUserResearch(call.args);
    },
    getUserResearch: async (call) => {
      return await controller.getUserResearch(call.args);
    },
    proposeUserResearch: async (call) => {
      return await controller.proposeUserResearch(call.args);
    },
    patchUserResearch: async (call) => {
      return await controller.patchUserResearch(call.args);
    },
    checkUserResearch: async (call) => {
      return await controller.checkUserResearch(call.args);
    },
    readUserResearch: async (call) => {
      return await controller.readUserResearch(call.args);
    },
    getUserResearchSources: async (call) => {
      return await controller.getUserResearchSources(call.args);
    },
  };
}
