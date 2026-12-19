import { locale, t } from '../../i18n.js';
import { useEffect, useState } from 'react';
import {
  needsScheduledInput,
  type ScheduledRun,
  type ScheduledTaskView,
} from '../../../../../../packages/contracts/src/scheduled-task.js';
import { Dialog } from '../../design/primitives.js';
import { PanelReadOwner } from '../../panel-read-owner.js';
import { messageOf, scheduleRowTiming, scheduledIssueLabel } from './scheduled-presentation.js';

const runStateLabels: Record<ScheduledRun['status'], string> = {
  PENDING: '待运行',
  DISPATCHED: '已派发',
  RUNNING: '运行中',
  SUCCEEDED: '已完成',
  FAILED: '运行失败',
  BLOCKED: '等待处理',
  CANCELLED: '已取消',
  MISSED: '错过未运行',
  SKIPPED: '已跳过',
  NOTIFIED: '已记录提醒',
};
type RunPage = Awaited<ReturnType<Window['horae']['scheduledRuns']>>;

function useRunHistory(taskId: string, cursor?: string) {
  const [page, setPage] = useState<RunPage | null>(null);
  const [error, setError] = useState('');
  const [revision, revise] = useState(0);
  useEffect(() => {
    setPage(null);
    setError('');
    const reads = new PanelReadOwner<RunPage>();
    const selection = JSON.stringify([taskId, cursor]);
    const refresh = () =>
      void reads.select(
        selection,
        () =>
          window.horae.scheduledRuns({
            scheduleId: taskId,
            limit: 20,
            ...(cursor ? { cursor } : {}),
          }),
        (value) => {
          setPage(value);
          setError('');
        },
        (failure) => setError(messageOf(failure)),
      );
    const unsubscribe = window.horae.onChange(refresh);
    refresh();
    return () => {
      unsubscribe();
      reads.dispose();
    };
  }, [taskId, cursor, revision]);
  return { page, error, refresh: () => revise((value) => value + 1) };
}

async function retryScheduledRun(run: ScheduledRun) {
  const key = 'horae.scheduled-retry.v1:' + JSON.stringify([run.scheduleId, run.id]);
  const requestId = localStorage.getItem(key) ?? crypto.randomUUID();
  localStorage.setItem(key, requestId);
  const retried = await window.horae.scheduledTaskRun({
    id: run.scheduleId,
    requestId,
    ...(run.status === 'MISSED' ? { missedRunId: run.id } : { retryRunId: run.id }),
  });
  if (retried.retryOf !== run.id) throw new Error(t('补跑回执与所选预约不匹配。'));
  if (localStorage.getItem(key) === requestId) localStorage.removeItem(key);
}

export function ScheduledHistory({
  task,
  onOpenTask,
  onClose,
}: {
  task: ScheduledTaskView;
  onOpenTask: (id: string) => void;
  onClose: () => void;
}) {
  const [cursors, setCursors] = useState<string[]>([]);
  const { page, error, refresh } = useRunHistory(task.id, cursors.at(-1));
  const [pending, setPending] = useState<string | null>(null);
  const [actionError, setActionError] = useState('');
  const format = new Intl.DateTimeFormat(locale(), {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: task.timeZone,
  });
  const canRetry = task.state !== 'DELETED' && task.pauseReason !== 'WAITING_APPROVAL';
  const retryRun = async (run: ScheduledRun) => {
    setPending(run.id);
    setActionError('');
    try {
      await retryScheduledRun(run);
      setCursors([]);
      refresh();
    } catch (failure) {
      setActionError(messageOf(failure));
    } finally {
      setPending(null);
    }
  };
  return (
    <Dialog open title={t('定时运行历史')} onClose={onClose}>
      <div className="scheduled-history-intro">
        <h3>{task.title}</h3>
        <p>
          {scheduleRowTiming(task, new Date(), task.timeZone)} ·{' '}
          {task.timeZone === 'Asia/Shanghai' ? t('中国时间') : task.timeZone}
        </p>
        {task.instruction && task.instruction !== task.title && (
          <details>
            <summary>{t('查看任务说明')}</summary>
            <p>{task.instruction}</p>
          </details>
        )}
      </div>
      {(error || actionError) && <p role="alert">{error || actionError}</p>}
      {!page && !error && <p role="status">{t('正在读取运行历史…')}</p>}
      {page?.items.length === 0 && <p>{t('还没有运行记录。')}</p>}
      {page && page.items.length > 0 && (
        <ol className="scheduled-history-list">
          {page.items.map((run) => {
            const retryable =
              run.status === 'MISSED' ||
              (run.status === 'BLOCKED' && needsScheduledInput(run.errorCode));
            return (
              <li key={run.id} data-status={run.status}>
                <strong>
                  {run.status === 'BLOCKED' || run.status === 'FAILED'
                    ? scheduledIssueLabel(run.errorCode, run.status === 'BLOCKED')
                    : t(runStateLabels[run.status])}
                </strong>
                <time dateTime={run.scheduledFor}>{format.format(new Date(run.scheduledFor))}</time>
                {run.retryOf && <small>{t('手动补跑')}</small>}
                {run.taskId && (
                  <button
                    className="text-button"
                    type="button"
                    onClick={() => {
                      onClose();
                      onOpenTask(run.taskId!);
                    }}
                  >
                    {run.approvalPending
                      ? t('处理审批')
                      : run.errorCode === 'NEEDS_INPUT'
                        ? t('查看追问')
                        : t('打开会话')}
                  </button>
                )}
                {canRetry && retryable && (
                  <button
                    className="text-button"
                    type="button"
                    disabled={!!pending}
                    onClick={() => void retryRun(run)}
                  >
                    {pending === run.id
                      ? t('正在提交…')
                      : run.status === 'MISSED'
                        ? t('补跑该次预约')
                        : t('重试本次运行')}
                  </button>
                )}
              </li>
            );
          })}
        </ol>
      )}
      <div className="scheduled-history-pages">
        {cursors.length > 0 && (
          <button
            className="text-button"
            type="button"
            onClick={() => setCursors((value) => value.slice(0, -1))}
          >
            {t('较新记录')}
          </button>
        )}
        {page?.nextCursor && (
          <button
            className="text-button"
            type="button"
            onClick={() => setCursors((value) => [...value, page.nextCursor!])}
          >
            {t('更早记录')}
          </button>
        )}
      </div>
    </Dialog>
  );
}
