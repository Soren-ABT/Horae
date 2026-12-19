import { t } from './i18n.js';
import { useCallback, useId, useLayoutEffect, useRef, useState } from 'react';
import type { TaskView } from '../../../../packages/contracts/src/task-view.js';
import type {
  EditUserInboxQueueInput,
  PendingUserMessage,
  UserInboxPage,
  UserInboxQueueView,
  UserSubmissionReceipt,
} from '../../../../packages/contracts/src/user-task.js';
import type { DesktopInvokeError } from '../../../../packages/contracts/src/desktop-envelope.js';
import { Icon } from './icons.js';
import { moveQueueItem, sameQueueOrder, useQueueDrag } from './queued-input-drag.js';
import { QueueEditor } from './queued-input-editor.js';

type QueueAction = EditUserInboxQueueInput['action'];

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
    idle: t('消息已保存，尚未应用。上一次调用的结果或费用仍待确认。'),
    checking: t('正在核对本地回执，消息仍在队列中。'),
    unknown: t('已核对本地回执，仍无法确认上一次调用的结果或费用。消息继续保存在队列中。'),
    checked: t('已完成本地核对，正在更新消息状态。'),
    failed: t('未能完成本地核对，消息继续保存在队列中。'),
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
          {t('核对本地回执')}
        </button>
      )}
    </>
  );
}

export function pendingInboxMessages(
  inbox: UserInboxPage | null,
  receipt: UserSubmissionReceipt | null,
): PendingUserMessage[] {
  const waiting = (entry: UserSubmissionReceipt) =>
    entry.status === 'QUEUED' || entry.status === 'RECEIVED';
  const items = inbox?.pending ?? inbox?.items.filter(waiting).map(localPendingMessage) ?? [];
  if (!receipt) return items;
  if (!waiting(receipt))
    return items.filter((entry) => entry.submissionId !== receipt.submissionId);
  if (
    items.some((entry) => entry.submissionId === receipt.submissionId) ||
    inbox?.items.some((entry) => entry.submissionId === receipt.submissionId) ||
    (inbox?.pending && receipt.sequence <= inbox.total)
  )
    return items;
  return [...items, localPendingMessage(receipt)];
}

function localPendingMessage(receipt: UserSubmissionReceipt): PendingUserMessage {
  const { submissionId, sequence, messageExcerpt, messageTruncated, attachments, intent } = receipt;
  return {
    submissionId,
    sequence,
    messageExcerpt,
    messageTruncated,
    ...(attachments?.length ? { attachmentCount: attachments.length } : {}),
    ...(intent === 'QUEUE' ? {} : { reorderable: false }),
  };
}

function useQueueCommands(
  taskId: string,
  inbox: UserInboxPage | null,
  messages: PendingUserMessage[],
) {
  const [snapshot, setSnapshot] = useState<{
    base: UserInboxPage | null;
    queue: UserInboxQueueView;
  }>();
  const [request, setRequest] = useState<{ action: QueueAction; expectedOrder: string[] }>();
  const [error, setError] = useState('');
  const saving = useRef(false);
  const pending =
    snapshot && (snapshot.base === inbox || snapshot.queue.revision > (inbox?.revision ?? -1))
      ? snapshot.queue.pending
      : messages;
  const order = pending.map((message) => message.submissionId);

  async function commit(action: QueueAction, expectedOrder = order) {
    if (saving.current) return false;
    saving.current = true;
    setError('');
    setRequest({ action, expectedOrder });
    try {
      const queue = await window.horae.editUserInboxQueue({ taskId, expectedOrder, action });
      setSnapshot({ base: inbox, queue });
      return true;
    } catch (failure) {
      if (action.kind === 'REPLACE') {
        // A lost acknowledgment must not authorize a second input.
        const saved = await window.horae
          .getUserSubmission({
            taskId,
            submissionId: action.replacementId,
          })
          .catch(() => null);
        if (
          saved?.receipt.submissionId === action.replacementId &&
          saved.receipt.taskId === taskId &&
          saved.receipt.status !== 'REJECTED'
        )
          return true;
      }
      if ((failure as DesktopInvokeError | undefined)?.code === 'INBOX_QUEUE_CHANGED') {
        setError(t('待发消息有更新，请再试一次。'));
        const latest = await window.horae.getUserInbox({ taskId, limit: 1 }).catch(() => null);
        if (latest?.pending && latest.revision !== undefined) {
          setSnapshot({
            base: inbox,
            queue: { pending: latest.pending, revision: latest.revision },
          });
        }
      } else {
        setError(t('未能更新待发队列，请再试一次。'));
      }
      return false;
    } finally {
      saving.current = false;
      setRequest(undefined);
    }
  }

  const optimistic =
    request?.action.kind === 'REORDER' && sameQueueOrder(request.expectedOrder, order)
      ? request.action.order
      : order;
  return { pending, order, optimistic, saving: !!request, error, commit };
}

type QueueDragControls = ReturnType<typeof useQueueDrag>;

function queuedCaption(entry: PendingUserMessage) {
  return entry.messageExcerpt
    ? entry.messageExcerpt + (entry.messageTruncated ? '…' : '')
    : t('附件消息');
}

/** Scroll only the queue. An expanded excerpt must never move the transcript. */
function revealQueueItem(node: HTMLElement) {
  const list = node.closest<HTMLOListElement>('.queued-input-list');
  if (!list) return;
  const viewport = list.getBoundingClientRect();
  const target = node.getBoundingClientRect();
  if (target.top < viewport.top || target.height > viewport.height)
    list.scrollTop += target.top - viewport.top - 2;
  else if (target.bottom > viewport.bottom) list.scrollTop += target.bottom - viewport.bottom + 2;
}

function QueuePreview({ entry }: { entry: PendingUserMessage }) {
  const caption = queuedCaption(entry);
  const captionId = useId();
  const text = useRef<HTMLSpanElement>(null);
  const [open, setOpen] = useState(false);
  const [clipped, setClipped] = useState(false);
  useLayoutEffect(() => {
    const node = text.current;
    if (!node) return;
    if (open) {
      revealQueueItem(node);
      return;
    }
    const measure = () => {
      // Multiline excerpts retain their original whitespace on expansion.
      if (node.clientWidth)
        setClipped(node.scrollWidth > node.clientWidth || /[\r\n]/.test(caption));
    };
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    measure();
    return () => observer.disconnect();
  }, [caption, open]);
  return (
    <div className="queued-input-body">
      <span
        ref={text}
        id={captionId}
        className="queued-input-preview"
        data-expanded={open || undefined}
      >
        {open ? caption : caption.replace(/\s+/g, ' ')}
      </span>
      {clipped && (
        <button
          type="button"
          className="queued-input-expand"
          aria-expanded={open}
          aria-controls={captionId}
          aria-describedby={captionId}
          aria-label={open ? t('收起') : t('展开')}
          title={open ? t('收起') : t('展开')}
          onClick={() => setOpen(!open)}
          onKeyDown={(event) => {
            if (event.key !== 'Escape' || !open) return;
            event.preventDefault();
            event.stopPropagation();
            setOpen(false);
          }}
        >
          <Icon name="chevron" size={13} />
        </button>
      )}
    </div>
  );
}

function QueueRow({
  entry,
  index,
  firstMovable,
  order,
  drag,
  dragging,
  busy,
  cancelled,
  commit,
  edit,
}: {
  entry: PendingUserMessage;
  index: number;
  firstMovable: number;
  order: string[];
  drag: QueueDragControls;
  dragging: boolean;
  busy: boolean;
  cancelled: boolean;
  commit: ReturnType<typeof useQueueCommands>['commit'];
  edit: () => void;
}) {
  const handle = useRef<HTMLButtonElement>(null);
  const restoreHandleFocus = useRef(false);
  useLayoutEffect(() => {
    if (!restoreHandleFocus.current) return;
    restoreHandleFocus.current = false;
    const button = handle.current;
    if (button && button.ownerDocument.activeElement === button.ownerDocument.body)
      button.focus({ preventScroll: true });
    if (button && button.ownerDocument.activeElement === button) revealQueueItem(button);
  }, [index]);
  const id = entry.submissionId;
  const editable = !cancelled && entry.reorderable !== false;
  const sortable = editable && order.length - firstMovable > 1;
  const prioritize = sortable && index > firstMovable && !busy;
  const moveTo = (destination: number) =>
    void commit({ kind: 'REORDER', order: moveQueueItem(order, id, destination) });
  return (
    <li className="queued-input-row" data-queue-id={id} data-dragging={dragging || undefined}>
      {sortable ? (
        <button
          ref={handle}
          type="button"
          className="queued-input-handle"
          aria-label={t('排序第 {index} 条待发消息', { index: index + 1 })}
          aria-keyshortcuts="ArrowUp ArrowDown"
          aria-disabled={busy}
          title={t('拖动排序，也可按 ↑ 或 ↓')}
          onPointerDown={(event) => {
            if (!busy) drag.start(event, id, order, firstMovable);
          }}
          onKeyDown={(event) => {
            if (busy || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return;
            event.preventDefault();
            const destination = index + (event.key === 'ArrowUp' ? -1 : 1);
            if (destination >= firstMovable && destination < order.length) {
              restoreHandleFocus.current = true;
              moveTo(destination);
            }
          }}
        >
          <Icon name="grip-vertical" size={17} />
        </button>
      ) : (
        <span className="queued-input-marker">
          <Icon name="queue" size={16} />
        </span>
      )}
      <QueuePreview entry={entry} />
      {entry.attachmentCount ? (
        <span
          className="queued-input-attachments"
          title={t('{count} 个附件', { count: entry.attachmentCount })}
        >
          <Icon name="paperclip" size={15} />
          <span aria-label={t('{count} 个附件', { count: entry.attachmentCount })}>
            {entry.attachmentCount}
          </span>
        </span>
      ) : null}
      {editable && (
        <span className="queued-input-actions">
          <button
            type="button"
            aria-label={t('编辑第 {index} 条待发消息', { index: index + 1 })}
            title={t('编辑待发消息')}
            aria-disabled={busy}
            onClick={() => {
              if (!busy) edit();
            }}
          >
            <Icon name="pencil" size={15} />
          </button>
          {sortable && (
            <button
              type="button"
              aria-label={t('优先发送')}
              title={t('优先发送')}
              aria-disabled={!prioritize}
              onClick={() => prioritize && moveTo(firstMovable)}
            >
              <Icon name="move-first" size={16} />
            </button>
          )}
          <button
            type="button"
            aria-label={t('移出队列')}
            title={t('移出队列')}
            aria-disabled={busy}
            onClick={() => {
              if (!busy) void commit({ kind: 'REMOVE', submissionId: id });
            }}
          >
            <Icon name="close" size={17} />
          </button>
        </span>
      )}
    </li>
  );
}

export function QueuedInput({
  taskId,
  inbox,
  messages,
  waitingForReceipt,
  cancelled,
  onApply,
  onReconcile,
}: {
  taskId: string;
  inbox: UserInboxPage | null;
  messages: PendingUserMessage[];
  waitingForReceipt: boolean;
  cancelled: boolean;
  onApply?: ((submissionId: string) => void) | undefined;
  onReconcile?: (() => Promise<TaskView>) | undefined;
}) {
  const queue = useQueueCommands(taskId, inbox, messages);
  const { pending, order } = queue;
  const [editing, setEditing] = useState<{ id: string; order: string[] }>();
  const drag = useQueueDrag(
    (next, baseline) => void queue.commit({ kind: 'REORDER', order: next }, baseline),
  );
  const preview =
    drag.preview && sameQueueOrder(drag.preview.baseline, order) ? drag.preview : null;
  const displayOrder = preview?.order ?? queue.optimistic;
  const items = new Map(pending.map((entry) => [entry.submissionId, entry]));
  const firstMovable = pending.findLastIndex((entry) => entry.reorderable === false) + 1;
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
  const first = pending[0];
  const [collapsed, setCollapsed] = useState(false);
  const summaryRef = useRef<HTMLButtonElement>(null);
  const listId = useId();
  const multiple = pending.length > 1;
  const folded = multiple && collapsed;
  const count = t('{count} 条待发消息', { count: pending.length });
  useLayoutEffect(() => {
    if (!multiple) setCollapsed(false);
  }, [multiple]);
  if (!first && !queue.error && !editing) return null;
  return (
    <div className="queued-input" ref={queueRef}>
      {editing && (
        <QueueEditor
          taskId={taskId}
          submissionId={editing.id}
          changed={cancelled || !sameQueueOrder(editing.order, order)}
          commit={(action) => queue.commit(action, editing.order)}
          busy={queue.saving}
          close={() => setEditing(undefined)}
        />
      )}
      <span className="sr-only" role="status">
        {count}
      </span>
      {multiple && first && (
        <button
          ref={summaryRef}
          className="queued-input-summary"
          type="button"
          aria-label={count}
          aria-expanded={!folded}
          aria-controls={listId}
          onClick={() => setCollapsed(!folded)}
        >
          <Icon name="queue" size={16} />
          {count}
          <Icon name="chevron" size={13} />
          {folded && <span>{queuedCaption(first)}</span>}
        </button>
      )}
      {first && (
        <ol
          className="queued-input-list"
          ref={drag.list}
          id={listId}
          hidden={folded}
          aria-busy={queue.saving}
          role="list"
          aria-label={t('待发消息')}
          onKeyDown={(event) => {
            if (event.key !== 'Escape' || !multiple || preview || event.defaultPrevented) return;
            event.preventDefault();
            event.stopPropagation();
            setCollapsed(true);
            summaryRef.current?.focus({ preventScroll: true });
          }}
          onPointerMove={drag.move}
          onPointerUp={(event) => drag.finish(event, !cancelled)}
          onPointerCancel={(event) => drag.finish(event, false)}
          onLostPointerCapture={(event) => drag.finish(event, false)}
        >
          {displayOrder.map((id, index) => (
            <QueueRow
              key={id}
              entry={items.get(id)!}
              index={index}
              firstMovable={firstMovable}
              order={displayOrder}
              drag={drag}
              dragging={preview?.id === id}
              busy={!!preview || queue.saving}
              cancelled={cancelled}
              commit={queue.commit}
              edit={() => setEditing({ id, order })}
            />
          ))}
        </ol>
      )}
      {queue.error && <p role="status">{queue.error}</p>}
      {first &&
        (cancelled ? (
          <p role="status">{t('任务已取消，消息保存在投递记录中。')}</p>
        ) : waitingForReceipt ? (
          <QueuedReceiptStatus key={first.submissionId} onReconcile={onReconcile} />
        ) : onApply ? (
          <button
            className="text-button"
            type="button"
            disabled={queue.saving || !!preview}
            onClick={() => onApply(first.submissionId)}
          >
            {t('发送队首消息')}
          </button>
        ) : null)}
    </div>
  );
}
