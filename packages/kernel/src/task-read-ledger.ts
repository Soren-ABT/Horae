import type { Store } from '../../storage/src/index.js';
import type { Operation, Task, EvidenceReceipt } from '../../contracts/src/index.js';
import { HoraeError } from '../../contracts/src/index.js';
import type { TaskView } from '../../contracts/src/task-view.js';
import type { UserToolRequest, UserTurnRecord } from '../../contracts/src/user-task.js';
import type { HumanReviewReceipt } from '../../contracts/src/user-task.js';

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

/** Tool history stays complete; ordering no longer materializes every user turn. */
export function orderedTaskTools(source: Source, taskId: string): UserToolRequest[] {
  const rows = source.db
    .prepare(
      `SELECT r.json FROM records r LEFT JOIN records t
    ON t.kind='user-turn' AND t.id=json_extract(r.json,'$.sourceTurnId')
      AND json_extract(t.json,'$.taskId')=?
    WHERE r.kind='user-tool-request' AND json_extract(r.json,'$.taskId')=?
      AND NOT EXISTS(SELECT 1 FROM records s WHERE s.kind='cluster-tool-scope' AND s.id=r.id)
    ORDER BY COALESCE(json_extract(t.json,'$.ordinal'),0),
      COALESCE(json_extract(r.json,'$.batchIndex'),0),r.id`,
    )
    .all(taskId, taskId) as JsonRow[];
  return rows.map((row) => JSON.parse(row.json) as UserToolRequest);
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
