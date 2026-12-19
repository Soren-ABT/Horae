import { useState } from 'react';
import type { UserTaskView } from '../../../../../../packages/contracts/src/user-task.js';
import { locale, t } from '../../i18n.js';
import { Icon } from '../../icons.js';
import { formatDuration, toolLabel, type ActivityRow } from './activity-format.js';
import './activity-series.css';

const repeatable = new Set([
  'workspace.list',
  'project.list',
  'workspace.log',
  'workspace.search',
  'project.search',
  'net.search',
  'knowledge.search',
  'knowledge.read',
  'tools.discover',
]);

type Series = { title: string; items: ActivityRow[] };
export type DisplayRow = ActivityRow & { series?: Series };

// Different integrations can export identically named tools. Use only the
// registered name for presentation, never the provider's arguments or result.
function identity(row: ActivityRow, task: UserTaskView) {
  const call = row.receipt;
  if (!call) return;
  if (repeatable.has(call.tool)) return { key: call.tool, title: toolLabel(call.tool), row };
  if (call.tool !== 'mcp.call' || call.taskId !== task.view.task.id || !call.turnId) return;
  const request = task.toolRequests.find(
    (r) => r.id === call.id && r.taskId === call.taskId && r.sourceTurnId === call.turnId,
  );
  if (request?.call.name !== 'mcp.call') return;
  const { serverId, tool } = request.call.arguments;
  return {
    key: JSON.stringify([call.tool, serverId, tool]),
    title: tool,
    row: { ...row, text: tool, verb: '' },
  };
}

/** Compact only consecutive, completed observations. An open command or file
 * must keep its original position and React key as new receipts arrive. */
export function groupActivityRows(
  rows: ActivityRow[],
  task: UserTaskView,
  notes?: ReadonlyMap<string, string>,
  summaries?: ReadonlyMap<string, string>,
): DisplayRow[] {
  const result: DisplayRow[] = [];
  let run: (Series & { key: string }) | undefined;
  function flush() {
    if (!run) return;
    // An all-identical group already has a disclosure in the transcript.
    if (run.items.length >= 3 && run.items.length < rows.length) {
      result.push({ ...run.items[0]!, series: run });
    } else result.push(...run.items);
    run = undefined;
  }
  for (const row of rows) {
    const item = identity(row, task);
    if (
      !item ||
      row.status !== 'OK' ||
      row.reason ||
      notes?.has(row.key) ||
      summaries?.has(row.key)
    ) {
      flush();
      result.push(item?.row ?? row);
      continue;
    }
    if (run?.key !== item.key) {
      flush();
      run = { key: item.key, title: item.title, items: [] };
    }
    run.items.push(item.row);
  }
  flush();
  return result;
}

export function ActivitySeries({ series }: { series: Series }) {
  const { items, title } = series;
  const [open, setOpen] = useState(false);
  return (
    <li className="activity-series">
      <details
        onToggle={(event) => setOpen(event.currentTarget.open)}
        onKeyDown={(event) => {
          if (
            event.key !== 'Escape' ||
            event.defaultPrevented ||
            event.nativeEvent.isComposing ||
            !event.currentTarget.open
          )
            return;
          event.preventDefault();
          event.stopPropagation();
          event.currentTarget.open = false;
          event.currentTarget.querySelector('summary')?.focus({ preventScroll: true });
        }}
      >
        <summary className="flow-head">
          <Icon name={items[0]!.icon} size={15} />
          <span className="flow-summary" title={title}>
            {title}
          </span>
          <span className="series-count">{t('{count} 次调用', { count: items.length })}</span>
          <Icon name="chevron" size={12} />
        </summary>
        {open && <SeriesItems items={items} title={title} />}
      </details>
    </li>
  );
}

function SeriesItems({ items, title }: Series) {
  const clock = new Intl.DateTimeFormat(locale(), {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  return (
    <ol className="series-items" aria-label={title} tabIndex={items.length > 4 ? 0 : undefined}>
      {items.map((item, index) => {
        const stamp = item.receipt?.startedAt;
        const when = stamp ? Date.parse(stamp) : NaN;
        return (
          <li key={item.key}>
            <span className="series-index" aria-hidden="true">
              {index + 1}
            </span>
            <span className="series-target" title={item.text}>
              {item.text}
            </span>
            {Number.isFinite(when) && <time dateTime={stamp!}>{clock.format(when)}</time>}
            {item.durationMs !== null && (
              <span className="series-duration">{formatDuration(item.durationMs)}</span>
            )}
          </li>
        );
      })}
    </ol>
  );
}
