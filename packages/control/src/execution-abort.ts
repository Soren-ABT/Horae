import {
  allowsAssistantPreview,
  type ReadAssistantPreview,
} from '../../contracts/src/assistant-preview.js';
import type { UserReasoningView } from '../../contracts/src/reasoning-assist.js';
import { DirectedDialogueVersion } from '../../contracts/src/reasoning-dialogue.js';
import type { UserTaskView, UserTurnRecord } from '../../contracts/src/user-task.js';
import type { ModelStreamObserver } from '../../kernel/src/model-runner.js';
import type { TaskView } from '../../kernel/src/index.js';
import { AssistantPreview } from './assistant-preview.js';

export interface ExecutionAbort {
  controller: AbortController;
  runId?: string;
  ownerEpoch?: number;
  inputVersion?: number;
  contractVersion?: number;
  abortBeforeVersion?: number;
  cancelThroughVersion?: number;
  modelTurns?: Map<string, ModelTurnHandle>;
  previewOperationId?: string;
}
interface ModelTurnHandle {
  operationId: string;
  workUnitId?: string;
  epoch?: number;
  abort?: () => void;
  preview?: AssistantPreview;
}

/** A dispatched call can finish billing when every intervening epoch came from a saved supplement. */
export function awaitsSupersededSeatReceipt(
  view: UserReasoningView,
  operationId: string,
  epoch?: number,
) {
  const { unit, activeOperations } = view;
  const task = view.view.task;
  if (
    epoch === undefined ||
    epoch >= unit.epoch ||
    unit.dialogue?.version !== DirectedDialogueVersion ||
    task.ownerEpoch !== unit.ownerEpoch ||
    task.authorizationVersion !== unit.authorizationVersion ||
    task.contractVersion !== unit.contractVersion ||
    task.inputVersion !== unit.inputVersion ||
    ['ACCEPTED', 'CANCELLED'].includes(task.status)
  )
    return false;
  const outcome = unit.dialogue.outcome;
  if (
    unit.state !== 'ACTIVE' &&
    !(
      unit.state === 'RETURNED' &&
      outcome?.kind === 'LIMITED' &&
      outcome.report.limitReason === 'UNREVIEWED_INPUT'
    )
  )
    return false;
  const superseded = unit.userMessages?.filter(
    (item) =>
      item.submission && item.submission.epoch >= epoch && item.submission.epoch < unit.epoch,
  );
  return (
    superseded?.length === unit.epoch - epoch &&
    new Set(superseded.map((item) => item.submission!.epoch)).size === superseded.length &&
    activeOperations.some(
      (operation) =>
        operation.operationId === operationId &&
        operation.runId === unit.sourceRunId &&
        operation.epoch === epoch &&
        operation.status === 'DISPATCHED',
    )
  );
}

export function observeExecutionTurn(handle: ExecutionAbort, changed?: () => void) {
  return (
    turn: UserTurnRecord | null,
    abort?: () => void,
    operationId?: string,
    literalDialogueRequests = false,
    nativeTools = false,
  ): ModelStreamObserver | void => {
    if (!turn) {
      if (operationId) handle.modelTurns?.delete(operationId);
      else handle.modelTurns?.clear();
      if (!operationId || operationId === handle.previewOperationId) {
        delete handle.previewOperationId;
        changed?.();
      }
      return;
    }
    const modelTurn: ModelTurnHandle = {
      operationId: turn.operationId,
      ...(abort ? { abort } : {}),
      ...(turn.reasoning
        ? { workUnitId: turn.reasoning.workUnitId, epoch: turn.reasoning.epoch }
        : turn.reasoningAdvisory
          ? {
              workUnitId: turn.reasoningAdvisory.workUnitId,
              epoch: turn.reasoningAdvisory.workUnitEpoch,
            }
          : {}),
    };
    const turns = (handle.modelTurns ??= new Map());
    turns.set(modelTurn.operationId, modelTurn);
    if (allowsAssistantPreview(turn)) {
      handle.previewOperationId = modelTurn.operationId;
      changed?.();
    }
    return (event, sequence) => {
      if (
        turns.get(modelTurn.operationId) !== modelTurn ||
        handle.previewOperationId !== modelTurn.operationId ||
        handle.controller.signal.aborted
      )
        return;
      const preview = (modelTurn.preview ??= new AssistantPreview(
        modelTurn.operationId,
        literalDialogueRequests,
        nativeTools,
      ));
      const previous = preview.sequence;
      preview.observe(event, sequence);
      if (previous !== preview.sequence) changed?.();
    };
  };
}

export function readExecutionPreview(
  handle: ExecutionAbort | undefined,
  input: ReadAssistantPreview,
) {
  if (!handle || handle.runId !== input.runId || handle.controller.signal.aborted) return null;
  if (!handle.previewOperationId) return null;
  if (input.operationId && input.operationId !== handle.previewOperationId) {
    // The run advanced. Invalidate the old cursor before the client reads the next turn.
    return {
      operationId: input.operationId,
      fromSequence: 0,
      nextSequence: input.afterSequence ?? 0,
      text: '',
      reset: true,
      truncated: false,
    };
  }
  return handle.modelTurns?.get(handle.previewOperationId)?.preview?.read(input) ?? null;
}
export function deferUserRun(
  previous: Promise<unknown> | undefined,
  schedule?: () => void,
): boolean {
  if (!previous) return false;
  if (schedule) void previous.then(schedule, schedule);
  return true;
}

export function currentUserRun(current: UserTaskView | null, authorized: TaskView, runId?: string) {
  // A newer authority mutation owns scheduling. An old acknowledgement cannot start a run.
  if (current?.run?.state !== 'ACTIVE') return null;
  const task = current.view.task;
  const expected = authorized.task;
  const matches = runId
    ? current.run.id === runId &&
      task.inputVersion === expected.inputVersion &&
      task.contractVersion === expected.contractVersion &&
      task.authorizationVersion === expected.authorizationVersion &&
      task.ownerEpoch === expected.ownerEpoch
    : task.revision === expected.revision;
  return matches ? current.run : null;
}
