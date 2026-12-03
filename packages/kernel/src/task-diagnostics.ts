import { findTaskRun } from './task-run-record.js';
import { lstatSync } from 'node:fs';
import {
  ArtifactHashSchema,
  HoraeError,
  IdentifierSchema,
  type Operation,
  type Task,
} from '../../contracts/src/index.js';
import {
  TASK_DIAGNOSTICS_MAX_BYTES,
  TaskDiagnosticsInputSchema,
  type DiagnosticArtifactRef,
  type TaskDiagnosticEvent,
  type TaskDiagnostics,
} from '../../contracts/src/task-diagnostics.js';
import type { UserTaskState, UserToolRequest } from '../../contracts/src/user-task.js';
import type { ArtifactStore, Store } from '../../storage/src/index.js';
import { taskLedgerBudget } from './task-read-ledger.js';

const EVENT_LIMIT = 256;
const REFERENCE_LIMIT = 48;

function artifactRef(
  artifacts: Pick<ArtifactStore, 'pathFor'>,
  hash?: string | null,
): DiagnosticArtifactRef | null {
  if (!hash || !ArtifactHashSchema.safeParse(hash).success) return null;
  try {
    const stat = lstatSync(artifacts.pathFor(hash), { throwIfNoEntry: false });
    return { hash, presence: stat ? (stat.isFile() ? 'present' : 'unavailable') : 'missing' };
  } catch {
    return { hash, presence: 'unavailable' };
  }
}

function eventPage(store: Store, taskId: string, from: string | null, through: string) {
  const rows = store.db
    .prepare(
      `
    SELECT seq, created_at AS createdAt, type,
      COALESCE(json_extract(json, '$.detail.operationId'), json_extract(json, '$.operationId')) AS operationId,
      CASE WHEN type GLOB 'User*Tool*' THEN
        COALESCE(json_extract(json, '$.detail.requestId'), json_extract(json, '$.requestId'))
      ELSE NULL END AS toolRequestId
    FROM events WHERE task_id=? AND created_at>=? AND created_at<=?
    ORDER BY seq DESC LIMIT ?
  `,
    )
    .all(
      taskId,
      from ? Date.parse(from) : 0,
      Date.parse(through),
      EVENT_LIMIT + 1,
    ) as TaskDiagnosticEvent[];
  return {
    truncated: rows.length > EVENT_LIMIT,
    items: rows
      .slice(0, EVENT_LIMIT)
      .map(({ seq, createdAt, type, operationId, toolRequestId }) => ({
        seq,
        createdAt,
        type: /^[A-Za-z][A-Za-z0-9._:/-]{0,79}$/u.test(type) ? type : 'UnknownEvent',
        operationId: IdentifierSchema.safeParse(operationId).data ?? null,
        toolRequestId: IdentifierSchema.safeParse(toolRequestId).data ?? null,
      })),
  };
}

function referencedRows<T extends { taskId: string }>(
  store: Store,
  taskId: string,
  kind: string,
  ids: Array<string | null>,
) {
  const unique = [...new Set(ids.filter((id) => id !== null))];
  return {
    truncated: unique.length > REFERENCE_LIMIT,
    records: unique.slice(0, REFERENCE_LIMIT).flatMap((id) => {
      const record = store.getRecord<T>(kind, id);
      return record?.taskId === taskId ? [record] : [];
    }),
  };
}

export function readTaskDiagnostics(
  store: Store,
  artifacts: Pick<ArtifactStore, 'pathFor'>,
  raw: unknown,
): TaskDiagnostics {
  const input = TaskDiagnosticsInputSchema.parse(raw);
  const task = store.getRecord<Task>('task', input.taskId);
  if (!task) throw new HoraeError('NOT_FOUND', '任务不存在。');
  const capturedAt = new Date().toISOString();
  const range = { from: input.from ?? null, through: input.through ?? capturedAt };
  const events = eventPage(store, task.id, range.from, range.through);
  const tools = referencedRows<UserToolRequest>(
    store,
    task.id,
    'user-tool-request',
    events.items.map((event) => event.toolRequestId),
  );
  const operations = referencedRows<Operation>(store, task.id, 'operation', [
    ...events.items.map((event) => event.operationId),
    ...tools.records.map((tool) => tool.sourceOperationId),
  ]);
  const runId = store.getRecord<UserTaskState>('user-state', task.id)?.runId;
  const run = runId ? findTaskRun(store, task.id, runId) : null;
  const unresolved = store.db
    .prepare(
      `
    SELECT id, json_extract(json, '$.status') AS status FROM records
    INDEXED BY records_operation_unresolved
    WHERE kind='operation' AND json_extract(json,'$.taskId')=?
      AND json_extract(json,'$.status') IN ('ADMITTED','DISPATCHED','UNKNOWN')
    ORDER BY id LIMIT ?
  `,
    )
    .all(task.id, REFERENCE_LIMIT + 1) as TaskDiagnostics['unresolved'];
  const {
    id,
    mode,
    status,
    revision,
    inputVersion,
    contractVersion,
    authorizationVersion,
    ownerEpoch,
    createdAt,
    updatedAt,
  } = task;
  const bundle: TaskDiagnostics = {
    kind: 'horae-task-diagnostics',
    version: 1,
    capturedAt,
    range,
    environment: {
      platform: process.platform,
      arch: process.arch,
      node: process.versions.node,
      sqlite: store.sqliteVersion,
    },
    task: {
      id,
      mode,
      status,
      revision,
      inputVersion,
      contractVersion,
      authorizationVersion,
      ownerEpoch,
      createdAt,
      updatedAt,
    },
    currentRun:
      run?.taskId === task.id
        ? {
            id: run.id,
            state: run.state,
            maxSteps: run.maxSteps,
            stepsAllocated: run.stepsAllocated,
            reason: run.reason && /^[A-Z][A-Z0-9_]{0,79}$/u.test(run.reason) ? run.reason : null,
          }
        : null,
    budget: { ...taskLedgerBudget(store, task), unit: task.budgetUnit ?? 'fixture' },
    events: events.items.reverse(),
    operations: operations.records.map(
      ({
        id,
        capability,
        status,
        reserve,
        actualCost,
        effectOutcome,
        replayPolicy,
        artifactHash,
      }) => ({
        id,
        capability,
        status,
        reserve,
        actualCost,
        effectOutcome,
        replayPolicy,
        artifact: artifactRef(artifacts, artifactHash),
      }),
    ),
    tools: tools.records.map(
      ({
        id,
        call,
        state,
        resultStatus,
        sourceOperationId,
        resultArtifactHash,
        receiptArtifactHash,
      }) => ({
        id,
        state,
        resultStatus,
        sourceOperationId,
        capability: call.name,
        receipt: artifactRef(artifacts, receiptArtifactHash),
        result: artifactRef(artifacts, resultArtifactHash),
      }),
    ),
    unresolved: unresolved.slice(0, REFERENCE_LIMIT),
    truncated: {
      events: events.truncated,
      tools: tools.truncated,
      operations: operations.truncated,
      unresolved: unresolved.length > REFERENCE_LIMIT,
    },
  };
  if (Buffer.byteLength(JSON.stringify(bundle)) > TASK_DIAGNOSTICS_MAX_BYTES)
    throw new HoraeError('DIAGNOSTICS_TOO_LARGE', '请缩短诊断时间范围。');
  return bundle;
}
