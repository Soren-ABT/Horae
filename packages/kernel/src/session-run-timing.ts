import type { Store } from '../../storage/src/index.js';
import type { UserRunRecord } from '../../contracts/src/user-task.js';
import {
  ModelStreamTimingSchema,
  type SessionInteractionTiming,
} from '../../contracts/src/session-timing.js';
import { firstRunMessageAt } from './session-run-message.js';
import { reportWorkSqlKinds, withoutReportWorkUnitSql } from './report-work-message.js';

type Records = Pick<Store, 'db'>;

function epoch(value?: string | null): number | null {
  const at = value ? Date.parse(value) : NaN;
  return Number.isFinite(at) ? at : null;
}

function earliest(a: number | null, b: number | null): number | null {
  return a === null ? b : b === null ? a : Math.min(a, b);
}

export function readSessionTiming(store: Records, run: UserRunRecord): SessionInteractionTiming {
  const authorized = store.db
    .prepare(
      `SELECT created_at FROM events WHERE task_id=? AND type='UserRunAuthorized'
     AND json_extract(json,'$.detail.runId')=? ORDER BY seq LIMIT 1`,
    )
    .get(run.taskId, run.id) as { created_at: number } | undefined;
  const receipt = store.db
    .prepare(
      `SELECT json_extract(inbox.json,'$.receipt.enqueuedAt') AS enqueuedAt
       FROM records AS outbox JOIN records AS inbox ON inbox.kind='user-inbox' AND inbox.id=outbox.id
       WHERE outbox.kind='user-inbox-outbox' AND json_extract(outbox.json,'$.submissionId')=outbox.id
       AND json_extract(outbox.json,'$.taskId')=@taskId AND json_extract(outbox.json,'$.runId')=@runId
       AND json_extract(inbox.json,'$.receipt.submissionId')=outbox.id
       AND json_extract(inbox.json,'$.receipt.taskId')=@taskId
       AND json_extract(inbox.json,'$.receipt.applied.runId')=@runId
       AND json_extract(inbox.json,'$.receipt.status')='APPLIED'
       ORDER BY json_extract(inbox.json,'$.receipt.sequence'),inbox.id LIMIT 1`,
    )
    .get({ taskId: run.taskId, runId: run.id }) as { enqueuedAt: string } | undefined;
  const timing: SessionInteractionTiming = {
    acceptedAt: epoch(receipt?.enqueuedAt) ?? authorized?.created_at ?? null,
    runAuthorizedAt: authorized?.created_at ?? null,
    firstTurnAdmittedAt: null,
    requestStartedAt: null,
    providerFirstEventAt: null,
    firstEffectiveOutputAt: null,
    firstAnswerTextAt: null,
  };
  const turns = store.db
    .prepare(
      `SELECT json_extract(turn.json,'$.startedAt') AS startedAt,
         CASE WHEN json_type(result.json,'$.timing')='object' THEN json_extract(result.json,'$.timing') END AS stream,
         (json_extract(turn.json,'$.collaboration') IS NULL AND
          (${withoutReportWorkUnitSql}
           OR COALESCE(json_extract(turn.json,'$.proposalKind'),'') NOT IN (${reportWorkSqlKinds}))) AS answer
       FROM records AS turn INDEXED BY records_user_turn_run
       LEFT JOIN records AS execution ON execution.kind='model-execution' AND execution.id=json_extract(turn.json,'$.operationId')
         AND json_extract(execution.json,'$.operationId')=execution.id AND json_extract(execution.json,'$.taskId')=@taskId
         AND json_extract(execution.json,'$.turnId')=turn.id
       LEFT JOIN records AS result ON result.kind='model-result' AND result.id=execution.id
         AND json_extract(result.json,'$.operationId')=execution.id AND json_extract(result.json,'$.taskId')=@taskId
       WHERE turn.kind='user-turn' AND json_extract(turn.json,'$.taskId')=@taskId
         AND json_extract(turn.json,'$.runId')=@runId AND json_extract(turn.json,'$.id')=turn.id
         AND json_extract(turn.json,'$.reasoning') IS NULL AND json_extract(turn.json,'$.reasoningAdvisory') IS NULL
       ORDER BY json_extract(turn.json,'$.ordinal'),turn.id`,
    )
    .iterate({ taskId: run.taskId, runId: run.id }) as Iterable<{
    startedAt: string | null;
    stream: string | null;
    answer: number;
  }>;
  for (const row of turns) {
    timing.firstTurnAdmittedAt ??= epoch(row.startedAt);
    if (!row.stream) continue;
    const parsed = ModelStreamTimingSchema.safeParse(JSON.parse(row.stream));
    if (!parsed.success) continue;
    const stream = parsed.data;
    timing.requestStartedAt = earliest(timing.requestStartedAt, stream.requestStartedAt);
    timing.providerFirstEventAt = earliest(
      timing.providerFirstEventAt,
      stream.providerFirstEventAt,
    );
    timing.firstEffectiveOutputAt = earliest(
      timing.firstEffectiveOutputAt,
      stream.firstEffectiveOutputAt,
    );
    if (row.answer)
      timing.firstAnswerTextAt = earliest(timing.firstAnswerTextAt, stream.firstAnswerTextAt);
  }
  timing.firstAnswerTextAt ??= firstRunMessageAt(store, run);
  timing.firstEffectiveOutputAt ??= timing.firstAnswerTextAt;
  return timing;
}
