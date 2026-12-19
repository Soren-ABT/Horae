import type { SessionMessage } from '../../contracts/src/session-api.js';
import type { UserMessageRecord, UserRunRecord } from '../../contracts/src/user-task.js';
import type { ArtifactStore, Store } from '../../storage/src/index.js';
import { PUBLIC_MESSAGE } from '../../storage/src/task-read-indexes.js';
import { reportWorkSqlKinds, withoutReportWorkUnitSql } from './report-work-message.js';
import type { HistoricalToolOutcome } from './historical-tool-outcome.js';
import { sessionMessageExcerpt } from './session-public-history.js';

const publicRunMessage = `
  message.kind='user-message' AND ${PUBLIC_MESSAGE}
  AND json_extract(message.json,'$.taskId')=@taskId AND json_extract(message.json,'$.role')='assistant'
  AND json_extract(message.json,'$.id')=message.id AND COALESCE(json_extract(message.json,'$.internal'),0)=0
  AND EXISTS (
    SELECT 1 FROM records AS turn WHERE turn.kind='user-turn' AND turn.id=json_extract(message.json,'$.turnId')
    AND json_extract(turn.json,'$.id')=turn.id AND json_extract(turn.json,'$.taskId')=@taskId
    AND json_extract(turn.json,'$.runId')=@runId
    AND json_extract(turn.json,'$.operationId')=json_extract(message.json,'$.operationId')
    AND (json_extract(message.json,'$.kind') NOT IN (${reportWorkSqlKinds})
      OR ${withoutReportWorkUnitSql})
  )`;

export function runMessage(
  store: Pick<Store, 'db'>,
  artifacts: Pick<ArtifactStore, 'readRange'>,
  history: HistoricalToolOutcome,
  run: UserRunRecord,
  maxBytes: number,
  event?: Record<string, unknown>,
): SessionMessage | null {
  if (
    event &&
    [event.messageId, event.turnId, event.operationId].some((key) => typeof key !== 'string')
  )
    return null;
  const row = store.db
    .prepare(
      `
    SELECT message.json FROM records AS message ${event ? '' : 'INDEXED BY records_public_message_page'}
    WHERE ${publicRunMessage}
    ${
      event
        ? "AND message.id=@messageId AND json_extract(message.json,'$.turnId')=@turnId AND json_extract(message.json,'$.operationId')=@operationId"
        : "ORDER BY json_extract(message.json,'$.sequence') DESC, message.id DESC"
    } LIMIT 1
  `,
    )
    .get({
      taskId: run.taskId,
      runId: run.id,
      ...(event && {
        messageId: event.messageId,
        turnId: event.turnId,
        operationId: event.operationId,
      }),
    }) as { json: string } | undefined;
  if (!row) return null;
  return sessionMessageExcerpt(
    artifacts,
    JSON.parse(row.json) as UserMessageRecord,
    maxBytes,
    history,
  );
}

export function firstRunMessageAt(store: Pick<Store, 'db'>, run: UserRunRecord) {
  const detail = `CASE WHEN json_type(e.json,'$.detail')='object' THEN json_extract(e.json,'$.detail')
    WHEN COALESCE(json_type(e.json,'$.detail'),'null')='null' THEN e.json END`;
  const row = store.db
    .prepare(
      `
    SELECT e.created_at FROM events AS e WHERE e.task_id=@taskId AND e.type='UserProposalRecorded'
    AND EXISTS (
      SELECT 1 FROM records AS message WHERE message.id=json_extract(${detail},'$.messageId')
      AND json_extract(message.json,'$.turnId')=json_extract(${detail},'$.turnId')
      AND json_extract(message.json,'$.operationId')=json_extract(${detail},'$.operationId')
      AND ${publicRunMessage}
    ) ORDER BY e.seq LIMIT 1
  `,
    )
    .get({ taskId: run.taskId, runId: run.id }) as { created_at: number } | undefined;
  return row?.created_at ?? null;
}
