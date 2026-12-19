import { z } from 'zod';
import { getPreferences } from './features/settings/preferences.js';
import { ProjectSnapshotSummarySchema } from '../../../../packages/contracts/src/project.js';
import { IdentifierSchema } from '../../../../packages/contracts/src/index.js';
import {
  ForkUserTaskInputSchema,
  type ForkUserTaskInput,
} from '../../../../packages/contracts/src/task-branch.js';
import {
  SubmitUserMessageInputSchema,
  type SubmitUserMessageInput,
} from '../../../../packages/contracts/src/user-task.js';
import {
  CreateAndStartUserTaskInputSchema,
  CreateAndStartResourceTaskInputSchema,
  InitialReasoningSchema,
  UserOpenReplayInputSchema,
} from '../../../../packages/contracts/src/user-open.js';

type DraftStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
interface DraftRead<T> {
  value: T;
  error: string;
}
const GOAL_KEY = 'horae.goal-draft.v1';
const MESSAGE_PREFIX = 'horae.message-draft.v1:';
const SUBMISSION_PREFIX = 'horae.pending-submission.v1:';
const FIRST_SEND_KEY = 'horae.pending-first-send.v1';
const FirstSendReplaySchema = z.union([
  UserOpenReplayInputSchema,
  CreateAndStartResourceTaskInputSchema,
]);
export function readFirstSend(storage = browserStorage) {
  return read(
    FIRST_SEND_KEY,
    z.strictObject({ version: z.literal(1), value: FirstSendReplaySchema }),
    null as z.infer<typeof FirstSendReplaySchema> | null,
    storage,
  );
}
export function saveFirstSend(value: unknown, storage = browserStorage): string {
  const parsed = z
    .union([CreateAndStartUserTaskInputSchema, CreateAndStartResourceTaskInputSchema])
    .safeParse(value);
  return parsed.success
    ? write(FIRST_SEND_KEY, parsed.data, storage)
    : '首次发送格式无效，尚未提交。';
}
export function clearFirstSend(storage = browserStorage): string {
  try {
    storage().removeItem(FIRST_SEND_KEY);
    return '';
  } catch {
    return '任务已创建，本机重试记录未清理。重试仍沿用同一身份。';
  }
}
const DraftText = z.string().max(32768);
const PendingForkSchema = z.strictObject({ version: z.literal(1), value: ForkUserTaskInputSchema });
const SideChatSchema = z.strictObject({
  version: z.literal(1),
  value: z
    .strictObject({
      message: DraftText,
      branch: z.strictObject({ input: ForkUserTaskInputSchema, opened: z.boolean() }).nullable(),
      // A side panel and the branch's main composer can have different drafts and
      // acknowledgements. Never infer ownership from the message text or task ID alone.
      pending: SubmitUserMessageInputSchema.optional(),
    })
    .refine(
      ({ branch, pending }) =>
        !pending ||
        (branch?.opened &&
          branch.input.forkTaskId === pending.taskId &&
          (pending.intent === 'ADVANCE' || pending.intent === 'QUEUE') &&
          !!pending.runPolicy &&
          !pending.attachments),
    ),
});
export type SideChatDraft = z.infer<typeof SideChatSchema>['value'];
const emptySideChat: SideChatDraft = { message: '', branch: null };
const GoalDraftSchema = z.strictObject({
  version: z.literal(1),
  value: z.strictObject({
    mode: z.enum(['coding', 'research', 'reasoning', 'general']),
    rootGoal: DraftText,
    hardConstraints: z.array(DraftText).max(32769),
    pauseGlobalMemory: z.boolean().optional(),
    initialReasoning: InitialReasoningSchema.optional(),
    projectSnapshot: ProjectSnapshotSummarySchema.optional(),
    connectionKey: z.string().max(512).optional(),
  }),
});
export type GoalDraft = z.infer<typeof GoalDraftSchema>['value'];
const MessageDraftSchema = z.strictObject({ version: z.literal(1), value: DraftText });
const defaultGoal = (): GoalDraft => ({
  mode: getPreferences().defaultMode,
  rootGoal: '',
  hardConstraints: [],
});

function browserStorage(): DraftStorage {
  return localStorage;
}
function messageKey(taskId: string): string {
  return MESSAGE_PREFIX + IdentifierSchema.parse(taskId);
}
function read<T>(
  key: string,
  schema: z.ZodType<{ version: 1; value: T }>,
  fallback: T,
  storage: () => DraftStorage,
): DraftRead<T> {
  try {
    const raw = storage().getItem(key);
    if (raw === null) return { value: fallback, error: '' };
    if (raw.length > 1_048_576) throw new Error('Draft exceeds local size limit');
    return { value: schema.parse(JSON.parse(raw)).value, error: '' };
  } catch {
    return { value: fallback, error: '无法恢复这份本机草稿；任务中的已提交内容不受影响。' };
  }
}
function write(key: string, value: unknown, storage: () => DraftStorage): string {
  try {
    const raw = JSON.stringify({ version: 1, value });
    if (raw.length > 1_048_576) throw new Error('Draft exceeds local size limit');
    storage().setItem(key, raw);
    return '';
  } catch {
    return '草稿尚未保存到本机；请保留当前窗口或复制内容后重试。';
  }
}
export function readGoalDraft(storage = browserStorage): DraftRead<GoalDraft> {
  const result = read(GOAL_KEY, GoalDraftSchema, defaultGoal(), storage);
  return {
    ...result,
    value: {
      mode: result.value.mode,
      rootGoal: result.value.rootGoal,
      hardConstraints: result.value.hardConstraints,
      ...(result.value.pauseGlobalMemory ? { pauseGlobalMemory: true } : {}),
      ...(result.value.initialReasoning && { initialReasoning: result.value.initialReasoning }),
      ...(result.value.projectSnapshot ? { projectSnapshot: result.value.projectSnapshot } : {}),
      ...(result.value.connectionKey !== undefined
        ? { connectionKey: result.value.connectionKey }
        : {}),
    },
  };
}
export function saveGoalDraft(value: GoalDraft, storage = browserStorage): string {
  if (!GoalDraftSchema.safeParse({ version: 1, value }).success)
    return '任务草稿格式无效，尚未保存到本机。';
  return write(GOAL_KEY, value, storage);
}
export function readMessageDraft(taskId: string, storage = browserStorage): DraftRead<string> {
  return read(messageKey(taskId), MessageDraftSchema, '', storage);
}
export function saveMessageDraft(taskId: string, value: string, storage = browserStorage): string {
  if (!DraftText.safeParse(value).success) return '消息草稿超过本机保存上限。';
  return write(messageKey(taskId), value, storage);
}
export function readPendingSubmission(
  taskId: string,
  storage = browserStorage,
): DraftRead<SubmitUserMessageInput | null> {
  const result = read(
    SUBMISSION_PREFIX + IdentifierSchema.parse(taskId),
    z.strictObject({
      version: z.literal(1),
      value: SubmitUserMessageInputSchema,
    }),
    null as SubmitUserMessageInput | null,
    storage,
  );
  if (result.value && result.value.taskId !== taskId)
    return { value: null, error: '上次提交的任务身份不匹配；请先核对任务记录。' };
  return result;
}
export function savePendingSubmission(
  value: SubmitUserMessageInput,
  storage = browserStorage,
): string {
  const result = SubmitUserMessageInputSchema.safeParse(value);
  if (!result.success)
    return '消息或推进授权无效；消息需在 64 KiB UTF-8 以内，推进步数需为 1–200。';
  return write(SUBMISSION_PREFIX + result.data.taskId, result.data, storage);
}
export function clearPendingSubmission(taskId: string, storage = browserStorage): string {
  try {
    storage().removeItem(SUBMISSION_PREFIX + IdentifierSchema.parse(taskId));
    return '';
  } catch {
    return '提交回执已收到，但本机重试记录尚未清理；恢复时会先核对同一提交。';
  }
}

export function readPendingFork(taskId: string, storage = browserStorage) {
  const result = read<ForkUserTaskInput | null>(
    'horae.pending-fork.v1:' + taskId,
    PendingForkSchema,
    null,
    storage,
  );
  if (result.value && result.value.taskId !== taskId)
    return { value: null, error: '上次分叉的来源不匹配。' };
  return result;
}

export function savePendingFork(input: ForkUserTaskInput, storage = browserStorage): string {
  return write('horae.pending-fork.v1:' + input.taskId, input, storage);
}

export function clearPendingFork(input: ForkUserTaskInput, storage = browserStorage): string {
  try {
    if (readPendingFork(input.taskId, storage).value?.requestId === input.requestId)
      storage().removeItem('horae.pending-fork.v1:' + input.taskId);
    return '';
  } catch {
    return '本机分叉记录清理失败，重试仍会核对原请求。';
  }
}

export function readSideChat(taskId: string, storage = browserStorage) {
  const result = read('horae.side-chat.v1:' + taskId, SideChatSchema, emptySideChat, storage);
  if (result.value.branch && result.value.branch.input.taskId !== taskId)
    return { value: emptySideChat, error: '侧聊草稿的来源不匹配。' };
  return result;
}

export function saveSideChat(
  taskId: string,
  draft: SideChatDraft,
  storage = browserStorage,
): string {
  const parsed = SideChatSchema.shape.value.safeParse(draft);
  if (!parsed.success || (draft.branch && draft.branch.input.taskId !== taskId))
    return '侧聊草稿与分支不匹配，或消息超过 64 KiB。请核对后重试。';
  return write('horae.side-chat.v1:' + taskId, parsed.data, storage);
}
