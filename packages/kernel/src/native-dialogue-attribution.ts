import type { UserResultContext, UserResultPort } from './user-result-types.js';
import { remainingReasoningSteps } from '../../contracts/src/reasoning-run-allowance.js';
import { taskLedgerBudget } from './task-read-ledger.js';
import type { Task } from '../../contracts/src/index.js';
import type { UserTaskState, UserTurnRecord } from '../../contracts/src/user-task.js';
import type { ProviderRequest } from '../../providers/src/types.js';
import type { ArtifactStore, Store } from '../../storage/src/index.js';
import { nativeCurrentPacket } from './native-current-packet.js';
import { offeredDialogueTextGuard } from './native-dialogue-text.js';
import { rootDialogueOffer } from './native-dialogue-control.js';
import { DIALOGUE_PARTICIPATION_GUIDANCE } from './root-instructions.js';

import {
  claimsDialogueParticipation,
  documentOrQuote,
  mentionsSeats,
  requestsAction,
} from './native-participation-phrasing.js';
export {
  attributionLinePrefix,
  claimsDialogueParticipation,
} from './native-participation-phrasing.js';

export function attributionRequest(request: ProviderRequest) {
  if (!request.native || !offeredDialogueTextGuard(request)) return false;
  const packet = nativeCurrentPacket(request.native)?.packet;
  return !!packet && asksForCurrentSeats(packet);
}

function asksForCurrentSeats(packet: Record<string, unknown>) {
  if (packet?.mode !== 'general' || !Array.isArray(packet.messages)) return false;
  const root = packet.rootAuthority as
    { goal?: string; hardConstraints?: unknown; acceptanceCriteria?: unknown } | undefined;
  const messages = packet.messages as { role?: string; text?: string; currentVersion?: boolean }[];
  const current = messages.filter((m) => m.role === 'user' && m.currentVersion !== false).at(-1);
  const question = current?.text ?? root?.goal;
  if (!question || !requestsAction(question)) return false;
  if (
    root?.goal !== question &&
    (documentOrQuote.test(root?.goal ?? '') || mentionsSeats.test(root?.goal ?? ''))
  )
    return false;
  for (const criteria of [root?.acceptanceCriteria, root?.hardConstraints])
    if (
      Array.isArray(criteria) &&
      criteria.some((item) => typeof item?.text === 'string' && documentOrQuote.test(item.text))
    )
      return false;
  return !messages.some(
    (m) => m !== current && typeof m.text === 'string' && mentionsSeats.test(m.text),
  );
}

export const noRecordedSeats = '截至发出本轮请求，本会话尚无已受理的双席讨论。';
function hasReasoningHistory(store: Store, taskId: string) {
  return !!store.db
    .prepare(
      "SELECT 1 FROM records WHERE kind='reasoning-work-unit' AND json_extract(json,'$.taskId')=? LIMIT 1",
    )
    .get(taskId);
}
export function unsupportedIssuedAttribution(
  store: Store,
  artifacts: ArtifactStore,
  turn: UserTurnRecord,
  response: string,
  isCurrent: (offer: NonNullable<ReturnType<typeof rootDialogueOffer>>) => boolean,
) {
  if (
    !claimsDialogueParticipation(response) ||
    turn.reasoning ||
    turn.reasoningAdvisory ||
    turn.collaboration ||
    turn.duringDialogue ||
    turn.dialogueReportWorkUnitId ||
    turn.legacyDialogueReportWorkUnitId
  )
    return false;
  // Preserve genuine historical attributions, including work issued before this input version.
  if (hasReasoningHistory(store, turn.taskId)) return false;
  const frozen = JSON.parse(artifacts.read(turn.requestArtifactHash).toString('utf8'));
  if (!(
    frozen.kind === 'model-text-request' &&
    frozen.taskId === turn.taskId &&
    frozen.turnId === turn.id &&
    frozen.contextArtifactHash === turn.contextArtifactHash &&
    frozen.inputVersion === turn.inputVersion &&
    frozen.contractVersion === turn.contractVersion &&
    !!frozen.request?.native &&
    attributionRequest(frozen.request)
  ))
    return false;
  const offer = rootDialogueOffer(nativeCurrentPacket(frozen.request.native)?.packet ?? null);
  return !!offer && isCurrent(offer);
}

export function attributionRetryMatches(
  state: Pick<UserTaskState, 'dialogueAttributionCorrection'>,
  task: Pick<Task, 'inputVersion' | 'contractVersion'>,
) {
  const retry = state.dialogueAttributionCorrection;
  return (
    retry?.inputVersion === task.inputVersion && retry.contractVersion === task.contractVersion
  );
}

export const attributionCorrection =
  '上次答复声称两位助手已参与，请按本轮实际执行情况重新作答。';

export function attributionGuidance(
  store: Store,
  task: Task,
  packet: Record<string, unknown>,
  offered: boolean,
  instructions = '',
) {
  if (!asksForCurrentSeats(packet) || hasReasoningHistory(store, task.id)) return instructions;
  const state = store.getRecord<UserTaskState>('user-state', task.id);
  const retry = state?.dialogueAttributionCorrection;
  const correcting =
    state &&
    retry &&
    attributionRetryMatches(state, task) &&
    retry.ordinal + 1 === packet.turnOrdinal;
  if (!offered && !correcting) return instructions;
  return [
    instructions.replace(DIALOGUE_PARTICIPATION_GUIDANCE, ''),
    noRecordedSeats,
    ...(correcting ? [attributionCorrection] : []),
    DIALOGUE_PARTICIPATION_GUIDANCE,
  ].join('\n');
}

export function correctAttribution(
  ctx: UserResultContext,
  store: Store,
  host: UserResultPort,
  stop: (reason: string, status: Task['status']) => void,
) {
  const { task, state, turn, run, operationId, facts } = ctx;
  const operation = host.op(task.id, operationId);
  if (
    operation.status !== 'SUCCEEDED' ||
    operation.actualCost === null ||
    facts.billing.status === 'UNKNOWN' ||
    task.stopReason === 'UNKNOWN_EFFECT_OR_BILL'
  )
    stop('UNKNOWN_EFFECT_OR_BILL', 'BLOCKED');
  else if (host.costBoundViolated(task.id)) stop('COST_BOUND_EXCEEDED', 'BLOCKED');
  else if (run.state === 'PAUSING' || run.state === 'ACTIVE') {
    const repeat = attributionRetryMatches(state, turn);
    state.dialogueAttributionCorrection = {
      inputVersion: turn.inputVersion,
      contractVersion: turn.contractVersion,
      ordinal: turn.ordinal,
    };
    task.status = 'READY';
    if (run.state === 'PAUSING' || repeat) {
      run.reason = run.state === 'PAUSING' ? 'USER_PAUSED' : 'REASONING_PARTICIPATION_UNCONFIRMED';
      run.state = 'PAUSED';
      task.stopReason = run.reason;
    } else if (remainingReasoningSteps(run) <= 0) stop('STEP_LIMIT', 'READY');
    else if (taskLedgerBudget(store, task).available < operation.reserve)
      stop('BUDGET_EXHAUSTED', 'BUDGET_EXHAUSTED');
    else task.stopReason = null;
  }
  store.putRecord('user-run', run.id, run);
  store.putRecord('user-state', task.id, state);
  host.save(task, 'UserProposalRecorded', {
    turnId: turn.id,
    operationId,
    messageId: null,
    kind: 'invalid',
    parseLevel: ctx.parseLevel,
    runState: run.state,
  });
}

export function attributionOfferCurrent(
  host: UserResultPort,
  taskId: string,
  offer: NonNullable<ReturnType<typeof rootDialogueOffer>>,
) {
  const policy = host.reasonings().auto().policy(taskId);
  const scope = host.reasoningConsumer(taskId, 'root')?.consumer;
  return (
    policy.mode === 'AUTO' &&
    !!policy.dialogue?.enabled &&
    policy.revision === offer.policyRevision &&
    scope?.epoch === offer.consumer.epoch &&
    scope.premiseVersion === offer.consumer.premiseVersion
  );
}
