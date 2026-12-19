import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  DesktopGoalCommand,
  SessionGoal,
} from '../../../../../../packages/contracts/src/session-goal.js';
import { t } from '../../i18n.js';

export type GoalChange = Exclude<DesktopGoalCommand, { action: 'get' }>;
export function goalEnded(goal: SessionGoal) {
  return goal.state === 'COMPLETE' || goal.state === 'CANCELLED';
}
export function goalStatus(goal: SessionGoal, awaitingApproval = false): string {
  switch (goal.state) {
    case 'COMPLETE':
      return t('目标已完成');
    case 'CANCELLED':
      return t('目标已取消');
    case 'BUDGET_EXHAUSTED':
      return t('目标预算不足');
    case 'BLOCKED':
      return t('目标待处理');
    case 'PAUSED':
      return t('目标已暂停');
    case 'ACTIVE':
      return awaitingApproval ? t('等待确认') : t('目标进行中');
  }
}

export function goalDetail(goal: SessionGoal) {
  if (goal.state === 'COMPLETE') return goal.reason;
  if (goal.state === 'CANCELLED') return t('已停止自动接续。已经发生的修改和费用会保留。');
  if (goal.state === 'PAUSED') return t('目标已暂停。恢复后会沿用已用额度和当前权限。');
  if (goal.state === 'BUDGET_EXHAUSTED')
    return t('剩余预算不足以覆盖下一次请求。请先调整目标预算。');
  if (goal.state !== 'BLOCKED') return null;
  switch (goal.reason) {
    case 'CONTINUATION_LIMIT':
      return t('已达到接续次数上限。需要继续时，请先调高上限。');
    case 'NEEDS_INPUT':
      return t('请先在对话中回应问题，再恢复目标。');
    case 'UNKNOWN_EFFECT_OR_BILL':
    case 'UNRESOLVED_EXECUTION':
    case 'UNRESOLVED_OPERATION':
      return t('上一次操作的结果或费用仍待核对。请先在对话中处理。');
    case 'TASK_STOPPED':
      return t('会话已经结束，无法继续此目标。');
    default:
      return goal.reason && !/^[A-Z][A-Z_0-9]+$/.test(goal.reason)
        ? goal.reason
        : t('请先核对当前会话中的提醒，再恢复目标。');
  }
}

export function goalFields(goal?: SessionGoal | null) {
  return {
    objective: goal?.objective ?? '',
    continuationLimit: String(goal?.continuationLimit ?? 3),
    maxSteps: String(goal?.maxSteps ?? 8),
    tokenBudget: String(goal?.tokenBudget ?? 262144),
    useTaskBudget: goal?.tokenBudget === null,
  };
}
export function goalSetCommand(
  taskId: string,
  base: SessionGoal | null,
  fields: ReturnType<typeof goalFields>,
) {
  return {
    action: 'set',
    taskId,
    expectedRevision: base?.revision ?? null,
    objective: fields.objective.trim(),
    continuationLimit: Number(fields.continuationLimit),
    maxSteps: Number(fields.maxSteps),
    tokenBudget: fields.useTaskBudget ? null : Number(fields.tokenBudget),
  } satisfies GoalChange;
}

// Reads never trigger work. A write must carry the revision visible when the
// edit started, even if an external client changed the goal in the meantime.
export function useSessionGoal(taskId: string) {
  const [goal, setGoal] = useState<SessionGoal | null>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const live = useRef(false);
  const writing = useRef(false);
  const generation = useRef(0);
  const read = useCallback(async () => {
    if (!live.current || writing.current) return;
    const current = ++generation.current;
    try {
      const result = await window.horae.sessionGoal({ action: 'get', taskId });
      if (current !== generation.current) return;
      if (result !== null && result?.taskId !== taskId) throw new Error('GOAL_MISMATCH');
      setGoal(result);
      setError('');
    } catch {
      if (current === generation.current) setError(t('未能读取目标。请重新读取后再操作。'));
    }
  }, [taskId]);

  useEffect(() => {
    live.current = true;
    void read();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const unsubscribe = window.horae.onChange(() => {
      if (!timer)
        timer = setTimeout(() => {
          timer = undefined;
          void read();
        }, 220);
    });
    return () => {
      live.current = false;
      generation.current++;
      clearTimeout(timer);
      unsubscribe();
    };
  }, [read]);
  useEffect(() => {
    if (goal?.state !== 'ACTIVE') return;
    const timer = setInterval(() => void read(), 4000);
    return () => clearInterval(timer);
  }, [goal?.state, read]);

  const change = async (input: GoalChange) => {
    if (!live.current || writing.current || input.taskId !== taskId || goal === undefined)
      return false;
    writing.current = true;
    setBusy(true);
    setError('');
    const current = ++generation.current;
    try {
      const result = await window.horae.sessionGoal(input);
      if (!live.current || current !== generation.current) return false;
      if (!result || result.taskId !== taskId) throw new Error('GOAL_MISMATCH');
      setGoal(result);
      return true;
    } catch {
      if (live.current && current === generation.current) {
        setError(t('未能确认目标更新。请核对最新状态再操作。'));
      }
      return false;
    } finally {
      writing.current = false;
      if (live.current) setBusy(false);
    }
  };
  return { goal, error, busy, read, change };
}
