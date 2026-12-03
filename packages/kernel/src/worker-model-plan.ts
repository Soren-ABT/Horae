import { type ModelResultFacts } from './engine.js';
import {
  HoraeError,
  canonicalJson,
  type ModelExecutionRecord,
  type Operation,
  type Task,
} from '../../contracts/src/index.js';
import {
  type ModelTaskPlan,
  type ModelTaskPlanRecord,
} from '../../contracts/src/model-task-plan.js';
import type { Store } from '../../storage/src/index.js';
export function readModelTaskPlan(store: Store, taskId: string): ModelTaskPlan | null {
  const plan = store.getRecord<ModelTaskPlanRecord>('model-task-plan', taskId);
  if (!plan) return null;
  const task = store.getRecord<Task>('task', taskId);
  if (!task || canonicalJson(task.modelBinding) !== canonicalJson(plan.modelBinding))
    throw new HoraeError('MODEL_PLAN_MISMATCH', 'Stored task and execution plan differ');
  const candidates = new Map(
    store
      .recordsForTask<Operation>('operation', taskId)
      .filter(
        (operation) =>
          operation.capability === 'model.generate' &&
          operation.inputVersion === task.inputVersion &&
          operation.contractVersion === task.contractVersion,
      )
      .map((operation) => [operation.id, operation]),
  );
  let current: Operation | undefined;
  for (const event of store.events(taskId)) {
    if (event.type !== 'OperationAdmitted') continue;
    const payload = event.payload as { detail: { operationId: string } };
    const operation = candidates.get(payload.detail.operationId);
    if (operation) current = operation;
  }
  if (!current) return { ...plan, execution: null };
  const execution = store.getRecord<ModelExecutionRecord>('model-execution', current.id);
  if (!execution) throw new HoraeError('MODEL_PLAN_MISMATCH', 'Model execution binding is missing');
  const result = store.getRecord<ModelResultFacts>('model-result', current.id);
  let reason = result?.reason ?? null;
  if (!result) {
    for (const event of store.events(taskId)) {
      if (event.type !== 'ModelResultUnconfirmed') continue;
      const payload = event.payload as { operationId: string; reasonCode: string };
      if (payload.operationId === current.id) reason = payload.reasonCode;
    }
  }
  return {
    ...plan,
    execution: {
      operationId: current.id,
      status: current.status,
      requestArtifactHash: execution.requestArtifactHash,
      streamArtifactHash: result?.streamArtifactHash ?? null,
      candidateArtifactHash: current.artifactHash ?? null,
      reason,
      billing: result?.billing ?? null,
    },
  };
}
