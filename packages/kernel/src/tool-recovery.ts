import type { ModelExecutionRecord, Operation, Task } from '../../contracts/src/index.js';
import { remainingReasoningSteps } from '../../contracts/src/reasoning-run-allowance.js';
import { inspectTextToolEnvelope } from '../../contracts/src/text-tool-envelope.js';
import type { UserMessageRecord } from '../../contracts/src/user-task.js';
import { nativeToolWireName } from '../../providers/src/native-conversation.js';
import type { ArtifactStore, Store } from '../../storage/src/index.js';
import { declaresNativeFunction } from './native-dialogue-control.js';
import { intactRootRequest } from './loop-request.js';
import { closedEditArguments, interruptedEditArguments } from './native-write-interruption.js';
import { advertisedToolsInPrompt } from './native-tool-proposal.js';
import { missingTextToolCall, textToolCandidate } from './text-tool-proposal.js';
import type { ModelResultFacts, UserResultContext, UserResultPort } from './user-result-types.js';

export const recoveryNotices = {
  write: '写入请求过长，未执行。将改为分段生成。',
  protocol: '工具请求格式有误，未执行。将重新生成。',
  empty: '模型未返回正文。将重新生成一次。',
};
export type ToolRecovery = keyof typeof recoveryNotices | 'answer';

function undispatched(facts: ModelResultFacts): boolean {
  return (
    facts.terminal &&
    !facts.contextWindowExceeded &&
    !facts.hasErrors &&
    !facts.failure &&
    !facts.requestRejected &&
    !facts.toolProtocolError &&
    !facts.nativeCompletionHash &&
    !facts.candidateArtifactHash
  );
}

// Identify a failed request only. No path, content or authority is recovered from the wire.
export function failedTextTool(facts: ModelResultFacts, text: string): ToolRecovery | undefined {
  if (!undispatched(facts) || facts.nativeWriteTruncated) return;
  const envelope = inspectTextToolEnvelope(text);
  if (!envelope) return;
  if (facts.reason === 'complete') {
    if (envelope.kind === 'malformed')
      return envelope.ambiguous || envelope.interruptedCall ? 'protocol' : undefined;
    if (text.trimStart().startsWith('{') && missingTextToolCall(envelope.value)) return 'protocol';
    return;
  }
  if (facts.reason !== 'truncated' || envelope.kind !== 'malformed' || envelope.ambiguous) return;
  const start =
    /"(?:toolCall|tool)"\s*:\s*\{\s*"name"\s*:\s*"workspace\.edit"\s*,\s*"arguments"\s*:\s*\{/.exec(
      text,
    );
  if (!start) return;
  if (interruptedEditArguments(text.slice(start.index + start[0].length - 1))) return 'write';
}

function failedTool(
  request: ModelExecutionRecord['request'],
  facts: ModelResultFacts,
  response: () => string,
): ToolRecovery | undefined {
  if (
    (facts.answerInterrupted || facts.nativeWriteTruncated) &&
    (facts.emptyReply ||
      facts.nativeToolAbsent ||
      facts.nativeToolDiscarded ||
      facts.textWriteTruncated ||
      (facts.answerInterrupted && facts.nativeWriteTruncated))
  )
    return;
  if (
    facts.emptyReply &&
    facts.terminal &&
    facts.hasErrors &&
    !facts.failure &&
    !facts.contextWindowExceeded &&
    !facts.nativeCompletionHash &&
    !facts.toolProtocolError &&
    !facts.requestRejected &&
    !facts.candidateArtifactHash &&
    !facts.partialResponseArtifactHash &&
    !facts.responseArtifactHash &&
    ['complete', 'truncated'].includes(facts.reason)
  )
    return 'empty';
  // Only the recorder can attest that this was public prose with no tool.
  if (
    facts.answerInterrupted &&
    facts.reason === 'truncated' &&
    undispatched(facts) &&
    !facts.nativeWriteTruncated &&
    facts.partialResponseArtifactHash &&
    facts.partialResponseArtifactHash === facts.responseArtifactHash
  )
    return 'answer';
  let mode: ToolRecovery | undefined;
  if (!request.native) {
    const text = response();
    mode = failedTextTool(facts, text);
    // Only a new sealed worker receipt can distinguish a true length stop
    // after balanced arguments from a historical or unconfirmed transcript.
    if (
      !mode &&
      facts.textWriteTruncated &&
      facts.reason === 'truncated' &&
      undispatched(facts) &&
      closedTextEdit(text)
    )
      mode = 'write';
  } else if (
    (facts.nativeToolAbsent || (facts.nativeToolDiscarded && !facts.nativeCompletionHash)) &&
    facts.toolProtocolError &&
    facts.hasErrors &&
    facts.terminal &&
    !facts.failure &&
    !facts.candidateArtifactHash &&
    !facts.requestRejected &&
    !facts.contextWindowExceeded &&
    ['tool_calls', 'complete'].includes(facts.reason)
  )
    mode = 'protocol';
  // Native calls have no text fallback. Require the actor's sealed signal and the
  // function declared on this exact request. Never inspect a partial argument.
  else if (
    facts.nativeWriteTruncated === true &&
    facts.reason === 'truncated' &&
    undispatched(facts) &&
    request.native.body &&
    declaresNativeFunction(request.native, nativeToolWireName('workspace.edit'))
  )
    mode = 'write';
  if (!mode) return;
  const offered = advertisedToolsInPrompt(request.prompt);
  if (!offered.length || (mode === 'write' && !offered.includes('workspace.edit'))) return;
  return mode;
}

export function closedTextEdit(text: string) {
  const candidate = textToolCandidate(text, false);
  if (!candidate) return false;
  const proposal = JSON.parse(candidate);
  return (
    proposal?.kind === 'tool' &&
    proposal.tool?.name === 'workspace.edit' &&
    !proposal.toolBatch &&
    closedEditArguments(proposal.tool.arguments)
  );
}

function currentAttempt(task: Task, operationId: string, facts: ModelResultFacts, op?: Operation) {
  return (
    op?.id === operationId &&
    op.taskId === task.id &&
    op.status === (facts.reason === 'truncated' || facts.hasErrors ? 'FAILED' : 'SUCCEEDED') &&
    op.inputVersion === task.inputVersion &&
    op.contractVersion === task.contractVersion &&
    op.ownerEpoch === task.ownerEpoch &&
    op.authorizationVersion === task.authorizationVersion
  );
}

function usableBill({ billing }: ModelResultFacts) {
  return (
    billing?.status === 'UNPRICED' ||
    (billing?.status === 'KNOWN' && !billing.exceedsDeclaredTokenCeiling)
  );
}

// A sealed prose cutoff can be followed by a native write cutoff before
// any tool was submitted. Only the two adjacent attempts may cross that
// boundary. No partial arguments or prior instructions are reused.
function priorPublicCutoff(
  store: Pick<Store, 'getRecord'>,
  task: Task,
  turn: UserResultContext['turn'],
  prior: UserResultContext['turn'],
  previous: ModelResultFacts & { taskId?: string; operationId?: string },
  current: ModelResultFacts,
  issued: ModelExecutionRecord,
  artifacts?: Pick<ArtifactStore, 'read'>,
) {
  if (
    prior.ordinal !== turn.ordinal - 1 ||
    prior.taskId !== task.id ||
    prior.inputVersion !== task.inputVersion ||
    prior.contractVersion !== task.contractVersion ||
    prior.reasoningAdvisory ||
    prior.duringDialogue ||
    prior.dialogueReportWorkUnitId ||
    prior.legacyDialogueReportWorkUnitId ||
    prior.collaboration?.phase === 'REVIEW' ||
    prior.operationId === turn.operationId ||
    previous.taskId !== task.id ||
    previous.operationId !== prior.operationId ||
    !artifacts ||
    !usableBill(previous) ||
    prior.responseArtifactHash !== previous.responseArtifactHash ||
    !current.streamArtifactHash ||
    previous.streamArtifactHash === current.streamArtifactHash ||
    !current.nativeWriteTruncated ||
    !currentAttempt(
      task,
      prior.operationId,
      previous,
      store.getRecord<Operation>('operation', prior.operationId),
    )
  )
    return false;
  const model = store.getRecord<ModelExecutionRecord>('model-execution', prior.operationId);
  return (
    !!model &&
    current.billing.profileHash === issued.priceProfileHash &&
    previous.billing.profileHash === model.priceProfileHash &&
    intactRootRequest(artifacts, prior, model) &&
    intactRootRequest(artifacts, turn, issued) &&
    !!model.request.native &&
    failedTool(model.request, previous, () => '') === 'answer'
  );
}

/** Only the tail of the current run matters. A settled operation with a
 * proposal establishes a new checkpoint. Never replay a dispatched effect. */
export function planToolRecovery(
  store: Pick<Store, 'getRecord'>,
  host: Pick<UserResultPort, 'userTurns' | 'workspace' | 'costBoundViolated' | 'op'>,
  {
    task,
    turn,
    run,
    facts,
    responseText,
    toolProtocolError,
    artifacts,
  }: Pick<
    UserResultContext,
    'task' | 'turn' | 'run' | 'facts' | 'responseText' | 'toolProtocolError'
  > & { artifacts?: Pick<ArtifactStore, 'read'> },
): ToolRecovery | undefined {
  if (
    (!toolProtocolError && facts.reason !== 'truncated' && !facts.emptyReply) ||
    !usableBill(facts) ||
    run.state !== 'ACTIVE' ||
    run.taskId !== task.id ||
    run.inputVersion !== task.inputVersion ||
    run.contractVersion !== task.contractVersion ||
    run.scheduledDeadline ||
    run.reasoningOnlyWorkUnitId ||
    remainingReasoningSteps(run) < (facts.answerInterrupted || facts.emptyReply ? 1 : 2) ||
    turn.taskId !== task.id ||
    turn.runId !== run.id ||
    turn.status !== 'SETTLED' ||
    turn.proposalKind !== null ||
    turn.reasoning ||
    turn.reasoningAdvisory ||
    turn.duringDialogue ||
    turn.dialogueReportWorkUnitId ||
    turn.legacyDialogueReportWorkUnitId ||
    turn.collaboration?.phase === 'REVIEW' ||
    !['RUNNING', 'READY'].includes(task.status) ||
    task.stopReason === 'UNKNOWN_EFFECT_OR_BILL' ||
    task.inputVersion !== turn.inputVersion ||
    task.contractVersion !== turn.contractVersion
  )
    return;
  const op = host.op(task.id, turn.operationId);
  if (
    !currentAttempt(task, turn.operationId, facts, op) ||
    op.reserve > task.budgetLimit - task.spent ||
    host.costBoundViolated(task.id)
  )
    return;
  const model = store.getRecord<ModelExecutionRecord>('model-execution', turn.operationId);
  if (
    model?.taskId !== task.id ||
    model.turnId !== turn.id ||
    model.operationId !== turn.operationId
  )
    return;
  const { request } = model;
  const mode = failedTool(request, facts, () => responseText);
  if (!mode) return;
  if (
    mode === 'write' &&
    (!task.allowedCapabilities.includes('workspace.edit') ||
      host.workspace(task.id)?.state !== 'ACTIVE')
  )
    return;
  const history = host
    .userTurns(task.id)
    .filter((sibling) => sibling.runId === run.id && sibling.id !== turn.id);
  let checkpoint = 0;
  for (const sibling of history) {
    // An older response cannot start follow-up work while a sibling owns the run.
    if (sibling.ordinal >= turn.ordinal || ['ADMITTED', 'DISPATCHED'].includes(sibling.status))
      return;
    if (sibling.status === 'SETTLED' && sibling.proposalKind === 'tool')
      checkpoint = Math.max(checkpoint, sibling.ordinal);
  }
  let total = 0;
  let consecutive = 0;
  let switched = false;
  for (const sibling of history) {
    if (sibling.reasoning || sibling.proposalKind !== null) continue;
    const previous = store.getRecord<ModelResultFacts>('model-result', sibling.operationId);
    if (++total >= 12) return;
    if (sibling.ordinal <= checkpoint) continue;
    if (mode === 'empty' || previous?.emptyReply) return;
    if (sibling.status !== 'SETTLED' || !previous?.terminal) return;
    // A regenerated call can itself run out of room. Permit the switch once,
    // without giving malformed calls a new allowance on each switch.
    if (
      !previous.streamArtifactHash ||
      previous.contextWindowExceeded ||
      previous.candidateArtifactHash
    )
      return;
    if (mode === 'answer') {
      if (
        !previous.answerInterrupted ||
        previous.partialResponseArtifactHash === facts.partialResponseArtifactHash
      )
        return;
    } else if (previous.answerInterrupted) {
      if (
        mode !== 'write' ||
        !priorPublicCutoff(store, task, turn, sibling, previous, facts, model, artifacts)
      )
        return;
      switched = true;
    } else {
      if (previous.reason === 'truncated') {
        if (previous.hasErrors || previous.nativeCompletionHash) return;
      } else if (
        mode === 'protocol' ||
        !(previous.nativeToolAbsent || (previous.reason === 'complete' && undispatched(previous)))
      )
        return;
    }
    if (++consecutive >= (mode === 'answer' ? 8 : 3) || (switched && consecutive > 1)) return;
  }
  return mode;
}

// A user can also resume an older interrupted run. Recheck the last failed turn,
// never treat an instruction in user text or an older input version as a retry.
export function previousToolRecovery(
  store: Pick<Store, 'getRecord'>,
  artifacts: Pick<ArtifactStore, 'read'>,
  task: Task,
  last?: UserMessageRecord,
): ToolRecovery | undefined {
  if (
    last?.role !== 'assistant' ||
    (last.kind !== 'invalid' && last.kind !== 'answer') ||
    !last.operationId ||
    !last.turnId ||
    last.taskId !== task.id ||
    last.inputVersion !== task.inputVersion ||
    last.contractVersion !== task.contractVersion
  )
    return;
  const result = store.getRecord<ModelResultFacts & { taskId: string }>(
    'model-result',
    last.operationId,
  );
  if (
    result?.taskId !== task.id ||
    !currentAttempt(
      task,
      last.operationId,
      result,
      store.getRecord<Operation>('operation', last.operationId),
    )
  )
    return;
  const model = store.getRecord<ModelExecutionRecord>('model-execution', last.operationId);
  if (
    model?.taskId !== task.id ||
    model.turnId !== last.turnId ||
    model.operationId !== last.operationId
  )
    return;
  const mode = failedTool(model.request, result, () =>
    result.responseArtifactHash ? artifacts.read(result.responseArtifactHash).toString('utf8') : '',
  );
  if ((last.kind === 'answer') !== (mode === 'answer')) return;
  if (mode === 'write' && !task.allowedCapabilities.includes('workspace.edit')) return;
  return mode;
}
