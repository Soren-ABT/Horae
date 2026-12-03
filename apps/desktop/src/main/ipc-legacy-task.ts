import type { DesktopController, MainHandlers } from './ipc-types.js';
export function legacyTaskHandlers(
  controller: Pick<
    DesktopController,
    | 'startNetFetch'
    | 'createModelTask'
    | 'getModelTaskPlan'
    | 'reconcileModelTask'
    | 'createTask'
    | 'runTask'
    | 'cancelTask'
    | 'reviseTask'
    | 'getEvents'
    | 'getArtifact'
    | 'importModelEntries'
  >,
): MainHandlers<
  | 'startNetFetch'
  | 'createModelTask'
  | 'getModelTaskPlan'
  | 'reconcileModelTask'
  | 'createTask'
  | 'runTask'
  | 'cancelTask'
  | 'reviseTask'
  | 'getEvents'
  | 'getArtifact'
  | 'importModelEntries'
> {
  return {
    startNetFetch: async (call) => {
      return await controller.startNetFetch(call.args);
    },
    createModelTask: async (call) => {
      return await controller.createModelTask(call.args);
    },
    getModelTaskPlan: async (call) => {
      return await controller.getModelTaskPlan(call.args);
    },
    reconcileModelTask: async (call) => {
      return await controller.reconcileModelTask(call.args);
    },
    createTask: async (call) => {
      return await controller.createTask({
        mode: call.args.mode,
        budgetLimit: call.args.budgetLimit,
        ...(call.args.title === undefined ? {} : { title: call.args.title }),
      });
    },
    runTask: async (call) => {
      return await controller.runTask(call.args);
    },
    cancelTask: async (call) => {
      return await controller.cancelTask(call.args);
    },
    reviseTask: async (call) => {
      return await controller.reviseTask(call.args);
    },
    getEvents: async (call) => {
      return await controller.getEvents(call.args);
    },
    getArtifact: async (call) => {
      return await controller.getArtifact(call.args);
    },
    importModelEntries: async (call) => {
      return await controller.importModelEntries(call.args);
    },
  };
}
