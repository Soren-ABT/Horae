import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { EditUserInboxQueueInput } from '../../../../packages/contracts/src/user-task.js';
import { Dialog } from './design/primitives.js';
import { t } from './i18n.js';
import { guardChatPaste } from './composer-paste.js';

type Replacement = Extract<EditUserInboxQueueInput['action'], { kind: 'REPLACE' }>;

function useQueueText(taskId: string, submissionId: string) {
  const [original, setOriginal] = useState<{ message: string; attachments: number }>();
  const [message, setMessage] = useState('');
  const [failed, setFailed] = useState(false);
  const [attempt, retry] = useState(0);
  useEffect(() => {
    let active = true;
    setFailed(false);
    void window.horae
      .getUserSubmission({ taskId, submissionId, includeQueuedText: true })
      .then((result) => {
        if (!active) return;
        if (
          !result ||
          result.receipt.taskId !== taskId ||
          result.receipt.submissionId !== submissionId ||
          result.receipt.intent !== 'QUEUE' ||
          result.receipt.status !== 'QUEUED' ||
          typeof result.queuedText !== 'string'
        ) {
          setFailed(true);
          return;
        }
        setMessage(result.queuedText);
        setOriginal({
          message: result.queuedText,
          attachments: result.receipt.attachments?.length ?? 0,
        });
      })
      .catch(() => {
        if (active) setFailed(true);
      });
    return () => {
      active = false;
    };
  }, [taskId, submissionId, attempt]);
  return { original, message, setMessage, failed, setFailed, retry };
}

export function QueueEditor({
  taskId,
  submissionId,
  changed,
  busy,
  commit,
  close,
}: {
  taskId: string;
  submissionId: string;
  changed: boolean;
  busy: boolean;
  commit: (action: Replacement) => Promise<boolean>;
  close: () => void;
}) {
  const { original, message, setMessage, failed, setFailed, retry } = useQueueText(
    taskId,
    submissionId,
  );
  const [copied, setCopied] = useState(false);
  const editor = useRef<HTMLTextAreaElement>(null);
  const request = useRef<Replacement | null>(null);
  useEffect(() => {
    if (original) editor.current?.focus();
  }, [original]);
  const dirty = !!original && original.message !== message;
  const tooLarge = new TextEncoder().encode(message.trim()).byteLength > 65536;
  const canSave =
    !!original &&
    original.message !== message.trim() &&
    !busy &&
    !changed &&
    !tooLarge &&
    (!!message.trim() || original.attachments > 0);
  const dismiss = () => {
    if (!busy && (!dirty || globalThis.confirm(t('放弃这次编辑？输入框中的草稿会保留。')))) close();
  };
  const save = async () => {
    if (!canSave) return;
    setFailed(false);
    if (!request.current || request.current.message !== message.trim())
      request.current = {
        kind: 'REPLACE',
        submissionId,
        replacementId: crypto.randomUUID(),
        message: message.trim(),
      };
    if (await commit(request.current)) close();
    else setFailed(true);
  };
  return createPortal(
    <Dialog
      open
      title={t('编辑待发消息')}
      onClose={dismiss}
      footer={
        <>
          {dirty && (
            <button
              type="button"
              className="text-button"
              onClick={() =>
                void navigator.clipboard
                  .writeText(message)
                  .then(() => setCopied(true))
                  .catch(() => editor.current?.select())
              }
            >
              {copied ? t('已复制') : t('复制消息')}
            </button>
          )}
          <button type="button" className="text-button" disabled={busy} onClick={dismiss}>
            {t('取消')}
          </button>
          <button
            type="button"
            className="primary-button"
            disabled={!canSave}
            onClick={() => void save()}
          >
            {t('保存到原位置')}
          </button>
        </>
      }
    >
      <div className="session-goal-editor">
        {original ? (
          <>
            <label>
              {t('待发消息')}
              <textarea
                ref={editor}
                rows={6}
                value={message}
                maxLength={32768}
                onPaste={guardChatPaste}
                readOnly={busy}
                onChange={(e) => {
                  setCopied(false);
                  setMessage(e.target.value);
                }}
              />
            </label>
            {!!original.attachments && (
              <p>{t('保留原有的 {count} 个附件。', { count: original.attachments })}</p>
            )}
            <p>{t('编辑期间队列会继续执行。保存只替换这条待发消息，输入框草稿不受影响。')}</p>
          </>
        ) : (
          !failed && !changed && <p>{t('正在读取…')}</p>
        )}
        {tooLarge && <p role="alert">{t('消息超过 64 KiB，请拆分后发送。')}</p>}
        {changed ? (
          <p role="alert">{t('队列已变化，无法替换原消息。请核对对话后再决定是否另行发送。')}</p>
        ) : (
          failed && (
            <p role="alert">
              {t('未能确认待发消息的状态。')}
              {!original && (
                <button
                  type="button"
                  className="text-button"
                  onClick={() => retry((value) => value + 1)}
                >
                  {t('重新读取')}
                </button>
              )}
            </p>
          )
        )}
      </div>
    </Dialog>,
    document.body,
  );
}
