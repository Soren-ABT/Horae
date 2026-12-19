import { t } from '../../i18n.js';
import type { UserTaskView } from '../../../../../../packages/contracts/src/user-task.js';
import { readPendingSubmission, readSideChat, type SideChatDraft } from '../../draft-storage.js';
import { forkRefusal, newForkRequest } from '../../workspace-branch.js';
import { newMessageSubmission } from '../../workspace-submission-actions.js';

async function readBranchTask(taskId: string) {
  const task = await window.horae.getUserTask({ taskId, latest: true });
  if (!task || task.view.task.id !== taskId) throw new Error(t('无法读取这条会话。'));
  return task;
}

type SaveSideChatDraft = (draft: SideChatDraft) => void;

async function ensureSideBranch(parentId: string, draft: SideChatDraft, save: SaveSideChatDraft) {
  if (draft.branch?.opened) return draft;
  let input = draft.branch?.input;
  if (!input) {
    const parent = await readBranchTask(parentId);
    const cutoff = parent.messages.findLast((item) => !item.internal && !item.reasoningWorkUnitId);
    const sequence = cutoff?.sequence ?? 0;
    input = newForkRequest(
      parent,
      sequence,
      parent.view.budget.limit,
      t('侧聊：{title}', { title: parent.view.task.title.slice(0, 100) }),
    );
    save({ ...draft, branch: { input, opened: false } });
  }
  const result = await window.horae.forkUserTask(input).catch(() => {
    throw new Error(t('未收到侧聊创建回执。再次发送会核对原请求。'));
  });
  if (result.outcome === 'REJECTED') {
    save({ ...draft, branch: null });
    throw new Error(forkRefusal(result.code));
  }
  const opened = { ...draft, branch: { input, opened: true } };
  save(opened);
  return opened;
}

function usesQueue(task: UserTaskView, inboxPending: boolean): boolean {
  return (
    inboxPending ||
    task.run?.state === 'ACTIVE' ||
    task.run?.state === 'PAUSING' ||
    task.view.operations.some((operation) =>
      ['ADMITTED', 'DISPATCHED', 'UNKNOWN'].includes(operation.status),
    ) ||
    task.toolRequests.some((request) =>
      ['QUEUED', 'DISPATCHED', 'RECOVERY_REQUIRED'].includes(request.state),
    )
  );
}

export async function sendSideChat(
  parentId: string,
  draft: SideChatDraft,
  save: SaveSideChatDraft,
) {
  const opened = await ensureSideBranch(parentId, draft, save);
  const taskId = opened.branch!.input.forkTaskId;
  const [task, inbox] = await Promise.all([
    readBranchTask(taskId),
    window.horae.getUserInbox({ taskId }),
  ]);
  // Old clients used this same record for both composers. An unmarked retry
  // belongs in the full branch where the user can see its files and intent.
  const main = readPendingSubmission(taskId);
  if (!opened.pending && (main.error || main.value))
    throw new Error(t('分支有待核对的提交。请在主窗口打开分支，核对后再发送侧聊。'));
  const message = draft.message.trim();
  if (!opened.pending && (!task.allowedActions.append || !message))
    throw new Error(t('当前侧聊无法接收新消息。请打开分支检查任务状态。'));
  const shouldQueue = usesQueue(
    task,
    inbox.items.some((item) => item.status === 'RECEIVED' || item.status === 'QUEUED'),
  );
  const input =
    opened.pending ??
    newMessageSubmission(task, {
      message,
      intent: shouldQueue ? 'QUEUE' : 'ADVANCE',
      runPolicy: { maxSteps: task.run?.maxSteps ?? 40 },
    });
  save({ ...opened, pending: input });
  const result = await window.horae.submitUserMessage(input).catch(() => {
    throw new Error(t('未收到消息回执。再次发送会核对同一次提交。'));
  });
  if (result.receipt.taskId !== taskId || result.receipt.submissionId !== input.submissionId)
    throw new Error(t('未收到消息回执。再次发送会核对同一次提交。'));
  const latest = readSideChat(parentId);
  if (latest.error) throw new Error(t(latest.error));
  if (
    latest.value.pending?.taskId !== taskId ||
    latest.value.pending.submissionId !== input.submissionId
  )
    return;
  const accepted = result.receipt.status !== 'REJECTED';
  save({
    branch: latest.value.branch,
    message: accepted && latest.value.message.trim() === input.message ? '' : latest.value.message,
  });
  if (result.receipt.status === 'REJECTED')
    throw new Error(t('侧聊消息未提交。') + (result.receipt.reason ?? t('请核对分支的当前状态。')));
}
