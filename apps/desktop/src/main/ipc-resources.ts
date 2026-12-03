import type { DesktopController, MainHandlers } from './ipc-types.js';
export function resourcesHandlers(
  controller: Pick<
    DesktopController,
    | 'attemptCreateAndStartResourceTask'
    | 'handoffTaskModelResources'
    | 'getTaskModelResources'
    | 'refreshTaskModelResources'
    | 'initializeModelResources'
    | 'listModelResources'
    | 'saveApiConnection'
    | 'deleteApiConnection'
    | 'saveModelEntry'
    | 'deleteModelEntry'
    | 'saveRolePool'
    | 'saveResourcePreferences'
    | 'fetchModelCatalog'
    | 'testModelEntry'
    | 'cancelModelEntryTest'
    | 'listConnections'
    | 'saveConnection'
    | 'testConnection'
    | 'cancelConnectionTest'
    | 'deleteConnection'
  >,
): MainHandlers<
  | 'attemptCreateAndStartResourceTask'
  | 'handoffTaskModelResources'
  | 'getTaskModelResources'
  | 'refreshTaskModelResources'
  | 'initializeModelResources'
  | 'listModelResources'
  | 'saveApiConnection'
  | 'deleteApiConnection'
  | 'saveModelEntry'
  | 'deleteModelEntry'
  | 'saveRolePool'
  | 'saveResourcePreferences'
  | 'fetchModelCatalog'
  | 'testModelEntry'
  | 'cancelModelEntryTest'
  | 'listConnections'
  | 'saveConnection'
  | 'testConnection'
  | 'cancelConnectionTest'
  | 'deleteConnection'
> {
  return {
    attemptCreateAndStartResourceTask: async (call) => {
      return await controller.attemptCreateAndStartResourceTask(call.args);
    },
    handoffTaskModelResources: async (call) => {
      return await controller.handoffTaskModelResources(call.args);
    },
    getTaskModelResources: async (call) => {
      return await controller.getTaskModelResources(call.args);
    },
    refreshTaskModelResources: async (call) => {
      return await controller.refreshTaskModelResources(call.args);
    },
    initializeModelResources: async () => {
      return await controller.initializeModelResources();
    },
    listModelResources: async () => {
      return await controller.listModelResources();
    },
    saveApiConnection: async (call) => {
      return await controller.saveApiConnection(call.args);
    },
    deleteApiConnection: async (call) => {
      return await controller.deleteApiConnection(call.args);
    },
    saveModelEntry: async (call) => {
      return await controller.saveModelEntry(call.args);
    },
    deleteModelEntry: async (call) => {
      return await controller.deleteModelEntry(call.args);
    },
    saveRolePool: async (call) => {
      return await controller.saveRolePool(call.args);
    },
    saveResourcePreferences: async (call) => {
      return await controller.saveResourcePreferences(call.args);
    },
    fetchModelCatalog: async (call) => {
      return await controller.fetchModelCatalog(call.args);
    },
    testModelEntry: async (call) => {
      return await controller.testModelEntry(call.args);
    },
    cancelModelEntryTest: async (call) => {
      return await controller.cancelModelEntryTest(call.args);
    },
    listConnections: async () => {
      return await controller.listConnections();
    },
    saveConnection: async (call) => {
      return await controller.saveConnection(call.args);
    },
    testConnection: async (call) => {
      return await controller.testConnection(call.args);
    },
    cancelConnectionTest: async (call) => {
      return await controller.cancelConnectionTest(call.args);
    },
    deleteConnection: async (call) => {
      return await controller.deleteConnection(call.args);
    },
  };
}
