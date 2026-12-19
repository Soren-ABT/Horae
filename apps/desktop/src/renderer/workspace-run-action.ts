import { sameSubmissionAction, type SubmissionActionIdentity } from './submission-gesture.js';
import type { UserWorkspaceController } from './user-workspace.js';
type Ports = Pick<
  UserWorkspaceController,
  | 'currentSubmissionAction'
  | 'submitMessage'
  | 'reasoningDraft'
  | 'startReasoning'
  | 'reasoning'
  | 'sendDisabled'
  | 'message'
  | 'attachments'
  | 'pendingSubmission'
  | 'allowedActions'
  | 'run'
  | 'perform'
  | 'ref'
  | 'maximum'
>;
export function createWorkspaceRunAction({
  currentSubmissionAction,
  submitMessage,
  reasoningDraft,
  startReasoning,
  reasoning,
  sendDisabled,
  message,
  attachments,
  pendingSubmission,
  allowedActions,
  run,
  perform,
  ref,
  maximum,
}: Ports): (identity: SubmissionActionIdentity) => void {
  const continueTask = (identity: SubmissionActionIdentity) => {
    if (!sameSubmissionAction(identity, currentSubmissionAction())) return;
    if (reasoningDraft) {
      // Enter can submit a form without clicking its disabled submit button.
      // A reasoning draft must never retry an outstanding ordinary message.
      if (identity.pendingSubmissionId === null) startReasoning();
      return;
    }
    if (identity.pendingSubmissionId !== null) {
      submitMessage(identity);
      return;
    }
    if (reasoning.selectionError || reasoning.pendingRecordInvalid) return;
    if (sendDisabled) return;
    if (message.trim() || attachments.hasItems || pendingSubmission) {
      submitMessage(identity);
      return;
    }
    if (allowedActions.resume && run)
      void perform('resume-user', () => window.horae.resumeUserTask({ ...ref, runId: run.id }));
    else if (allowedActions.start)
      void perform('start-user', () => window.horae.startUserTask({ ...ref, maxSteps: maximum }));
  };
  return continueTask;
}
