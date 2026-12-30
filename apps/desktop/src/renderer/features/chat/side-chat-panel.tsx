import { t } from '../../i18n.js';
import { guardChatPaste } from '../../composer-paste.js';
import { useEffect, useId, useState, type FormEvent, type KeyboardEvent } from 'react';
import type { UserTaskView } from '../../../../../../packages/contracts/src/user-task.js';
import { readSideChat, saveSideChat, type SideChatDraft } from '../../draft-storage.js';
import { Icon } from '../../icons.js';
import { PanelReadOwner } from '../../panel-read-owner.js';
import { budgetAmount } from '../../presentation.js';
import { RequestContext } from '../../request-context.js';
import { TaskStopControls } from '../../task-stop-controls.js';
import { needsExplicitRetry } from '../../submission-gesture.js';
import { sendSideChat } from './side-chat-actions.js';
import { SideChatTranscript } from './side-chat-transcript.js';
import './side-chat.css';

function useSideChatPage(taskId: string | null) {
  const [task, setTask] = useState<UserTaskView | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!taskId) return;
    const reads = new PanelReadOwner<UserTaskView | null>();
    const refresh = () => {
      void reads.select(
        taskId,
        () => window.horae.getUserTask({ taskId, latest: true }),
        (value) => {
          setTask(value);
          setError(value ? '' : t('无法读取侧聊分支。'));
        },
        (failure) => setError(failure instanceof Error ? failure.message : t('侧聊读取失败。')),
      );
    };
    const unsubscribe = window.horae.onChange(refresh);
    refresh();
    return () => {
      unsubscribe();
      reads.dispose();
    };
  }, [taskId]);
  return { task: task?.view.task.id === taskId ? task : null, error };
}

export function SideChatContext({
  branch,
}: {
  branch: Pick<UserTaskView['view']['task'], 'id' | 'revision'>;
}) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const label = t('侧聊上下文');
  return (
    <>
      <button
        type="button"
        className="side-chat-open"
        popoverTarget={id}
        aria-label={label}
        aria-expanded={open}
        aria-controls={id}
        title={label}
      >
        <Icon name="context" size={16} />
      </button>
      <section
        id={id}
        popover="auto"
        aria-label={label}
        className="side-chat-context"
        tabIndex={0}
        onToggle={(event) => {
          const visible = event.newState === 'open';
          setOpen(visible);
          if (visible) event.currentTarget.focus({ preventScroll: true });
        }}
      >
        <strong>{label}</strong>
        {open && (
          <RequestContext branch key={branch.id} taskId={branch.id} revision={branch.revision} />
        )}
      </section>
    </>
  );
}

function sideChatStatus(sending: boolean, task: UserTaskView | null) {
  if (sending) return t('正在发送…');
  if (task?.run?.state === 'PAUSING') return t('正在收束…');
  return task?.run?.state === 'ACTIVE' ? t('侧聊执行中') : '';
}

export function SideChatPanel({
  task,
  conversationTitle,
  openBranch,
  shouldSubmitOnEnter,
  perform,
  isPending,
}: {
  task: UserTaskView;
  conversationTitle: string;
  openBranch: (taskId: string) => void;
  shouldSubmitOnEnter: (event: KeyboardEvent<HTMLTextAreaElement>) => boolean;
  perform: (label: string, action: () => Promise<unknown>) => Promise<void>;
  isPending: (label: string) => boolean;
}) {
  const parentId = task.view.task.id;
  const [stored] = useState(() => readSideChat(parentId));
  const [draft, setDraft] = useState(stored.value);
  const [error, setError] = useState(stored.error);
  const branchId = draft.branch?.opened ? draft.branch.input.forkTaskId : null;
  const retryPending = !!draft.pending;
  const edited = needsExplicitRetry(draft.message, draft.pending?.message);
  const page = useSideChatPage(branchId);
  const sending = isPending('side-chat-send');
  useEffect(() => {
    if (!sending) {
      const last = readSideChat(parentId);
      if (!last.error) setDraft(last.value);
    }
  }, [parentId, sending]);

  const save = (next: SideChatDraft) => {
    const failure = saveSideChat(parentId, next);
    if (failure) throw new Error(t(failure));
    setDraft(next);
  };
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if ((!draft.message.trim() && !retryPending) || sending) return;
    // A failed save must not trigger the post-send reload of older text.
    const failure = saveSideChat(parentId, draft);
    setError(failure);
    if (failure) return;
    void perform('side-chat-send', async () => {
      try {
        await sendSideChat(parentId, draft, save);
      } catch (failure) {
        setError(failure instanceof Error ? failure.message : t('侧聊发送失败。'));
      }
    });
  };

  const budget = budgetAmount(task.view, task.view.budget.limit);
  const status = sideChatStatus(sending, page.task);
  return (
    <section className="side-chat-panel" aria-label={t('侧边聊天')}>
      <header className="side-chat-header">
        <div className="side-chat-column side-chat-header-row">
          <div
            className="side-chat-origin"
            title={t('原会话 · {title}', { title: conversationTitle })}
          >
            <Icon name="branch-chat" size={15} />
            <span>{conversationTitle}</span>
          </div>
          {page.task && (
            <SideChatContext key={page.task.view.task.id} branch={page.task.view.task} />
          )}
          {branchId && (
            <button
              className="side-chat-open"
              type="button"
              aria-label={t('在主窗口打开分支')}
              title={t('在主窗口打开分支')}
              onClick={() => openBranch(branchId)}
            >
              <Icon name="external" size={14} />
              <span>{t('打开分支')}</span>
            </button>
          )}
        </div>
      </header>
      <SideChatTranscript
        key={branchId}
        branchId={branchId}
        task={page.task}
        loading={!!branchId && !page.error}
      />
      <div className="side-chat-column side-chat-footer">
        {(error || page.error) && (
          <p className="side-chat-error" role="alert">
            <Icon name="alert" size={15} />
            <span>{t(error || page.error)}</span>
          </p>
        )}
        <form className="side-chat-composer" onSubmit={submit}>
          <textarea
            aria-label={t('侧边聊天输入')}
            placeholder={branchId ? t('继续在侧边提问') : t('在侧边提问')}
            rows={2}
            maxLength={32_768}
            onPaste={guardChatPaste}
            readOnly={sending}
            onKeyDown={(event) => {
              if (!shouldSubmitOnEnter(event)) return;
              event.preventDefault();
              if (!event.repeat && !edited) event.currentTarget.form?.requestSubmit();
            }}
            value={draft.message}
            onChange={(event) => {
              const next = { ...draft, message: event.target.value };
              setDraft(next);
              setError(saveSideChat(parentId, next));
            }}
          />
          <div className="side-chat-actions">
            <span className="side-chat-status" role="status">
              {edited && !sending
                ? t('重试只核对上一条，当前草稿会保留。')
                : status || (!branchId && budget !== '—' ? t('侧聊额度 {budget}', { budget }) : '')}
            </span>
            {page.task && (
              <TaskStopControls
                compact
                task={page.task}
                isPending={(label) => isPending('side-chat-' + label)}
                perform={(label, job) => perform('side-chat-' + label, job)}
              />
            )}
            <button
              type="submit"
              className="composer-send"
              disabled={sending || (!draft.message.trim() && !retryPending)}
              aria-label={retryPending ? t('重试发送侧边聊天') : t('发送侧边聊天')}
              title={retryPending ? t('重试发送侧边聊天') : t('发送侧边聊天')}
            >
              <Icon name={retryPending ? 'refresh' : 'arrow-up'} size={17} />
            </button>
          </div>
        </form>
      </div>
    </section>
  );
}
