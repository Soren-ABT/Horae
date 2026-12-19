import { toDesktopError } from '../../../../packages/contracts/src/desktop-envelope.js';
import type { DesktopController, MainHandlers } from './ipc-types.js';
export function userTaskHandlers(
  controller: Pick<
    DesktopController,
    | 'createAndStartUserTask'
    | 'attemptCreateAndStartUserTask'
    | 'getUserQuestion'
    | 'getSnapshot'
    | 'readDesktop'
    | 'createUserTask'
    | 'migrateUserTask'
    | 'getUserTask'
    | 'backendTasks'
    | 'appendUserMessage'
    | 'submitUserMessage'
    | 'stopUserTask'
    | 'getUserInbox'
    | 'sessionGoal'
    | 'getUserSubmission'
    | 'applyUserInbox'
    | 'editUserInboxQueue'
    | 'startUserTask'
    | 'pauseUserTask'
    | 'resumeUserTask'
    | 'selectCandidate'
    | 'reconcileUserTask'
  >,
): MainHandlers<
  | 'createAndStartUserTask'
  | 'attemptCreateAndStartUserTask'
  | 'getUserQuestion'
  | 'getSnapshot'
  | 'readDesktop'
  | 'createUserTask'
  | 'migrateUserTask'
  | 'getUserTask'
  | 'readAssistantPreview'
  | 'listUserSubagents'
  | 'getUserSubagent'
  | 'getTaskPlan'
  | 'applyTaskPlan'
  | 'forkUserTask'
  | 'appendUserMessage'
  | 'submitUserMessage'
  | 'stopUserTask'
  | 'getUserInbox'
  | 'sessionGoal'
  | 'getUserSubmission'
  | 'applyUserInbox'
  | 'editUserInboxQueue'
  | 'startUserTask'
  | 'pauseUserTask'
  | 'resumeUserTask'
  | 'selectCandidate'
  | 'reconcileUserTask'
> {
  return {
    createAndStartUserTask: async (call) => {
      return await controller.createAndStartUserTask(call.args);
    },
    attemptCreateAndStartUserTask: async (call) => {
      return await controller.attemptCreateAndStartUserTask(call.args);
    },
    getUserQuestion: async (call) => {
      return await controller.getUserQuestion(call.args);
    },
    getSnapshot: async () => {
      return await controller.getSnapshot();
    },
    readDesktop: async (call) => {
      return await controller.readDesktop(call.args);
    },
    createUserTask: async (call) => {
      return await controller.createUserTask(call.args);
    },
    migrateUserTask: async (call) => {
      return await controller.migrateUserTask(call.args);
    },
    getUserTask: async (call) => {
      return await controller.getUserTask(call.args);
    },
    readAssistantPreview: async (call) => {
      return await controller.backendTasks.readAssistantPreview(call.args);
    },
    listUserSubagents: async (call) => {
      return await controller.backendTasks.listUserSubagents(call.args);
    },
    getUserSubagent: async (call) => {
      return await controller.backendTasks.getUserSubagent(call.args);
    },
    getTaskPlan: async (call) => {
      return await controller.backendTasks.getTaskPlan(call.args);
    },
    applyTaskPlan: async (call) => {
      return await controller.backendTasks.applyTaskPlan(call.args);
    },
    forkUserTask: async (call) => {
      try {
        const result = await controller.backendTasks.forkUserTask(call.args);
        return { outcome: 'FORKED', result };
      } catch (error) {
        const { code } = toDesktopError(error);
        if (
          code === 'VERSION_CONFLICT' ||
          code === 'FORK_BOUNDARY_INVALID' ||
          code === 'FORK_HISTORY_LIMIT'
        )
          return { outcome: 'REJECTED', code };
        throw error;
      }
    },
    appendUserMessage: async (call) => {
      return await controller.appendUserMessage(call.args);
    },
    submitUserMessage: async (call) => {
      return await controller.submitUserMessage(call.args);
    },
    stopUserTask: async (call) => {
      return await controller.stopUserTask(call.args);
    },
    getUserInbox: async (call) => {
      return await controller.getUserInbox(call.args);
    },
    getUserSubmission: async (call) => {
      return await controller.getUserSubmission(call.args);
    },
    applyUserInbox: async (call) => {
      return await controller.applyUserInbox(call.args);
    },
    editUserInboxQueue: (call) => controller.editUserInboxQueue(call.args),
    sessionGoal: (call) => controller.sessionGoal(call.args),
    startUserTask: async (call) => {
      return await controller.startUserTask(call.args);
    },
    pauseUserTask: async (call) => {
      return await controller.pauseUserTask(call.args);
    },
    resumeUserTask: async (call) => {
      return await controller.resumeUserTask(call.args);
    },
    selectCandidate: async (call) => {
      return await controller.selectCandidate(call.args);
    },
    reconcileUserTask: async (call) => {
      return await controller.reconcileUserTask(call.args);
    },
  };
}
