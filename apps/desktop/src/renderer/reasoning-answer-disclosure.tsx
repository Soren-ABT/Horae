import { t } from './i18n.js';
import { useId, useLayoutEffect, useRef, useState } from 'react';
import type { DialogueAnswer } from '../../../../packages/contracts/src/reasoning-dialogue.js';
import { ChatContent } from './features/chat/chat-content.js';
import { Icon } from './icons.js';

const replyLabels = {
  ACCEPT: '接受',
  PARTIAL: '部分接受',
  RETAIN: '保留原判断',
  DEFER: '待后续核查',
};

type AnswerDetailsProps = {
  answer: DialogueAnswer;
  preview: string;
  targets?: ReadonlyMap<string, string> | undefined;
};

function hasAnswerDetails(answer: DialogueAnswer) {
  const { points, replies, followUps, proposal } = answer;
  return Boolean(
    points.length ||
    replies.length ||
    followUps.length ||
    proposal.frontier.nextSteps.length ||
    proposal.frontier.unresolved.length,
  );
}

export function ReasoningMessageContent({
  text,
  answer,
  targets,
}: {
  text: string;
  answer?: DialogueAnswer;
  targets?: ReadonlyMap<string, string>;
}) {
  const id = useId();
  const textView = useRef<HTMLDivElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [hasOverflow, setHasOverflow] = useState(false);
  const showDetails = !!answer && hasAnswerDetails(answer);
  const label = hasOverflow
    ? t(expanded ? '收起全文' : '展开全文')
    : t(expanded ? '收起讨论细节' : '展开讨论细节');
  const compact = showDetails && !hasOverflow && !expanded;
  useLayoutEffect(() => {
    const body = textView.current;
    if (!body || expanded) return;
    const measure = () => setHasOverflow(body.scrollHeight > body.clientHeight + 1);
    const observer = new ResizeObserver(measure);
    observer.observe(body);
    if (body.firstElementChild) observer.observe(body.firstElementChild);
    measure();
    return () => observer.disconnect();
  }, [expanded, text]);

  return (
    <>
      <div id={id} className="rd-message-content">
        <div
          className="rd-message-text"
          data-collapsed={!expanded}
          data-overflowing={hasOverflow}
          ref={textView}
          onFocusCapture={() => {
            if (hasOverflow && !expanded) setExpanded(true);
          }}
        >
          <ChatContent text={text} />
        </div>
        {expanded && showDetails && (
          <AnswerDetails answer={answer} preview={text} targets={targets} />
        )}
      </div>
      {(hasOverflow || showDetails) && (
        <button
          type="button"
          className="rd-message-toggle"
          aria-label={label}
          title={label}
          data-compact={compact}
          aria-expanded={expanded}
          aria-controls={id}
          onClick={() => setExpanded(!expanded)}
        >
          {!compact && label}
          <Icon name="chevron-down" size={13} />
        </button>
      )}
    </>
  );
}

function AnswerDetails({ answer, preview, targets }: AnswerDetailsProps) {
  const { proposal, points, replies, followUps } = answer;
  const { nextSteps, unresolved } = proposal.frontier;
  return (
    <div className="rd-answer-body">
      {proposal.message !== preview && <ChatContent text={proposal.message} />}
      {points.length > 0 && (
        <section aria-label={t('论点与依据')}>
          <h4>{t('论点与依据')}</h4>
          <ul className="rd-reply-list">
            {points.map((point) => (
              <li key={point.id}>
                {point.text !== preview && point.text !== proposal.message && (
                  <ChatContent text={point.text} />
                )}
                <span className="rd-point-meta">{[point.basis, ...point.sources].join(' · ')}</span>
                {point.conditions.length > 0 && (
                  <p className="rd-point-meta">
                    <strong>{t('适用条件')}</strong>
                    {point.conditions.join(' · ')}
                  </p>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}
      {replies.length > 0 && (
        <section aria-label={t('逐条回应')}>
          <h4>{t('逐条回应')}</h4>
          <ul className="rd-reply-list">
            {replies.map((reply) => {
              const target = targets?.get(reply.target);
              return (
                <li key={reply.target}>
                  <strong>{t(replyLabels[reply.disposition]!)}</strong>
                  {target && (
                    <blockquote>
                      <ChatContent text={target} />
                    </blockquote>
                  )}
                  <ChatContent text={reply.reason} />
                </li>
              );
            })}
          </ul>
        </section>
      )}
      {followUps.length > 0 && (
        <section aria-label={t('建议核查')}>
          <h4>{t('建议核查')}</h4>
          <ul className="rd-reply-list">
            {followUps.map((followUp, index) => (
              <li key={index}>
                <ChatContent text={followUp.clue} />
                <ChatContent text={followUp.check} />
                <ChatContent text={followUp.impact} />
              </li>
            ))}
          </ul>
        </section>
      )}
      {(
        [
          [t('后续建议'), nextSteps],
          [t('尚未解决'), unresolved],
        ] as const
      ).map(
        ([label, items]) =>
          items.length > 0 && (
            <section aria-label={label} key={label}>
              <h4>{label}</h4>
              <ul className="rd-report-list">
                {items.map((item, index) => (
                  <li key={index}>
                    <ChatContent text={item} />
                  </li>
                ))}
              </ul>
            </section>
          ),
      )}
    </div>
  );
}

export function ReasoningAnswerDisclosure(props: AnswerDetailsProps) {
  const [open, setOpen] = useState(false);
  if (props.answer.proposal.message === props.preview && !hasAnswerDetails(props.answer))
    return null;
  return (
    <details
      className="rd-disclosure rd-answer"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>
        <span>{open ? t('收起答复') : t('展开答复')}</span>
        <Icon name="chevron-down" size={13} />
      </summary>
      {open && <AnswerDetails {...props} />}
    </details>
  );
}
