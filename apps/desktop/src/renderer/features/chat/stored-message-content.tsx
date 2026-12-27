import { t } from '../../i18n.js';
import { useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { AssistantPreviewPage } from '../../../../../../packages/contracts/src/assistant-preview.js';
import type { UserTaskView } from '../../../../../../packages/contracts/src/user-task.js';
import { publicReplyFrame } from '../../../../../../packages/contracts/src/public-reply-frame.js';
import { inspectTextToolEnvelope } from '../../../../../../packages/contracts/src/text-tool-envelope.js';
import { SelectableReply } from './selectable-reply.js';
import { SummaryDisclosure } from './summary-disclosure.js';

export type StoredText = Pick<
  UserTaskView['messages'][number],
  'artifactHash' | 'excerpt' | 'truncated' | 'bodyProjection'
> & {
  id?: string;
  reasoningSummary?: string;
  reasoningSummaryTruncated?: true;
  operationId?: string | null;
};

export async function readStoredText(message: StoredText): Promise<string> {
  if (!message.truncated) return message.excerpt;
  const { artifactHash, excerpt, bodyProjection } = message;
  const invalid = () => new Error(t('未能读取完整消息。可以重试。'));
  // Reject incompatible IPC records before a read. Only an absent projection
  // allows a literal body, and a refresh cannot change the projection in flight.
  if (
    bodyProjection !== undefined &&
    bodyProjection !== 'reply' &&
    bodyProjection !== 'tool-commentary'
  )
    throw invalid();
  const artifact = await window.horae.getArtifact(artifactHash);
  if (artifact.hash !== artifactHash) throw invalid();
  // Use the same parser as the kernel only for explicit historical projections.
  // A literal JSON example in a normal reply is public text in its entirety.
  let text: string | undefined = artifact.content;
  if (bodyProjection === 'reply') {
    const frame = publicReplyFrame(artifact.content);
    text = frame?.kind === 'public' ? frame.message : undefined;
  } else if (bodyProjection === 'tool-commentary') {
    text = inspectTextToolEnvelope(artifact.content)?.commentary;
  }
  if (!text || !text.startsWith(excerpt) || text.length <= excerpt.length) throw invalid();
  return text;
}

type Expansion =
  | { target: StoredText; phase: 'loading' | 'error' }
  | { target: StoredText; phase: 'ready'; full: string; expanded: boolean };

function useStoredExpansion(
  saved: StoredText | null,
  streaming: string | null,
  operationId?: string | null,
) {
  const hash = saved?.truncated ? saved.artifactHash : undefined;
  const excerpt = saved?.excerpt;
  const messageId = saved?.id;
  const bodyProjection = saved?.bodyProjection;
  // A refreshed page may recreate its records. Retain a read only within one row and projection.
  const target = useMemo(
    () =>
      hash && excerpt !== undefined
        ? {
            artifactHash: hash,
            excerpt,
            truncated: true,
            ...(bodyProjection !== undefined && { bodyProjection }),
          }
        : null,
    [hash, excerpt, operationId, messageId, bodyProjection],
  );
  const live = useRef<{ operationId: string; text: string } | null>(null);
  const [detail, setDetail] = useState<Expansion | null>(null);
  const current = detail?.target === target ? detail : null;
  const pending = current?.phase === 'loading' ? target : null;

  useLayoutEffect(() => {
    const previous = live.current;
    live.current = streaming !== null && operationId ? { operationId, text: streaming } : null;
    // A common prefix may trigger an automatic read. It cannot authorize any of the
    // provisional suffix: settlement may have corrected the answer beyond the excerpt.
    if (
      target &&
      previous &&
      previous.operationId === operationId &&
      previous.text.length > target.excerpt.length &&
      previous.text.startsWith(target.excerpt)
    )
      setDetail({ target, phase: 'loading' });
  }, [operationId, streaming, target]);

  useLayoutEffect(() => {
    if (!pending) return;
    let active = true;
    void readStoredText(pending).then(
      (full) => {
        if (active) setDetail({ target: pending, phase: 'ready', full, expanded: true });
      },
      () => {
        if (active) setDetail({ target: pending, phase: 'error' });
      },
    );
    return () => {
      active = false;
    };
  }, [pending]);

  const expanded = current?.phase === 'ready' && current.expanded;
  return {
    text: streaming ?? (expanded ? current.full : saved?.excerpt) ?? '',
    expanded,
    loading: !!pending,
    error: current?.phase === 'error' ? t('未能读取完整消息。可以重试。') : '',
    toggle() {
      if (!target || pending) return;
      setDetail(
        current?.phase === 'ready'
          ? { ...current, expanded: !current.expanded }
          : { target, phase: 'loading' },
      );
    },
  };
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
  const { text, expanded, loading, error, toggle } = useStoredExpansion(
    saved,
    streaming,
    message.operationId,
  );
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
          onClick={toggle}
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
