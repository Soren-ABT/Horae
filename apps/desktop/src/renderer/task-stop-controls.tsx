import { t } from './i18n.js';
import { useEffect, useState } from 'react';
import type { z } from 'zod';
import type {
  StopUserTaskInputSchema,
  UserTaskView,
} from '../../../../packages/contracts/src/user-task.js';

type StopInput = z.input<typeof StopUserTaskInputSchema>;
type Phase = 'REQUESTING' | 'COMMITTED' | 'WAITING' | 'CONFIRMED' | 'UNCONFIRMED' | 'STALE';
interface StopFeedback {
  input: StopInput;
  phase: Phase;
  error?: string;
}
const phaseLabels: Record<Phase, string> = {
  REQUESTING: '正在提交停止请求',
  COMMITTED: '停止请求已提交，正在核对执行状态',
  WAITING: '后续派发已停止，等待当前执行收束',
  CONFIRMED: '目标执行已确认静止',
  UNCONFIRMED: '尚未确认停止',
  STALE: '目标执行已变化，未对后继执行发送停止',
};

export function stopIsConfirmed(
  input: StopInput,
  task: UserTaskView,
  executionPending: boolean,
): boolean {
  if (task.view.task.id !== input.taskId || (task.run?.id ?? null) !== input.expectedRunId)
    return false;
  const stopped =
    input.action === 'CANCEL'
      ? task.view.task.status === 'CANCELLED'
      : input.action === 'PAUSE'
        ? task.run?.state === 'PAUSED'
        : task.run?.state === 'STOPPED';
  return (
    !!stopped &&
    !executionPending &&
    task.view.budget.unknown === 0 &&
    !task.view.operations.some((operation) =>
      ['DISPATCHED', 'UNKNOWN'].includes(operation.status),
    ) &&
    !task.toolRequests.some((request) =>
      ['DISPATCHED', 'RECOVERY_REQUIRED'].includes(request.state),
    )
  );
}

function stopNotice({ input }: StopFeedback) {
  return t('目标 Run：{id}。取消不会回滚已经发生的副作用。', {
    id: input.expectedRunId ?? t('无'),
  });
}

export function TaskStopControls({
  task,
  perform,
  isPending,
  compact = false,
}: {
  task: UserTaskView;
  perform: (label: string, job: () => Promise<unknown>) => Promise<void>;
  isPending: (label: string) => boolean;
  compact?: boolean;
}) {
  const [feedback, setFeedback] = useState<StopFeedback | null>(null);
  const cancelled = task.view.task.status === 'CANCELLED';
  const accepted = task.view.task.status === 'ACCEPTED';
  const active = task.run?.state === 'ACTIVE' || task.run?.state === 'PAUSING';
  useEffect(() => {
    if (!feedback || ['REQUESTING', 'CONFIRMED', 'STALE'].includes(feedback.phase)) return;
    let current = true,
      inspecting = false;
    const inspect = async () => {
      if (inspecting) return;
      inspecting = true;
      try {
        const [latest, executions] = await Promise.all([
          window.horae.getUserTask({ taskId: feedback.input.taskId, limit: 1 }),
          window.horae.getUserExecutions({ taskId: feedback.input.taskId, limit: 1 }),
        ]);
        if (!current) return;
        if (!latest) throw new Error(t('无法读取目标任务。'));
        const phase: Phase =
          (latest.run?.id ?? null) !== feedback.input.expectedRunId
            ? 'STALE'
            : stopIsConfirmed(feedback.input, latest, executions.allowedActions.reconcile)
              ? 'CONFIRMED'
              : feedback.phase === 'UNCONFIRMED'
                ? 'UNCONFIRMED'
                : 'WAITING';
        setFeedback((old) => (old?.input === feedback.input ? { input: old.input, phase } : old));
      } catch (error) {
        if (current)
          setFeedback((old) =>
            old?.input === feedback.input
              ? {
                  input: old.input,
                  phase: 'UNCONFIRMED',
                  error: error instanceof Error ? error.message : t('状态核对失败。'),
                }
              : old,
          );
      } finally {
        inspecting = false;
      }
    };
    void inspect();
    const timer = setInterval(() => void inspect(), 1500);
    return () => {
      current = false;
      clearInterval(timer);
    };
  }, [feedback?.input, feedback?.phase]);

  const stop = (action: StopInput['action']) => {
    const input: StopInput = {
      taskId: task.view.task.id,
      expectedRunId: task.run?.id ?? null,
      expectedOwnerEpoch: task.view.task.ownerEpoch,
      action,
    };
    setFeedback({ input, phase: 'REQUESTING' });
    void perform(`stop-${action}`, async () => {
      try {
        await window.horae.stopUserTask(input);
        setFeedback((old) => (old?.input === input ? { input, phase: 'COMMITTED' } : old));
      } catch (error) {
        setFeedback((old) =>
          old?.input === input
            ? {
                input,
                phase: 'UNCONFIRMED',
                error: error instanceof Error ? error.message : t('停止请求未确认。'),
              }
            : old,
        );
        throw error;
      }
    });
  };
  return (
    <div className="task-stop-controls">
      <div className="task-stop-actions">
        {task.allowedActions.pause && !compact && (
          <button
            className="text-button"
            type="button"
            disabled={isPending('stop-PAUSE')}
            onClick={() => stop('PAUSE')}
          >
            {isPending('stop-PAUSE') ? t('正在请求暂停…') : t('暂停后续推进')}
          </button>
        )}
        {active && (
          <button
            className={compact ? 'composer-send composer-stop' : 'text-button'}
            type="button"
            aria-label={compact ? t('停止当前执行') : undefined}
            title={compact ? t('停止当前执行') : undefined}
            disabled={isPending('stop-INTERRUPT')}
            onClick={() => stop('INTERRUPT')}
          >
            {compact ? (
              <span className="stop-square" />
            ) : isPending('stop-INTERRUPT') ? (
              t('正在请求中止…')
            ) : (
              t('中止当前执行')
            )}
          </button>
        )}
        {!accepted && !cancelled && !compact && (
          <button
            className="text-button"
            type="button"
            disabled={isPending('stop-CANCEL')}
            onClick={() => stop('CANCEL')}
          >
            {isPending('stop-CANCEL') ? t('正在请求取消…') : t('取消任务')}
          </button>
        )}
      </div>
      {feedback && (
        <p
          className={'stop-feedback stop-' + feedback.phase.toLowerCase()}
          role="status"
          aria-live="polite"
        >
          <strong>{t(phaseLabels[feedback.phase])}</strong>
          {feedback.error && <span>{feedback.error}</span>}
          {feedback.phase === 'CONFIRMED' &&
            feedback.input.action === 'PAUSE' &&
            task.toolRequests.some((request) => request.state === 'QUEUED') && (
              <span>{t('尚有已授权工具排队；暂停保留它们，恢复后才会继续。')}</span>
            )}
          <span>{stopNotice(feedback)}</span>
        </p>
      )}
      {!feedback && cancelled && (
        <p className="stop-feedback" role="status">
          {t('任务资格已取消；这不代表执行已结束，请在运行记录中核对未决项。')}
        </p>
      )}
    </div>
  );
}
