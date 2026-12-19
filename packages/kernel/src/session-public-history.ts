import { HoraeError } from '../../contracts/src/index.js';
import type { UserMessageRecord } from '../../contracts/src/user-task.js';
import type { SessionMessage } from '../../contracts/src/session-api.js';
import { USER_TASK_LIMITS } from '../../contracts/src/user-task-shared.js';
import type { ArtifactStore, Store } from '../../storage/src/index.js';
import { PUBLIC_MESSAGE } from '../../storage/src/task-read-indexes.js';
import { reportWorkSqlKinds, withoutReportWorkUnitSql } from './report-work-message.js';

import type { HistoricalToolOutcome } from './historical-tool-outcome.js';
type MessageSummary = Pick<UserMessageRecord, 'id' | 'sequence' | 'role' | 'artifactHash'> &
  Partial<Pick<UserMessageRecord, 'kind' | 'turnId' | 'operationId'>>;
export function sessionMessageExcerpt(
  artifacts: Pick<ArtifactStore, 'readRange'>,
  message: MessageSummary,
  maxBytes: number,
  history?: HistoricalToolOutcome,
): SessionMessage {
  const replacement = history?.message(message);
  if (replacement)
    return {
      id: message.id,
      sequence: message.sequence,
      role: message.role,
      text: replacement,
      truncated: false,
    };
  const { bytes, size } = artifacts.readRange(message.artifactHash, 0, maxBytes);
  const truncated = bytes.length !== size;
  const text = new TextDecoder().decode(bytes, { stream: truncated });
  return { id: message.id, sequence: message.sequence, role: message.role, text, truncated };
}
type Reader = Pick<Store, 'db'>;
export const publicSessionMessagesSql = `FROM records AS message INDEXED BY records_public_message_page
  WHERE message.kind='user-message' AND ${PUBLIC_MESSAGE}
    AND json_extract(message.json,'$.id')=message.id AND COALESCE(json_extract(message.json,'$.internal'),0)=0
    AND length(message.id) BETWEEN 1 AND 128 AND json_type(message.json,'$.sequence')='integer'
    AND json_extract(message.json,'$.sequence') BETWEEN 1 AND 9007199254740991
    AND json_extract(message.json,'$.role') IN ('user','assistant')
    AND (json_extract(message.json,'$.role')='user' OR json_extract(message.json,'$.kind') NOT IN (${reportWorkSqlKinds})
      OR json_extract(message.json,'$.turnId') IS NULL OR EXISTS (
        SELECT 1 FROM records AS turn WHERE turn.kind='user-turn' AND turn.id=json_extract(message.json,'$.turnId')
        AND json_extract(turn.json,'$.id')=turn.id AND json_extract(turn.json,'$.taskId')=json_extract(message.json,'$.taskId')
        AND json_extract(turn.json,'$.operationId') IS json_extract(message.json,'$.operationId') AND ${withoutReportWorkUnitSql}
      ))`;

export function sessionMessageRows(
  store: Reader,
  taskId: string,
  after: number,
  limit: number,
): MessageSummary[] {
  return store.db
    .prepare<[string, number, number], MessageSummary>(
      `SELECT message.id, json_extract(message.json,'$.sequence') AS sequence,
    json_extract(message.json,'$.role') AS role, json_extract(message.json,'$.kind') AS kind,
    json_extract(message.json,'$.turnId') AS turnId, json_extract(message.json,'$.operationId') AS operationId, json_extract(message.json,'$.artifactHash') AS artifactHash
    ${publicSessionMessagesSql} AND json_extract(message.json,'$.taskId')=? AND json_extract(message.json,'$.sequence')>?
    ORDER BY json_extract(message.json,'$.sequence'),message.id LIMIT ?`,
    )
    .all(taskId, after, limit);
}
const capacityErrors = {
  fork: [
    'FORK_HISTORY_LIMIT',
    'The public history exceeds the branch capacity. Choose an earlier message.',
  ],
  archive: [
    'SESSION_ARCHIVE_LIMIT',
    'The public history exceeds the portable transcript capacity.',
  ],
  bundle: ['SESSION_BUNDLE_LIMIT', 'The public history exceeds the portable bundle capacity.'],
} as const;

export function publicSessionHistory(
  store: Reader,
  taskId: string,
  format: 'bundle',
): UserMessageRecord[];
export function publicSessionHistory(
  store: Reader,
  taskId: string,
  format: 'archive' | 'fork',
  through?: number,
): MessageSummary[];
export function publicSessionHistory(
  store: Reader,
  taskId: string,
  format: keyof typeof capacityErrors,
  through = Number.MAX_SAFE_INTEGER,
) {
  const projection =
    format === 'bundle'
      ? 'json'
      : `json_object('id',json_extract(json,'$.id'),
    'sequence',json_extract(json,'$.sequence'),'role',json_extract(json,'$.role'),
    'kind',json_extract(json,'$.kind'),'turnId',json_extract(json,'$.turnId'),
    'operationId',json_extract(json,'$.operationId'),'artifactHash',json_extract(json,'$.artifactHash'))`;
  const rows = store.db
    .prepare(
      `SELECT ${projection} AS json ${publicSessionMessagesSql}
       AND json_extract(json,'$.taskId')=? AND json_extract(json,'$.sequence') BETWEEN 1 AND ?
     ORDER BY json_extract(json,'$.sequence'),id`,
    )
    .iterate(taskId, through) as Iterable<{ json: string }>;
  const messages: MessageSummary[] = [];
  let metadataBytes = 0;
  for (const { json } of rows) {
    metadataBytes += Buffer.byteLength(json);
    if (messages.length >= USER_TASK_LIMITS.messages || metadataBytes > 8 * 1024 * 1024) {
      const [code, message] = capacityErrors[format];
      throw new HoraeError(code, message);
    }
    messages.push(JSON.parse(json) as MessageSummary);
  }
  return messages;
}
