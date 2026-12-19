import { t } from '../../i18n.js';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { AssistantPreviewPage } from '../../../../../../packages/contracts/src/assistant-preview.js';
import type { UserTaskView } from '../../../../../../packages/contracts/src/user-task.js';
import { SelectableReply } from './selectable-reply.js';
import { SummaryDisclosure } from './summary-disclosure.js';

export type StoredText = Pick<
  UserTaskView['messages'][number],
  'artifactHash' | 'excerpt' | 'truncated'
> & { reasoningSummary?: string; reasoningSummaryTruncated?: true; operationId?: string | null };

export async function readStoredText(message: StoredText): Promise<string> {
  if (!message.truncated) return message.excerpt;
  return (await window.horae.getArtifact(message.artifactHash)).content;
}

export function StoredMessageContent({
  message,
  formatText,
}: {
  message: StoredText | AssistantPreviewPage;
  formatText?: (text: string) => string;
}) {
  const id = useId();
  const saved = 'artifactHash' in message ? message : null;
  const streaming = 'text' in message ? message.text : null;
  const lastShown = useRef('');
  const [full, setFull] = useState<string>();
  const [expanded, setExpanded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  useLayoutEffect(() => {
    if (streaming !== null) lastShown.current = streaming;
  }, [streaming]);

  // A settled list excerpt can be shorter than the already displayed live prefix.
  // The row is keyed to its original operation. Only bridge an agreeing public prefix.
  const prefix =
    saved?.truncated &&
    lastShown.current.length > saved.excerpt.length &&
    lastShown.current.startsWith(saved.excerpt)
      ? lastShown.current
      : null;
  const fullHash = prefix ? saved?.artifactHash : undefined;
  useEffect(() => {
    if (!fullHash) return;
    let current = true;
    setLoading(true);
    void window.horae.getArtifact(fullHash).then(
      (artifact) => {
        if (!current) return;
        setFull(artifact.content);
        setExpanded(true);
        setLoading(false);
      },
      () => {
        if (!current) return;
        setError(t('未能读取完整消息。可以重试。'));
        setLoading(false);
      },
    );
    return () => {
      current = false;
    };
  }, [fullHash]);

  const toggle = async () => {
    if (!saved) return;
    if (full !== undefined) {
      setExpanded(!expanded);
      return;
    }
    setLoading(true);
    setError('');
    try {
      setFull(await readStoredText(saved));
      setExpanded(true);
    } catch {
      setError(t('未能读取完整消息。可以重试。'));
    } finally {
      setLoading(false);
    }
  };
  const text =
    streaming ??
    (expanded ? full : undefined) ??
    (full === undefined ? prefix : null) ??
    saved?.excerpt ??
    '';
  return (
    <>
      {message.reasoningSummary && (
        <SummaryDisclosure
          text={message.reasoningSummary}
          operationId={message.operationId}
          truncated={message.reasoningSummaryTruncated}
          thinking={streaming === '' && !('preparingTools' in message && message.preparingTools)}
        />
      )}
      {(saved || text) && (
        <SelectableReply
          id={id}
          text={formatText ? formatText(text) : text}
          streaming={streaming !== null}
        />
      )}
      {saved?.truncated ? (
        <button
          type="button"
          className="message-expand"
          disabled={loading}
          aria-expanded={expanded}
          aria-controls={id}
          onClick={() => void toggle()}
        >
          {expanded ? t('收起全文') : loading ? t('正在读取全文…') : t('展开完整消息')}
        </button>
      ) : streaming !== null && message.truncated ? (
        <p className="model-reason">{t('其余内容将在回复完成后显示。')}</p>
      ) : null}
      {error && (
        <p role="alert" className="model-reason">
          {error}
        </p>
      )}
    </>
  );
}
