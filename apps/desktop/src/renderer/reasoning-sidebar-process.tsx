import { locale, t, useInterfaceLanguage } from './i18n.js';
import {
  memo,
  useCallback,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type {
  BilateralDialogueState,
  DialogueDiscussionResult,
  DialogueReceipt,
  DialogueRound,
  DialogueVerificationResult,
} from '../../../../packages/contracts/src/reasoning-dialogue.js';
import { ChatDictationButton, ChatInput } from './features/chat/chat-ui.js';
import { ChatContent } from './features/chat/chat-content.js';
import { shouldSubmitOnEnter } from './features/settings/preferences.js';
import { Icon } from './icons.js';
import { ReasoningMessageContent } from './reasoning-answer-disclosure.js';
import type { ReasoningDetailViewModel } from './reasoning-detail-controller.js';
import { dialoguePhaseLabels } from './reasoning-labels.js';
import { viewportOffset } from './scroll-geometry.js';

type ArtifactAction = (hash: string) => void;
type ComposerProps = Pick<
  ReasoningDetailViewModel,
  | 'allowedActions'
  | 'busy'
  | 'answer'
  | 'changeAnswer'
  | 'answerPending'
  | 'answerError'
  | 'answerNotice'
  | 'retryAnswer'
  | 'submitAnswer'
>;
type SidebarProcessProps = ComposerProps &
  Pick<ReasoningDetailViewModel, 'unit' | 'onArtifact'> & {
    dialogue: BilateralDialogueState;
    notice: ReactNode;
  };
function roundLabel(round: DialogueRound, previousCount?: number) {
  if (previousCount !== undefined) {
    const number = previousCount + Math.floor(round.round / 2) + 1;
    if (round.independent !== undefined)
      return round.phase === 'DRAFT' ? t('第 {number} 轮', { number: String(number) }) : null;
    return t('第 {number} 轮 · {value2}', {
      number: String(number),
      value2: String(round.phase === 'DRAFT' ? t('独立作答') : t('交换修订')),
    });
  }
  return t('第 {value1} 轮 · {value2}', {
    value1: String(round.round + 1),
    value2: String(t(dialoguePhaseLabels[round.phase]!)),
  });
}

function pairedPoints(rounds: readonly DialogueRound[]) {
  const targets = new Map<string, string>();
  for (const round of rounds) {
    const { A, B } = round.replies;
    if ((!A || !B) && round.independent !== false) continue;
    for (const receipt of [A, B]) {
      if (!receipt) continue;
      for (const point of receipt.answer.points) {
        targets.set(receipt.turnId + '#' + point.id, point.text);
      }
    }
  }
  return targets;
}

function ConversationAgreement({
  refs,
  points,
  offer,
  review,
  staged,
}: {
  refs: string[];
  points: ReadonlyMap<string, string>;
  offer?: Extract<NonNullable<DialogueReceipt['answer']['stage']>, { kind: 'PROPOSE' }> | undefined;
  review?: Extract<NonNullable<DialogueReceipt['answer']['stage']>, { kind: 'ASSESS' }> | undefined;
  staged: boolean;
}) {
  const [open, setOpen] = useState(false);
  return (
    <details
      className="rd-disclosure rd-round-result"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>{staged || offer ? t('本轮判断') : t('本轮共同结论')}</summary>
      {open && offer && <ChatContent text={offer.nextStep} />}
      {open && review && <ChatContent text={review.reason} />}
      {open && refs.map((ref) => <ChatContent key={ref} text={points.get(ref) ?? ''} />)}
    </details>
  );
}

function ModelMessage({
  receipt,
  targets,
}: {
  receipt: DialogueReceipt;
  targets: ReadonlyMap<string, string>;
}) {
  const { proposal } = receipt.answer;
  return (
    <article
      className="rd-message chat-message"
      data-speaker={receipt.seat}
      aria-label={receipt.seat === 'A' ? t('左侧答复') : t('右侧答复')}
    >
      {proposal.kind === 'needs_input' && <p className="rd-process-note">{t('请求补充')}</p>}
      <div className="rd-message-body">
        <ReasoningMessageContent
          text={proposal.message}
          answer={receipt.answer}
          targets={targets}
        />
      </div>
    </article>
  );
}

function ConversationRound({
  id,
  round,
  label,
  points,
  result,
  archived,
  stopped,
  staged,
}: {
  id: string;
  round: DialogueRound;
  label: string | null;
  points: ReadonlyMap<string, string>;
  result?: DialogueDiscussionResult | undefined;
  archived: boolean;
  stopped: boolean;
  staged: boolean;
}) {
  const { A, B } = round.replies;
  const complete = !!A && !!B;
  const offer = A?.answer.stage?.kind === 'PROPOSE' ? A.answer.stage : undefined;
  const review = B?.answer.stage?.kind === 'ASSESS' ? B.answer.stage : undefined;
  const directed = round.independent !== undefined;
  const submitted = Number(!!A) + Number(!!B) + (directed && round.phase !== 'DRAFT' ? 2 : 0);
  return (
    <li id={id} className="rd-conversation-turn">
      {(label || !complete) && (
        <div className="rd-stage-divider">
          {label && <h4>{label}</h4>}
          {archived && label && <span>{t('补充前')}</span>}
          {!complete && (
            <span>
              {submitted}/{directed ? 4 : 2} {t('已提交')}
            </span>
          )}
        </div>
      )}
      {round.focus && !(round.phase === 'RESPOND' && result) && (
        <aside className="rd-round-focus" aria-label={t('本轮需核查')}>
          <strong>{t('本轮需核查')}</strong>
          <ChatContent text={round.focus.check} />
          <ChatContent text={round.focus.impact} />
        </aside>
      )}
      {(A && B) ||
      round.independent === false ||
      (round.independent && (archived || stopped) && (A || B)) ? (
        <>
          {A && <ModelMessage receipt={A} targets={points} />}
          {B && <ModelMessage receipt={B} targets={points} />}
          {result && (!!result.agreedRefs.length || offer) && (
            <ConversationAgreement
              refs={result.agreedRefs}
              points={points}
              offer={offer}
              review={review}
              staged={staged}
            />
          )}
        </>
      ) : (
        <p className="rd-process-note rd-round-wait">
          {stopped ? t('本轮未收齐双方答复。') : t('答复齐全后一起显示。')}
        </p>
      )}
    </li>
  );
}

function VerificationMessage({
  question,
  result,
  stopped,
  onArtifact,
}: {
  question: string;
  result: DialogueVerificationResult | undefined;
  stopped?: boolean;
  onArtifact: ArtifactAction;
}) {
  return (
    <li className="rd-conversation-turn">
      <div className="rd-stage-divider">
        <h4>{t('独立复核')}</h4>
      </div>
      <article className="rd-message" data-speaker="verification">
        <div className="rd-message-body">
          <ChatContent text={question} />
          {result ? (
            <>
              <ChatContent text={result.summary} />
              <button
                type="button"
                className="rd-artifact"
                onClick={() => onArtifact(result.artifactHash)}
              >
                {t('复核原件')} <Icon name="external" size={12} />
              </button>
            </>
          ) : (
            <p className="rd-process-note">
              {stopped ? t('本次复核没有返回结果。') : t('等待复核答复。')}
            </p>
          )}
        </div>
      </article>
    </li>
  );
}

function ConversationComposer({
  onBeforeSubmit,
  ...props
}: ComposerProps & { onBeforeSubmit: () => void; consumerLabel: string }) {
  const {
    allowedActions,
    busy,
    answer,
    changeAnswer,
    answerPending,
    answerError,
    answerNotice,
    retryAnswer,
    submitAnswer,
  } = props;
  const inputId = useId();
  const direct = allowedActions.answerDelivery === 'CONSUMER_UNREVIEWED';
  const recipient = direct ? props.consumerLabel : t('两位助手');
  const sendDescription = direct
    ? t('本轮额度不足。结束讨论，将补充原文交给{recipient}。', { recipient: String(recipient) })
    : t('发送给两位助手');
  const canSend =
    allowedActions.answer && !busy && !answerPending && !answerError && !!answer.trim();
  const showInput = allowedActions.answer || !!answer || !!answerPending;
  if (!showInput && !answerError && !answerNotice) return null;
  return (
    <div className="rd-composer chat-composer-width">
      {showInput && (
        <form
          className="chat-composer"
          aria-label={
            direct
              ? t('向{recipient}交回补充', { recipient: String(recipient) })
              : t('向两位助手补充')
          }
          onSubmit={(event) => {
            event.preventDefault();
            if (!canSend) return;
            onBeforeSubmit();
            submitAnswer();
          }}
        >
          <ChatInput
            id={inputId}
            aria-label={t('补充这次推理需要的信息')}
            aria-describedby={`${inputId}-hint`}
            placeholder={
              direct
                ? t('给{recipient}补充…', { recipient: String(recipient) })
                : t('给两位助手留言…')
            }
            maxLength={8192}
            value={answer}
            readOnly={!!answerPending}
            onChange={(event) => changeAnswer(event.target.value)}
            onKeyDown={(event) => {
              if (!shouldSubmitOnEnter(event)) return;
              event.preventDefault();
              if (canSend && !event.repeat) event.currentTarget.form?.requestSubmit();
            }}
          />
          <div className="composer-bottom">
            <span className="rd-composer-scope" title={sendDescription}>
              <Icon name="reasoning" size={16} />
              {direct
                ? t('结束讨论并交给{recipient}', { recipient: String(recipient) })
                : allowedActions.answer || answerPending
                  ? t('本次推理')
                  : t('未发送草稿')}
            </span>
            <span className="sr-only" id={`${inputId}-hint`}>
              {sendDescription}
            </span>
            <ChatDictationButton
              inputId={inputId}
              disabled={!allowedActions.answer || !!answerPending}
            />
            <button
              type="submit"
              className="composer-send"
              aria-label={t('发送')}
              title={sendDescription}
              disabled={!canSend}
            >
              <Icon name="arrow-up" size={21} />
            </button>
          </div>
        </form>
      )}
      {answerPending && (
        <div className="rd-composer-receipt">
          <span role="status">{busy ? t('正在发送补充…') : t('等待补充回执')}</span>
          {!busy && (
            <button type="button" className="rd-artifact" onClick={retryAnswer}>
              {t('核对并重试')}
            </button>
          )}
        </div>
      )}
      {answerError && (
        <p className="rd-composer-error" role="alert">
          {answerError}
        </p>
      )}
      {answerNotice && (
        <p className="rd-process-note" role="status">
          {answerNotice}
        </p>
      )}
    </div>
  );
}

function useConversationScroll(
  workUnitId: string,
  segment: string,
  latestRound: DialogueRound | undefined,
  showReview: boolean,
  reviewTurnId: string | undefined,
) {
  const section = useRef<HTMLElement>(null);
  const header = useRef<HTMLDivElement>(null);
  const end = useRef<HTMLDivElement>(null);
  const followsLatest = useRef(false);
  const [latestBelow, setLatestBelow] = useState(false);
  const visiblePair = !!latestRound?.replies.A && !!latestRound.replies.B;
  const visibleTurn =
    latestRound?.independent === false
      ? (latestRound.replies.B?.turnId ?? latestRound.replies.A?.turnId)
      : undefined;
  const distanceToEnd = useCallback((dock: HTMLElement) => {
    const composer = section.current?.querySelector<HTMLElement>('.rd-composer');
    const inset = composer
      ? getComputedStyle(composer).bottom
      : getComputedStyle(dock).paddingBottom;
    const visibleBottom = dock.clientHeight - (parseFloat(inset) || 0);
    const position = end.current
      ? viewportOffset(dock, end.current.getBoundingClientRect().bottom)
      : visibleBottom;
    return position - visibleBottom + (composer?.offsetHeight ?? 0) + 8;
  }, []);
  const jumpToLatest = useCallback(() => {
    const dock = section.current?.closest<HTMLElement>('.dock-panel-body');
    if (!dock) return;
    followsLatest.current = true;
    const distance = distanceToEnd(dock);
    if (distance > 0) dock.scrollBy({ top: distance });
  }, [distanceToEnd]);
  const jumpToRound = (targetId: string) => {
    const panel = section.current;
    const dock = panel?.closest<HTMLElement>('.dock-panel-body');
    const target = panel?.ownerDocument.getElementById(targetId);
    if (!target || !panel?.contains(target) || !dock) return;
    followsLatest.current = false;
    const offset =
      (header.current?.offsetHeight ?? 0) +
      (dock.querySelector<HTMLElement>('.rd-panel-nav')?.offsetHeight ?? 0) +
      (parseFloat(getComputedStyle(dock).paddingTop) || 0) +
      8;
    dock.scrollBy({
      top: viewportOffset(dock, target.getBoundingClientRect().top) - offset,
    });
  };
  useLayoutEffect(() => {
    const panel = section.current;
    const dock = panel?.closest<HTMLElement>('.dock-panel-body');
    if (!panel || !dock) return;
    const latestIsBelow = () =>
      dock.scrollHeight > dock.clientHeight + 1 && distanceToEnd(dock) > 48;
    const observeScroll = () => {
      if (!dock.clientHeight) return;
      const below = latestIsBelow();
      followsLatest.current = !below;
      setLatestBelow(below);
    };
    observeScroll();
    // Expanding an original, typing in the sticky composer, or resizing the
    // window can bring the last message into view without a scroll event.
    const resize = new ResizeObserver(() => {
      if (dock.clientHeight) setLatestBelow(latestIsBelow());
    });
    resize.observe(panel);
    resize.observe(dock);
    dock.addEventListener('scroll', observeScroll, { passive: true });
    return () => {
      resize.disconnect();
      dock.removeEventListener('scroll', observeScroll);
    };
  }, [distanceToEnd, workUnitId]);
  useLayoutEffect(() => {
    if (followsLatest.current) jumpToLatest();
  }, [
    segment,
    latestRound?.generation,
    visiblePair,
    visibleTurn,
    showReview,
    reviewTurnId,
    jumpToLatest,
  ]);
  return { section, header, end, jumpToRound, jumpToLatest, latestBelow };
}

function conversationSegments(
  { dialogue, unit }: Pick<SidebarProcessProps, 'dialogue' | 'unit'>,
  stopped: boolean,
) {
  const supplements = unit.userMessages ?? [];
  const archives = new Map(unit.dialogueInterventions?.map((entry) => [entry.supplementId, entry]));
  const directedRounds = dialogue.directed
    ? [
        ...(unit.dialogueInterventions ?? []).flatMap((a) => [
          ...a.rounds,
          ...(a.interrupted ?? []),
        ]),
        ...dialogue.rounds.filter(
          (r) => r.replies.A || r.replies.B || (!stopped && !dialogue.directed?.routing),
        ),
      ].sort((a, b) => a.generation - b.generation)
    : [];
  const directedResults = dialogue.directed
    ? [
        ...(unit.dialogueInterventions ?? []).flatMap((a) => a.discussionResults ?? []),
        ...(dialogue.discussion?.results ?? []),
      ]
    : [];
  let cursor = 0;
  const throughGeneration = (end?: number) => {
    const start = cursor;
    while (
      end !== undefined &&
      cursor < directedRounds.length &&
      directedRounds[cursor]!.generation <= end
    )
      cursor++;
    return directedRounds.slice(start, cursor);
  };
  const directedPoints = dialogue.directed ? pairedPoints(directedRounds) : null;
  const resultMap = (items: DialogueDiscussionResult[]) =>
    new Map(items.map((result) => [result.exchangeGeneration, result]));
  const allResults = dialogue.directed ? resultMap(directedResults) : null;
  let completedBefore = 0;
  const segments = supplements.map((message, index) => {
    const archive = archives.get(message.id);
    const rounds = dialogue.directed
      ? throughGeneration(archive?.afterGeneration)
      : (archive?.rounds ?? []);
    const segment = {
      id: supplements[index - 1]?.id ?? 'initial',
      rounds,
      points: directedPoints ?? pairedPoints(rounds),
      results: allResults ?? resultMap(archive?.discussionResults ?? []),
      completedBefore: dialogue.directed ? 0 : dialogue.discussion ? completedBefore : undefined,
      review: archive?.verification,
      message,
    };
    completedBefore += archive?.discussionResults?.length ?? 0;
    return segment;
  });
  const currentSegment = supplements.at(-1)?.id ?? 'initial';
  const rounds = dialogue.directed ? directedRounds.slice(cursor) : dialogue.rounds;
  const current = {
    id: currentSegment,
    rounds,
    points: directedPoints ?? pairedPoints(rounds),
    results: allResults ?? resultMap(dialogue.discussion?.results ?? []),
    completedBefore: dialogue.discussion
      ? (dialogue.discussion.completedBeforeSupplement ?? 0)
      : undefined,
  };
  return { segments, current };
}

export function ReasoningSidebarProcess(props: SidebarProcessProps) {
  const { dialogue, unit, notice, onArtifact } = props;
  const id = useId();
  const stopped = ['FAILED', 'CANCELLED', 'STALE', 'RETURNED'].includes(unit.state);
  const timeline = useMemo(
    () => conversationSegments({ dialogue, unit }, stopped),
    [dialogue, unit, stopped],
  );
  const { segments, current } = timeline;
  const roundId = useCallback(
    (segment: string, round: DialogueRound) => `${id}-${segment}-${round.generation}`,
    [id],
  );
  const verification = dialogue.verification;
  const showReview =
    !!verification && (!!verification.result || dialogue.outcome?.kind === 'CONVERGED');
  const { section, header, end, jumpToRound, jumpToLatest, latestBelow } = useConversationScroll(
    unit.workUnitId,
    current.id,
    dialogue.rounds.at(-1),
    showReview,
    verification?.result?.turnId,
  );
  const language = locale();
  const entries = useMemo(
    () =>
      [...segments, current].flatMap((segment, index) =>
        segment.rounds.flatMap((round) => {
          const label = roundLabel(round, segment.completedBefore);
          if (!label) return [];
          const prefix =
            !dialogue.discussion && segments.length
              ? t('第 {value1} 段 · ', { value1: String(index + 1) })
              : '';
          return [{ id: roundId(segment.id, round), label: prefix + label }];
        }),
      ),
    [segments, current, dialogue.discussion, roundId, language],
  );
  return (
    <section className="rd-process" aria-label={t('双助手推理过程')} ref={section}>
      <div className="rd-process-header" ref={header}>
        <h3 className="rd-section-title">{t('讨论')}</h3>
        <div className="rd-process-navigation">
          {entries.length > 1 && (
            <select
              aria-label={t('跳到轮次')}
              value=""
              onChange={(event) => jumpToRound(event.target.value)}
            >
              <option value="" disabled>
                {t('跳到轮次')}
              </option>
              {entries.map((entry) => (
                <option key={entry.id} value={entry.id}>
                  {entry.label}
                </option>
              ))}
            </select>
          )}
          {latestBelow && (
            <button
              type="button"
              className="rd-artifact"
              onClick={() => {
                jumpToLatest();
                end.current?.focus({ preventScroll: true });
              }}
            >
              {t('回到最新讨论')} <Icon name="arrow-down" size={13} />
            </button>
          )}
        </div>
      </div>
      <DiscussionMessages
        timeline={timeline}
        roundId={roundId}
        stopped={stopped}
        staged={!!dialogue.directed?.intent?.stageGoal}
        verification={showReview ? verification : undefined}
        onArtifact={onArtifact}
      />
      {notice}
      <div
        className="rd-conversation-end"
        ref={end}
        role="group"
        aria-label={t('最新讨论')}
        tabIndex={-1}
      />
      <ConversationComposer
        {...props}
        onBeforeSubmit={jumpToLatest}
        consumerLabel={
          unit.consumer && unit.consumer.scopeId !== 'root' ? t('发起方') : t('主会话')
        }
      />
    </section>
  );
}

const DiscussionMessages = memo(function DiscussionMessages({
  timeline: { segments, current },
  roundId,
  stopped,
  staged,
  verification,
  onArtifact,
}: {
  timeline: ReturnType<typeof conversationSegments>;
  roundId: (segment: string, round: DialogueRound) => string;
  stopped: boolean;
  staged: boolean;
  verification: BilateralDialogueState['verification'];
  onArtifact: ArtifactAction;
}) {
  useInterfaceLanguage();
  const renderRounds = (segment: typeof current, archived: boolean) =>
    segment.rounds.map((round) => (
      <ConversationRound
        key={roundId(segment.id, round)}
        id={roundId(segment.id, round)}
        round={round}
        label={roundLabel(round, segment.completedBefore)}
        points={segment.points}
        result={segment.results.get(round.generation)}
        archived={archived}
        stopped={stopped}
        staged={staged}
      />
    ));
  return (
    <ol className="rd-conversation chat-composer-width" aria-label={t('推理消息')}>
      {segments.flatMap((segment) => [
        ...renderRounds(segment, true),
        ...(segment.review
          ? [
              <VerificationMessage
                key={`${segment.id}-review`}
                question={segment.review.question}
                result={segment.review}
                onArtifact={onArtifact}
              />,
            ]
          : []),
        <li key={segment.message.id} className="rd-conversation-turn">
          <article
            className="rd-message chat-message from-user"
            data-speaker="user"
            aria-label={t('你的补充')}
          >
            <div className="rd-message-body">
              <ReasoningMessageContent text={segment.message.text} />
            </div>
          </article>
        </li>,
      ])}
      {renderRounds(current, false)}
      {verification && (
        <VerificationMessage
          question={verification.question}
          result={verification.result}
          stopped={stopped}
          onArtifact={onArtifact}
        />
      )}
    </ol>
  );
});
