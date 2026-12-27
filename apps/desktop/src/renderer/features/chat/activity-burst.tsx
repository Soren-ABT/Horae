import { t } from '../../i18n.js';
import { useState } from 'react';
import type { UserTaskView } from '../../../../../../packages/contracts/src/user-task.js';
import { Icon } from '../../icons.js';
import type { TranscriptEntry } from './assistant-preview.js';
import { ActivityRows } from './activity-inline.js';
import { ChatContent } from './chat-content.js';
import {
  activityHeadline,
  activityGroupIcon,
  activityNote,
  activityTone,
  formatDuration,
  rowsOf,
  type ActivityGroup,
} from './activity-format.js';

type BurstPart = { group: ActivityGroup; note: string | null; summary?: string };
type SavedEntry = UserTaskView['messages'][number];

function stageKind(kind: SavedEntry['kind']) {
  return kind === 'tool' || kind === 'recall' || kind === 'cluster' || kind === 'request_reasoning';
}

function published(entry: SavedEntry) {
  if (entry.role !== 'assistant' || entry.internal || entry.reasoningWorkUnitId) return;
  return entry.reasoningSummary?.trim() ? entry.reasoningSummary : undefined;
}

// "Reading foo.ts" is already fully described by the receipt. Match only
// a literal read action and its exact target, never a finding about the file.
function repeatsReadTarget(note: string, group?: ActivityGroup) {
  const item = group?.entries[0];
  if (
    !item?.target ||
    group?.entries.length !== 1 ||
    (item.tool !== 'project.read' && item.tool !== 'workspace.read')
  )
    return false;
  const subject = note
    .replace(
      /^(?:(?:我(?:会|将)?(?:先|再)?|正在|已)?(?:读取|查看|检查|打开)|(?:I(?:'ll| will) )?(?:read(?:ing)?|check(?:ing)?|open(?:ing)?)\s+)\s*/iu,
      '',
    )
    .replace(/[。.]$/u, '');
  return subject === item.target || subject === '`' + item.target + '`';
}

export function activityBursts(
  entries: TranscriptEntry[],
  groups: Map<string, ActivityGroup>,
  papers: Set<string>,
  changes?: ReadonlyMap<string, readonly unknown[]>,
) {
  const runs = new Map<string, BurstPart[]>(),
    narration = new Map<string, string>(),
    standalone = new Map<string, string>(),
    inside = new Set<string>();
  // Historical model operations can own more than one message. If the same
  // operation has a normal reply, its summary already belongs to that reply.
  const seen = new Set<string>();
  for (const entry of entries) {
    if ('id' in entry && entry.operationId && !stageKind(entry.kind) && published(entry))
      seen.add(entry.operationId);
  }
  let current: BurstPart[] = [];
  let lastNote = '';
  let lastSummary = '';
  let lastTruncated = false;
  for (const entry of entries) {
    if (!('id' in entry) || entry.role !== 'assistant' || entry.kind !== 'tool') {
      current = [];
      lastSummary = '';
      lastNote =
        'id' in entry && entry.role === 'assistant' && entry.kind === 'progress' && !entry.internal
          ? entry.excerpt.trim()
          : '';
      if ('id' in entry && stageKind(entry.kind)) {
        const text = published(entry);
        if (text && !(entry.operationId && seen.has(entry.operationId))) {
          standalone.set(entry.id, text);
          if (entry.operationId) seen.add(entry.operationId);
        }
      }
      continue;
    }
    // A public change of subject starts a new group. Never split an existing
    // disclosure just because another receipt or a repeated caption arrived.
    const paper = papers.has(entry.turnId ?? '');
    const note =
      !paper && !entry.internal && activityNote(entry.excerpt) ? entry.excerpt.trim() : '';
    const group = paper ? undefined : groups.get(entry.id);
    if (note && !entry.truncated && note !== lastNote && !repeatsReadTarget(note, group)) {
      narration.set(entry.id, note);
      lastNote = note;
      current = [];
    }
    // Public summaries belong to a model operation, not to its first tool row.
    // Start a new stage before grouping or filtering individual receipts.
    const text = published(entry);
    const caption = text?.trim();
    const summary =
      text &&
      (caption !== lastSummary || !!entry.reasoningSummaryTruncated !== lastTruncated) &&
      (caption !== lastNote || entry.reasoningSummaryTruncated) &&
      !(entry.operationId && seen.has(entry.operationId))
        ? text
        : undefined;
    if (caption) {
      if (entry.operationId) seen.add(entry.operationId);
      lastSummary = caption;
      lastTruncated = !!entry.reasoningSummaryTruncated;
    }
    if (summary) current = [];
    if (!group?.entries.length) {
      if (summary) standalone.set(entry.id, summary);
      if (paper) lastNote = '';
      current = [];
      continue;
    }
    if (current.length === 0) runs.set(entry.id, current);
    else inside.add(entry.id);
    current.push({
      group,
      ...(summary ? { summary } : {}),
      note: entry.truncated && note && note !== caption ? note : null,
    });
    // A change summary belongs immediately after its own operation.
    if (changes?.get(entry.id)?.length) current = [];
  }
  return { runs, inside, narration, ...(standalone.size ? { standalone } : {}) };
}

export function ActivityNarration({ text }: { text?: string | undefined }) {
  return text ? (
    <div className="flow-narration">
      <ChatContent text={text} />
    </div>
  ) : null;
}

/** Keep the explanation with the first receipt of its turn, including after another turn arrives. */
function BurstRows({ parts, task }: { parts: BurstPart[]; task: UserTaskView }) {
  const notes = new Map<string, string>();
  let previous: string | null = null;
  const rows = parts.flatMap(({ group, note }) => {
    const batch = group.entries.flatMap(rowsOf);
    const explanation = note?.trim() || null;
    if (batch[0] && note && explanation !== previous) notes.set(batch[0].key, note);
    previous = explanation;
    return batch;
  });
  return <ActivityRows rows={rows} notes={notes} task={task} inlineSingle />;
}

export function ActivityBurst({
  parts,
  task,
  hash,
  proposalHash,
  caption,
}: {
  parts: BurstPart[];
  task: UserTaskView;
  hash?: string;
  proposalHash?: string | null;
  caption?: string;
}) {
  const [open, setOpen] = useState(false);
  const calls = parts.flatMap(({ group }) => group.entries);
  const first = calls[0];
  if (!first) return null;
  const turnId = parts.at(-1)!.group.turnId;
  const title = activityHeadline({ turnId, entries: calls });
  const icon = activityGroupIcon(calls);
  const problems = calls.filter((e) => e.status !== 'OK' && e.status !== 'RUNNING').length;
  const problemHint = t('{count} 项操作未成功，展开查看原因', { count: problems });
  const single = parts.length === 1;
  const counted =
    calls.every((call) => call.kind === 'command') ||
    ((first.tool === 'workspace.read' || first.tool === 'project.read') &&
      calls.every((call) => call.tool === first.tool && call.target) &&
      new Set(calls.map((call) => call.target)).size === calls.length);
  const directCommand = calls.length === 1 && first.tool === 'workspace.run';
  return (
    <details
      className={'flow-burst' + (single ? ' tool-activity flow-single has-records' : '')}
      aria-label={t('工具过程')}
      data-tone={activityTone(calls)}
      data-direct-command={directCommand || undefined}
      data-message-hash={hash}
      data-proposal-hash={proposalHash ?? undefined}
      data-activity-turn-id={turnId}
      data-activity-turns={parts.map(({ group }) => group.turnId).join(' ')}
      onKeyDown={(event) => {
        if (
          !open ||
          event.key !== 'Escape' ||
          event.defaultPrevented ||
          event.nativeEvent.isComposing
        )
          return;
        event.preventDefault();
        event.stopPropagation();
        const details = event.currentTarget;
        details.open = false;
        details.querySelector('summary')?.focus();
      }}
      onToggle={(event) => {
        if (event.target === event.currentTarget) setOpen(event.currentTarget.open);
      }}
    >
      <summary className={'flow-head' + (single ? ' tool-card-head' : '')} title={title}>
        {!caption && <Icon name={icon} size={16} />}
        <span className="flow-summary">{caption ?? title}</span>
        {calls.length > 1 && !counted && calls.every((call) => call.status === 'OK') && (
          <span className="flow-count">{t('{count} 项', { count: calls.length })}</span>
        )}
        {calls.length === 1 && first.durationMs !== null && first.durationMs >= 1000 && (
          <span className="flow-count">{formatDuration(first.durationMs)}</span>
        )}
        {!open && problems > 0 && (
          <span className="flow-problem" role="img" aria-label={problemHint} title={problemHint}>
            <Icon name="alert" size={14} />
          </span>
        )}
        <Icon name="chevron" size={13} />
      </summary>
      {open && (
        <div className="flow-body">
          <BurstRows parts={parts} task={task} />
        </div>
      )}
    </details>
  );
}
