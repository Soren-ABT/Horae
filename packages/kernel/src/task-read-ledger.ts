import type { Store } from '../../storage/src/index.js';
import type { Operation, Task, EvidenceReceipt } from '../../contracts/src/index.js';
import { HoraeError } from '../../contracts/src/index.js';
import type { TaskView } from '../../contracts/src/task-view.js';
import type { UserToolRequest, UserTurnRecord } from '../../contracts/src/user-task.js';
import type { HumanReviewReceipt } from '../../contracts/src/user-task.js';
import { READ_WINDOW_TURNS } from './read-cycle.js';

type Source = Pick<Store, 'db'>;
type JsonRow = { json: string };

export function taskLedgerBudget(source: Source, task: Task): TaskView['budget'] {
  const sums = source.db
    .prepare(
      `SELECT
    COALESCE(SUM(CASE WHEN json_extract(json,'$.status')='UNKNOWN'
      THEN 0 ELSE json_extract(json,'$.reserve') END),0) AS reserved,
    COALESCE(SUM(CASE WHEN json_extract(json,'$.status')='UNKNOWN'
      THEN json_extract(json,'$.reserve') ELSE 0 END),0) AS unknown
    FROM records INDEXED BY records_operation_unsettled
    WHERE kind='operation' AND json_extract(json,'$.taskId')=?
      AND json_type(json,'$.actualCost')='null'`,
    )
    .get(task.id) as { reserved: number; unknown: number };
  return {
    limit: task.budgetLimit,
    spent: task.spent,
    ...sums,
    available: task.budgetLimit - task.spent - sums.reserved - sums.unknown,
  };
}

/** SQL visits the complete ledger. Only the last twenty operation bodies cross into JS. */
export function selectedTaskLedger(
  source: Source,
  task: Task,
): Pick<TaskView, 'operations' | 'budget'> {
  const rows = source.db
    .prepare(
      `SELECT o.json FROM records o INDEXED BY records_operation_task_identity
    WHERE o.kind='operation' AND json_extract(o.json,'$.taskId')=?
      AND json_extract(o.json,'$.id') IN (SELECT json_extract(json,'$.operationId') FROM records
        INDEXED BY records_user_turn_page
        WHERE kind='user-turn' AND json_extract(json,'$.taskId')=?
        ORDER BY json_extract(json,'$.ordinal') DESC,id DESC LIMIT 20)
    ORDER BY o.id`,
    )
    .all(task.id, task.id) as JsonRow[];
  return {
    operations: rows.map((row) => JSON.parse(row.json) as Operation),
    budget: taskLedgerBudget(source, task),
  };
}

export function taskHasUnresolvedOperation(
  source: Source,
  taskId: string,
  admitted = false,
): boolean {
  return !!source.db
    .prepare(
      `SELECT 1 FROM records INDEXED BY records_operation_unresolved
    WHERE kind='operation' AND json_extract(json,'$.taskId')=?
      AND json_extract(json,'$.status') IN ('ADMITTED','DISPATCHED','UNKNOWN')
      ${admitted ? '' : "AND json_extract(json,'$.status')!='ADMITTED'"} LIMIT 1`,
    )
    .get(taskId);
}

/** Stable ties match recordsForTask(id ASC) followed by the original stable ordinal sort. */
export function recentUserTurns(
  source: Source,
  taskId: string,
): { turns: UserTurnRecord[]; total: number } {
  const rows = source.db
    .prepare(
      `SELECT json FROM records INDEXED BY records_user_turn_page
    WHERE kind='user-turn' AND json_extract(json,'$.taskId')=?
    ORDER BY json_extract(json,'$.ordinal') DESC,id DESC LIMIT 20`,
    )
    .all(taskId) as JsonRow[];
  const count = source.db
    .prepare(
      `SELECT COUNT(*) AS total FROM records INDEXED BY records_user_turn_page
    WHERE kind='user-turn' AND json_extract(json,'$.taskId')=?`,
    )
    .get(taskId) as { total: number };
  return {
    turns: rows.reverse().map((row) => JSON.parse(row.json) as UserTurnRecord),
    total: count.total,
  };
}

export function recentHumanReviews(
  source: Source,
  taskId: string,
): { reviews: HumanReviewReceipt[]; total: number } {
  const rows = source.db
    .prepare(
      `SELECT json FROM records INDEXED BY records_human_review_page
    WHERE kind='human-review' AND json_extract(json,'$.taskId')=?
    ORDER BY json_extract(json,'$.createdAt') DESC,id DESC LIMIT 20`,
    )
    .all(taskId) as JsonRow[];
  const count = source.db
    .prepare(
      `SELECT COUNT(*) AS total FROM records INDEXED BY records_human_review_page
    WHERE kind='human-review' AND json_extract(json,'$.taskId')=?`,
    )
    .get(taskId) as { total: number };
  return {
    reviews: rows.reverse().map((row) => JSON.parse(row.json) as HumanReviewReceipt),
    total: count.total,
  };
}

export function runHasAdmittedTurn(source: Source, taskId: string, runId: string): boolean {
  const row = source.db
    .prepare(
      `SELECT o.id FROM records t LEFT JOIN records o
    ON o.kind='operation' AND o.id=json_extract(t.json,'$.operationId')
      AND json_extract(o.json,'$.taskId')=?
    WHERE t.kind='user-turn' AND json_extract(t.json,'$.taskId')=?
      AND json_extract(t.json,'$.runId')=?
      AND (o.id IS NULL OR json_extract(o.json,'$.status')='ADMITTED')
    ORDER BY json_extract(t.json,'$.ordinal'),t.id LIMIT 1`,
    )
    .get(taskId, taskId, runId) as { id: string | null } | undefined;
  if (row?.id === null) throw new HoraeError('NOT_FOUND', 'Operation not found in task');
  return !!row;
}

/** Keep the complete history by default. Admission reads the state index in
 * the same transaction so a newly dispatched sibling is immediately visible. */
export function orderedTaskTools(
  source: Source,
  taskId: string,
  selection?: 'pending',
): UserToolRequest[] {
  const pending = selection === 'pending';
  const rows = source.db
    .prepare(
      `SELECT r.json FROM records r ${pending ? 'INDEXED BY records_by_state' : ''}
    LEFT JOIN records t
    ON t.kind='user-turn' AND t.id=json_extract(r.json,'$.sourceTurnId')
      AND json_extract(t.json,'$.taskId')=?
    WHERE r.kind='user-tool-request' AND json_extract(r.json,'$.taskId')=?
      ${
        pending
          ? `AND json_type(r.json,'$.state')='text'
      AND json_extract(r.json,'$.state') IN ('QUEUED','DISPATCHED','RECOVERY_REQUIRED')`
          : ''
      }
      AND NOT EXISTS(SELECT 1 FROM records s WHERE s.kind='cluster-tool-scope' AND s.id=r.id)
    ORDER BY COALESCE(json_extract(t.json,'$.ordinal'),0),
      COALESCE(json_extract(r.json,'$.batchIndex'),0),r.id`,
    )
    .all(taskId, taskId) as JsonRow[];
  return rows.map((row) => JSON.parse(row.json) as UserToolRequest);
}

export type EditTarget = readonly [path: string, expectedHash: string | null];

// This is a set of potential witnesses, not a timeline. Each accepted witness
// must independently prove a pinned operation and the same present file hash.
// Avoid sorting or materializing other calls. A multi-file request can match
// at any position, so only apply the path and base shortcut to singletons.
export function* priorSuccessfulEdits(
  source: Source,
  request: UserToolRequest,
  targets: readonly EditTarget[],
): Iterable<UserToolRequest> {
  if (!targets.length || !request.workspaceId || request.call.name !== 'workspace.edit') return;
  const rows = source.db
    .prepare(
      `SELECT r.json FROM records r
       WHERE r.kind='user-tool-request' AND json_extract(r.json,'$.taskId')=@task
         AND json_extract(r.json,'$.call.name')='workspace.edit'
         AND json_extract(r.json,'$.state')='SUCCEEDED'
         AND json_extract(r.json,'$.resultStatus')='OK'
         AND json_extract(r.json,'$.workspaceId')=@workspace
         AND json_extract(r.json,'$.inputVersion')=@input
         AND json_extract(r.json,'$.contractVersion')=@contract
         AND json_extract(r.json,'$.authorizationVersion')=@authorization
         AND json_extract(r.json,'$.ruleFingerprint') IS @rules
         AND json_extract(r.json,'$.consumer.scopeId') IS @scope
         AND json_extract(r.json,'$.consumer.workUnitId') IS @unit
         AND r.id<>@request AND json_type(r.json,'$.id')='text'
         AND json_extract(r.json,'$.id')=r.id
         AND (json_array_length(r.json,'$.call.arguments.edits')>1 OR (
           json_extract(r.json,'$.call.arguments.edits[0].path'),
           COALESCE(json_extract(r.json,'$.call.arguments.edits[0].expectedHash'),'')
         ) IN (SELECT json_extract(value,'$[0]'),COALESCE(json_extract(value,'$[1]'),'')
               FROM json_each(@targets)))
         AND NOT EXISTS(SELECT 1 FROM records s WHERE s.kind='cluster-tool-scope' AND s.id=r.id)`,
    )
    .iterate({
      task: request.taskId,
      workspace: request.workspaceId,
      input: request.inputVersion,
      contract: request.contractVersion,
      authorization: request.authorizationVersion,
      rules: request.ruleFingerprint ?? null,
      scope: request.consumer?.scopeId ?? null,
      unit: request.consumer?.workUnitId ?? null,
      request: request.id,
      targets: JSON.stringify(targets),
    }) as Iterable<JsonRow>;
  for (const row of rows) yield JSON.parse(row.json) as UserToolRequest;
}

// The unary + removes the TEXT affinity of t.id for this equality. That
// lets SQLite seek both columns of the JSON expression index on requests.
const loopJoin = `FROM records t INDEXED BY records_user_turn_run
  CROSS JOIN records r INDEXED BY records_tool_request_turn
  WHERE t.kind='user-turn' AND json_extract(t.json,'$.taskId')=@task
    AND json_extract(t.json,'$.runId')=@run
    AND r.kind='user-tool-request' AND json_extract(r.json,'$.taskId')=@task
    AND json_extract(r.json,'$.sourceTurnId')=+t.id
    AND NOT EXISTS (SELECT 1 FROM records s WHERE s.kind='cluster-tool-scope' AND s.id=r.id)`;

type ReadLoopRow = { source: string; request: string };

/** The last native session may have been retired or rebased. The immediately
 * preceding turn in this run is authoritative for the one-turn notice. */
export function previousReadRefusal(source: Source, task: string, run: string, ordinal: number) {
  const rows = source.db
    .prepare(
      `SELECT t.json AS source,
        CASE WHEN json_extract(r.json,'$.reason')='READ_ALREADY_VISIBLE' THEN r.json END AS request
      ${loopJoin}
      AND json_extract(t.json,'$.ordinal')=@previous
      ORDER BY COALESCE(json_extract(r.json,'$.batchIndex'),0), r.id`,
    )
    .all({ task, run, previous: ordinal - 1 }) as ReadLoopRow[];
  // Never turn a mixed batch into a refusal by dropping a sibling in SQL.
  if (!rows.length || rows.some((row) => !row.request || row.source !== rows[0]!.source)) return;
  return {
    turn: JSON.parse(rows[0]!.source) as UserTurnRecord,
    tools: rows.map((row) => JSON.parse(row.request) as UserToolRequest),
  };
}

/** Only recent same-run observations can prove a repeat. Defer older
 * allowance checks until a repeat is actually about to be refused. */
export function readLoopRecords(source: Source, turn: UserTurnRecord) {
  const filter = { task: turn.taskId, run: turn.runId, floor: turn.ordinal - READ_WINDOW_TURNS };
  const rows = source.db
    .prepare(
      `SELECT t.json AS source, r.json AS request ${loopJoin}
      AND json_extract(t.json,'$.ordinal')>=@floor AND json_extract(t.json,'$.ordinal')<@current
      ORDER BY json_extract(t.json,'$.ordinal'), t.id, COALESCE(json_extract(r.json,'$.batchIndex'),0), r.id`,
    )
    .all({ ...filter, current: turn.ordinal }) as ReadLoopRow[];
  const turns: UserTurnRecord[] = [];
  const tools: UserToolRequest[] = [];
  let prior: string | undefined;
  for (const row of rows) {
    if (row.source !== prior) turns.push(JSON.parse(row.source) as UserTurnRecord);
    prior = row.source;
    tools.push(JSON.parse(row.request) as UserToolRequest);
  }

  function* earlier(needEdit: () => boolean) {
    if (filter.floor <= 1) return;
    const markers = source.db
      .prepare(
        `SELECT t.json AS source, r.json AS request, json_extract(r.json,'$.reason') AS reason
        ${loopJoin}
        AND json_extract(t.json,'$.ordinal')<@floor
        AND (json_extract(r.json,'$.reason')='READ_ALREADY_VISIBLE'
          OR (@needEdit AND json_extract(r.json,'$.call.name')='workspace.edit'
            AND json_extract(r.json,'$.state')='SUCCEEDED'))
        ORDER BY json_extract(t.json,'$.ordinal') DESC, t.id DESC`,
      )
      .iterate({ ...filter, needEdit: Number(needEdit()) }) as Iterable<
      ReadLoopRow & { reason: string | null }
    >;
    for (const row of markers) {
      // Still count older refusals after finding the latest edit, without
      // deserializing every previous edit body in a long-running task.
      if (row.reason !== 'READ_ALREADY_VISIBLE' && !needEdit()) continue;
      yield {
        source: JSON.parse(row.source) as UserTurnRecord,
        request: JSON.parse(row.request) as UserToolRequest,
      };
    }
  }
  // Resolve a marker to its entire ordered batch only if it could stop the
  // run. Earlier scans intentionally return individual rows.
  const refusal = (t: UserTurnRecord) => {
    const prior = previousReadRefusal(source, filter.task, filter.run, t.ordinal + 1);
    return prior?.turn.id === t.id ? prior.tools : undefined;
  };
  return { turns, tools, earlier, refusal };
}

/** Evidence order is the latest EvidenceChecked sequence, never UUID or wall-clock order. */
export function orderedTaskEvidence(source: Source, taskId: string): EvidenceReceipt[] {
  const rows = source.db
    .prepare(
      `SELECT r.json FROM records r LEFT JOIN (
    SELECT json_extract(json,'$.detail.receiptId') AS receiptId,MAX(seq) AS checked
    FROM events WHERE task_id=? AND type='EvidenceChecked' GROUP BY receiptId
  ) e ON e.receiptId=json_extract(r.json,'$.id')
    WHERE r.kind='evidence' AND json_extract(r.json,'$.taskId')=?
    ORDER BY COALESCE(e.checked,-1),r.id`,
    )
    .all(taskId, taskId) as JsonRow[];
  return rows.map((row) => JSON.parse(row.json) as EvidenceReceipt);
}
