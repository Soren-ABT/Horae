import { SummaryReaderHost } from './summary-reader-host.js';
import { t } from '../../i18n.js';
import { useRef, useState } from 'react';
import type { UserTaskView } from '../../../../../../packages/contracts/src/user-task.js';
import { Icon } from '../../icons.js';
import {
  useAssistantAnswerPreview,
  ToolPreparation,
  RateLimitWait,
  keyedTranscriptEntries,
  type TranscriptEntry,
} from './assistant-preview.js';
import { TranscriptFailure, repeatedFailures } from './transcript-failure.js';
import { StoredMessageContent } from './stored-message-content.js';
import { useTranscriptFollow } from './use-transcript-follow.js';

function SideChatMessages({ task }: { task: UserTaskView }) {
  const preview = useAssistantAnswerPreview(task, task.run, task.messages);
  const failures = repeatedFailures(task.messages);
  const entries: TranscriptEntry[] = task.messages.filter(
    (message) =>
      !message.internal &&
      !message.reasoningWorkUnitId &&
      (message.role === 'user' || message.kind === 'answer' || message.kind === 'invalid'),
  );
  if (preview?.text || preview?.reasoningSummary) entries.push(preview);
  return (
    <div className="side-chat-thread">
      {keyedTranscriptEntries(entries).map(({ entry, key }) => {
        const role = 'role' in entry ? entry.role : 'assistant';
        if ('kind' in entry && entry.kind === 'invalid')
          return (
            <TranscriptFailure key={key} side message={entry} count={failures.get(entry.id)} />
          );
        return (
          <article
            key={key}
            className={'side-chat-entry from-' + role}
            data-streaming={!('id' in entry) || undefined}
            aria-label={
              !('id' in entry) ? t('回复预览') : role === 'user' ? t('侧聊提问') : t('侧边回答')
            }
          >
            <StoredMessageContent message={entry} />
          </article>
        );
      })}
      {preview?.preparingTools && <ToolPreparation count={preview.preparingTools} />}
      {preview?.rateLimitWait && <RateLimitWait {...preview.rateLimitWait} />}
    </div>
  );
}

export function SideChatTranscript({
  branchId,
  task,
  loading,
}: {
  branchId: string | null;
  task: UserTaskView | null;
  loading: boolean;
}) {
  const viewport = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const [atBottom, setAtBottom] = useState(true);
  useTranscriptFollow(viewport, following, setAtBottom);

  return (
    <div className="side-chat-stage">
      <div
        className="side-chat-scroll"
        role="region"
        aria-label={t('侧聊消息')}
        tabIndex={0}
        ref={viewport}
      >
        <div className="side-chat-column side-chat-content">
          {task ? (
            <SummaryReaderHost key={task.view.task.id}>
              <SideChatMessages task={task} />
            </SummaryReaderHost>
          ) : branchId ? (
            loading && (
              <p className="side-chat-reading" role="status">
                {t('正在读取侧聊…')}
              </p>
            )
          ) : (
            <div className="side-chat-empty">
              <span className="side-chat-mark">
                <Icon name="side-chat" size={25} />
              </span>
              <h2>{t('接着当前会话提问')}</h2>
              <p>{t('发送后创建独立分支，回答留在侧边。')}</p>
            </div>
          )}
        </div>
      </div>
      {!atBottom && branchId && (
        <button
          className="side-chat-latest"
          type="button"
          onClick={() => {
            const scroll = viewport.current;
            if (!scroll) return;
            following.current = true;
            scroll.scrollTop = scroll.scrollHeight;
            scroll.focus({ preventScroll: true });
            setAtBottom(true);
          }}
        >
          <Icon name="arrow-down" size={14} />
          {t('回到最新')}
        </button>
      )}
    </div>
  );
}
