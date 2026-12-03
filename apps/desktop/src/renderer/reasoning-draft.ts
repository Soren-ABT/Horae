import { z } from 'zod';
import { IdentifierSchema, canonicalJson } from '../../../../packages/contracts/src/index.js';
import {
  StartUserReasoningInputSchema,
  ReasoningTargetSchema,
  ReasoningConsumerSchema,
  ControlUserReasoningInputSchema,
  type StartUserReasoningInput,
} from '../../../../packages/contracts/src/reasoning-assist.js';
import { CollaborationModelInputSchema } from '../../../../packages/contracts/src/collaboration.js';
import {
  DialoguePurposeSchema,
  ReasoningDialogueDefaultCalls,
  ReasoningDialogueMinimumCalls,
} from '../../../../packages/contracts/src/reasoning-dialogue.js';

type DraftStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
const DraftExecutionSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('SINGLE'), model: CollaborationModelInputSchema.optional() }),
  z.strictObject({
    kind: z.literal('BILATERAL_DIALOGUE'),
    purpose: DialoguePurposeSchema,
    a: CollaborationModelInputSchema.optional(),
    b: CollaborationModelInputSchema.optional(),
  }),
  z.strictObject({
    kind: z.literal('SEQUENTIAL_REVIEW'),
    solver: CollaborationModelInputSchema.nullable(),
    critic: CollaborationModelInputSchema.nullable(),
    synthesis: z
      .union([z.strictObject({ reuse: z.literal('SOLVER') }), CollaborationModelInputSchema])
      .nullable(),
    rounds: z.number().int().min(1).max(4),
    note: z.string().max(1024).optional(),
  }),
]);
export type ReasoningExecutionDraft = z.infer<typeof DraftExecutionSchema>;
const PoolExecutionDraftSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('BILATERAL_DIALOGUE'),
    purpose: DialoguePurposeSchema,
    aModelEntryId: z.union([IdentifierSchema, z.literal('')]),
    bModelEntryId: z.union([IdentifierSchema, z.literal('')]),
  }),
  z.strictObject({
    kind: z.literal('SEQUENTIAL_REVIEW'),
    solverModelEntryId: z.union([IdentifierSchema, z.literal('')]),
    criticModelEntryId: z.union([IdentifierSchema, z.literal('')]),
    synthesisModelEntryId: z.union([IdentifierSchema, z.literal('')]),
    reuseSolver: z.boolean(),
    rounds: z.number().int().min(1).max(4),
  }),
]);
export type PoolExecutionDraft = z.infer<typeof PoolExecutionDraftSchema>;
const SelectionSchema = z.strictObject({
  enabled: z.boolean(),
  maxCalls: z.number().int().min(1).max(32),
  runMaxSteps: z.number().int().min(1).max(200).default(8),
  target: ReasoningTargetSchema.default({ kind: 'ROOT' }),
  execution: DraftExecutionSchema.optional(),
  modelEntryId: z.union([IdentifierSchema, z.literal('')]).optional(),
  poolExecution: PoolExecutionDraftSchema.optional(),
  consumer: ReasoningConsumerSchema.optional(),
  consumerLabel: z.string().max(8192).optional(),
});
export type ReasoningDraftSelection = z.infer<typeof SelectionSchema>;
export function resolvePoolReasoningExecution(
  draft: PoolExecutionDraft | undefined,
): StartUserReasoningInput['execution'] | null {
  if (!draft) return undefined;
  if (draft.kind === 'BILATERAL_DIALOGUE')
    return {
      kind: draft.kind,
      purpose: draft.purpose,
      ...(draft.aModelEntryId ? { a: { modelEntryId: draft.aModelEntryId } } : {}),
      ...(draft.bModelEntryId ? { b: { modelEntryId: draft.bModelEntryId } } : {}),
    };
  if (
    !draft.solverModelEntryId ||
    !draft.criticModelEntryId ||
    (!draft.reuseSolver && !draft.synthesisModelEntryId)
  )
    return null;
  return {
    kind: 'SEQUENTIAL_REVIEW',
    solver: { modelEntryId: draft.solverModelEntryId },
    critic: { modelEntryId: draft.criticModelEntryId },
    synthesis: draft.reuseSolver
      ? { reuse: 'SOLVER' }
      : { modelEntryId: draft.synthesisModelEntryId },
    rounds: draft.rounds,
    reason: `用户选择冻结推理池内的求解、批判与修正模型，共 ${draft.rounds} 轮。`,
  };
}
export function completedReasoningSelection(
  input: StartUserReasoningInput,
  defaultRunMaxSteps: number,
  usedPoolDialogue = false,
): ReasoningDraftSelection {
  const execution = input.execution;
  const discussion =
    execution?.kind === 'BILATERAL_DIALOGUE' &&
    (execution.maxDiscussionRounds !== undefined || execution.minDiscussionRounds !== undefined);
  const next: ReasoningDraftSelection = {
    enabled: false,
    maxCalls: discussion ? ReasoningDialogueDefaultCalls : input.maxCalls,
    runMaxSteps: discussion
      ? defaultRunMaxSteps
      : (input.runPolicy?.maxSteps ?? defaultRunMaxSteps),
    target: { kind: 'ROOT' },
    ...(input.modelEntryId ? { modelEntryId: input.modelEntryId } : {}),
  };
  if (!execution || discussion) return next;
  if (execution.kind === 'BILATERAL_DIALOGUE') {
    if (!execution.purpose) return next;
    const a = execution.a && 'modelEntryId' in execution.a ? execution.a.modelEntryId : undefined;
    const b = execution.b && 'modelEntryId' in execution.b ? execution.b.modelEntryId : undefined;
    if (usedPoolDialogue || a || b)
      next.poolExecution = {
        kind: execution.kind,
        purpose: execution.purpose,
        aModelEntryId: a ?? '',
        bModelEntryId: b ?? '',
      };
    else
      next.execution = {
        kind: execution.kind,
        purpose: execution.purpose,
        ...(execution.a && 'connectionId' in execution.a ? { a: execution.a } : {}),
        ...(execution.b && 'connectionId' in execution.b ? { b: execution.b } : {}),
      };
    return next;
  }
  if (
    execution.kind === 'SEQUENTIAL_REVIEW' &&
    'modelEntryId' in execution.solver &&
    'modelEntryId' in execution.critic &&
    ('reuse' in execution.synthesis || 'modelEntryId' in execution.synthesis)
  ) {
    next.poolExecution = {
      kind: execution.kind,
      solverModelEntryId: execution.solver.modelEntryId,
      criticModelEntryId: execution.critic.modelEntryId,
      synthesisModelEntryId:
        'modelEntryId' in execution.synthesis ? execution.synthesis.modelEntryId : '',
      reuseSolver: 'reuse' in execution.synthesis,
      rounds: execution.rounds,
    };
  } else {
    const parsed = DraftExecutionSchema.safeParse(
      execution.kind === 'SINGLE'
        ? execution
        : {
            kind: execution.kind,
            solver: execution.solver,
            critic: execution.critic,
            synthesis: execution.synthesis,
            rounds: execution.rounds,
            note: '',
          },
    );
    if (parsed.success) next.execution = parsed.data;
  }
  return next;
}
const key = (taskId: string) => 'horae.reasoning-draft.v1:' + IdentifierSchema.parse(taskId);
const browserStorage = (): DraftStorage => localStorage;

/** This is an unsent routing choice, never execution authority. The question
 * remains in the existing task message draft so toggling the chip loses no text. */
export function readReasoningDraft(
  taskId: string,
  defaultMaxCalls: number,
  storage = browserStorage,
  defaultRunMaxSteps = 8,
): { value: ReasoningDraftSelection; error: string } {
  const fallback = {
    enabled: false,
    maxCalls: Math.max(1, Math.min(32, Math.floor(defaultMaxCalls) || 1)),
    runMaxSteps: Math.max(1, Math.min(200, Math.floor(defaultRunMaxSteps) || 1)),
    target: { kind: 'ROOT' } as const,
  };
  try {
    const raw = storage().getItem(key(taskId));
    if (raw === null) return { value: fallback, error: '' };
    if (raw.length > 131072) throw new Error('Reasoning draft is too large');
    const parsed = z
      .strictObject({ version: z.literal(1), value: SelectionSchema })
      .parse(JSON.parse(raw));
    return { value: parsed.value, error: '' };
  } catch {
    return {
      value: fallback,
      error: '推理草稿标记无法读取。请明确选择普通消息或深入推理后再发送。',
    };
  }
}
export function resolveReasoningExecution(
  draft: ReasoningExecutionDraft | undefined,
): StartUserReasoningInput['execution'] | null {
  if (!draft) return { kind: 'SINGLE' };
  if (draft.kind !== 'SEQUENTIAL_REVIEW') return draft;
  if (!draft.solver || !draft.critic || !draft.synthesis) return null;
  const identity = (slot: NonNullable<typeof draft.solver>) =>
    slot.connectionId + '@v' + slot.connectionRevision;
  const synthesis =
    'reuse' in draft.synthesis
      ? '复用求解模型 ' + identity(draft.solver)
      : identity(draft.synthesis);
  const reason = `用户为本次推理显式选择 ${draft.rounds} 轮；求解 ${identity(draft.solver)}，批判 ${identity(draft.critic)}，合成 ${synthesis}。${draft.note?.trim() ? ' 用户备注：' + draft.note.trim() : ''}`;
  return {
    kind: draft.kind,
    rounds: draft.rounds,
    solver: draft.solver,
    critic: draft.critic,
    synthesis: draft.synthesis,
    reason,
  };
}
export function reasoningMinimumCalls(
  draft: ReasoningExecutionDraft | PoolExecutionDraft | undefined,
): number {
  if (draft?.kind === 'BILATERAL_DIALOGUE') return ReasoningDialogueMinimumCalls;
  return draft?.kind === 'SEQUENTIAL_REVIEW' ? 1 + 2 * draft.rounds : 1;
}

export function saveReasoningDraft(
  taskId: string,
  value: z.input<typeof SelectionSchema>,
  storage = browserStorage,
): string {
  const parsed = SelectionSchema.safeParse(value);
  if (!parsed.success) return '推理调用上限必须是 1–32 之间的整数。';
  try {
    storage().setItem(key(taskId), JSON.stringify({ version: 1, value: parsed.data }));
    return '';
  } catch {
    return '推理草稿标记尚未保存到本机；请保留问题并重试。';
  }
}

const pendingKey = (taskId: string) =>
  'horae.pending-reasoning.v1:' + IdentifierSchema.parse(taskId);
export function readPendingReasoning(taskId: string, storage = browserStorage) {
  try {
    const raw = storage().getItem(pendingKey(taskId));
    if (raw === null) return { value: null, error: '' };
    if (raw.length > 131072) throw new Error('Oversized pending request');
    const value = z
      .strictObject({ version: z.literal(1), value: StartUserReasoningInputSchema })
      .parse(JSON.parse(raw)).value;
    if (value.taskId !== taskId) throw new Error('Wrong task');
    return { value, error: '' };
  } catch {
    return {
      value: null,
      error: '上次推理提交的本机记录无法核对；请保留问题并检查任务记录，暂不创建另一份推理。',
    };
  }
}
export function savePendingReasoning(
  value: StartUserReasoningInput,
  storage = browserStorage,
): string {
  const parsed = StartUserReasoningInputSchema.safeParse(value);
  if (!parsed.success) return '推理问题或本次授权无效，尚未提交。';
  try {
    storage().setItem(
      pendingKey(parsed.data.taskId),
      JSON.stringify({ version: 1, value: parsed.data }),
    );
    return '';
  } catch {
    return '推理提交身份尚未保存，未发送请求。';
  }
}
export function clearPendingReasoning(taskId: string, storage = browserStorage): string {
  try {
    storage().removeItem(pendingKey(taskId));
    return '';
  } catch {
    return '推理已创建，本机待核对记录尚未清理；重试仍沿用原身份。';
  }
}

export async function reasoningRequestHash(input: StartUserReasoningInput): Promise<string> {
  const bytes = new TextEncoder().encode(canonicalJson(StartUserReasoningInputSchema.parse(input)));
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (value) => value.toString(16).padStart(2, '0')).join(
    '',
  );
}

const AnswerStateSchema = z.strictObject({
  text: z.string().max(8192),
  pending: z
    .strictObject({
      command: ControlUserReasoningInputSchema.refine((input) => input.action === 'ANSWER'),
      existingIds: z.array(IdentifierSchema).max(1024),
    })
    .nullable(),
});
export type ReasoningAnswerDraft = z.infer<typeof AnswerStateSchema>;
const answerKey = (taskId: string, workUnitId: string) =>
  'horae.reasoning-answer.v1:' +
  IdentifierSchema.parse(taskId) +
  ':' +
  IdentifierSchema.parse(workUnitId);
export function readReasoningAnswer(
  taskId: string,
  workUnitId: string,
  storage = browserStorage,
): { value: ReasoningAnswerDraft; error: string } {
  try {
    const raw = storage().getItem(answerKey(taskId, workUnitId));
    if (raw === null) return { value: { text: '', pending: null }, error: '' };
    if (raw.length > 262144) throw new Error('Oversized local answer');
    const value = z
      .strictObject({ version: z.literal(1), value: AnswerStateSchema })
      .parse(JSON.parse(raw)).value;
    if (
      value.pending &&
      (value.pending.command.taskId !== taskId || value.pending.command.workUnitId !== workUnitId)
    )
      throw new Error('Wrong answer owner');
    return { value, error: '' };
  } catch {
    return {
      value: { text: '', pending: null },
      error: '局部补充草稿无法核对，请先检查这次推理已保存的补充记录。',
    };
  }
}
export function saveReasoningAnswer(
  taskId: string,
  workUnitId: string,
  value: ReasoningAnswerDraft,
  storage = browserStorage,
): string {
  const parsed = AnswerStateSchema.safeParse(value);
  if (
    !parsed.success ||
    (parsed.data.pending &&
      (parsed.data.pending.command.taskId !== taskId ||
        parsed.data.pending.command.workUnitId !== workUnitId))
  )
    return '局部补充与本次推理身份不匹配，未发送。';
  try {
    storage().setItem(
      answerKey(taskId, workUnitId),
      JSON.stringify({ version: 1, value: parsed.data }),
    );
    return '';
  } catch {
    return '局部补充身份尚未保存，未发送新请求。';
  }
}
