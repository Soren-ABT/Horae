import { useEffect, useState } from 'react';
import type { UserTaskView } from '../../../../../../packages/contracts/src/user-task.js';
import type {
  ActivityEntry,
  ListActivityView,
} from '../../../../../../packages/contracts/src/activity.js';
import { Icon } from '../../icons.js';
import {
  activityIcon,
  activityStatusLabel,
  formatDuration,
  TOOL_LABELS,
} from './activity-format.js';
import './activity-stream.css';

function summary(entry: ActivityEntry): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const file of entry.files) {
    added += file.added ?? 0;
    removed += file.removed ?? 0;
  }
  return { added, removed };
}

export function activityStreamSummary(view: ListActivityView): string {
  const parts: string[] = [];
  if (view.pendingCounts) {
    for (const state of ['QUEUED', 'DISPATCHED', 'RECOVERY_REQUIRED'] as const) {
      const count = view.pendingCounts[state];
      if (count) parts.push(count + ' 项' + activityStatusLabel('RUNNING', state));
    }
  } else if (view.running) parts.push(view.running + ' 项尚未结束');
  parts.push('共 ' + view.total + ' 项');
  return parts.join(' · ');
}

/**
 * What actually ran.
 *
 * Every row is one settled tool request, derived on the server from the receipts
 * that already exist. That is why a row can say "被拒绝" with the machine code the
 * policy produced: nothing here is reconstructed from the model's proposal.
 */
export function ActivityStream({ task }: { task: UserTaskView }) {
  const taskId = task.view.task.id;
  const [view, setView] = useState<ListActivityView | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [open, setOpen] = useState<string | null>(null);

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
        if (active) setError(failure.message || '读取执行活动失败');
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [taskId, task.view.task.revision]);

  return (
    <section className="activity-stream" aria-label="执行活动" aria-busy={loading} tabIndex={-1}>
      <header className="activity-stream-head">
        <h3>执行活动</h3>
        <span>{view ? activityStreamSummary(view) : loading ? '读取中…' : ''}</span>
      </header>
      {error && (
        <p className="model-reason" role="alert">
          {error}
        </p>
      )}
      {!error && !loading && (view?.total ?? 0) === 0 && (
        <p className="activity-stream-empty">这个任务还没有工具调用记录。</p>
      )}
      {(view?.entries.length ?? 0) > 0 && (
        <ul className="activity-stream-list">
          {view!.entries.map((entry) => {
            const { added, removed } = summary(entry);
            const expanded = open === entry.id;
            const hasDetail = entry.files.length > 0 || entry.reason !== null;
            return (
              <li
                key={entry.id}
                data-activity-entry-id={entry.id}
                tabIndex={-1}
                className={`activity-row is-${entry.status.toLowerCase()}`}
              >
                <button
                  type="button"
                  className="activity-row-head"
                  aria-expanded={expanded}
                  disabled={!hasDetail}
                  onClick={() => setOpen(expanded ? null : entry.id)}
                >
                  <Icon name={activityIcon(entry)} size={14} />
                  <span className="activity-row-title">
                    {TOOL_LABELS[entry.tool] ?? entry.tool}
                    {entry.target && <small>{entry.target}</small>}
                  </span>
                  {entry.files.length > 0 && (
                    <span className="activity-row-lines">
                      {added > 0 && <span className="is-added">+{added}</span>}
                      {removed > 0 && <span className="is-removed">−{removed}</span>}
                    </span>
                  )}
                  {entry.durationMs !== null && (
                    <span className="activity-row-duration">
                      {formatDuration(entry.durationMs)}
                    </span>
                  )}
                  <span className="activity-row-status">
                    {activityStatusLabel(entry.status, entry.pendingState)}
                  </span>
                </button>
                {expanded && (
                  <div className="activity-row-body">
                    {entry.reason && (
                      <p className="model-reason" role="alert">
                        {entry.reason}
                      </p>
                    )}
                    {entry.files.length > 0 && (
                      <ul className="activity-row-files">
                        {entry.files.map((file) => (
                          <li key={file.path}>
                            <span
                              className={`change-kind ${file.status === 'added' ? 'created' : file.status}`}
                            >
                              {file.status === 'added'
                                ? '新增'
                                : file.status === 'deleted'
                                  ? '删除'
                                  : '修改'}
                            </span>
                            <code>{file.path}</code>
                            <span>
                              {file.lines === 'limit'
                                ? '行数过大'
                                : `+${file.added ?? 0} −${file.removed ?? 0}`}
                            </span>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
