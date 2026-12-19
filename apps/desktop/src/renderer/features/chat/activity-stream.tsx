import { t } from '../../i18n.js';
import { useEffect, useId, useState } from 'react';
import type { UserTaskView } from '../../../../../../packages/contracts/src/user-task.js';
import type { ApprovalRequest } from '../../../../../../packages/contracts/src/approval.js';
import type {
  ActivityEntry,
  ListActivityView,
} from '../../../../../../packages/contracts/src/activity.js';
import { Icon } from '../../icons.js';
import {
  activityIcon,
  activityDisplayState,
  activityReason,
  activityStatusLabel,
  formatDuration,
  toolLabel,
  withApprovalStatus,
} from './activity-format.js';
import './activity-stream.css';

function summary(entry: ActivityEntry) {
  let added = 0;
  let removed = 0;
  for (const file of entry.files) {
    if (file.lines !== 'exact' || file.added === null || file.removed === null) return null;
    added += file.added;
    removed += file.removed;
  }
  return { added, removed };
}

export function activityStreamSummary(
  view: ListActivityView,
  entries = withApprovalStatus(view.entries),
): string {
  const parts: string[] = [];
  if (view.pendingCounts) {
    const waiting = Math.min(
      view.pendingCounts.QUEUED,
      entries.filter((entry) => entry.waitingForApproval).length,
    );
    if (waiting) parts.push(t('{count} 项{status}', { count: waiting, status: t('等待确认') }));
    for (const state of ['QUEUED', 'DISPATCHED', 'RECOVERY_REQUIRED'] as const) {
      const count = view.pendingCounts[state] - (state === 'QUEUED' ? waiting : 0);
      if (count)
        parts.push(
          t('{count} 项{status}', { count, status: activityStatusLabel('RUNNING', state) }),
        );
    }
  } else if (view.running) parts.push(t('{count} 项尚未结束', { count: view.running }));
  parts.push(t('共 {count} 项', { count: view.total }));
  return parts.join(' · ');
}

/**
 * What actually ran.
 *
 * Every row is one tool request, derived on the server from the receipts
 * that already exist. That is why a row can say "被拒绝" with the machine code the
 * policy produced: nothing here is reconstructed from the model's proposal.
 */
export function ActivityStream({
  task,
  approvals,
}: {
  task: UserTaskView;
  approvals?: readonly ApprovalRequest[] | undefined;
}) {
  const taskId = task.view.task.id;
  const [view, setView] = useState<ListActivityView | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [open, setOpen] = useState<string | null>(null);
  const listId = useId();

  useEffect(() => {
    let active = true;
    setLoading(true);
    void window.horae
      .listActivity({ taskId, limit: 50 })
      .then((result) => {
        if (!active) return;
        setView(result);
        setError('');
      })
      .catch((failure: Error) => {
        if (active) setError(failure.message || t('读取执行活动失败'));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [taskId, task.view.task.revision]);

  const entries = withApprovalStatus(view?.entries ?? [], approvals);
  return (
    <section
      className="activity-stream"
      aria-label={t('执行活动')}
      aria-busy={loading}
      tabIndex={-1}
    >
      <header className="activity-stream-head">
        <h3>{t('执行活动')}</h3>
        <span>{view ? activityStreamSummary(view, entries) : loading ? t('读取中…') : ''}</span>
      </header>
      {error && (
        <p className="model-reason" role="alert">
          {error}
        </p>
      )}
      {!error && !loading && (view?.total ?? 0) === 0 && (
        <p className="activity-stream-empty">{t('这个任务还没有工具调用记录。')}</p>
      )}
      {entries.length > 0 && (
        <ul className="activity-stream-list">
          {entries.map((entry) => {
            const lines = summary(entry);

            const hasDetail = entry.files.length > 0 || !!entry.reason || !!entry.target;
            const expanded = hasDetail && open === entry.id;
            const detailId = listId + '-' + entry.id;
            return (
              <li
                key={entry.id}
                data-activity-entry-id={entry.id}
                tabIndex={-1}
                className={`activity-row is-${entry.status.toLowerCase()}`}
                data-pending-state={activityDisplayState(entry)}
              >
                <button
                  type="button"
                  className="activity-row-head"
                  aria-expanded={hasDetail ? expanded : undefined}
                  aria-controls={expanded ? detailId : undefined}
                  disabled={!hasDetail}
                  onClick={() => setOpen(expanded ? null : entry.id)}
                >
                  <Icon name={activityIcon(entry)} size={14} />
                  <span className="activity-row-title">
                    <span>{toolLabel(entry.tool)}</span>
                    {entry.target && !expanded && (
                      <small title={entry.target}>{entry.target}</small>
                    )}
                  </span>
                  {lines && (lines.added > 0 || lines.removed > 0) && (
                    <span className="activity-row-lines">
                      {lines.added > 0 && <span className="is-added">+{lines.added}</span>}
                      {lines.removed > 0 && <span className="is-removed">−{lines.removed}</span>}
                    </span>
                  )}
                  {entry.durationMs !== null && (
                    <span className="activity-row-duration">
                      {formatDuration(entry.durationMs)}
                    </span>
                  )}
                  <span className="activity-row-status">
                    {entry.status === 'OK' && entry.writeScope === 'PROJECT_DIRECTORY'
                      ? t('已写入项目目录')
                      : entry.status === 'OK' && entry.writeScope === 'WORKING_COPY'
                        ? t('已更新工作副本')
                        : activityStatusLabel(entry.status, activityDisplayState(entry))}
                  </span>
                  {hasDetail && <Icon name={expanded ? 'chevron-down' : 'chevron'} size={13} />}
                </button>
                {expanded && <ActivityEntryDetails detailId={detailId} entry={entry} />}
              </li>
            );
          })}
        </ul>
      )}
      {view && view.entries.length < view.total && (
        <p className="activity-stream-empty">
          {t('显示最近 {count} 条记录', { count: view.entries.length })}
        </p>
      )}
    </section>
  );
}
function ActivityEntryDetails({ detailId, entry }: { detailId: string; entry: ActivityEntry }) {
  return (
    <div className="activity-row-body" id={detailId}>
      {entry.target && !entry.files.some((file) => file.path === entry.target) && (
        <code className="activity-row-target">{entry.target}</code>
      )}
      {entry.reason && (
        <p className="model-reason" role="alert">
          {activityReason(entry)}
        </p>
      )}
      {entry.files.length > 0 && (
        <ul className="activity-row-files">
          {entry.files.map((file) => (
            <li key={file.path}>
              <span className={`change-kind ${file.status === 'added' ? 'created' : file.status}`}>
                {file.status === 'added'
                  ? t('新增')
                  : file.status === 'deleted'
                    ? t('删除')
                    : t('修改')}
              </span>
              <code>{file.path}</code>
              <span>
                {file.lines === 'limit'
                  ? t('行数过大')
                  : file.added === null || file.removed === null
                    ? t('无行数记录')
                    : `+${file.added} −${file.removed}`}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
