import { randomUUID } from 'node:crypto';
import { HoraeError } from '../../contracts/src/index.js';
import {
  configuredDiscussionLimit,
  ReasoningDialogueMinimumCalls,
} from '../../contracts/src/reasoning-dialogue.js';
import type { InitialReasoning } from '../../contracts/src/user-open.js';
import type { Engine, TaskView } from './engine.js';
import type { ModelResourceAuthority } from './model-resources.js';

// Enqueue before committing first send so a retry never starts a second work unit
// and an ordinary root turn cannot race ahead of a requested solver.
export function startInitialReasoning(
  engine: Engine,
  resources: ModelResourceAuthority,
  view: TaskView,
  runId: string,
  selection: InitialReasoning,
  question: string,
  maxSteps: number,
) {
  const task = view.task;
  const snapshot = resources.snapshot(task.id);
  const pool = snapshot?.pools.find((p) => p.role === 'REASONING');
  if (!snapshot || !pool?.members.length || snapshot.preferences.reasoning?.mode === 'OFF')
    throw new HoraeError(
      'ROLE_POOL_UNAVAILABLE',
      'Manual reasoning requires an available reasoning pool',
    );
  const grant = Math.min(maxSteps, snapshot.preferences.limits.maxCalls);
  if (grant < (selection.kind === 'SINGLE' ? 2 : ReasoningDialogueMinimumCalls))
    throw new HoraeError(
      'ROLE_POOL_UNAVAILABLE',
      'Not enough calls for the selected reasoning mode',
    );
  const execution =
    selection.kind === 'SINGLE'
      ? {
          execution: { kind: 'SINGLE', returnToConsumer: true },
          maxCalls: 1,
          ...(selection.modelEntryId && { modelEntryId: selection.modelEntryId }),
        }
      : {
          execution: {
            kind: 'BILATERAL_DIALOGUE',
            maxDiscussionRounds: configuredDiscussionLimit(snapshot.preferences.reasoning),
            ...(selection.aModelEntryId && { a: { modelEntryId: selection.aModelEntryId } }),
            ...(selection.bModelEntryId && { b: { modelEntryId: selection.bModelEntryId } }),
          },
          maxCalls: grant,
        };
  try {
    engine.userReasoningStart({
      taskId: task.id,
      workUnitId: randomUUID(),
      expectedRevision: task.revision,
      expectedRunId: runId,
      expectedOwnerEpoch: task.ownerEpoch,
      target: { kind: 'ROOT' },
      question,
      ...execution,
    });
  } catch (error) {
    if (
      error instanceof HoraeError &&
      [
        'REASONING_POOL_EMPTY',
        'REASONING_BUDGET_OR_STEPS_PROTECTED',
        'MODEL_ACCOUNT_BUSY',
      ].includes(error.code)
    )
      throw new HoraeError('ROLE_POOL_UNAVAILABLE', error.message);
    throw error;
  }
}
