import type { WorkTimingView } from '../../contracts/src/delegation.js';
import type { Store } from '../../storage/src/index.js';

// Older event producers wrote the detail directly in the payload.
const detailPath =
  "CASE WHEN coalesce(json_type(json,'$.detail'),'null')='null' THEN '$.' ELSE '$.detail.' END";

export function firstTimingEvents(
  store: Store,
  taskId: string,
  field: 'operationId' | 'requestId',
  types: readonly string[],
) {
  const times = new Map(types.map((type) => [type, new Map<string, number>()]));
  const rows = store.db.prepare<unknown[], { type: string; id: string | null; at: number }>(`
    SELECT type, json_extract(json, (${detailPath}) || ?) AS id, created_at AS at
    FROM events WHERE task_id=? AND type IN (${types.map(() => '?').join(',')}) ORDER BY seq`);
  for (const row of rows.iterate(field, taskId, ...types)) {
    const group = times.get(row.type)!;
    if (typeof row.id === 'string' && !group.has(row.id)) group.set(row.id, row.at);
  }
  return (type: string, id: string) => times.get(type)?.get(id);
}

export function workUserWaits(store: Store, taskId: string): WorkTimingView['userWaits'] {
  const waits: WorkTimingView['userWaits'] = [];
  const rows = store.db.prepare<[string], { type: string; at: number; kind: string | null }>(`
    SELECT type, created_at AS at, CASE WHEN type='UserProposalRecorded'
      THEN json_extract(json, (${detailPath}) || 'kind') END AS kind
    FROM events WHERE task_id=? AND type IN ('UserRunPauseRequested','UserProposalRecorded',
      'UserRunResumed','UserMessageAppended','HumanReviewRecorded') ORDER BY seq`);
  for (const row of rows.iterate(taskId)) {
    const last = waits.at(-1);
    if (row.type === 'UserRunPauseRequested' || row.type === 'UserProposalRecorded') {
      if (
        row.type === 'UserProposalRecorded' &&
        row.kind !== 'candidate' &&
        row.kind !== 'needs_input'
      )
        continue;
      if (last?.end !== null) waits.push({ start: row.at, end: null, kind: row.type });
    } else if (last?.end === null) last.end = row.at;
  }
  return waits;
}

export function recentWorkProgress(store: Store, taskId: string): WorkTimingView['progress'] {
  return store.db
    .prepare<[string], WorkTimingView['progress'][number]>(
      `
    SELECT seq AS sequence, type AS kind, created_at AS at FROM events
    WHERE task_id=? AND type IN ('CandidateVersionRecorded','CompositionValidated','WorkPlanRevised',
      'ComparisonPredicted','RuntimeSwitchCommitted') ORDER BY seq DESC LIMIT 32`,
    )
    .all(taskId)
    .reverse();
}
