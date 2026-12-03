import type {
  ReasoningAutoTrigger,
  ReasoningWorkUnit,
} from '../../contracts/src/reasoning-assist.js';
import type { UserTaskView, UserTurnRecord } from '../../contracts/src/user-task.js';
import type { Store } from '../../storage/src/index.js';
import { rootReasoningRequestResult } from './native-dialogue-control.js';

type Message = UserTaskView['messages'][number];

/** The request message, admission receipt and work unit must belong to the same issued turn. */
export function reasoningRequestActivity(
  store: Store,
  message: Message,
): Message['reasoningRequestActivity'] {
  if (
    message.kind !== 'request_reasoning' ||
    message.role !== 'assistant' ||
    message.internal ||
    !message.turnId ||
    !message.operationId
  )
    return;
  const turn = store.getRecord<UserTurnRecord>('user-turn', message.turnId);
  if (
    !turn ||
    turn.taskId !== message.taskId ||
    turn.id !== message.turnId ||
    turn.status !== 'SETTLED' ||
    turn.operationId !== message.operationId ||
    turn.inputVersion !== message.inputVersion ||
    turn.contractVersion !== message.contractVersion ||
    turn.proposalKind !== 'request_reasoning' ||
    !turn.responseArtifactHash
  )
    return;
  const receipt = rootReasoningRequestResult(store, message.taskId, turn.id);
  if (receipt?.started === false) return { admitted: false };
  if (receipt?.started !== true || !receipt.workUnitId) return;
  const unit = store.getRecord<ReasoningWorkUnit>('reasoning-work-unit', receipt.workUnitId);
  if (
    !unit ||
    unit.workUnitId !== receipt.workUnitId ||
    unit.taskId !== turn.taskId ||
    unit.origin !== 'AUTO' ||
    unit.consumer?.scopeId !== 'root' ||
    unit.sourceRunId !== turn.runId ||
    !unit.autoTriggerId
  )
    return;
  const trigger = store.getRecord<ReasoningAutoTrigger>(
    'reasoning-auto-trigger',
    unit.autoTriggerId,
  );
  if (
    !trigger ||
    trigger.id !== unit.autoTriggerId ||
    trigger.taskId !== turn.taskId ||
    trigger.runId !== turn.runId ||
    trigger.workUnitId !== unit.workUnitId ||
    trigger.sourceTurnIds?.length !== 1 ||
    trigger.sourceTurnIds[0] !== turn.id ||
    trigger.sourceArtifactHashes?.length !== 1 ||
    trigger.sourceArtifactHashes[0] !== turn.responseArtifactHash
  )
    return;
  return {
    admitted: true,
    workUnitId: unit.workUnitId,
    state: unit.state,
    bilateral: !!unit.dialogue,
    hasReport: !!unit.dialogue?.reportArtifactHash,
  };
}
