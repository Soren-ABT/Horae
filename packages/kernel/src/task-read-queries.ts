import type { Store } from '../../storage/src/index.js';
import { PUBLIC_MESSAGE } from '../../storage/src/task-read-indexes.js';
import type { UserMessageRecord, UserTurnRecord } from '../../contracts/src/user-task.js';
import type { ModelFailure } from '../../contracts/src/model-execution.js';

type Source = Pick<Store, 'db'>;
interface Row {
  json: string;
}

export function publicAnswerForTurn(source: Source, turn: UserTurnRecord) {
  const rows = source.db
    .prepare<string[], Row>(
      `SELECT json FROM records WHERE kind='user-message' AND ${PUBLIC_MESSAGE}
       AND json_extract(json,'$.taskId')=? AND json_extract(json,'$.turnId')=? LIMIT 2`,
    )
    .all(turn.taskId, turn.id);
  if (rows.length !== 1) return;
  const message: UserMessageRecord = JSON.parse(rows[0]!.json);
  if (
    message.role === 'assistant' &&
    !message.internal &&
    (message.kind === 'answer' || message.kind === 'candidate') &&
    message.operationId === turn.operationId &&
    message.inputVersion === turn.inputVersion &&
    message.contractVersion === turn.contractVersion
  )
    return message;
}

/** Read only display facts for this page. Never materialize the full model ledger
 * per message or pass response artifacts and internal transcripts to the view. */
export function publicMessageResults(
  source: Source,
  taskId: string,
  page: ReadonlyArray<
    Pick<UserMessageRecord, 'role' | 'operationId' | 'reasoningWorkUnitId' | 'internal'>
  >,
) {
  type Facts = {
    taskId: string;
    failure?: ModelFailure;
    reasoningSummary?: string;
    reasoningSummaryTruncated?: true;
  };
  const ids = new Set<string>();
  for (const m of page)
    if (m.role === 'assistant' && m.operationId && !m.reasoningWorkUnitId && !m.internal)
      ids.add(m.operationId);
  const facts = new Map<string, Facts>();
  if (ids.size) {
    const rows = source.db
      .prepare<
        [string, string],
        { id: string; summary: string | null; clipped: number | null; failure: string | null }
      >(
        `SELECT r.id,
          CASE WHEN json_type(r.json,'$.reasoningSummary')='text'
            THEN json_extract(r.json,'$.reasoningSummary') END AS summary,
          json_type(r.json,'$.reasoningSummaryTruncated')='true' AS clipped,
          CASE WHEN json_type(r.json,'$.failure')='object'
            THEN json_extract(r.json,'$.failure') END AS failure
        FROM json_each(?) ops CROSS JOIN records r
        WHERE r.kind='model-result' AND r.id=ops.value
          AND json_extract(r.json,'$.taskId')=? AND json_extract(r.json,'$.operationId')=r.id`,
      )
      .all(JSON.stringify([...ids]), taskId);
    for (const row of rows)
      facts.set(row.id, {
        taskId,
        ...(row.summary && { reasoningSummary: row.summary }),
        ...(row.summary && row.clipped && { reasoningSummaryTruncated: true as const }),
        ...(row.failure && { failure: JSON.parse(row.failure) as ModelFailure }),
      });
  }
  return (id: string) => facts.get(id);
}

/** Public message paging only. Authority/context compilation must keep complete task ledgers. */
export function publicMessagePage(
  source: Source,
  input: {
    taskId: string;
    afterSequence: number;
    beforeSequence?: number | undefined;
    limit: number;
    latest: boolean;
  },
) {
  const before = input.beforeSequence !== undefined;
  const reverse = input.latest || before;
  const direction = reverse ? 'DESC' : 'ASC';
  const rows = source.db
    .prepare(
      `SELECT json FROM records INDEXED BY records_public_message_page
    WHERE kind='user-message' AND ${PUBLIC_MESSAGE} AND json_extract(json,'$.taskId')=?
      ${before ? "AND json_extract(json,'$.sequence')<?" : input.latest ? '' : "AND json_extract(json,'$.sequence')>?"}
    ORDER BY json_extract(json,'$.sequence') ${direction},id ${direction} LIMIT ?`,
    )
    .all(
      ...(before
        ? [input.taskId, input.beforeSequence!, input.limit + 1]
        : input.latest
          ? [input.taskId, input.limit + 1]
          : [input.taskId, input.afterSequence, input.limit + 1]),
    ) as Row[];
  const extra = rows.length > input.limit;
  const selected = rows
    .slice(0, input.limit)
    .map((row) => JSON.parse(row.json) as UserMessageRecord);
  const page = reverse ? selected.reverse() : selected;
  const earlier = reverse
    ? extra
    : !!source.db
        .prepare(
          `
    SELECT 1 FROM records INDEXED BY records_public_message_page
    WHERE kind='user-message' AND ${PUBLIC_MESSAGE} AND json_extract(json,'$.taskId')=?
      AND json_extract(json,'$.sequence')<=? LIMIT 1`,
        )
        .get(input.taskId, input.afterSequence);
  return {
    page,
    totalMessages: (
      source.db
        .prepare(
          `SELECT COUNT(*) AS total FROM records INDEXED BY records_public_message_page
      WHERE kind='user-message' AND ${PUBLIC_MESSAGE} AND json_extract(json,'$.taskId')=?`,
        )
        .get(input.taskId) as { total: number }
    ).total,
    messagePage: {
      afterSequence: reverse ? (earlier ? page[0]!.sequence - 1 : 0) : input.afterSequence,
      atStart: !earlier,
      hasEarlier: earlier,
      latest: input.latest,
    },
    hasMore: before
      ? !!source.db
          .prepare(
            `
      SELECT 1 FROM records INDEXED BY records_public_message_page
      WHERE kind='user-message' AND ${PUBLIC_MESSAGE} AND json_extract(json,'$.taskId')=?
        AND json_extract(json,'$.sequence')>=? LIMIT 1
    `,
          )
          .get(input.taskId, input.beforeSequence!)
      : !input.latest && extra,
  };
}

/** Same last-20 turn membership as the full user DTO; never used to compute authority budgets. */
export function recentTurnOperations(source: Source, taskId: string): Set<string> {
  const rows = source.db
    .prepare(
      `SELECT json_extract(json,'$.operationId') AS operationId
    FROM records INDEXED BY records_user_turn_page
    WHERE kind='user-turn' AND json_extract(json,'$.taskId')=?
    ORDER BY json_extract(json,'$.ordinal') DESC,id DESC LIMIT 20`,
    )
    .all(taskId) as Array<{ operationId: string }>;
  return new Set(rows.map((row) => row.operationId));
}
