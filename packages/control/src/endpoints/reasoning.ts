import { GetUserReasoningHistoryInputSchema } from '../../../contracts/src/reasoning-history-index.js';
import {
  StartUserReasoningInputSchema,
  GetUserReasoningInputSchema,
  ListUserReasoningInputSchema,
  ControlUserReasoningInputSchema,
  reasoningAnswerReceipt,
  CheckUserReasoningInputSchema,
  HandoffUserReasoningInputSchema,
  AdoptUserReasoningInputSchema,
  type UserReasoningView,
  type StartUserReasoningInput,
  ConfigureUserReasoningPolicyInputSchema,
  GetUserReasoningPolicyInputSchema,
  GetUserReasoningTriggersInputSchema,
  type UserReasoningPolicyView,
} from '../../../contracts/src/reasoning-assist.js';
import { KernelClient } from '../../../kernel/src/index.js';
import { type UserTaskView } from '../../../contracts/src/user-task.js';
import type { Identity, Applied, Receipt } from '../endpoint-types.js';
import { reasoningStartRejection } from '../endpoint-support.js';
import {
  OpenReasoningViewSchema,
  type ReasoningViewMethod,
  type ReasoningViewPages,
} from '../reasoning-view-pages.js';
import type { z } from 'zod';
export interface ReasoningPorts {
  viewPages: ReasoningViewPages;
  invokeView: (
    method: z.infer<typeof ReasoningViewMethod>,
    input: unknown,
    mutationId: string,
  ) => Promise<UserReasoningView>;
  client: Pick<KernelClient, 'request'>;
  receipt: (identity: Identity) => Promise<Receipt>;
  afterReasoningPolicy: (result: UserReasoningPolicyView) => void;
  changed: () => void;
  reasoningPreflight: (
    current: UserTaskView,
    start?: StartUserReasoningInput,
    existing?: UserReasoningView,
  ) => Promise<void>;
  afterReasoningMutation: (
    method: string,
    raw: unknown,
    result: UserReasoningView,
  ) => Promise<void>;
}
async function handleGetUserReasoningPolicy(ports: ReasoningPorts, raw: unknown): Promise<unknown> {
  return ports.client.request(
    'control.userReasoningPolicyGet',
    GetUserReasoningPolicyInputSchema.parse(raw),
  );
}
async function handleGetUserReasoningTriggers(
  ports: ReasoningPorts,
  raw: unknown,
): Promise<unknown> {
  return ports.client.request(
    'control.userReasoningTriggers',
    GetUserReasoningTriggersInputSchema.parse(raw),
  );
}
async function handleConfigureUserReasoningPolicy(
  ports: ReasoningPorts,
  raw: unknown,
  identity: Identity | undefined,
): Promise<unknown> {
  const input = ConfigureUserReasoningPolicyInputSchema.parse(raw);
  let result: UserReasoningPolicyView;
  try {
    result = (
      await ports.client.request<Applied<UserReasoningPolicyView>>(
        'control.userReasoningPolicyConfigure',
        { ...identity!, input },
      )
    ).result;
  } catch (error) {
    const receipt = await ports.receipt(identity!).catch(() => undefined);
    if (!receipt?.found) throw error;
    result = receipt.result as UserReasoningPolicyView;
  }
  ports.afterReasoningPolicy(result);
  ports.changed();
  return result;
}
async function handleGetUserReasoning(ports: ReasoningPorts, raw: unknown): Promise<unknown> {
  return ports.client.request('control.userReasoningGet', GetUserReasoningInputSchema.parse(raw));
}
async function handleListUserReasoning(ports: ReasoningPorts, raw: unknown): Promise<unknown> {
  return ports.client.request('control.userReasoningList', ListUserReasoningInputSchema.parse(raw));
}
async function handleStartUserReasoning(
  ports: ReasoningPorts,
  method:
    | 'desktop.startUserReasoning'
    | 'desktop.controlUserReasoning'
    | 'desktop.checkUserReasoning'
    | 'desktop.handoffUserReasoning'
    | 'desktop.adoptUserReasoning',
  raw: unknown,
  identity: Identity | undefined,
): Promise<unknown> {
  const input =
    method === 'desktop.startUserReasoning'
      ? StartUserReasoningInputSchema.parse(raw)
      : method === 'desktop.controlUserReasoning'
        ? ControlUserReasoningInputSchema.parse(raw)
        : method === 'desktop.checkUserReasoning'
          ? CheckUserReasoningInputSchema.parse(raw)
          : method === 'desktop.handoffUserReasoning'
            ? HandoffUserReasoningInputSchema.parse(raw)
            : AdoptUserReasoningInputSchema.parse(raw);
  if (
    method === 'desktop.startUserReasoning' ||
    (method === 'desktop.controlUserReasoning' &&
      'action' in input &&
      (input.action === 'RESUME' || input.action === 'ANSWER'))
  ) {
    const [current, detail] = await Promise.all([
      ports.client.request<UserTaskView | null>('control.userTask', { taskId: input.taskId }),
      method === 'desktop.controlUserReasoning' && 'workUnitId' in input
        ? ports.client.request<UserReasoningView>('control.userReasoningGet', {
            taskId: input.taskId,
            workUnitId: input.workUnitId,
          })
        : undefined,
    ]);
    if (!current) throw new Error('USER_TASK_REQUIRED');
    if (
      detail &&
      'action' in input &&
      input.action === 'ANSWER' &&
      reasoningAnswerReceipt(detail.unit, input) === 'RECEIVED'
    )
      return detail;
    // A local execution plan is its own explicit recipient authorization.
    // Never silently borrow a root reviewer or a cluster role for it.
    try {
      if (!(
        'expectedAnswerDelivery' in input && input.expectedAnswerDelivery === 'CONSUMER_UNREVIEWED'
      )) {
        await ports.reasoningPreflight(
          current,
          method === 'desktop.startUserReasoning' ? (input as StartUserReasoningInput) : undefined,
          detail,
        );
      }
    } catch (error) {
      throw method === 'desktop.startUserReasoning' ? reasoningStartRejection(error) : error;
    }
  }
  const kind = {
    'desktop.startUserReasoning': 'control.userReasoningStart',
    'desktop.controlUserReasoning': 'control.userReasoningControl',
    'desktop.checkUserReasoning': 'control.userReasoningCheck',
    'desktop.handoffUserReasoning': 'control.userReasoningHandoff',
    'desktop.adoptUserReasoning': 'control.userReasoningAdopt',
  }[method];
  let result: UserReasoningView;
  try {
    result = (
      await ports.client.request<Applied<UserReasoningView>>(kind, {
        ...identity!,
        input,
      })
    ).result;
  } catch (error) {
    const receipt = await ports.receipt(identity!).catch(() => undefined);
    if (!receipt?.found) {
      if (receipt && method === 'desktop.startUserReasoning') throw reasoningStartRejection(error);
      throw error;
    }
    result = receipt.result as UserReasoningView;
  }
  await ports.afterReasoningMutation(method, raw, result);
  ports.changed();
  return result;
}
export const ReasoningEndpoints = {
  'desktop.openReasoningView': async (
    ports: ReasoningPorts,
    raw: unknown,
    _identity: Identity | undefined,
    mutationId: string,
  ) => {
    const request = OpenReasoningViewSchema.parse(raw);
    return ports.viewPages.open(
      await ports.invokeView(request.method, request.input, mutationId),
      request.knownDigest,
    );
  },
  'desktop.readReasoningViewPage': async (ports: ReasoningPorts, raw: unknown) =>
    ports.viewPages.read(raw),
  'desktop.getUserReasoningPolicy': handleGetUserReasoningPolicy,
  'desktop.getUserReasoningTriggers': handleGetUserReasoningTriggers,
  'desktop.configureUserReasoningPolicy': handleConfigureUserReasoningPolicy,
  'desktop.getUserReasoning': handleGetUserReasoning,
  'desktop.listUserReasoning': handleListUserReasoning,
  'desktop.getUserReasoningHistory': (ports: ReasoningPorts, raw: unknown) =>
    ports.client.request(
      'control.userReasoningHistory',
      GetUserReasoningHistoryInputSchema.parse(raw),
    ),
  'desktop.startUserReasoning': (
    ports: ReasoningPorts,
    raw: unknown,
    identity: Identity | undefined,
  ) => handleStartUserReasoning(ports, 'desktop.startUserReasoning', raw, identity),
  'desktop.controlUserReasoning': (
    ports: ReasoningPorts,
    raw: unknown,
    identity: Identity | undefined,
  ) => handleStartUserReasoning(ports, 'desktop.controlUserReasoning', raw, identity),
  'desktop.checkUserReasoning': (
    ports: ReasoningPorts,
    raw: unknown,
    identity: Identity | undefined,
  ) => handleStartUserReasoning(ports, 'desktop.checkUserReasoning', raw, identity),
  'desktop.handoffUserReasoning': (
    ports: ReasoningPorts,
    raw: unknown,
    identity: Identity | undefined,
  ) => handleStartUserReasoning(ports, 'desktop.handoffUserReasoning', raw, identity),
  'desktop.adoptUserReasoning': (
    ports: ReasoningPorts,
    raw: unknown,
    identity: Identity | undefined,
  ) => handleStartUserReasoning(ports, 'desktop.adoptUserReasoning', raw, identity),
};
