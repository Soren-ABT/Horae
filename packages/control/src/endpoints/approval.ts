import {
  GetUserApprovalsInputSchema,
  GetApprovalEditPreviewInputSchema,
  ConfigureUserApprovalInputSchema,
  DecideUserApprovalInputSchema,
  type ApprovalDecisionResult,
  type UserApprovalView,
} from '../../../contracts/src/approval.js';
import {
  ApprovalReviewRefSchema,
  ConfigureApprovalReviewerSchema,
  StartApprovalReviewSchema,
  type ApprovalReview,
  type ApprovalReviewerPolicy,
} from '../../../contracts/src/approval-review.js';
import { IdentifierSchema } from '../../../contracts/src/index.js';
import { KernelClient } from '../../../kernel/src/index.js';
import type { TaskView } from '../../../contracts/src/task-view.js';
import type { UserTaskView } from '../../../contracts/src/user-task.js';
import type { Identity, Applied, Receipt } from '../endpoint-types.js';
export interface ApprovalPorts {
  client: Pick<KernelClient, 'request'>;
  receipt: (identity: Identity) => Promise<Receipt>;
  wakeApprovedWork: (taskId: string, expectedRunId?: string) => Promise<void>;
  changed: () => void;
  afterUserApproval: (result: ApprovalDecisionResult) => Promise<void>;
  requireNative: () => void;
  protectedCredentials: () => Promise<boolean>;
  canScheduleReviewer: (taskId: string) => boolean;
  scheduleUserTask: (view: TaskView, allowed: boolean, runId: string) => void;
  activateReviewer: () => void;
}
export async function scheduleReviewer(
  ports: Pick<ApprovalPorts, 'client' | 'canScheduleReviewer' | 'scheduleUserTask'>,
  review: ApprovalReview,
) {
  if (review.state !== 'RUNNING' || !ports.canScheduleReviewer(review.id)) return;
  const current = await ports.client.request<UserTaskView | null>('control.userTask', {
    taskId: review.id,
    limit: 1,
  });
  if (current?.run?.id === review.runId && current.run.state === 'ACTIVE')
    ports.scheduleUserTask(current.view, true, current.run.id);
}
async function handleGetUserApprovals(ports: ApprovalPorts, raw: unknown): Promise<unknown> {
  const input = GetUserApprovalsInputSchema.parse(raw);
  const { wakeExpiredRunId, ...view } = await ports.client.request<
    UserApprovalView & { wakeExpiredRunId?: string }
  >('control.userApprovals', input);
  if (wakeExpiredRunId) {
    await ports.wakeApprovedWork(input.taskId, wakeExpiredRunId);
    ports.changed();
  }
  return view;
}
async function handleConfigureUserApproval(
  ports: ApprovalPorts,
  raw: unknown,
  identity: Identity | undefined,
): Promise<unknown> {
  const input = ConfigureUserApprovalInputSchema.parse(raw);
  let configured: unknown;
  try {
    configured = (
      await ports.client.request<Applied<unknown>>('control.userApprovalConfigure', {
        ...identity!,
        input,
      })
    ).result;
  } catch (error) {
    const prior = await ports.receipt(identity!).catch(() => ({
      found: false as const,
    }));
    if (!prior.found) throw error;
    configured = prior.result;
  }
  await ports.wakeApprovedWork(input.taskId);
  ports.changed();
  return configured;
}
async function handleDecideUserApproval(
  ports: ApprovalPorts,
  raw: unknown,
  identity: Identity | undefined,
): Promise<unknown> {
  const input = DecideUserApprovalInputSchema.parse(raw);
  let decided: ApprovalDecisionResult;
  try {
    const result = await ports.client.request<Applied<ApprovalDecisionResult>>(
      'control.userApprovalDecide',
      { ...identity!, input },
    );
    decided = result.result;
  } catch (error) {
    const prior = await ports.receipt(identity!).catch(() => ({
      found: false as const,
    }));
    if (!prior.found) throw error;
    decided = prior.result as ApprovalDecisionResult;
  }
  await ports.afterUserApproval(decided);
  ports.changed();
  return decided;
}
export const ApprovalEndpoints = {
  'desktop.approvalReviewerPolicy': (ports: ApprovalPorts, raw: unknown) =>
    ports.client.request('control.approvalReviewerPolicy', IdentifierSchema.parse(raw)),
  'desktop.configureApprovalReviewer': async (ports: ApprovalPorts, raw: unknown) => {
    const input = ConfigureApprovalReviewerSchema.extend({ taskId: IdentifierSchema }).parse(raw);
    ports.requireNative();
    if (input.modelEntryId && !(await ports.protectedCredentials()))
      throw new Error('CREDENTIAL_PROTECTION_UNAVAILABLE');
    const result = await ports.client.request<ApprovalReviewerPolicy>(
      'control.approvalReviewerConfigure',
      input,
    );
    if (result.modelEntryId) ports.activateReviewer();
    return result;
  },
  'desktop.startApprovalReview': async (ports: ApprovalPorts, raw: unknown) => {
    const input = StartApprovalReviewSchema.parse(raw);
    ports.requireNative();
    if (!(await ports.protectedCredentials())) throw new Error('CREDENTIAL_PROTECTION_UNAVAILABLE');
    const review = await ports.client.request<ApprovalReview>('control.approvalReviewStart', input);
    await scheduleReviewer(ports, review);
    return review;
  },
  'desktop.getApprovalReview': async (ports: ApprovalPorts, raw: unknown) => {
    const input = ApprovalReviewRefSchema.parse(raw);
    const review = await ports.client.request<ApprovalReview | null>(
      'control.approvalReviewGet',
      input,
    );
    if (review) await scheduleReviewer(ports, review);
    return review;
  },
  'desktop.getUserApprovals': handleGetUserApprovals,
  'desktop.getApprovalEditPreview': (ports: ApprovalPorts, raw: unknown) =>
    ports.client.request(
      'control.approvalEditPreview',
      GetApprovalEditPreviewInputSchema.parse(raw),
    ),
  'desktop.configureUserApproval': handleConfigureUserApproval,
  'desktop.decideUserApproval': handleDecideUserApproval,
};
