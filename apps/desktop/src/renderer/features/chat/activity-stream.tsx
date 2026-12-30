import { locale, t, useInterfaceLanguage } from '../../i18n.js';
import {
  memo,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from 'react';
import type { UserTaskView } from '../../../../../../packages/contracts/src/user-task.js';
import type { ApprovalRequest } from '../../../../../../packages/contracts/src/approval.js';
import type {
  ActivityEntry,
  ListActivityView,
} from '../../../../../../packages/contracts/src/activity.js';
import { Icon } from '../../icons.js';
import { taskReadIdentity } from '../../task-read-identity.js';
import { activityWindow, filterActivities, type ActivityFilter } from './activity-filter.js';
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

function useActivityWindow(taskId: string, revision: number) {
  const [snapshot, setSnapshot] = useState<{ view: ListActivityView; limit: number } | null>(null);
  const [request, setRequest] = useState({ limit: 50 });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  useEffect(() => {
    let active = true;
    setLoading(true);
    void window.horae
      .listActivity({ taskId, limit: request.limit })
      .then((result) => {
        if (!active) return;
        if (result.taskId !== taskId || result.entries.some((entry) => entry.taskId !== taskId)) {
          setSnapshot(null);
          setError(true);
          return;
        }
        setSnapshot({ view: result, limit: request.limit });
        setError(false);
      })
      .catch(() => {
        if (active) setError(true);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [taskId, revision, request]);
  return {
    view: snapshot?.view,
    scope: snapshot && activityWindow(snapshot.view, snapshot.limit),
    loading,
    error,
    read: (limit = request.limit) => setRequest({ limit }),
  };
}

type ActivityProps = {
  task: UserTaskView;
  approvals?: readonly ApprovalRequest[] | undefined;
};

/** Never keep an old task's cached rows, query or disclosure across an authority change. */
export function ActivityStream(props: ActivityProps) {
  return <ActivityHistory key={taskReadIdentity(props.task.view.task)} {...props} />;
}

function focusAction(row: Element | null | undefined) {
  if (row instanceof HTMLElement) (row.querySelector<HTMLElement>('button:enabled') ?? row).focus();
}

function navigateActions(event: KeyboardEvent<HTMLUListElement>) {
  if (
    event.nativeEvent.isComposing ||
    event.keyCode === 229 ||
    event.defaultPrevented ||
    event.altKey ||
    event.ctrlKey ||
    event.metaKey ||
    event.shiftKey ||
    !(event.target instanceof HTMLElement)
  )
    return;
  const row = event.target.closest('[data-activity-entry-id]');
  if (row?.parentElement !== event.currentTarget) return;
  const targets: Record<string, Element | null> = {
    ArrowUp: row.previousElementSibling,
    ArrowDown: row.nextElementSibling,
    Home: event.currentTarget.firstElementChild,
    End: event.currentTarget.lastElementChild,
  };
  if (!Object.hasOwn(targets, event.key)) return;
  event.preventDefault();
  event.stopPropagation();
  focusAction(targets[event.key]);
}

function ActivityHistory({ task, approvals }: ActivityProps) {
  useInterfaceLanguage();
  const language = locale();
  const { view, loading, error, read, scope } = useActivityWindow(
    task.view.task.id,
    task.view.task.revision,
  );
  const [query, setQuery] = useState('');
  const [status, setStatus] = useState<ActivityFilter>('');
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const entries = useMemo(
    () => withApprovalStatus(view?.entries ?? [], approvals),
    [view, approvals],
  );
  const { rows, options } = useMemo(
    () => filterActivities(entries, query, status),
    [entries, query, status, language],
  );
  const filtered = !!query || !!status;
  const clear = () => {
    setQuery('');
    setStatus('');
  };
  useLayoutEffect(() => {
    if (list.current) list.current.scrollTop = 0;
  }, [query, status]);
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
        <div className="activity-stream-note" role="alert">
          <span>{view ? t('未能更新，当前显示上次读取的记录。') : t('读取执行活动失败')}</span>
          <button type="button" disabled={loading} onClick={() => read()}>
            {t('重新读取')}
          </button>
        </div>
      )}
      {!error && !loading && view?.total === 0 && (
        <p className="activity-stream-empty">{t('这个任务还没有工具调用记录。')}</p>
      )}
      {view && (entries.length >= 6 || filtered) && (
        <div className="activity-stream-filters">
          <div className="activity-stream-search">
            <Icon name="search" size={15} />
            <input
              ref={input}
              type="search"
              aria-label={t('搜索执行活动')}
              placeholder={t('工具、路径或命令')}
              value={query}
              maxLength={256}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (
                  event.nativeEvent.isComposing ||
                  event.keyCode === 229 ||
                  event.altKey ||
                  event.metaKey ||
                  event.ctrlKey
                )
                  return;
                if (event.key === 'Escape' && filtered) {
                  event.preventDefault();
                  event.stopPropagation();
                  clear();
                } else if (event.key === 'Enter' || event.key === 'ArrowDown') {
                  event.preventDefault();
                  focusAction(list.current?.firstElementChild);
                }
              }}
            />
          </div>
          <select
            aria-label={t('按执行状态筛选')}
            value={status}
            onChange={(event) => setStatus(event.target.value as ActivityFilter)}
          >
            <option value="">{t('所有执行状态')}</option>
            {options.map(({ key, label, count }) => (
              <option key={key} value={key}>
                {label} ({count})
              </option>
            ))}
          </select>
        </div>
      )}
      {filtered && view && (
        <div className="activity-stream-note">
          <span role="status">
            {rows.length
              ? t('匹配 {matched} / {loaded} 条', { matched: rows.length, loaded: entries.length })
              : t('未找到匹配项')}
          </span>
          <button
            type="button"
            data-reset-activity=""
            onClick={(event) => {
              clear();
              if (event.currentTarget === document.activeElement) input.current?.focus();
            }}
          >
            {t('清除筛选')}
          </button>
        </div>
      )}
      {rows.length > 0 && (
        <ul className="activity-stream-list" ref={list} onKeyDown={navigateActions}>
          <ActivityRows entries={rows} />
        </ul>
      )}
      {scope?.caption && (
        <div className="activity-stream-note">
          <span>{scope.caption}</span>
          {scope.next > 0 && !error && (
            <button type="button" disabled={loading} onClick={() => read(scope.next)}>
              {t('加载最近 {count} 条', { count: scope.next })}
            </button>
          )}
        </div>
      )}
    </section>
  );
}

const ActivityRows = memo(function ActivityRows({
  entries,
}: {
  entries: ReturnType<typeof withApprovalStatus>;
}) {
  useInterfaceLanguage();
  const [open, setOpen] = useState<string | null>(null);
  const listId = useId();
  return entries.map((entry) => {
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
            {entry.target && !expanded && <small title={entry.target}>{entry.target}</small>}
          </span>
          <span className="activity-row-meta">
            {lines && (lines.added > 0 || lines.removed > 0) && (
              <span className="activity-row-lines">
                {lines.added > 0 && <span className="is-added">+{lines.added}</span>}
                {lines.removed > 0 && <span className="is-removed">−{lines.removed}</span>}
              </span>
            )}
            {entry.durationMs !== null && (
              <span className="activity-row-duration">{formatDuration(entry.durationMs)}</span>
            )}
            <span className="activity-row-status">
              {entry.status === 'OK' && entry.writeScope === 'PROJECT_DIRECTORY'
                ? t('已写入项目目录')
                : entry.status === 'OK' && entry.writeScope === 'WORKING_COPY'
                  ? t('已更新工作副本')
                  : activityStatusLabel(entry.status, activityDisplayState(entry))}
            </span>
          </span>
          {hasDetail && <Icon name="chevron" size={13} />}
        </button>
        {expanded && <ActivityEntryDetails detailId={detailId} entry={entry} />}
      </li>
    );
  });
});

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
