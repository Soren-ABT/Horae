import { findTaskRun } from './task-run-record.js';
import { HoraeError, type Operation } from '../../contracts/src/index.js';
import type { UserTurnRecord, UserToolRequest } from '../../contracts/src/user-task.js';
import type { ReasoningWorkUnit } from '../../contracts/src/reasoning-assist.js';
import type { Store } from '../../storage/src/index.js';
import { reasoningTurns } from '../../storage/src/reasoning-turns.js';
import { cancelAdmittedOperation } from './operation-yield.js';

export function userTurnForYield(
  store: Pick<Store, 'db'>,
  taskId: string,
  operationId: string,
  advisory?: { sourceRunId: string; triggerId: string },
) {
  const extra = advisory
    ? " AND json_extract(json,'$.runId')=? AND json_extract(json,'$.reasoningAdvisory.triggerId')=?"
    : '';
  const row = store.db
    .prepare<string[], { json: string }>(
      `SELECT json FROM records WHERE kind='user-turn' AND json_extract(json,'$.taskId')=?
     AND json_extract(json,'$.operationId')=?${extra} ORDER BY id LIMIT 1`,
    )
    .get(taskId, operationId, ...(advisory ? [advisory.sourceRunId, advisory.triggerId] : []));
  return row && (JSON.parse(row.json) as UserTurnRecord);
}

/** A prepared request can release its fee and step only while it still belongs to the host. */
export function yieldUnreleasedUserTurn(
  store: Pick<Store, 'getRecord' | 'putRecord'>,
  turn: UserTurnRecord,
) {
  const operation = store.getRecord<Operation>('operation', turn.operationId);
  if (
    operation?.id !== turn.operationId ||
    operation.taskId !== turn.taskId ||
    operation.status !== 'ADMITTED'
  )
    return false;
  const run = findTaskRun(store, turn.taskId, turn.runId);
  if (!run) throw new HoraeError('RUN_NOT_FOUND', 'Issued turn has no matching run');
  cancelAdmittedOperation(store, turn.taskId, operation);
  turn.status = 'SUPERSEDED';
  store.putRecord('user-turn', turn.id, turn);
  run.stepsAllocated = Math.max(0, run.stepsAllocated - 1);
  store.putRecord('user-run', run.id, run);
  return true;
}

export function yieldReasoningSeat(store: Store, unit: ReasoningWorkUnit, turn: UserTurnRecord) {
  if (
    turn.reasoning?.workUnitId !== unit.workUnitId ||
    turn.taskId !== unit.taskId ||
    !yieldUnreleasedUserTurn(store, turn)
  )
    return false;
  unit.callsAllocated = Math.max(0, unit.callsAllocated - 1);
  if (
    unit.executionState &&
    turn.reasoning?.execution?.phaseGeneration === unit.executionState.phaseGeneration
  )
    unit.executionState.phaseCallsAllocated = Math.max(
      0,
      unit.executionState.phaseCallsAllocated - 1,
    );
  store.putRecord('reasoning-yield', turn.operationId, {
    operationId: turn.operationId,
    taskId: unit.taskId,
    workUnitId: unit.workUnitId,
    runId: turn.runId,
    unusedAllocationReturned: true,
  });
  return true;
}

export function yieldReasoningAdmissions(store: Store, unit: ReasoningWorkUnit) {
  const turns = reasoningTurns(store, unit.taskId, unit.workUnitId);
  const ids = new Set(turns.map((turn) => turn.id));
  for (const turn of turns) yieldReasoningSeat(store, unit, turn);
  for (const request of store.recordsForTask<UserToolRequest>('user-tool-request', unit.taskId)) {
    if (!ids.has(request.sourceTurnId) || request.state !== 'QUEUED') continue;
    request.state = 'CANCELLED';
    request.reason = 'REASONING_FRAME_CLOSED';
    store.putRecord('user-tool-request', request.id, request);
  }
}
