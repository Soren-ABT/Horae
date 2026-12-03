import { HoraeError, type ModelExecutionRecord } from '../../contracts/src/index.js';
import type { GoalProgressSchema, SessionGoal } from '../../contracts/src/session-goal.js';
import type { UserRunRecord } from '../../contracts/src/user-task.js';
import { estimateModelInput } from '../../providers/src/input-meter.js';
import type { Store } from '../../storage/src/index.js';
import type { ModelResultFacts } from './user-result-types.js';
import type { z } from 'zod';

interface GoalCharge {
  taskId: string;
  goalId: string;
  goalRevision: number;
  reserved: number;
  used: number | null;
}

type GoalRecords = Pick<Store, 'getRecord' | 'putRecord' | 'appendEvent'>;
export function readGoal(store: Pick<Store, 'getRecord'>, taskId: string): SessionGoal | null {
  return store.getRecord<SessionGoal>('session-goal', taskId) ?? null;
}

export function writeGoal(
  store: GoalRecords,
  goal: SessionGoal,
  signal?: 'state' | 'run',
): SessionGoal {
  goal.updatedAt = new Date().toISOString();
  store.putRecord('session-goal', goal.taskId, goal);
  if (signal)
    store.appendEvent({
      taskId: goal.taskId,
      type: 'SessionGoalChanged',
      payload: {
        goalId: goal.id,
        revision: goal.revision,
        state: goal.state,
        runId: goal.observedRunId,
        reason: goal.reason,
      },
    });
  return goal;
}

export function setGoalState(
  store: GoalRecords,
  goal: SessionGoal,
  state: SessionGoal['state'],
  reason: string | null,
): SessionGoal {
  goal.state = state;
  goal.reason = reason;
  goal.revision++;
  return writeGoal(store, goal, 'state');
}

/** An unconfirmed operation retains its reservation across a process restart. */
export function reserveGoalTokens(store: GoalRecords, execution: ModelExecutionRecord): boolean {
  const goal = readGoal(store, execution.taskId);
  if (!goal || goal.state !== 'ACTIVE') return true;
  const operationId = execution.operationId;
  if (store.getRecord<GoalCharge>('session-goal-charge', operationId)) return true;
  const input = estimateModelInput(execution.request);
  const reserved = input.inputTokens + input.outputReserve;
  if (goal.tokenBudget !== null) {
    if (goal.tokensUsed + reserved > goal.tokenBudget) {
      setGoalState(store, goal, 'BUDGET_EXHAUSTED', 'NEXT_REQUEST_EXCEEDS_TOKEN_BUDGET');
      return false;
    }
    if (goal.tokensUsed + goal.tokensReserved + reserved > goal.tokenBudget)
      throw new HoraeError('GOAL_CAPACITY_BUSY', 'Earlier goal requests still reserve tokens');
  }
  const charge: GoalCharge = {
    taskId: goal.taskId,
    goalId: goal.id,
    goalRevision: goal.revision,
    reserved,
    used: null,
  };
  store.putRecord('session-goal-charge', operationId, charge);
  goal.tokensReserved += reserved;
  writeGoal(store, goal);
  return true;
}

function sumTokenCounts(counts: unknown[]): number | null {
  const values = counts.map((value) =>
    typeof value === 'string' && /^\d{1,15}$/u.test(value) ? Number(value) : value,
  );
  if (
    !values.every((value) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)
  )
    return null;
  const total = (values as number[]).reduce((sum, value) => sum + value, 0);
  return Number.isSafeInteger(total) ? total : null;
}

function goalUsage(execution: ModelExecutionRecord, facts: ModelResultFacts): number | null {
  if (facts.billing.status === 'KNOWN') return sumTokenCounts(Object.values(facts.billing.tokens));
  const raw = facts.nativeUsage;
  if (!raw || typeof raw !== 'object') return null;
  const usage = raw as Record<string, unknown>;
  switch (execution.binding.provider) {
    case 'openai':
      return (
        sumTokenCounts([usage.total_tokens]) ??
        sumTokenCounts([usage.input_tokens, usage.output_tokens])
      );
    case 'anthropic':
      return sumTokenCounts([
        usage.input_tokens,
        usage.output_tokens,
        usage.cache_read_input_tokens ?? 0,
        usage.cache_creation_input_tokens ?? 0,
      ]);
    case 'google':
      return sumTokenCounts([usage.totalTokenCount]);
    default:
      return null;
  }
}

export function settleGoalTokens(
  store: GoalRecords,
  execution: ModelExecutionRecord,
  facts: ModelResultFacts,
): void {
  const charge = store.getRecord<GoalCharge>('session-goal-charge', execution.operationId);
  if (!charge || charge.used !== null || !facts.terminal) return;
  charge.used = goalUsage(execution, facts) ?? charge.reserved;
  store.putRecord('session-goal-charge', execution.operationId, charge);
  const goal = readGoal(store, charge.taskId);
  if (goal?.id !== charge.goalId) return;
  goal.tokensReserved -= charge.reserved;
  goal.tokensUsed = Math.min(Number.MAX_SAFE_INTEGER, goal.tokensUsed + charge.used);
  writeGoal(store, goal);
}

export function settleGoalProgress(
  store: GoalRecords,
  taskId: string,
  operationId: string,
  run: UserRunRecord,
  report: z.infer<typeof GoalProgressSchema> | undefined,
  messageId: string | null,
): void {
  if (!report || run.state !== 'STOPPED') return;
  if (run.reason !== (report.state === 'COMPLETE' ? 'DELIVERED' : 'NEEDS_INPUT')) return;
  const goal = readGoal(store, taskId);
  const charge = store.getRecord<GoalCharge>('session-goal-charge', operationId);
  if (
    goal?.state !== 'ACTIVE' ||
    report.goalId !== goal.id ||
    report.revision !== goal.revision ||
    charge?.goalId !== goal.id ||
    charge.goalRevision !== goal.revision
  )
    return;
  if (report.state === 'COMPLETE') goal.finalMessageId = messageId;
  setGoalState(store, goal, report.state, report.reason);
}
