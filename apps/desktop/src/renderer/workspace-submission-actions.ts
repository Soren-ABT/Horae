import type {
  SubmitUserMessageInput,
  UserSubmissionReceipt,
} from '../../../../packages/contracts/src/user-task.js';
import { clearPendingSubmission, savePendingSubmission } from './draft-storage.js';
import { sameSubmissionAction, type SubmissionActionIdentity } from './submission-gesture.js';
import type { UserWorkspaceController } from './user-workspace.js';
export function newMessageSubmission(
  task: Pick<UserWorkspaceController, 'view' | 'run'>,
  content: Pick<SubmitUserMessageInput, 'message' | 'intent' | 'runPolicy' | 'attachments'>,
): SubmitUserMessageInput {
  const { view, run } = task;
  return {
    submissionId: crypto.randomUUID(),
    taskId: view.task.id,
    ...content,
    expectedInputVersion: view.task.inputVersion,
    expectedContractVersion: view.task.contractVersion,
    expectedAuthorizationVersion: view.task.authorizationVersion,
    expectedOwnerEpoch: view.task.ownerEpoch,
    expectedRunId: run?.id ?? null,
  };
}

type Ports = Pick<
  UserWorkspaceController,
  | 'setSubmissionReceipt'
  | 'pendingSubmissionRef'
  | 'attachments'
  | 'view'
  | 'setPendingSubmission'
  | 'setSubmissionError'
  | 'messageRef'
  | 'updateMessage'
  | 'submissionGesture'
  | 'currentSubmissionAction'
  | 'isPending'
  | 'message'
  | 'messageTooLarge'
  | 'allowedActions'
  | 'delivery'
  | 'validSteps'
  | 'connectionIssue'
  | 'requiresQueue'
  | 'run'
  | 'maximum'
  | 'perform'
>;
type Actions = {
  receiveSubmission: (receipt: UserSubmissionReceipt, submitted?: SubmitUserMessageInput) => void;
  requestComposerSubmit: (
    form: HTMLFormElement | null,
    identity: SubmissionActionIdentity | null,
    button?: HTMLButtonElement,
  ) => void;
  submitMessage: (identity: SubmissionActionIdentity) => void;
  applyQueued: (receipt: UserSubmissionReceipt) => void;
};
export function createWorkspaceSubmissionActions({
  setSubmissionReceipt,
  pendingSubmissionRef,
  attachments,
  view,
  setPendingSubmission,
  setSubmissionError,
  messageRef,
  updateMessage,
  submissionGesture,
  currentSubmissionAction,
  isPending,
  message,
  messageTooLarge,
  allowedActions,
  delivery,
  validSteps,
  connectionIssue,
  requiresQueue,
  run,
  maximum,
  perform,
}: Ports): Actions {
  const receiveSubmission = (
    receipt: UserSubmissionReceipt,
    submitted?: SubmitUserMessageInput,
  ) => {
    setSubmissionReceipt((current) => {
      if (!current || current.taskId !== receipt.taskId) return receipt;
      if (current.sequence > receipt.sequence) return current;
      if (
        current.submissionId === receipt.submissionId &&
        (current.status === 'APPLIED' ||
          current.status === 'REJECTED' ||
          (current.status === 'QUEUED' && receipt.status === 'RECEIVED'))
      )
        return current;
      return receipt;
    });
    if (!submitted || pendingSubmissionRef.current?.submissionId !== submitted.submissionId) return;
    attachments.consume(submitted.attachments ?? []);
    const clearError = clearPendingSubmission(view.task.id);
    pendingSubmissionRef.current = null;
    setPendingSubmission(null);
    setSubmissionError(clearError);
    if (
      receipt.status !== 'REJECTED' &&
      messageRef.current.trim() === submitted.message &&
      !attachments.hasUnsubmitted(submitted.attachments ?? [])
    )
      updateMessage('');
  };
  const requestComposerSubmit = (
    form: HTMLFormElement | null,
    identity: SubmissionActionIdentity | null,
    button?: HTMLButtonElement,
  ) => {
    if (!form || !identity) return;
    submissionGesture.prepare(identity);
    try {
      form.requestSubmit(button);
    } finally {
      submissionGesture.clearPrepared();
    }
  };
  const submitMessage = (identity: SubmissionActionIdentity) => {
    if (!sameSubmissionAction(identity, currentSubmissionAction())) return;
    const pending = pendingSubmissionRef.current;
    if (
      isPending('submit-user') ||
      (!pending &&
        ((!message.trim() && !attachments.hasItems) ||
          !attachments.ready ||
          messageTooLarge ||
          !allowedActions.append))
    )
      return;
    if (!pending && delivery !== 'save' && (!validSteps || !!connectionIssue)) return;
    const input =
      pending ??
      newMessageSubmission(
        { view, run },
        {
          message: message.trim(),
          ...(attachments.selections.length ? { attachments: attachments.selections } : {}),
          intent:
            delivery === 'interrupt'
              ? 'INTERRUPT'
              : requiresQueue
                ? 'QUEUE'
                : delivery === 'save'
                  ? 'SAVE'
                  : 'ADVANCE',
          ...(delivery === 'save' ? {} : { runPolicy: { maxSteps: maximum } }),
        },
      );
    const saveError = savePendingSubmission(input);
    if (saveError) {
      setSubmissionError(saveError);
      return;
    }
    setPendingSubmission(input);
    pendingSubmissionRef.current = input;
    // The durable submission owns its immutable file selection. Subsequent additions
    // belong to the next draft, even when the transport acknowledgment is unknown.
    if (!pending) attachments.consume(input.attachments ?? []);
    setSubmissionError('');
    void perform('submit-user', async () => {
      try {
        const result = await window.horae.submitUserMessage(input);
        receiveSubmission(result.receipt, input);
      } catch (error) {
        if (pendingSubmissionRef.current?.submissionId === input.submissionId)
          setSubmissionError('未收到提交回执。核对并重试将复用同一提交身份，不创建另一笔授权。');
        throw error;
      }
    });
  };
  const applyQueued = (receipt: UserSubmissionReceipt) => {
    void perform('apply-inbox', async () => {
      const result = await window.horae.applyUserInbox({
        taskId: view.task.id,
        expectedSubmissionId: receipt.submissionId,
        expectedRunId: run?.id ?? null,
        expectedOwnerEpoch: view.task.ownerEpoch,
      });
      if (result) {
        receiveSubmission(result.receipt);
        setSubmissionError('');
      } else setSubmissionError('队列尚未到可应用边界；未创建新的模型调用，请先核对未决执行。');
    });
  };
  return { receiveSubmission, requestComposerSubmit, submitMessage, applyQueued };
}
