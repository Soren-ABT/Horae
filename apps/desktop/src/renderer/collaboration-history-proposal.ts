import type { CollaborationStage } from '../../../../packages/contracts/src/collaboration.js';
import { WorkProposalSchema } from '../../../../packages/contracts/src/user-task.js';
import type { DesktopApi } from '../shared/types.js';

const finding = {
  SUPPORT: '支持意见',
  REFUTE: '反对意见',
  REFINE: '改进意见',
  QUESTION: '审阅提问',
};
const decision = { ACCEPT: '采纳意见', PARTIAL: '部分采纳', RETAIN: '保留原案', DEFER: '暂缓处理' };

// Read only the public proposal identified by the selected stage. The original
// receipt also contains connection metadata. Never send that receipt to a reader.
export async function readProposal(
  { phase, artifactHash }: Pick<CollaborationStage, 'phase' | 'artifactHash'>,
  read: DesktopApi['getArtifact'],
) {
  const artifact = await read(artifactHash);
  const bytes = new TextEncoder().encode(artifact.content);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const hash = Array.from(new Uint8Array(digest), (item) =>
    item.toString(16).padStart(2, '0'),
  ).join('');
  if (artifact.hash !== artifactHash || bytes.length !== artifact.size || hash !== artifactHash)
    throw Error('HISTORY_ARTIFACT_MISMATCH');
  const proposal = parseProposal(artifact.content);
  if (phase === 'REVIEW') {
    if (proposal.kind !== 'review' || !proposal.review) throw Error('HISTORY_PHASE_MISMATCH');
    return {
      message: proposal.message,
      comments: proposal.review.findings.map((item) => ({
        id: item.id,
        label: finding[item.kind],
        text: item.message,
      })),
    };
  }
  if (proposal.kind !== 'candidate' || (phase === 'REVISE') !== !!proposal.reviewResponse)
    throw Error('HISTORY_PHASE_MISMATCH');
  return {
    message: proposal.message,
    comments: (proposal.reviewResponse?.responses ?? []).map((item) => ({
      id: item.id,
      label: decision[item.disposition],
      text: item.reason,
    })),
  };
}

function parseProposal(content: string) {
  try {
    return WorkProposalSchema.parse(JSON.parse(content));
  } catch {
    throw Error('HISTORY_PROPOSAL_INVALID');
  }
}
