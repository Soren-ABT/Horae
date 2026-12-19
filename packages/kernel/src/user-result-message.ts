import type { Store, ArtifactStore } from '../../storage/src/index.js';
import type { UserResultContext, UserResultPort, ModelResultFacts } from './user-result-types.js';
import { recoveryNotices } from './tool-recovery.js';
import { modelFailureMessage } from '../../contracts/src/model-execution.js';
import { unexecutedToolMessage } from './text-tool-proposal.js';

export function resultMessage(
  ctx: UserResultContext,
  host: UserResultPort,
  store: Store,
  artifacts: ArtifactStore,
): string {
  const { facts, parsed, degraded, responseText, recovery, toolProtocolError } = ctx;
  if (ctx.fileCheck) return ctx.fileCheck.notice;
  if (parsed || degraded) return responseText;
  if (recovery === 'answer') return responseText;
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
  return partial ? diagnosis + '\n\n已收到的部分回复\n\n' + partial : diagnosis;
}
