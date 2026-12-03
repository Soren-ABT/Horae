import { useEffect, useState, type FormEvent, type KeyboardEvent } from 'react';
import type { UserTaskView } from '../../../../../../packages/contracts/src/user-task.js';
import {
  readPendingSubmission,
  readSideChat,
  saveSideChat,
  type SideChatDraft,
} from '../../draft-storage.js';
import { Icon } from '../../icons.js';
import { PanelReadOwner } from '../../panel-read-owner.js';
import { budgetAmount } from '../../presentation.js';
import { TaskStopControls } from '../../task-stop-controls.js';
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
          setError(value ? '' : '无法读取侧聊分支。');
        },
        (failure) => setError(failure instanceof Error ? failure.message : '侧聊读取失败。'),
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
  const [retryPending, setRetryPending] = useState(false);
  const page = useSideChatPage(branchId);
  const sending = isPending('side-chat-send');

  useEffect(() => {
    if (!sending) {
      const last = readSideChat(parentId);
      if (!last.error) setDraft(last.value);
    }
  }, [parentId, sending]);

  useEffect(() => {
    setRetryPending(branchId !== null && !!readPendingSubmission(branchId).value);
  }, [branchId, sending]);

  const save = (next: SideChatDraft) => {
    const failure = saveSideChat(parentId, next);
    if (failure) throw new Error(failure);
    setDraft(next);
  };
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if ((!draft.message.trim() && !retryPending) || sending) return;
    setError('');
    void perform('side-chat-send', async () => {
      try {
        save(draft);
        await sendSideChat(parentId, draft, save);
      } catch (failure) {
        setError(failure instanceof Error ? failure.message : '侧聊发送失败。');
      }
    });
  };

  const budget = budgetAmount(task.view, task.view.budget.limit);
  const running = page.task?.run?.state === 'ACTIVE';
  const status = sending
    ? '正在发送…'
    : page.task?.run?.state === 'PAUSING'
      ? '正在收束…'
      : running
        ? '侧聊执行中'
        : '';
  return (
    <section className="side-chat-panel" aria-label="侧边聊天">
      <header className="side-chat-header">
        <div className="side-chat-column side-chat-header-row">
          <div className="side-chat-origin" title={'原会话 · ' + conversationTitle}>
            <Icon name="branch" size={15} />
            <span>{conversationTitle}</span>
          </div>
          {branchId && (
            <button
              className="side-chat-open"
              type="button"
              aria-label="在主窗口打开分支"
              title="在主窗口打开分支"
              onClick={() => openBranch(branchId)}
            >
              <Icon name="external" size={14} />
              <span>打开分支</span>
            </button>
          )}
        </div>
      </header>
      <SideChatTranscript
        branchId={branchId}
        task={page.task}
        loading={!!branchId && !page.error}
      />
      <div className="side-chat-column side-chat-footer">
        {(error || page.error) && (
          <p className="side-chat-error" role="alert">
            <Icon name="alert" size={15} />
            <span>{error || page.error}</span>
          </p>
        )}
        <form className="side-chat-composer" onSubmit={submit}>
          <textarea
            aria-label="侧边聊天输入"
            placeholder={branchId ? '继续在侧边提问' : '在侧边提问'}
            rows={2}
            maxLength={32_768}
            readOnly={sending}
            onKeyDown={(event) => {
              if (!shouldSubmitOnEnter(event)) return;
              event.preventDefault();
              if (!event.repeat) event.currentTarget.form?.requestSubmit();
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
              {status || (!branchId && budget !== '—' ? '侧聊额度 ' + budget : '')}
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
              aria-label={retryPending ? '重试发送侧边聊天' : '发送侧边聊天'}
              title={retryPending ? '重试发送侧边聊天' : '发送侧边聊天'}
            >
              <Icon name={retryPending ? 'refresh' : 'arrow-up'} size={17} />
            </button>
          </div>
        </form>
      </div>
    </section>
  );
}
