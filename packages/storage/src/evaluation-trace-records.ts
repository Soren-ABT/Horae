import type Database from 'better-sqlite3';
import type { Store } from './store.js';
import type { RuntimeContextView } from '../../contracts/src/context-runtime.js';

const memoryKinds = "'task-memory','project-memory','personal-memory'";
const traceKinds = `${memoryKinds},'runtime-context-view','model-execution','candidate-version','memory-adoption','memory-application','work-decision','procedure-application','procedure-validation','evaluation-trial-receipt','context-publication','context-reading','user-message'`;
const byOperation = "json_type(json,'$.operationId')='text'";
const bySourceOperation = "json_type(json,'$.sourceOperationId')='text'";
const byMemoryVersion = `kind IN (${memoryKinds}) AND json_type(json,'$.version')='text'`;

export function installEvaluationTraceIndexes(db: Database.Database) {
  db.exec(`
    CREATE INDEX IF NOT EXISTS records_trace_memory_version ON records(json_extract(json,'$.version'),kind,id) WHERE ${byMemoryVersion};
    CREATE INDEX IF NOT EXISTS records_trace_operation ON records(json_extract(json,'$.operationId'),kind,id) WHERE kind IN (${traceKinds}) AND ${byOperation};
    CREATE INDEX IF NOT EXISTS records_trace_source_operation ON records(json_extract(json,'$.sourceOperationId'),kind,id) WHERE kind IN (${traceKinds}) AND ${bySourceOperation};
    CREATE INDEX IF NOT EXISTS records_trial_receipt_experiment ON records(json_extract(json,'$.trial.experimentId'),id) WHERE kind='evaluation-trial-receipt';
  `);
}

interface TraceValue {
  taskId?: string;
  trial?: { taskId: string };
  consumer?: { taskId?: string; scopeId?: string };
  operationId?: string;
  sourceOperationId?: string;
  scopeId?: string;
  version?: string;
  sourceTaskId?: string;
  sourceMemoryVersion?: string;
  artifactHash?: string;
  contextArtifactHash?: string;
  resultArtifactHash?: string;
  inputVersion?: number;
  status?: string;
  state?: string;
  sources?: RuntimeContextView['sources'];
  sourceRefs?: Array<{ artifactHash: string }>;
  operations?: Array<{ id: string }>;
}
interface TraceRow {
  kind: string;
  id: string;
  json: string;
}
function decode(rows: TraceRow[]) {
  return rows.map(({ kind, id, json }) => ({ kind, id, value: JSON.parse(json) as TraceValue }));
}
export type TraceRecord = ReturnType<typeof decode>[number];

export function traceMemoryRecords(store: Store, versions: string[]) {
  return decode(
    store.db
      .prepare<[string], TraceRow>(
        `
    SELECT kind,id,json FROM records WHERE ${byMemoryVersion}
      AND json_extract(json,'$.version') IN (SELECT value FROM json_each(?)) ORDER BY kind,id
  `,
      )
      .all(JSON.stringify(versions)),
  );
}

export function traceCandidateRecords(
  store: Store,
  tasks: Set<string>,
  operations: Set<string>,
  memories: TraceRecord[],
) {
  return decode(
    store.db
      .prepare<{ tasks: string; ops: string; memories: string }, TraceRow>(
        `
    WITH tasks AS (SELECT value AS id FROM json_each(@tasks)), ops AS (SELECT value AS id FROM json_each(@ops)),
    chosen(kind,id) AS (
      SELECT kind,id FROM records WHERE kind IN (${traceKinds}) AND json_type(json,'$.taskId')='text' AND json_extract(json,'$.taskId') IN tasks
      UNION SELECT kind,id FROM records WHERE kind='evaluation-trial-receipt' AND json_extract(json,'$.trial.taskId') IN tasks
      UNION SELECT kind,id FROM records WHERE kind IN (${traceKinds}) AND ${byOperation} AND json_extract(json,'$.operationId') IN ops
      UNION SELECT kind,id FROM records WHERE kind IN (${traceKinds}) AND ${bySourceOperation} AND json_extract(json,'$.sourceOperationId') IN ops
      UNION SELECT kind,id FROM records WHERE kind IN ('model-execution','runtime-context-view') AND id IN ops
      UNION SELECT json_extract(value,'$[0]'),json_extract(value,'$[1]') FROM json_each(@memories)
    ) SELECT r.kind,r.id,r.json FROM chosen c JOIN records r ON r.kind=c.kind AND r.id=c.id ORDER BY r.kind,r.id
  `,
      )
      .all({
        tasks: JSON.stringify([...tasks]),
        ops: JSON.stringify([...operations]),
        memories: JSON.stringify(memories.map((r) => [r.kind, r.id])),
      }),
  );
}
