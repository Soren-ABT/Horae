import { HoraeError } from '../../contracts/src/index.js';
import type {
  BilateralDialogueState,
  DialogueVerificationResult,
} from '../../contracts/src/reasoning-dialogue.js';
import { parseDialogueSubmission } from './reasoning-dialogue.js';

export const DialogueVerificationInstruction =
  '返回与原问题相关的核查观察。使用 JSON，包含 proposal、points、replies、followUps。' +
  'proposal 含 version:1、kind:candidate 或 needs_input、message、frontier:{summary,nextSteps,unresolved}。' +
  'points 每项含 id、text、basis:原件|推断|设想、sources、conditions。只引用已看到的原文 ID。' +
  'replies 和 followUps 必须是空数组。根据当前证据写明可复核的理由和适用条件。';

export function pendingDialogueVerification(state: BilateralDialogueState) {
  const verification = state.verification;
  return state.outcome?.kind === 'CONVERGED' && verification && !verification.result
    ? verification
    : undefined;
}

export function validateDialogueVerification(
  raw: string,
  question: string,
  turnId: string,
  artifactHash: string,
  sources: ReadonlySet<string>,
): DialogueVerificationResult {
  const result = parseDialogueSubmission(raw);
  if (!('proposal' in result) || result.replies.length || result.followUps.length)
    throw new HoraeError(
      'REASONING_BLIND_REPLY_INVALID',
      'A verifier cannot recall or request another discussion',
    );
  const ids = new Set<string>();
  for (const point of result.points) {
    if (
      ids.has(point.id) ||
      point.target ||
      (point.basis === '原件' && !point.sources.length) ||
      point.sources.some((source) => !sources.has(source))
    )
      throw new HoraeError(
        'REASONING_BLIND_REPLY_INVALID',
        'A verification finding requires an independent visible source',
      );
    ids.add(point.id);
  }
  if (result.proposal.kind === 'candidate' && !result.points.length)
    throw new HoraeError('REASONING_BLIND_REPLY_INVALID', 'The verifier omitted all observations');
  return {
    question,
    turnId,
    artifactHash,
    result: result.proposal.kind === 'candidate' ? 'OBSERVATIONS' : 'NEEDS_INPUT',
    summary: result.proposal.frontier.summary,
    points: result.points,
  };
}
