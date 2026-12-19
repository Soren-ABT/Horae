import { z } from 'zod';
import { KernelClient, type TaskView } from '../../../kernel/src/index.js';
import {
  SubmitUserMessageInputSchema,
  StopUserTaskInputSchema,
  ApplyUserInboxInputSchema,
  EditUserInboxQueueInputSchema,
  type UserInboxQueueView,
  type UserSubmissionResult,
  type UserTaskView,
} from '../../../contracts/src/user-task.js';
import type { Identity, Applied, Receipt } from '../endpoint-types.js';
export interface UserInboxPorts {
  client: Pick<KernelClient, 'request'>;
  userPreflight: (current: UserTaskView) => Promise<void>;
  receipt: (identity: Identity) => Promise<Receipt>;
  afterUserSubmission: (
    input: z.infer<typeof SubmitUserMessageInputSchema>,
    result: UserSubmissionResult,
  ) => Promise<void>;
  changed: () => void;
  scheduleUserTask: (
    authorized: TaskView,
    modelExecutionAllowed?: boolean,
    authorizedRunId?: string,
  ) => void;
  pumpUserInbox: (taskId: string) => Promise<void>;
  afterUserStop: (input: z.infer<typeof StopUserTaskInputSchema>, _view: TaskView) => void;
}
async function handleSubmitUserMessage(
  ports: UserInboxPorts,
  raw: unknown,
  identity: Identity | undefined,
): Promise<unknown> {
  const input = SubmitUserMessageInputSchema.parse(raw);
  const existing = await ports.client.request<UserSubmissionResult | null>(
    'control.userSubmission',
    { taskId: input.taskId, submissionId: input.submissionId },
  );
  const current = await ports.client.request<UserTaskView | null>('control.userTask', {
    taskId: input.taskId,
  });
  if (!current) throw new Error('USER_TASK_REQUIRED');
  if (!existing && input.runPolicy) await ports.userPreflight(current);
  let result: UserSubmissionResult;
  try {
    const committed = await ports.client.request<Applied<UserSubmissionResult>>(
      'control.userSubmit',
      { ...identity!, input },
    );
    result = committed.result;
  } catch (error) {
    const prior = await ports.receipt(identity!).catch(() => ({
      found: false as const,
    }));
    if (!prior.found) throw error;
    const latest = await ports.client.request<UserSubmissionResult | null>(
      'control.userSubmission',
      { taskId: input.taskId, submissionId: input.submissionId },
    );
    if (!latest) throw new Error('SUBMISSION_RECEIPT_UNAVAILABLE');
    result = latest;
  }
  await ports.afterUserSubmission(input, result);
  ports.changed();
  return result;
}
async function handleApplyUserInbox(
  ports: UserInboxPorts,
  raw: unknown,
  identity: Identity | undefined,
): Promise<unknown> {
  const input = ApplyUserInboxInputSchema.parse(raw);
  const queued = await ports.client.request<UserSubmissionResult | null>('control.userSubmission', {
    taskId: input.taskId,
    submissionId: input.expectedSubmissionId,
  });
  const current = await ports.client.request<UserTaskView | null>('control.userTask', {
    taskId: input.taskId,
  });
  if (!current) throw new Error('USER_TASK_REQUIRED');
  if (queued?.receipt.runPolicy) await ports.userPreflight(current);
  let result: UserSubmissionResult | null;
  try {
    const committed = await ports.client.request<Applied<UserSubmissionResult | null>>(
      'control.userInboxApply',
      { ...identity!, input },
    );
    result = committed.result;
  } catch (error) {
    const prior = await ports.receipt(identity!).catch(() => ({
      found: false as const,
    }));
    if (!prior.found) throw error;
    result = prior.result as UserSubmissionResult | null;
  }
  if (result?.receipt.applied?.runId)
    ports.scheduleUserTask(result.view, true, result.receipt.applied.runId);
  void ports.pumpUserInbox(input.taskId);
  ports.changed();
  return result;
}
async function handleEditUserInboxQueue(
  ports: UserInboxPorts,
  raw: unknown,
  identity: Identity | undefined,
): Promise<UserInboxQueueView> {
  const input = EditUserInboxQueueInputSchema.parse(raw);
  const { result } = await ports.client.request<Applied<UserInboxQueueView>>(
    'control.userInboxEditQueue',
    { ...identity!, input },
  );
  ports.changed();
  return result;
}

async function handleStopUserTask(
  ports: UserInboxPorts,
  raw: unknown,
  identity: Identity | undefined,
): Promise<unknown> {
  const input = StopUserTaskInputSchema.parse(raw);
  let view: TaskView;
  try {
    const result = await ports.client.request<Applied<TaskView>>('control.userStop', {
      ...identity!,
      input,
    });
    view = result.result;
  } catch (error) {
    const prior = await ports.receipt(identity!).catch(() => ({
      found: false as const,
    }));
    if (!prior.found) throw error;
    view = prior.result as TaskView;
  }
  ports.afterUserStop(input, view);
  ports.changed();
  return view;
}
export const UserInboxEndpoints = {
  'desktop.submitUserMessage': handleSubmitUserMessage,
  'desktop.applyUserInbox': handleApplyUserInbox,
  'desktop.editUserInboxQueue': handleEditUserInboxQueue,
  'desktop.stopUserTask': handleStopUserTask,
};
