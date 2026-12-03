import {
  ManagerReplySchema,
  type ContextConsumerRef,
  type ContextJob,
} from '../../contracts/src/context-management.js';
import {
  HoraeError,
  type ModelExecutionRecord,
  type Operation,
} from '../../contracts/src/index.js';
import type { ArtifactStore, Store } from '../../storage/src/index.js';

const terminalStates: readonly ContextJob['state'][] = [
  'PUBLISHED',
  'NO_CHANGE',
  'FALLBACK',
  'STALE',
  'CANCELLED',
];
export const terminal = (job: ContextJob) => terminalStates.includes(job.state);

export function readContextReply(artifacts: ArtifactStore, job: ContextJob, hash: string) {
  const reply = ManagerReplySchema.parse(JSON.parse(artifacts.read(hash).toString('utf8')));
  if (reply.jobId !== job.id || reply.snapshotHash !== job.snapshotHash)
    throw new HoraeError(
      'CONTEXT_SNAPSHOT_MISMATCH',
      'Management response targets another snapshot',
    );
  return reply;
}

export function findContextJob(store: Store, id: string, consumer?: ContextConsumerRef) {
  const job = store.getRecord<ContextJob>('context-job', id);
  if (job?.id !== id) return;
  if (
    consumer &&
    (job.consumer?.taskId !== consumer.taskId ||
      job.consumer.runId !== consumer.runId ||
      job.consumer.scopeId !== consumer.scopeId ||
      job.consumer.scopeEpoch !== consumer.scopeEpoch)
  )
    return;
  return job;
}

/** Rebuilds a dangling consumer pointer from the most recent queue admission for that consumer. */
export function latestQueuedContextJob(store: Store, consumer: ContextConsumerRef) {
  const row = store.db
    .prepare<Array<string | number | null>, { json: string }>(
      `
    SELECT j.json FROM events e
    JOIN records j ON j.kind='context-job' AND j.id=json_extract(e.json,'$.jobId')
    WHERE e.task_id=? AND e.type='ContextManagementQueued' AND json_extract(j.json,'$.id')=j.id
      AND json_extract(j.json,'$.consumer.taskId')=e.task_id
      AND json_extract(j.json,'$.consumer.runId')=? AND json_extract(j.json,'$.consumer.scopeId') IS ?
      AND json_extract(j.json,'$.consumer.scopeEpoch')=? ORDER BY e.seq DESC LIMIT 1
  `,
    )
    .get(consumer.taskId, consumer.runId, consumer.scopeId, consumer.scopeEpoch);
  return row ? (JSON.parse(row.json) as ContextJob) : undefined;
}

export function contextJobOperation(
  store: Store,
  job: ContextJob,
  execution?: ModelExecutionRecord,
) {
  const id = job.operationId;
  if (!id) return;
  execution ??= store.getRecord<ModelExecutionRecord>('model-execution', id);
  if (
    execution?.operationId !== id ||
    execution.taskId !== job.consumer.taskId ||
    execution.contextJobId !== job.id
  )
    return;
  const op = store.getRecord<Operation>('operation', id);
  if (
    op?.id === id &&
    op.taskId === job.consumer.taskId &&
    op.capability === 'model.generate' &&
    op.arguments?.contextJobId === job.id
  )
    return { op, execution };
}

export function contextJobResultHash(store: Store, job: ContextJob) {
  if (!job.operationId) return;
  const result = store.getRecord<{
    operationId: string;
    taskId: string;
    candidateArtifactHash?: string;
    responseArtifactHash?: string;
  }>('model-result', job.operationId);
  if (result?.operationId === job.operationId && result.taskId === job.consumer.taskId)
    return result.candidateArtifactHash ?? result.responseArtifactHash;
}

export function taskContextJobs(
  store: Store,
  taskId: string,
  selection: 'maintenance' | 'unsettled',
): ContextJob[] {
  const maintenance = selection === 'maintenance';
  const condition = maintenance
    ? "coalesce(json_extract(json,'$.maintenance'),0) NOT IN (0,'')"
    : "coalesce(json_extract(json,'$.state'),'') NOT IN (SELECT value FROM json_each(?))";
  const rows = store.db
    .prepare<string[], { json: string }>(
      `
    SELECT json FROM records WHERE kind='context-job' AND json_extract(json,'$.consumer.taskId')=?
    AND json_extract(json,'$.id')=id AND ${condition} ORDER BY id
  `,
    )
    .all(...(maintenance ? [taskId] : [taskId, JSON.stringify(terminalStates)]));
  return rows.map(({ json }) => JSON.parse(json) as ContextJob);
}
