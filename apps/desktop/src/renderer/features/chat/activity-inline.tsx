import { t } from '../../i18n.js';
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import type { ApprovalRequest } from '../../../../../../packages/contracts/src/approval.js';
import {
  ACTIVITY_LIMITS,
  type ActivityEntry,
} from '../../../../../../packages/contracts/src/activity.js';
import type { UserTaskView } from '../../../../../../packages/contracts/src/user-task.js';
import type { UserSubagentView } from '../../../../../../packages/contracts/src/subagent.js';
import { Icon } from '../../icons.js';
import { recordedReadRequest } from './recorded-file-read.js';
import { RecordedReadContent } from './recorded-file-read-view.js';
import {
  formatDuration,
  groupByTurn,
  activityHeadline,
  activityStatusLabel,
  activityTone,
  activityGroupIcon,
  rowsOf,
  withApprovalStatus,
  TOOL_LABELS,
  type ActivityGroup,
  type ActivityRow,
} from './activity-format.js';
import './activity-inline.css';
import { CommandOutput } from './command-output.js';
import { readableReason } from './tool-detail-controls.js';
import { ActivitySeries, groupActivityRows, type DisplayRow } from './activity-series.js';
import { delegateStatus, useSubagentList } from '../../subagent-history.js';
import { DelegateDetail } from './delegate-detail.js';
import { ChatContent } from './chat-content.js';
import { SummaryDisclosure } from './summary-disclosure.js';

/** Beyond this the group offers "show the rest" instead of pushing the reply down. */
export const ACTIVITY_VISIBLE_ROWS = 6;

async function readTranscriptActivity(taskId: string, turnIds: string[]): Promise<ActivityEntry[]> {
  if (turnIds.length === 0) return [];
  if (turnIds.length <= ACTIVITY_LIMITS.turns) {
    const view = await window.horae.listActivity({ taskId, turnIds, limit: ACTIVITY_LIMITS.limit });
    if (view.total <= ACTIVITY_LIMITS.limit || turnIds.length === 1) return view.entries;
  }
  const middle = Math.ceil(turnIds.length / 2);
  const halves = await Promise.all([
    readTranscriptActivity(taskId, turnIds.slice(0, middle)),
    readTranscriptActivity(taskId, turnIds.slice(middle)),
  ]);
  return halves.flat();
}

/**
 * Reads the executed-tool rows for one task.
 *
 * Separate from the preview panel on purpose: the panel answers "what has run
 * lately", the transcript needs the same rows keyed by turn so each group can be
 * anchored to the reply that proposed it. Both read the same derived view, so
 * they cannot disagree.
 */
export function useActivityGroups(
  task: UserTaskView,
  approvals?: readonly ApprovalRequest[],
): Map<string, ActivityGroup> {
  const taskId = task.view.task.id;
  const revision = task.view.task.revision;
  const turnKey = JSON.stringify([
    ...new Set(
      task.messages.flatMap((message) =>
        message.role === 'assistant' && message.turnId && message.kind !== 'invalid'
          ? [message.turnId]
          : [],
      ),
    ),
  ]);
  const [records, setRecords] = useState<ActivityEntry[]>([]);

  useEffect(() => {
    let active = true;
    void readTranscriptActivity(taskId, JSON.parse(turnKey) as string[])
      .then((entries) => {
        if (active) setRecords(entries);
      })
      .catch(() => {
        // The transcript keeps running from proposals alone; a failed read must
        // not turn the conversation into an error page.
        if (active) setRecords([]);
      });
    return () => {
      active = false;
    };
  }, [taskId, revision, turnKey]);

  return useMemo(
    () =>
      groupByTurn(
        withApprovalStatus(
          records.filter((item) => item.taskId === taskId),
          approvals,
        ),
      ),
    [records, taskId, approvals],
  );
}

function Row({
  row,
  hash,
  direct,
  inspect,
}: {
  row: ActivityRow;
  hash: string | null;
  direct: boolean;
  inspect: (row: ActivityRow, open: boolean) => void;
}) {
  // Keep the same output, page and scroll position as the group grows.
  const [expanded, setExpanded] = useState(direct);
  const setOpen = (next: boolean) => {
    setExpanded(next);
    if (row.commandEntry) inspect(row, next);
  };
  const open = direct || expanded;
  const contentId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const escape = (event: KeyboardEvent) => {
    if (
      !expanded ||
      direct ||
      event.key !== 'Escape' ||
      event.nativeEvent.isComposing ||
      event.defaultPrevented
    )
      return;
    event.preventDefault();
    event.stopPropagation();
    setOpen(false);
    trigger.current?.focus({ preventScroll: true });
    trigger.current?.scrollIntoView({ block: 'nearest' });
  };
  const label = t(
    hash
      ? '查看当时读取的内容 · {target}'
      : row.status === 'DENIED'
        ? '查看拒绝原因 · {target}'
        : '查看命令输出 · {target}',
    { target: row.text },
  );
  const prefix = (
    <>
      <Icon name={row.icon} size={15} />
      {row.verb && row.status === 'OK' && <span className="activity-row-verb">{row.verb}</span>}
    </>
  );
  return (
    <>
      <div className="activity-inline-main" hidden={direct} onKeyDown={escape}>
        {row.commandEntry || hash ? (
          <button
            type="button"
            className={
              'activity-inline-target ' + (hash ? 'activity-read-trigger' : 'command-trigger')
            }
            ref={trigger}
            data-tool-request-id={row.commandEntry?.id}
            aria-expanded={open}
            aria-controls={open ? contentId : undefined}
            aria-label={label}
            title={hash ? label : row.text}
            onClick={() => setOpen(!open)}
          >
            {prefix}
            <span className="activity-target-text">{row.text}</span>
            <Icon name="chevron" size={12} />
          </button>
        ) : (
          <>
            {prefix}
            <span
              className={row.isPath ? 'activity-inline-target' : 'activity-inline-label'}
              title={row.text}
            >
              {row.text}
            </span>
          </>
        )}
        {row.added !== null && row.added > 0 && <span className="is-added">+{row.added}</span>}
        {row.removed !== null && row.removed > 0 && (
          <span className="is-removed">−{row.removed}</span>
        )}
        {row.status !== 'OK' && (
          <span className="activity-row-state">
            {(row.status === 'FAILED' || row.status === 'DENIED') && (
              <Icon name="alert" size={14} />
            )}
            {row.prevented ? t('未写入') : activityStatusLabel(row.status, row.pendingState)}
          </span>
        )}
        {row.durationMs !== null && (open || row.durationMs >= 1000) && (
          <span className="activity-inline-duration">{formatDuration(row.durationMs)}</span>
        )}
      </div>
      {open && hash && row.readEntry && (
        <div className="activity-read-row" id={contentId} onKeyDown={escape}>
          <RecordedReadContent entry={row.readEntry} hash={hash} />
        </div>
      )}
      {open && row.commandEntry && (
        <div className="activity-read-row" id={contentId} onKeyDown={escape}>
          {row.status === 'DENIED' ? (
            <p className="activity-row-explanation" title={row.reason ?? undefined}>
              {row.reason ? readableReason(row.reason) : t('此次命令未获授权。')}
            </p>
          ) : (
            <CommandOutput entry={row.commandEntry} />
          )}
        </div>
      )}
      {row.reason && !row.commandEntry && (
        <span className="activity-row-reason" title={row.reason}>
          {readableReason(row.reason)}
        </span>
      )}
    </>
  );
}

function DelegateRow({
  child,
  view,
  row,
}: {
  child: UserSubagentView;
  view: UserTaskView['view'];
  row: ActivityRow;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <details
        className="activity-delegate-details"
        data-tool-request-id={child.toolRequestId}
        onKeyDown={(event) => {
          if (
            !event.currentTarget.open ||
            event.key !== 'Escape' ||
            event.nativeEvent.isComposing ||
            event.defaultPrevented
          )
            return;
          event.preventDefault();
          event.stopPropagation();
          event.currentTarget.open = false;
          event.currentTarget.querySelector('summary')?.focus();
        }}
        onToggle={(event) => {
          if (event.target === event.currentTarget) setOpen(event.currentTarget.open);
        }}
      >
        <summary className="flow-head">
          <Icon name="agent" size={16} />
          <span className="flow-summary" title={child.goal}>
            {child.goal || t(TOOL_LABELS['agent.delegate']!)}
          </span>
          <span className="activity-row-state">
            {t('子代理{status}', { status: t(delegateStatus[child.state]) })}
          </span>
          <Icon name={open ? 'chevron-down' : 'chevron'} size={12} />
        </summary>
        {open && <DelegateDetail record={child} view={view} />}
      </details>
      {(row.status === 'DENIED' || row.status === 'CANCELLED' || row.status === 'FAILED') && (
        <span className="activity-row-reason">
          {t('委派请求{status}', { status: activityStatusLabel(row.status) })}
        </span>
      )}
    </>
  );
}

export function activityWindow(
  rows: DisplayRow[],
  showAll: boolean,
  hideDone: boolean,
  inspected?: ReadonlySet<string>,
) {
  const long = rows.length > ACTIVITY_VISIBLE_ROWS;
  const other = long ? rows.filter((row) => row.status !== 'OK') : [];
  const canFilter = long && (hideDone || (other.length > 0 && other.length < rows.length));
  const filtered = hideDone && canFilter;
  // Preserve order and never hide work that is still active or needs attention.
  const compact = long
    ? rows.filter(
        (row, index) =>
          index < ACTIVITY_VISIBLE_ROWS || row.status !== 'OK' || inspected?.has(row.key),
      )
    : rows;
  const shown = filtered
    ? inspected?.size
      ? rows.filter((row) => row.status !== 'OK' || inspected.has(row.key))
      : other
    : showAll
      ? rows
      : compact;
  return { shown, long, filtered, canFilter, hiddenCount: rows.length - compact.length };
}

export function ActivityRows({
  rows,
  id,
  visible = true,
  task,
  notes,
  summaries,
  inlineSingle = false,
}: {
  rows: ActivityRow[];
  id?: string;
  visible?: boolean;
  task: UserTaskView;
  notes?: ReadonlyMap<string, string>;
  summaries?: ReadonlyMap<string, string>;
  inlineSingle?: boolean;
}) {
  const [showAll, setShowAll] = useState(false);
  const [hideDone, setHideDone] = useState(false);
  // A command opened while running can finish outside the first six rows.
  // Keep its output in place until the reader closes it.
  const [inspected, setInspected] = useState<ReadonlySet<string>>(() => new Set());
  const inspect = (row: ActivityRow, open: boolean) => {
    if (open ? row.status !== 'RUNNING' : !inspected.has(row.key)) return;
    setInspected((previous) => {
      const next = new Set(previous);
      if (open) next.add(row.key);
      else next.delete(row.key);
      return next;
    });
  };
  const fallbackId = useId();
  const listId = id ?? fallbackId;
  const display = visible ? groupActivityRows(rows, task, notes, summaries) : [];
  const { shown, long, filtered, canFilter, hiddenCount } = activityWindow(
    display,
    showAll,
    hideDone,
    inspected,
  );
  const { records } = useSubagentList(
    task.view.task.id,
    visible && shown.some((row) => !!row.delegateRequestId),
  );
  if (!visible) return null;
  return (
    <>
      <ul id={listId} className={'activity-inline-rows' + (rows.length > 1 ? '' : ' is-bare')}>
        {shown.map((row) => {
          if (row.series) return <ActivitySeries key={row.key} series={row.series} />;
          const hash =
            (row.readEntry && recordedReadRequest(task, row.readEntry)?.resultArtifactHash) ?? null;
          const child =
            row.delegateRequestId &&
            records?.find((item) => item.toolRequestId === row.delegateRequestId);
          const note = notes?.get(row.key);
          const summary = summaries?.get(row.key);
          return (
            <li
              key={row.key}
              className={'activity-inline-row is-' + row.status.toLowerCase()}
              data-pending-state={row.pendingState}
            >
              {summary && <SummaryDisclosure text={summary} />}
              {note && <ChatContent text={note} />}
              {child ? (
                <DelegateRow child={child} view={task.view} row={row} />
              ) : (
                <Row
                  key={hash ?? ''}
                  row={row}
                  hash={hash}
                  inspect={inspect}
                  direct={inlineSingle && rows.length === 1 && !!(row.commandEntry || hash)}
                />
              )}
            </li>
          );
        })}
      </ul>
      {filtered && !shown.length && <p role="status">{t('这些记录均已完成。')}</p>}
      {long && (hiddenCount > 0 || canFilter) && (
        <div className="activity-row-controls">
          {!filtered && hiddenCount > 0 && (
            <button
              type="button"
              className="text-button"
              aria-expanded={showAll}
              aria-controls={listId}
              onClick={() => setShowAll(!showAll)}
            >
              {showAll ? t('收起其余记录') : t('再显示 {count} 项', { count: hiddenCount })}
            </button>
          )}
          {canFilter && (
            <button
              type="button"
              className="text-button"
              aria-pressed={filtered}
              aria-controls={listId}
              onClick={() => setHideDone(!filtered)}
            >
              {t('隐藏已完成记录')}
            </button>
          )}
        </div>
      )}
    </>
  );
}

/** Receipts anchored to prose follow the same disclosure behavior as tool turns. */
export function ActivityInline({
  group,
  defaultExpanded = false,
  task,
}: {
  group: ActivityGroup;
  defaultExpanded?: boolean;
  task: UserTaskView;
}) {
  const [expanded, setExpanded] = useState(defaultExpanded);
  const listId = useId();
  const title = activityHeadline(group);

  return (
    <section
      className="activity-inline"
      aria-label={t('工具活动')}
      data-activity-turn-id={group.turnId}
      data-tone={activityTone(group.entries)}
      tabIndex={-1}
      onKeyDown={(event) => {
        if (
          !expanded ||
          event.key !== 'Escape' ||
          event.defaultPrevented ||
          event.nativeEvent.isComposing
        )
          return;
        event.preventDefault();
        event.stopPropagation();
        setExpanded(false);
        event.currentTarget.querySelector('button')?.focus();
      }}
    >
      <button
        type="button"
        className="activity-inline-head"
        title={title}
        aria-expanded={expanded}
        aria-controls={expanded ? listId : undefined}
        onClick={() => setExpanded(!expanded)}
      >
        <Icon name={activityGroupIcon(group.entries)} size={16} />
        <span className="flow-summary">{title}</span>
        <Icon name="chevron" size={12} />
      </button>
      {expanded && <ActivityRows task={task} id={listId} rows={group.entries.flatMap(rowsOf)} />}
    </section>
  );
}
