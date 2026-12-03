import type { DesktopController, MainHandlers } from './ipc-types.js';
export function scheduledHandlers(
  controller: Pick<
    DesktopController,
    | 'getUserSchedule'
    | 'createUserSchedule'
    | 'cancelUserSchedule'
    | 'scheduledTasks'
    | 'scheduledTask'
    | 'scheduledRuns'
    | 'scheduledFailures'
    | 'scheduledFailureAck'
    | 'scheduledTaskCreate'
    | 'scheduledTaskUpdate'
    | 'scheduledTaskPause'
    | 'scheduledTaskResume'
    | 'scheduledTaskDelete'
    | 'scheduledTaskRestore'
    | 'scheduledTaskRun'
  >,
): MainHandlers<
  | 'userSchedule'
  | 'userCreateSchedule'
  | 'userCancelSchedule'
  | 'scheduledTasks'
  | 'scheduledTask'
  | 'scheduledRuns'
  | 'scheduledFailures'
  | 'scheduledFailureAck'
  | 'scheduledTaskCreate'
  | 'scheduledTaskUpdate'
  | 'scheduledTaskPause'
  | 'scheduledTaskResume'
  | 'scheduledTaskDelete'
  | 'scheduledTaskRestore'
  | 'scheduledTaskRun'
> {
  return {
    userSchedule: async (call) => {
      return await controller.getUserSchedule(call.args);
    },
    userCreateSchedule: async (call) => {
      return await controller.createUserSchedule(call.args);
    },
    userCancelSchedule: async (call) => {
      return await controller.cancelUserSchedule(call.args);
    },
    scheduledTasks: async (call) => {
      return await controller.scheduledTasks(call.args);
    },
    scheduledTask: async (call) => {
      return await controller.scheduledTask(call.args);
    },
    scheduledRuns: async (call) => {
      return await controller.scheduledRuns(call.args);
    },
    scheduledFailures: async (call) => {
      return await controller.scheduledFailures(call.args);
    },
    scheduledFailureAck: async (call) => {
      return await controller.scheduledFailureAck(call.args);
    },
    scheduledTaskCreate: async (call) => {
      return await controller.scheduledTaskCreate(call.args);
    },
    scheduledTaskUpdate: async (call) => {
      return await controller.scheduledTaskUpdate(call.args);
    },
    scheduledTaskPause: async (call) => {
      return await controller.scheduledTaskPause(call.args);
    },
    scheduledTaskResume: async (call) => {
      return await controller.scheduledTaskResume(call.args);
    },
    scheduledTaskDelete: async (call) => {
      return await controller.scheduledTaskDelete(call.args);
    },
    scheduledTaskRestore: async (call) => {
      return await controller.scheduledTaskRestore(call.args);
    },
    scheduledTaskRun: async (call) => {
      return await controller.scheduledTaskRun(call.args);
    },
  };
}
