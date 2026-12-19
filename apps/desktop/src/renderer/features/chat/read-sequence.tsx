import { Fragment, useId, useState, type ReactNode } from 'react';
import { t } from '../../i18n.js';
import { Icon } from '../../icons.js';
import type { activityBursts } from './activity-burst.js';
import type { TranscriptEntry } from './assistant-preview.js';
import type { ActivityEntry } from '../../../../../../packages/contracts/src/activity.js';
import { SummaryDisclosure } from './summary-disclosure.js';
import { choiceFor, summaryRevision, useSummaryMode } from './summary-mode.js';
import './read-sequence.css';

const reads = new Set(['project.read', 'workspace.read']);
const queries = new Set(['project.search', 'workspace.search', 'net.search', 'knowledge.search']);
const inspect = new Set([...reads, ...queries, 'project.list', 'workspace.list']);

export function readSummary(calls: ActivityEntry[]) {
  if (!calls.length) return;
  if (
    calls.some(
      (call) =>
        !inspect.has(call.tool) ||
        call.taskId !== calls[0]!.taskId ||
        call.status !== 'OK' ||
        call.files.length ||
        call.reason ||
        call.pendingState,
    )
  )
    return;
  const files = new Set<string>();
  let searches = 0;
  let listed = false;
  for (const call of calls) {
    if (reads.has(call.tool) && call.target) files.add(call.tool + '/' + call.target);
    if (queries.has(call.tool)) searches++;
    if (call.tool === 'workspace.list' || call.tool === 'project.list') listed = true;
  }
  const details = [];
  if (listed) details.push(t('查看了目录'));
  if (files.size)
    details.push(
      files.size === 1 ? t('已读取 1 个文件') : t('已读取 {count} 个文件', { count: files.size }),
    );
  if (searches)
    details.push(searches === 1 ? t('搜索了 1 次') : t('搜索了 {count} 次', { count: searches }));
  return details.join(t('，')) || undefined;
}

// Keep the same parent and keyed children while receipts arrive. A fold is
// offered only for an uninterrupted read sequence directly followed by a reply.
export function presentReadSequences(
  entries: TranscriptEntry[],
  rows: ReactNode[],
  bursts: ReturnType<typeof activityBursts>,
  changes?: ReadonlyMap<string, readonly ReactNode[]>,
) {
  const result: ReactNode[] = [];
  let pending: {
    key: string;
    calls: ActivityEntry[];
    rows: ReactNode[];
    summaries: Array<string | null>;
  } | null = null;
  const flush = (answer: boolean) => {
    if (!pending) return;
    const { key, calls, rows: body } = pending;
    const title = answer && body.length >= 2 && calls.length >= 4 ? readSummary(calls) : undefined;
    result.push(
      <ReadSequence
        key={'reads-' + key}
        title={title}
        count={calls.length}
        summaries={pending.summaries}
      >
        {body}
      </ReadSequence>,
    );
    pending = null;
  };
  for (const [index, entry] of entries.entries()) {
    let row = rows[index];
    if ('id' in entry) {
      if (bursts.inside.has(entry.id) && !changes?.get(entry.id)?.length) continue;
      const parts = bursts.runs.get(entry.id);
      const summary = parts?.[0]?.summary ?? bursts.standalone?.get(entry.id);
      if (summary) {
        row = (
          <Fragment key={'stage-' + entry.id}>
            <div className="activity-stage-summary">
              <SummaryDisclosure
                text={summary}
                operationId={entry.operationId}
                truncated={entry.reasoningSummaryTruncated}
              />
            </div>
            {row}
          </Fragment>
        );
      }
      if (parts && !changes?.get(entry.id)?.length) {
        pending ??= { key: entry.id, calls: [], rows: [], summaries: [] };
        pending.calls.push(...parts.flatMap((part) => part.group.entries));
        pending.rows.push(row);
        if (summary) pending.summaries.push(entry.operationId);
        continue;
      }
    }
    flush(
      'id' in entry &&
        entry.role === 'assistant' &&
        !entry.internal &&
        (entry.kind === 'answer' || entry.kind === 'candidate') &&
        !!entry.excerpt.trim(),
    );
    result.push(row);
    if ('id' in entry) result.push(...(changes?.get(entry.id) ?? []));
  }
  flush(false);
  return result;
}

function ReadSequence({
  title,
  count,
  summaries,
  children,
}: {
  title: string | undefined;
  count: number;
  summaries: Array<string | null>;
  children: ReactNode;
}) {
  const id = useId();
  const mode = useSummaryMode();
  const revision = summaries.length ? summaryRevision() : 0;
  // A live sequence stays open on commit. A restored stage the reader had
  // expanded must also be reachable when the receipts arrive after the reply.
  const [foldOnLoad] = useState(
    () =>
      !!title &&
      !summaries.some((operation) => {
        const choice = choiceFor(operation);
        return choice === 'full' || choice === 'excerpt';
      }),
  );
  const [override, setOverride] = useState<{ revision: number; hidden: boolean }>();
  const hidden =
    !!title &&
    (override?.revision === revision
      ? override.hidden
      : foldOnLoad && !(summaries.length && mode === 'full'));
  return (
    <div className="read-sequence" data-settled={!!title || undefined}>
      {title && (
        <button
          type="button"
          className="read-sequence-toggle"
          aria-controls={id}
          aria-expanded={!hidden}
          onClick={() => setOverride({ revision, hidden: !hidden })}
        >
          <Icon name={hidden ? 'book-open' : 'fold'} size={16} />
          <span>{hidden ? title : t('收起过程')}</span>
          <small>{t('{count} 项操作', { count })}</small>
          {hidden && summaries.length > 0 && (
            <small className="read-sequence-summaries" title={t('思考摘要')}>
              <Icon name="thinking" size={14} />
              <span className="sr-only">{t('思考摘要')}</span>
              {summaries.length}
            </small>
          )}
          <Icon name="chevron" size={13} />
        </button>
      )}
      <div className="read-sequence-body" hidden={hidden} id={id}>
        {children}
      </div>
    </div>
  );
}
