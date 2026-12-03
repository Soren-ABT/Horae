import { WorkProposalSchema } from '../../../../packages/contracts/src/user-task.js';
import type { UserWorkspaceController } from './user-workspace.js';
type Ports = Pick<
  UserWorkspaceController,
  | 'setMessageRead'
  | 'workspaceReadGeneration'
  | 'workspaceAlive'
  | 'perform'
  | 'setPublicArtifact'
  | 'showWorkspaceTab'
  | 'candidate'
  | 'isPending'
  | 'setReviewedCandidateHash'
  | 'artifactScopeKey'
  | 'currentArtifactScope'
>;
export function createWorkspaceArtifactActions({
  setMessageRead,
  workspaceReadGeneration,
  workspaceAlive,
  perform,
  setPublicArtifact,
  showWorkspaceTab,
  candidate,
  isPending,
  setReviewedCandidateHash,
  artifactScopeKey,
  currentArtifactScope,
}: Ports): {
  openPublic: (hash: string) => void;
  onArtifact: (hash: string) => void;
  openCandidate: () => void;
} {
  const openPublic = (hash: string) => {
    setMessageRead(null);
    const request = ++workspaceReadGeneration.current;
    const current = () =>
      workspaceAlive.current &&
      request === workspaceReadGeneration.current &&
      currentArtifactScope.current === artifactScopeKey;
    return void perform(`public-artifact:${hash}`, async () => {
      try {
        const artifact = await window.horae.getArtifact(hash);
        if (!current()) return;
        setPublicArtifact(artifact);
        showWorkspaceTab('public', true);
      } catch (failure) {
        if (current()) throw failure;
      }
    });
  };
  const onArtifact = openPublic;
  const openCandidate = () => {
    if (!candidate || isPending(`candidate-artifact:${candidate.artifactHash}`)) return;
    setMessageRead(null);
    const request = ++workspaceReadGeneration.current;
    const current = () =>
      workspaceAlive.current &&
      request === workspaceReadGeneration.current &&
      currentArtifactScope.current === artifactScopeKey;
    void perform(`candidate-artifact:${candidate.artifactHash}`, async () => {
      try {
        const artifact = await window.horae.getArtifact(candidate.artifactHash);
        if (!current()) return;
        const proposal = WorkProposalSchema.parse(JSON.parse(artifact.content));
        if (proposal.reviewResponse) {
          const review = await window.horae.getArtifact(proposal.reviewResponse.reviewArtifactHash);
          if (!current()) return;
          const reviewProposal = WorkProposalSchema.parse(JSON.parse(review.content));
          if (reviewProposal.kind !== 'review') throw new Error('对应审阅原件的类型不匹配。');
          const content = `修订候选 · ${artifact.hash}\n${JSON.stringify(proposal, null, 2)}\n\n对应定向审阅 · ${review.hash}\n${JSON.stringify(reviewProposal, null, 2)}`;
          setPublicArtifact({
            ...artifact,
            content,
            sourceText: artifact.content,
            reviewHash: review.hash,
            format: 'text',
          });
        } else if (proposal.reasoningDisposition)
          setPublicArtifact({
            ...artifact,
            content: JSON.stringify(proposal, null, 2),
            sourceText: artifact.content,
            format: 'text',
          });
        else
          setPublicArtifact({
            ...artifact,
            content: proposal.message,
            sourceText: artifact.content,
            format: 'markdown',
          });
        setReviewedCandidateHash(candidate.artifactHash);
        showWorkspaceTab('public', true);
      } catch (failure) {
        if (current()) throw failure;
      }
    });
  };
  return { openPublic, onArtifact, openCandidate };
}
