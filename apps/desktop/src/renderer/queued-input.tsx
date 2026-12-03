import { useCallback, useRef, useState } from 'react';
import type { TaskView } from '../../../../packages/contracts/src/task-view.js';
import type {
  UserInboxPage,
  UserSubmissionReceipt,
} from '../../../../packages/contracts/src/user-task.js';
import { Icon } from './icons.js';

type PendingMessage = NonNullable<UserInboxPage['pending']>[number];

export function queueNeedsReceipt(view: TaskView) {
  return (
    view.budget.unknown > 0 ||
    view.task.stopReason === 'UNKNOWN_EFFECT_OR_BILL' ||
    view.operations.some((op) => op.status === 'UNKNOWN')
  );
}

function QueuedReceiptStatus({
  onReconcile,
}: {
  onReconcile?: (() => Promise<TaskView>) | undefined;
}) {
  const [result, setResult] = useState<'idle' | 'checking' | 'unknown' | 'checked' | 'failed'>(
    'idle',
  );
  const checking = useRef(false);
  const check = async () => {
    if (!onReconcile || checking.current) return;
    checking.current = true;
    setResult('checking');
    try {
      const view = await onReconcile();
      setResult(queueNeedsReceipt(view) ? 'unknown' : 'checked');
    } catch {
      setResult('failed');
    } finally {
      checking.current = false;
    }
  };
  const feedback = {
    idle: '消息已保存，尚未应用。上一次调用的结果或费用仍待确认。',
    checking: '正在核对本地回执，消息仍在队列中。',
    unknown: '已核对本地回执，仍无法确认上一次调用的结果或费用。消息继续保存在队列中。',
    checked: '已完成本地核对，正在更新消息状态。',
    failed: '未能完成本地核对，消息继续保存在队列中。',
  };
  return (
    <>
      <p role="status">{feedback[result]}</p>
      {onReconcile && (
        <button
          type="button"
          className="text-button"
          disabled={result === 'checking'}
          onClick={() => void check()}
        >
          核对本地回执
        </button>
      )}
    </>
  );
}

export function pendingInboxMessages(
  inbox: UserInboxPage | null,
  receipt: UserSubmissionReceipt | null,
): PendingMessage[] {
  const waiting = (entry: UserSubmissionReceipt) =>
    entry.status === 'QUEUED' || entry.status === 'RECEIVED';
  const items = inbox?.pending ?? inbox?.items.filter(waiting) ?? [];
  if (!receipt) return items;
  if (!waiting(receipt))
    return items.filter((entry) => entry.submissionId !== receipt.submissionId);
  if (
    items.some((entry) => entry.submissionId === receipt.submissionId) ||
    inbox?.items.some((entry) => entry.submissionId === receipt.submissionId) ||
    (inbox?.pending && receipt.sequence <= inbox.total)
  )
    return items;
  return [...items, receipt].sort((a, b) => a.sequence - b.sequence);
}

export function QueuedInput({
  messages,
  waitingForReceipt,
  cancelled,
  onReconcile,
}: {
  messages: PendingMessage[];
  waitingForReceipt: boolean;
  cancelled: boolean;
  onReconcile?: (() => Promise<TaskView>) | undefined;
}) {
  const queueRef = useCallback((node: HTMLDivElement | null) => {
    if (!node) return;
    return () => {
      if (!node.contains(node.ownerDocument.activeElement)) return;
      const composer = node.parentElement?.querySelector<HTMLTextAreaElement>('#followup-message');
      queueMicrotask(() => {
        if (
          composer?.isConnected &&
          !composer.disabled &&
          composer.checkVisibility({ visibilityProperty: true }) &&
          composer.ownerDocument.activeElement === composer.ownerDocument.body
        )
          composer.focus({ preventScroll: true });
      });
    };
  }, []);
  const first = messages[0];
  if (!first) return null;
  return (
    <div className="queued-input" ref={queueRef}>
      <details>
        <summary>
          <Icon name="clock" size={15} />
          <span>{messages.length} 条待发消息</span>
          <span className="queued-input-preview">{first.messageExcerpt}</span>
          <Icon name="chevron-down" size={14} />
        </summary>
        <ol aria-label="待发消息">
          {messages.map((entry) => (
            <li key={entry.submissionId}>
              {entry.messageExcerpt || '已提交的消息'}
              {entry.messageTruncated ? '…' : ''}
            </li>
          ))}
        </ol>
      </details>
      {cancelled ? (
        <p role="status">任务已取消，消息保存在投递记录中。</p>
      ) : waitingForReceipt ? (
        <QueuedReceiptStatus key={first.submissionId} onReconcile={onReconcile} />
      ) : null}
    </div>
  );
}
