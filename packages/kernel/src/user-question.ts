import type { Task } from '../../contracts/src/index.js';
import { QuestionSchema, type UserQuestionView } from '../../contracts/src/user-task-proposal.js';
import type {
  UserRunRecord,
  UserTaskState,
  UserTurnRecord,
} from '../../contracts/src/user-task.js';
import type { Store } from '../../storage/src/index.js';
import { unverifiedQuestion } from './coding-claims.js';

// A plain follow-up can stop the task without replacing its last structured
// question. Preserve history for file delivery, but never offer stale choices.
export function currentQuestion(
  store: Pick<Store, 'getRecord'>,
  task: Task,
): UserQuestionView | null {
  if (task.stopReason !== 'NEEDS_INPUT') return null;
  const record = store.getRecord<UserQuestionView>('user-question', task.id);
  if (!record || record.taskId !== task.id || !record.questionId) return null;
  const state = store.getRecord<UserTaskState>('user-state', task.id);
  if (state?.taskId !== task.id || !state.runId) return null;
  const run = store.getRecord<UserRunRecord>('user-run', state.runId);
  if (
    run?.id !== state.runId ||
    run.taskId !== task.id ||
    run.state !== 'STOPPED' ||
    run.reason !== 'NEEDS_INPUT' ||
    run.inputVersion !== task.inputVersion ||
    run.contractVersion !== task.contractVersion
  )
    return null;
  const turn = store.getRecord<UserTurnRecord>('user-turn', record.questionId);
  if (
    turn?.id !== record.questionId ||
    turn.taskId !== task.id ||
    turn.runId !== run.id ||
    turn.ordinal !== state.nextTurnOrdinal - 1 ||
    turn.status !== 'SETTLED' ||
    turn.inputVersion !== task.inputVersion ||
    turn.contractVersion !== task.contractVersion ||
    !QuestionSchema.safeParse(record.question).success
  )
    return null;
  return {
    taskId: task.id,
    questionId: turn.id,
    question: record.question,
    ...(task.mode === 'coding' &&
      unverifiedQuestion(record.question) && { unverifiedTestClaims: true as const }),
    createdAt: record.createdAt,
  };
}
