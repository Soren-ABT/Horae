import { randomUUID } from 'node:crypto';
import { isReportWork } from './report-work-message.js';
import type { UserMessageRecord } from '../../contracts/src/user-task.js';
import type { Store, ArtifactStore } from '../../storage/src/index.js';
import type { UserResultContext, UserResultPort, ModelResultFacts } from './user-result-types.js';
import { recoveryNotices } from './tool-recovery.js';
import { verifiedCodingReply } from './coding-verification.js';
import { publicAnswerPrefix } from './coding-answer-context.js';
import { modelFailureMessage } from '../../contracts/src/model-execution.js';
import { unexecutedToolMessage } from './text-tool-proposal.js';

function projectText(
  ctx: UserResultContext,
  host: UserResultPort,
  store: Store,
  artifacts: ArtifactStore,
  answer = false,
) {
  return (text: string, maxCharacters?: number) => {
    const previous = answer ? publicAnswerPrefix(store, artifacts, ctx) : undefined;
    if (previous) ctx.continuedAnswer = true;
    const verified = verifiedCodingReply(
      store,
      artifacts,
      host,
      ctx,
      text,
      maxCharacters,
      previous,
    );
    if (!verified) return text;
    ctx.verification = verified.evidence;
    return verified.text;
  };
}

/** The dashboard and goal ledger are distinct publication surfaces. Keep
 * the original proposal for hashing, candidate provenance and tool admission. */
export function resultFrontier(
  ctx: UserResultContext,
  host: UserResultPort,
  store: Store,
  artifacts: ArtifactStore,
) {
  const { frontier, goalProgress, message } = ctx.parsed!;
  ctx.visibleGoal = goalProgress;
  if (ctx.task.mode !== 'coding') return frontier;
  const project = projectText(ctx, host, store, artifacts);
  const field = (text: string) =>
    ctx.messageId && !ctx.continuedAnswer && text === message && ctx.responseText.length <= 8192
      ? ctx.responseText
      : project(text, 8192);
  if (goalProgress)
    ctx.visibleGoal = { ...goalProgress, reason: project(goalProgress.reason, 2048) };
  return {
    summary: field(frontier.summary),
    nextSteps: frontier.nextSteps.map(field),
    unresolved: frontier.unresolved.map(field),
  };
}

export function resultMessage(
  ctx: UserResultContext,
  host: UserResultPort,
  store: Store,
  artifacts: ArtifactStore,
): string {
  const { facts, parsed, degraded, responseText, recovery, toolProtocolError } = ctx;
  if (ctx.fileCheck) return ctx.fileCheck.notice;
  // Only the public message is projected. Never rewrite the model artifact,
  // tool arguments, receipt, or a locally generated recovery notice.
  const publicText = projectText(ctx, host, store, artifacts, true);
  if (parsed || degraded || recovery === 'answer') {
    ctx.responseText = publicText(responseText);
    return ctx.responseText;
  }
  if (recovery) return recoveryNotices[recovery];
  if (facts.emptyReply) return '本轮没有收到可用的模型回复。';
  const diagnosis = facts.failure
    ? modelFailureMessage(facts.failure)
    : toolProtocolError
      ? unexecutedToolMessage
      : facts.contextWindowExceeded
        ? '模型的上下文窗口已满。请减少附带材料，或切换到支持更长上下文的模型。'
        : facts.reason === 'truncated'
          ? '回复达到模型输出上限。'
          : facts.reason === 'refusal'
            ? '模型服务拒绝生成本次回复。'
            : !facts.terminal || facts.hasErrors
              ? '模型响应流未正常结束。'
              : '本轮没有收到可用的模型回复。';
  // A rejected tool stream is never a partial public answer, even after the retry is spent.
  if (facts.nativeWriteTruncated || toolProtocolError || !facts.partialResponseArtifactHash)
    return diagnosis;
  if (
    facts.answerInterrupted &&
    host.userTurns(ctx.taskId).some((prior) => {
      if (
        prior.runId !== ctx.run.id ||
        prior.ordinal >= ctx.turn.ordinal ||
        prior.proposalKind !== null
      )
        return false;
      const recorded = store.getRecord<ModelResultFacts>('model-result', prior.operationId);
      return (
        recorded?.answerInterrupted &&
        recorded.partialResponseArtifactHash === facts.partialResponseArtifactHash
      );
    })
  )
    return diagnosis;
  const partial = artifacts.read(facts.partialResponseArtifactHash).toString('utf8');
  return partial ? diagnosis + '\n\n已收到的部分回复\n\n' + publicText(partial) : diagnosis;
}

export function recordResultMessage(
  ctx: UserResultContext,
  host: UserResultPort,
  store: Store,
  artifacts: ArtifactStore,
): string {
  const { taskId, operationId, state, turn, parsed, degraded } = ctx;
  const artifact = artifacts.put(resultMessage(ctx, host, store, artifacts));
  const message: UserMessageRecord = {
    ...(ctx.fileCheck &&
      !ctx.fileCheck.read && {
        fileDelivery: {
          phase: ctx.fileCheck.ask ? 'ACCESS' : ctx.fileCheck.retry ? 'RECHECK' : 'UNVERIFIED',
          ...(ctx.fileCheck.targets && { targets: ctx.fileCheck.targets }),
          ...(ctx.fileCheck.explanation && { explanation: true as const }),
          ...(ctx.fileCheck.resumeAtAuthorization !== undefined && {
            resumeAtAuthorization: ctx.fileCheck.resumeAtAuthorization,
          }),
        },
      }),
    ...(parsed && isReportWork(parsed.kind, turn) ? { internal: true } : {}),
    ...(turn.reasoning
      ? { reasoningWorkUnitId: turn.reasoning.workUnitId }
      : turn.reasoningAdvisory?.consumer?.scopeId &&
          turn.reasoningAdvisory.consumer.scopeId !== 'root'
        ? { reasoningWorkUnitId: turn.reasoningAdvisory.workUnitId }
        : {}),
    id: randomUUID(),
    taskId,
    sequence: state.nextMessageSequence++,
    role: 'assistant',
    inputVersion: turn.inputVersion,
    contractVersion: turn.contractVersion,
    artifactHash: artifact.hash,
    operationId,
    turnId: turn.id,
    kind: ctx.fileCheck
      ? ctx.fileCheck.ask
        ? 'needs_input'
        : 'invalid'
      : parsed?.kind === 'candidate' || ctx.recovery === 'answer'
        ? 'answer'
        : (parsed?.kind ?? (degraded ? 'answer' : 'invalid')),
  };
  store.putRecord('user-message', message.id, message);
  return message.id;
}
