import { requiresWorkspaceReview } from '../../../../packages/contracts/src/user-task-commands.js';
import type { UserWorkspaceController } from './user-workspace.js';
type Ports = Pick<
  UserWorkspaceController,
  | 'currentCandidate'
  | 'approved'
  | 'cancelled'
  | 'busy'
  | 'allowedActions'
  | 'message'
  | 'reviewedCandidateHash'
  | 'candidate'
  | 'researchLoading'
  | 'researchError'
  | 'researchView'
  | 'researchAcknowledgment'
  | 'perform'
  | 'ref'
  | 'task'
>;
export function createWorkspaceReviewActions({
  task,
  currentCandidate,
  approved,
  cancelled,
  busy,
  allowedActions,
  message,
  reviewedCandidateHash,
  candidate,
  researchLoading,
  researchError,
  researchView,
  researchAcknowledgment,
  perform,
  ref,
}: Ports): {
  canApprove: boolean;
  canReject: boolean;
  workspaceReviewRequired: boolean;
  onApprove: () => void;
  onReject: () => void;
} | null {
  const workspaceReviewRequired = requiresWorkspaceReview(task.view.task, task.workspace);
  return currentCandidate && candidate && !approved && !cancelled
    ? {
        workspaceReviewRequired,
        canApprove:
          !busy &&
          allowedActions.review &&
          !workspaceReviewRequired &&
          !message.trim() &&
          reviewedCandidateHash === candidate.artifactHash &&
          !researchLoading &&
          !researchError &&
          (!researchView?.policy ||
            (researchView.allowedActions.acknowledge && !!researchAcknowledgment)),
        canReject: !busy && allowedActions.review && !message.trim(),
        onApprove: () => {
          void perform('review-user', () =>
            window.horae.reviewUserTask({
              ...ref,
              turnId: candidate.turnId,
              artifactHash: candidate.artifactHash,
              decision: 'APPROVE',
              ...(researchAcknowledgment ? { researchAcknowledgment } : {}),
            }),
          );
        },
        onReject: () => {
          void perform('review-user', () =>
            window.horae.reviewUserTask({
              ...ref,
              turnId: candidate.turnId,
              artifactHash: candidate.artifactHash,
              decision: 'REJECT',
            }),
          );
        },
      }
    : null;
}
