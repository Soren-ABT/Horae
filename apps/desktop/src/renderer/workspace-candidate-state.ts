import type { UserTaskView } from '../../../../packages/contracts/src/user-task.js';
export function workspaceCandidateState(task: UserTaskView) {
  const { state, view } = task;
  const latestReview = task.reviews
    .filter(
      (item) =>
        item.inputVersion === view.task.inputVersion &&
        item.contractVersion === view.task.contractVersion,
    )
    .at(-1);
  const approved = latestReview?.decision === 'APPROVE';
  const candidate = state.candidate;
  const currentCandidate =
    candidate &&
    candidate.inputVersion === view.task.inputVersion &&
    candidate.contractVersion === view.task.contractVersion;
  return { latestReview, approved, candidate, currentCandidate };
}
