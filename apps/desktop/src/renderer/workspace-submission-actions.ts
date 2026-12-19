import type {
  SubmitUserMessageInput,
  UserSubmissionReceipt,
} from '../../../../packages/contracts/src/user-task.js';
import { clearPendingSubmission, savePendingSubmission } from './draft-storage.js';
import { sameSubmissionAction, type SubmissionActionIdentity } from './submission-gesture.js';
import type { UserWorkspaceController } from './user-workspace.js';
import { t } from './i18n.js';
export function newMessageSubmission(
  task: Pick<UserWorkspaceController, 'view' | 'run'>,
  content: Pick<SubmitUserMessageInput, 'message' | 'intent' | 'runPolicy' | 'attachments'>,
): SubmitUserMessageInput {
  const { view, run } = task;
  return {
    submissionId: crypto.randomUUID(),
    taskId: view.task.id,
    ...content,
    ...(content.runPolicy &&
    view.task.allowedCapabilities.includes('project.read') &&
    !view.task.allowedCapabilities.includes('workspace.edit')
      ? { enableProjectEdits: true }
      : {}),
    expectedInputVersion: view.task.inputVersion,
    expectedContractVersion: view.task.contractVersion,
    expectedAuthorizationVersion: view.task.authorizationVersion,
    expectedOwnerEpoch: view.task.ownerEpoch,
    expectedRunId: run?.id ?? null,
  };
}

function rejectedSubmissionMessage(reason: string | null, attached: boolean): string {
  switch (reason) {
    case 'STALE_SUBMISSION_AUTHORITY':
    case 'SUBMISSION_REQUIRES_QUEUE_OR_INTERRUPT':
      return attached
        ? '会话状态已更新，附件已回到输入框。请重新发送。'
        : '会话状态已更新，请重新发送。';
    case 'ATTACHMENT_LIMIT':
      return '附件超出容量限制，已回到输入框。请移除部分文件后再发送。';
    case 'ATTACHMENT_INVALID':
      return '附件无法读取，已回到输入框。请检查文件或重新添加。';
    default:
      return attached ? '发送未成功，附件已回到输入框。' : '发送未成功，草稿已保留。';
  }
}

type Ports = Pick<
  UserWorkspaceController,
  | 'setSubmissionReceipt'
  | 'submissionReceipt'
  | 'workspaceAlive'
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
  | 'queuedMessages'
  | 'run'
  | 'maximum'
  | 'perform'
>;
function latestReceipt(current: UserSubmissionReceipt | null, next: UserSubmissionReceipt) {
  if (!current || current.taskId !== next.taskId) return next;
  if (current.sequence > next.sequence) return current;
  if (
    current.submissionId === next.submissionId &&
    (current.status === 'APPLIED' ||
      current.status === 'REJECTED' ||
      (current.status === 'QUEUED' && next.status === 'RECEIVED'))
  )
    return current;
  return next;
}

function finishDraft(
  receipt: UserSubmissionReceipt,
  submitted: SubmitUserMessageInput,
  {
    attachments,
    messageRef,
    updateMessage,
  }: Pick<Ports, 'attachments' | 'messageRef' | 'updateMessage'>,
) {
  const files = submitted.attachments ?? [];
  if (receipt.status === 'REJECTED') {
    if (files.length && !attachments.recoverRejected(files))
      return '附件待恢复。请检查当前草稿的附件数量，再核对这条消息。';
    return '';
  }
  if (files.length && !attachments.consume(files))
    return '已收到回执，附件草稿尚未清理。请重试清理。';
  if (
    messageRef.current &&
    messageRef.current.trim() === submitted.message &&
    !attachments.hasUnsubmitted(files) &&
    !updateMessage('', true)
  )
    return '已收到回执，消息草稿尚未清理。请重试清理。';
  return '';
}

function confirmInterrupt(count: number) {
  return (
    !count ||
    globalThis.confirm(t('中断当前运行会替换 {count} 条待发消息。仍要中断并发送吗？', { count }))
  );
}

type Actions = {
  receiveSubmission: (receipt: UserSubmissionReceipt, submitted?: SubmitUserMessageInput) => void;
  requestComposerSubmit: (
    form: HTMLFormElement | null,
    identity: SubmissionActionIdentity | null,
    button?: HTMLButtonElement,
  ) => void;
  submitMessage: (identity: SubmissionActionIdentity) => void;
  applyQueued: (receipt: Pick<UserSubmissionReceipt, 'submissionId'>) => void;
};
export function createWorkspaceSubmissionActions({
  setSubmissionReceipt,
  submissionReceipt,
  workspaceAlive,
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
  queuedMessages = [],
  run,
  maximum,
  perform,
}: Ports): Actions {
  const receiveSubmission = (
    receipt: UserSubmissionReceipt,
    submitted?: SubmitUserMessageInput,
  ) => {
    // The same task can already be mounted again with a newer draft. Its
    // receipt reader will reconcile the persisted request on the live instance.
    if (!workspaceAlive.current || receipt.taskId !== view.task.id) return;
    setSubmissionReceipt((current) => latestReceipt(current, receipt));
    if (
      !submitted ||
      submitted.taskId !== view.task.id ||
      receipt.submissionId !== submitted.submissionId ||
      pendingSubmissionRef.current?.submissionId !== submitted.submissionId
    )
      return;
    const clearError =
      finishDraft(receipt, submitted, { attachments, messageRef, updateMessage }) ||
      clearPendingSubmission(view.task.id);
    if (clearError) {
      setSubmissionError(clearError);
      return;
    }
    pendingSubmissionRef.current = null;
    setPendingSubmission(null);
    setSubmissionError(
      receipt.status === 'REJECTED'
        ? rejectedSubmissionMessage(receipt.reason, !!submitted.attachments?.length)
        : '',
    );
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
        ((!message.trim() && attachments.selections.length === 0) ||
          !attachments.ready ||
          messageTooLarge ||
          !allowedActions.append))
    )
      return;
    if (!pending && delivery !== 'save' && (!validSteps || !!connectionIssue)) return;
    if (
      pending &&
      submissionReceipt?.submissionId === pending.submissionId &&
      submissionReceipt.taskId === pending.taskId
    ) {
      receiveSubmission(submissionReceipt, pending);
      return;
    }
    if (!pending && delivery === 'interrupt' && !confirmInterrupt(queuedMessages.length)) return;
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
    if (!pending && input.intent === 'INTERRUPT')
      input.expectedQueue = queuedMessages.map((entry) => entry.submissionId);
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
  const applyQueued = (receipt: Pick<UserSubmissionReceipt, 'submissionId'>) => {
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
