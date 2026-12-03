import type { WorkTimingView } from '../../contracts/src/delegation.js';
import type { Store } from '../../storage/src/index.js';
import type { ModelExecutionRecord } from '../../contracts/src/model-execution.js';
import type { UserToolRequest } from '../../contracts/src/user-task.js';
import type { ExecutionJob } from '../../contracts/src/user-execution.js';
import { firstTimingEvents, recentWorkProgress, workUserWaits } from './work-timing-events.js';
/** Stage totals may overlap in a team; only the shared clock represents end-to-end latency. */
export function workTiming(store: Store, taskId: string): WorkTimingView {
  const operationTime = firstTimingEvents(store, taskId, 'operationId', [
    'OperationAdmitted',
    'OperationReleased',
    'OperationSettled',
  ]);
  const toolTime = firstTimingEvents(store, taskId, 'requestId', [
    'UserToolReleased',
    'UserKnowledgeToolReleased',
    'UserToolResultRecorded',
    'UserKnowledgeToolSettled',
  ]);
  const elapsed = (start: number | undefined, end: number | undefined) =>
    start === undefined || end === undefined ? null : Math.max(0, end - start);
  const calls = store.recordsForTask<ModelExecutionRecord>('model-execution', taskId).map((e) => ({
    operationId: e.operationId,
    stage: e.contextJobId
      ? 'CONTEXT'
      : e.consumer?.workUnitId
        ? 'CONSULTATION'
        : store.getRecord<{ actualAction: string }>('work-decision', e.operationId)
              ?.actualAction === 'INTEGRATE'
          ? 'INTEGRATION'
          : 'MODEL',
    queueMs: elapsed(
      operationTime('OperationAdmitted', e.operationId),
      operationTime('OperationReleased', e.operationId),
    ),
    executionMs: elapsed(
      operationTime('OperationReleased', e.operationId),
      operationTime('OperationSettled', e.operationId),
    ),
    status: store.getRecord<{ status: string }>('operation', e.operationId)?.status ?? 'UNKNOWN',
  }));
  const tools = store.recordsForTask<UserToolRequest>('user-tool-request', taskId).map((r) => ({
    requestId: r.id,
    status: r.state,
    elapsedMs: elapsed(
      toolTime('UserToolReleased', r.id) ?? toolTime('UserKnowledgeToolReleased', r.id),
      toolTime('UserToolResultRecorded', r.id) ?? toolTime('UserKnowledgeToolSettled', r.id),
    ),
  }));
  const jobs = store.recordsForTask<ExecutionJob>('execution-job', taskId).map((j) => ({
    jobId: j.id,
    outcome: j.outcome,
    elapsedMs:
      j.observation?.startedAt && j.observation.finishedAt
        ? Math.max(0, Date.parse(j.observation.finishedAt) - Date.parse(j.observation.startedAt))
        : null,
  }));
  return {
    calls,
    tools,
    jobs,
    userWaits: workUserWaits(store, taskId),
    remainingTurnsMeaning: 'PROXY_NOT_TIME',
    totalsMayOverlap: true,
    instruction:
      'Unknown or cancelled work is not a successful fast completion; missing timing endpoints remain unknown.',
    progress: recentWorkProgress(store, taskId),
  };
}
