import { legacyTaskHandlers } from './ipc-legacy-task.js';
import { userTaskHandlers } from './ipc-user-task.js';
type TaskEndpointPort = Parameters<typeof legacyTaskHandlers>[0] &
  Parameters<typeof userTaskHandlers>[0];
export function tasksEndpointHandlers(controller: TaskEndpointPort) {
  return { ...legacyTaskHandlers(controller), ...userTaskHandlers(controller) };
}
