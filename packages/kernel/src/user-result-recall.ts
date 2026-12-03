import type { UserMessageRecord, UserToolRequest } from '../../contracts/src/user-task.js';
import type { Store } from '../../storage/src/index.js';
import { stageHistory } from './stage-recall.js';
import type { UserResultContext, UserResultPort } from './user-result-types.js';

export function validResultRecall(
  store: Store,
  host: UserResultPort,
  ctx: UserResultContext,
): boolean {
  const { parsed, task, turn } = ctx;
  if (parsed?.kind !== 'recall') return true;
  const workUnitId = turn.reasoning?.workUnitId;
  for (const id of parsed.recallMessageIds ?? []) {
    const message = store.getRecord<UserMessageRecord>('user-message', id);
    if (
      message?.id !== id ||
      message.taskId !== task.id ||
      (message.reasoningWorkUnitId && message.reasoningWorkUnitId !== workUnitId)
    )
      return false;
  }
  for (const id of parsed.recallToolRequestIds ?? []) {
    const request = store.getRecord<UserToolRequest>('user-tool-request', id);
    if (
      request?.id !== id ||
      request.taskId !== task.id ||
      !host.toolResultDisclosable(task, request)
    )
      return false;
  }
  try {
    host.sourceRecallPages(task, parsed.recallSources ?? [], workUnitId);
    if (parsed.recallKnowledge) host.validateKnowledgeRecall(task, turn, parsed.recallKnowledge);
    if (
      workUnitId
        ? !host.reasonings().validateStageRecall(task.id, workUnitId, parsed.recallReasoningStages)
        : parsed.recallReasoningStages?.length
    )
      return false;
    if (!parsed.recallStages?.length) return true;
    const stages = new Map(stageHistory(store, task).map((stage) => [stage.id, stage]));
    return parsed.recallStages.every((ref) => {
      const stage = stages.get(ref.stageId);
      return (
        stage?.recallEligibility === 'AUTHORIZED' && stage.artifactHash === ref.expectedArtifactHash
      );
    });
  } catch {
    return false;
  }
}

export function applyResultRecall(
  store: Store,
  host: UserResultPort,
  ctx: UserResultContext,
): boolean {
  const { parsed, state } = ctx;
  if (parsed?.kind !== 'recall') return true;
  if (!validResultRecall(store, host, ctx)) return false;
  state.recallMessageIds = parsed.recallMessageIds ?? [];
  state.recallSources = parsed.recallSources ?? [];
  state.recallToolRequestIds = parsed.recallToolRequestIds ?? [];
  state.recallStages = parsed.recallStages ?? [];
  if (parsed.recallKnowledge) state.recallKnowledge = parsed.recallKnowledge;
  else delete state.recallKnowledge;
  if (parsed.history) state.history = parsed.history;
  else delete state.history;
  return true;
}
