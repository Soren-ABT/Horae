import { useEffect, useId, useState } from 'react';
import {
  ACTIVITY_LIMITS,
  type ActivityEntry,
} from '../../../../../../packages/contracts/src/activity.js';
import type { UserTaskView } from '../../../../../../packages/contracts/src/user-task.js';
import { Icon } from '../../icons.js';
import { recordedReadRequest } from './recorded-file-read.js';
import { RecordedReadContent } from './recorded-file-read-view.js';
import {
  formatDuration,
  groupByTurn,
  activityHeadline,
  rowsOf,
  type ActivityGroup,
  type ActivityRow,
} from './activity-format.js';
import './activity-inline.css';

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
export function useActivityGroups(task: UserTaskView): Map<string, ActivityGroup> {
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
  const [groups, setGroups] = useState<Map<string, ActivityGroup>>(new Map());

  useEffect(() => {
    let active = true;
    void readTranscriptActivity(taskId, JSON.parse(turnKey) as string[])
      .then((entries) => {
        if (active) setGroups(groupByTurn(entries));
      })
      .catch(() => {
        // The transcript keeps running from proposals alone; a failed read must
        // not turn the conversation into an error page.
        if (active) setGroups(new Map());
      });
    return () => {
      active = false;
    };
  }, [taskId, revision, turnKey]);

  return groups;
}

function Row({ row, hash }: { row: ActivityRow; hash: string | null }) {
  const [open, setOpen] = useState(false);
  const contentId = useId();
  return (
    <li className={'activity-inline-row is-' + row.status.toLowerCase()}>
      <Icon name={row.icon} size={13} />
      {row.verb && <span className="activity-inline-verb">{row.verb}</span>}
      {hash ? (
        <button
          className="activity-inline-target activity-read-trigger"
          title={'查看当时读取的内容 · ' + row.text}
          aria-label={'查看当时读取的内容 · ' + row.text}
          aria-expanded={open}
          aria-controls={open ? contentId : undefined}
          onClick={() => setOpen(!open)}
        >
          {row.text}
        </button>
      ) : (
        <span
          className={row.isPath ? 'activity-inline-target' : 'activity-inline-label'}
          title={row.text}
        >
          {row.text}
        </span>
      )}
      {row.added !== null && row.added > 0 && <span className="is-added">+{row.added}</span>}
      {row.removed !== null && row.removed > 0 && (
        <span className="is-removed">−{row.removed}</span>
      )}
      {row.durationMs !== null && (
        <span className="activity-inline-duration">{formatDuration(row.durationMs)}</span>
      )}
      {open && hash && row.readEntry && (
        <div className="activity-read-row" id={contentId}>
          <RecordedReadContent entry={row.readEntry} hash={hash} />
        </div>
      )}
    </li>
  );
}

export function ActivityRows({
  rows,
  id,
  visible = true,
  task,
}: {
  rows: ActivityRow[];
  id?: string;
  visible?: boolean;
  task: UserTaskView;
}) {
  const [showAll, setShowAll] = useState(false);
  const fallbackId = useId();
  const listId = id ?? fallbackId;
  const shown = showAll ? rows : rows.slice(0, ACTIVITY_VISIBLE_ROWS);
  if (!visible) return null;
  return (
    <>
      <ul id={listId} className={'activity-inline-rows' + (rows.length > 1 ? '' : ' is-bare')}>
        {shown.map((row) => {
          const hash =
            (row.readEntry && recordedReadRequest(task, row.readEntry)?.resultArtifactHash) ?? null;
          return <Row key={row.key + ':' + (hash ?? '')} row={row} hash={hash} />;
        })}
      </ul>
      {rows.length > ACTIVITY_VISIBLE_ROWS && (
        <button
          type="button"
          className="text-button"
          aria-expanded={showAll}
          aria-controls={listId}
          onClick={() => setShowAll(!showAll)}
        >
          {showAll ? '收起其余记录' : `再显示 ${rows.length - ACTIVITY_VISIBLE_ROWS} 项`}
        </button>
      )}
    </>
  );
}

/**
 * The executed calls of one turn, in the reference product's flat form.
 *
 * Deliberately not a card: a card per call tripled the height of the conversation.
 * A single call shows no header — the reference only groups when there is a burst
 * to group, and a header above one row is noise.
 */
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
  const rows = group.entries.flatMap(rowsOf);
  const grouped = rows.length > 1;

  return (
    <section
      className="activity-inline"
      aria-label="工具活动"
      data-activity-turn-id={group.turnId}
      tabIndex={-1}
    >
      {grouped && (
        <button
          type="button"
          className="activity-inline-head"
          aria-expanded={expanded}
          aria-controls={expanded ? listId : undefined}
          onClick={() => setExpanded(!expanded)}
        >
          <span>{activityHeadline(group)}</span>
          <Icon
            name="chevron"
            size={12}
            style={{
              flex: 'none',
              transform: expanded ? 'rotate(90deg)' : 'none',
              transition: 'transform 0.14s',
            }}
          />
        </button>
      )}
      <ActivityRows task={task} id={listId} rows={rows} visible={!grouped || expanded} />
    </section>
  );
}
