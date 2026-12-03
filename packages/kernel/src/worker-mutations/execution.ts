import { Engine } from '../engine.js';
import { HoraeError } from '../../../contracts/src/index.js';
import { ReconcileUserExecutionInputSchema } from '../../../contracts/src/user-execution.js';

import type { ControlMutationInput } from '../worker-mutation-types.js';
export interface ExecutionMutationsPorts {
  engine: Pick<
    Engine,
    | 'userEnableExecution'
    | 'userRevokeExecution'
    | 'userCancelExecution'
    | 'executionPending'
    | 'view'
  >;
}

function applyUserReconcileExecution(
  ports: ExecutionMutationsPorts,
  input: ControlMutationInput,
): unknown {
  let value: unknown;
  const parsed = ReconcileUserExecutionInputSchema.parse(input.input);
  const jobs = ports.engine.executionPending({ taskId: parsed.taskId });
  if (parsed.jobId && !jobs.some((job) => job.id === parsed.jobId))
    throw new HoraeError('EXECUTION_NOT_PENDING', 'Job is not pending in this task');
  value = ports.engine.view(parsed.taskId);
  return value;
}
export const ExecutionMutations = {
  'control.userEnableExecution': (ports: ExecutionMutationsPorts, input: ControlMutationInput) =>
    ports.engine.userEnableExecution(input.input),
  'control.userRevokeExecution': (ports: ExecutionMutationsPorts, input: ControlMutationInput) =>
    ports.engine.userRevokeExecution(input.input),
  'control.userCancelExecution': (ports: ExecutionMutationsPorts, input: ControlMutationInput) =>
    ports.engine.userCancelExecution(input.input),
  'control.userReconcileExecution': applyUserReconcileExecution,
};
