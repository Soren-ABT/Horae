import type { z } from 'zod';
import type {
  ForkUserTaskInputSchema,
  ForkUserTaskResult,
} from '../../contracts/src/task-branch.js';
import type { UserSubagentView } from '../../contracts/src/subagent.js';
import type { TaskPlan, ApplyTaskPlanInput } from '../../contracts/src/task-plan.js';
import type {
  TaskDiagnostics,
  TaskDiagnosticsInput,
} from '../../contracts/src/task-diagnostics.js';
import type {
  AssistantPreviewPage,
  ReadAssistantPreview,
} from '../../contracts/src/assistant-preview.js';

/** Typed transport shared by desktop handlers and trusted control clients. */
export interface BackendTaskApi {
  readAssistantPreview(input: ReadAssistantPreview): Promise<AssistantPreviewPage | null>;
  taskDiagnostics(input: TaskDiagnosticsInput): Promise<TaskDiagnostics>;
  getTaskPlan(input: { taskId: string }): Promise<TaskPlan | null>;
  applyTaskPlan(input: ApplyTaskPlanInput): Promise<TaskPlan>;
  forkUserTask(input: z.input<typeof ForkUserTaskInputSchema>): Promise<ForkUserTaskResult>;
  listUserSubagents(input: { taskId: string }): Promise<UserSubagentView[]>;
  getUserSubagent(input: { taskId: string; subagentId: string }): Promise<UserSubagentView>;
}
export function backendTasks(transport: {
  request<T>(method: string, input: unknown): Promise<T>;
}): BackendTaskApi {
  return {
    readAssistantPreview: (input) => transport.request('desktop.readAssistantPreview', input),
    taskDiagnostics: (input) => transport.request('desktop.taskDiagnostics', input),
    getTaskPlan: (input) => transport.request('desktop.getTaskPlan', input),
    applyTaskPlan: (input) => transport.request('desktop.applyTaskPlan', input),
    forkUserTask: (input) => transport.request('desktop.forkUserTask', input),
    listUserSubagents: (input) => transport.request('desktop.listUserSubagents', input),
    getUserSubagent: (input) => transport.request('desktop.getUserSubagent', input),
  };
}
