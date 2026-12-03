import type { Store } from '../../storage/src/index.js';
import { PUBLIC_MESSAGE } from '../../storage/src/task-read-indexes.js';
import type { UserMessageRecord, UserTurnRecord } from '../../contracts/src/user-task.js';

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
