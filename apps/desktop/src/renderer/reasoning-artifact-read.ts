import { t } from './i18n.js';
import {
  ReasoningReportInputSchema,
  type ReasoningWorkUnit,
} from '../../../../packages/contracts/src/reasoning-assist.js';
import { WorkProposalSchema } from '../../../../packages/contracts/src/user-task.js';

type ArtifactRead = (hash: string) => Promise<{ content: string; size: number }>;
export async function readReasoningCandidate(
  candidate: NonNullable<ReasoningWorkUnit['candidate']>,
  epoch: number,
  readArtifact: ArtifactRead,
  singlePass = false,
) {
  const [proposalRaw, reportRaw] = await Promise.all([
    readArtifact(candidate.artifactHash),
    readArtifact(candidate.reportArtifactHash),
  ]);
  for (const artifact of [proposalRaw, reportRaw])
    if (new TextEncoder().encode(artifact.content).byteLength !== artifact.size)
      throw new Error(t('原件未完整读取，不能据此记录检查或采纳。'));
  const proposal = WorkProposalSchema.parse(JSON.parse(proposalRaw.content));
  if (
    proposal.kind !== 'candidate' &&
    !(singlePass && ['needs_input', 'progress'].includes(proposal.kind))
  )
    throw new Error(t('保存的产物不是推理候选。'));
  const report = ReasoningReportInputSchema.parse(JSON.parse(reportRaw.content));
  let reviewContent: string | null = null,
    responseContent: string | null = null;
  if (proposal.reviewResponse) {
    const originalReview = await readArtifact(proposal.reviewResponse.reviewArtifactHash);
    if (new TextEncoder().encode(originalReview.content).byteLength !== originalReview.size)
      throw new Error(t('批判原件未完整读取，不能记录检查或采纳。'));
    const review = WorkProposalSchema.parse(JSON.parse(originalReview.content));
    if (review.kind !== 'review') throw new Error(t('候选引用的批判原件类型不匹配。'));
    reviewContent = JSON.stringify(review, null, 2);
    responseContent = JSON.stringify(proposal.reviewResponse, null, 2);
  }
  return {
    epoch,
    turnId: candidate.turnId,
    candidateHash: candidate.artifactHash,
    reportHash: candidate.reportArtifactHash,
    message: proposal.message,
    report,
    reviewContent,
    responseContent,
  };
}
