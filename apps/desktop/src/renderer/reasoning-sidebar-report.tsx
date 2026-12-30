import { t } from './i18n.js';
import { useState, type ReactNode } from 'react';
import {
  usesDialogueEvidence,
  type DialogueClaimCheck,
} from '../../../../packages/contracts/src/reasoning-dialogue.js';
import type {
  DialogueReceipt,
  DialogueReport,
  DialogueRound,
} from '../../../../packages/contracts/src/reasoning-dialogue.js';
import { ChatContent } from './features/chat/chat-content.js';
import { Icon } from './icons.js';
import { ReasoningAnswerDisclosure } from './reasoning-answer-disclosure.js';

type Point = DialogueReport['points'][number];
type Reply = DialogueReport['replies'][number];
type OpenArtifact = (hash: string) => void;

const dispositions: Record<Reply['disposition'], string> = {
  ACCEPT: '接受',
  PARTIAL: '部分接受',
  RETAIN: '保留判断',
  DEFER: '暂未裁定',
};

const kindLabels: Record<NonNullable<Point['kind']>, string> = {
  route: '候选路线',
  finding: '发现',
  objection: '异议',
  assumption: '前提',
  no_gain: '未发现新依据',
};

function Disclosure({
  label,
  count,
  className = '',
  children,
}: {
  label: string;
  count?: number;
  className?: string;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <details
      className={`rd-disclosure ${className}`.trim()}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>
        <span>{label}</span>
        {count !== undefined && <span className="rd-count">{count}</span>}
        <Icon name="chevron-down" size={14} />
      </summary>
      {open && children}
    </details>
  );
}

function ArtifactButton({
  hash,
  onArtifact,
  children,
}: {
  hash: string;
  onArtifact: OpenArtifact;
  children: ReactNode;
}) {
  return (
    <button type="button" className="rd-artifact" onClick={() => onArtifact(hash)}>
      {children}
      <Icon name="external" size={12} />
    </button>
  );
}

function CheckEvidence({ checks }: { checks: DialogueClaimCheck[] }) {
  return (
    <Disclosure label={t('核查依据')}>
      <ul className="rd-report-list">
        {checks.map((c, i) => (
          <li key={i}>
            <ChatContent text={[c.probe, c.observed, c.consequence].join('\n\n')} />
            {c.witness?.kind === 'CALCULATION' && (
              <span className="rd-point-meta">
                {t('算术已复算 ·')} {c.witness.operands.join(t('，'))} → {c.witness.result}
              </span>
            )}
            {c.witness?.kind === 'QUOTE' && (
              <blockquote title={t('已与本席读到的原文逐字核对')}>{c.witness.text}</blockquote>
            )}
            {c.sources?.map((source) => (
              <code key={source}>{source}</code>
            ))}
          </li>
        ))}
      </ul>
    </Disclosure>
  );
}

function PointReplies({ replies }: { replies: Reply[] }) {
  return (
    <ul className="rd-point-replies">
      {replies.map((reply) => (
        <li key={`${reply.turnId}:${reply.target}`}>
          <div className="rd-point-meta">
            <span className="rd-badge" data-disposition={reply.disposition}>
              {t(dispositions[reply.disposition]!)}
            </span>
          </div>
          <div className="rd-point-body">
            <ChatContent text={reply.reason} />
            {reply.checks && <CheckEvidence checks={reply.checks} />}
          </div>
        </li>
      ))}
    </ul>
  );
}

function ReportPoint({
  point,
  replies,
  receipt,
}: {
  point: Point;
  replies: Reply[];
  receipt: DialogueReceipt | undefined;
}) {
  const sources = [...new Set(point.sources)];
  const answer =
    receipt?.artifactHash === point.artifactHash && receipt.seat === point.seat
      ? receipt.answer
      : null;
  return (
    <article className="rd-point" data-point-status={point.status}>
      <div className="rd-point-meta">
        <span className="rd-badge">
          {point.kind && `${t(kindLabels[point.kind]!)} · `}
          {point.basis}
        </span>
      </div>
      <div className="rd-point-body">
        <ChatContent text={point.text} />
        {point.result &&
          !point.text.includes(
            [point.result.value, point.result.unit].filter(Boolean).join(' '),
          ) && <strong>{[point.result.value, point.result.unit].filter(Boolean).join(' ')}</strong>}
        {point.challenge && <CheckEvidence checks={[point.challenge]} />}
      </div>
      {point.alternative && (
        <div className="rd-conditions">
          <strong>{point.alternative.mechanism}</strong>
          <ChatContent text={point.alternative.tradeoff} />
        </div>
      )}
      {point.conditions.length > 0 && (
        <dl className="rd-report-scope">
          <dt>{point.kind === 'no_gain' ? t('覆盖范围') : t('适用条件')}</dt>
          {point.conditions.map((condition, index) => (
            <dd key={index}>{condition}</dd>
          ))}
        </dl>
      )}
      {replies.length > 0 &&
        (point.status === 'UNRESOLVED' ||
        replies.some((reply) => reply.disposition === 'RETAIN') ? (
          <PointReplies replies={replies} />
        ) : (
          <Disclosure className="rd-point-responses" label={t('双方回应')} count={replies.length}>
            <PointReplies replies={replies} />
          </Disclosure>
        ))}
      {answer && <ReasoningAnswerDisclosure answer={answer} preview={point.text} />}
      {sources.length > 0 && (
        <Disclosure className="rd-sources" label={t('引用来源')} count={sources.length}>
          <ul>
            {sources.map((source) => (
              <li key={source}>
                <code>{source}</code>
              </li>
            ))}
          </ul>
        </Disclosure>
      )}
    </article>
  );
}

function ReportPoints({
  points,
  replies,
  receipts,
}: {
  points: Point[];
  replies: Map<string, Reply[]>;
  receipts: ReadonlyMap<string, DialogueReceipt>;
}) {
  return (
    <div className="rd-point-list">
      {points.map((point) => (
        <ReportPoint
          key={point.ref}
          point={point}
          replies={replies.get(point.ref) ?? []}
          receipt={receipts.get(point.turnId)}
        />
      ))}
    </div>
  );
}

function ReportVerification({
  result,
  onArtifact,
}: {
  result: NonNullable<DialogueReport['verification']>;
  onArtifact: OpenArtifact;
}) {
  return (
    <section className="rd-section">
      <h3 className="rd-section-title">
        {t('独立核查')}
        {result.result === 'NEEDS_INPUT' && <span className="rd-badge">{t('待补充')}</span>}
      </h3>
      <div className="rd-point rd-verification">
        <p className="rd-verification-question">{result.question}</p>
        <div className="rd-point-body">
          <ChatContent text={result.summary} />
        </div>
        {result.points.length > 0 && (
          <Disclosure label={t('核查记录')} count={result.points.length}>
            <ul>
              {result.points.map((point) => (
                <li key={point.id}>
                  <div className="rd-point-body">
                    <ChatContent text={point.text} />
                  </div>
                  {point.conditions.length > 0 && (
                    <p className="rd-conditions">{point.conditions.join(' · ')}</p>
                  )}
                </li>
              ))}
            </ul>
          </Disclosure>
        )}
        <ArtifactButton hash={result.artifactHash} onArtifact={onArtifact}>
          {t('查看核查原件')}
        </ArtifactButton>
      </div>
    </section>
  );
}

function pairedReceipts(rounds: readonly DialogueRound[]) {
  const receipts = new Map<string, DialogueReceipt>();
  for (const {
    replies: { A, B },
  } of rounds) {
    if (!A || !B) continue;
    receipts.set(A.turnId, A);
    receipts.set(B.turnId, B);
  }
  return receipts;
}

function reviewedNumericSummary(report: DialogueReport) {
  const stage = report.stage!;
  const [item] = stage.proposal.items;
  if (
    report.completion !== 'CONVERGED' ||
    stage.state !== 'READY' ||
    stage.review?.readiness !== 'READY' ||
    stage.proposal.actionKind !== 'REVIEW' ||
    report.intent?.stageGoal !== 'EVALUATION' ||
    report.intent.requirements.length !== 1 ||
    stage.proposal.items.length !== 1 ||
    item?.status !== 'ANSWERED' ||
    !item.resultRef ||
    !report.intent.numericRequirements?.includes(item.requirement) ||
    !item.refs.includes(item.resultRef) ||
    !report.accepted?.includes(item.resultRef)
  )
    return;
  const point = report.points.find((p) => p.ref === item.resultRef);
  if (
    point?.kind === 'finding' &&
    point.status === 'CURRENT' &&
    point.addresses?.includes(item.requirement) &&
    point.result
  )
    return `${report.intent.subject}：${[point.result.value, point.result.unit].filter(Boolean).join(' ')}`;
}

function StageResult({ report }: { report: DialogueReport }) {
  const stage = report.stage!;
  const { proposal, review } = stage;
  const conditions = [
    ...proposal.reservations,
    ...(review?.reservations ?? []),
    ...(stage.pendingReservations ?? []),
  ];
  const distinct = new Map(conditions.map((r) => [JSON.stringify([r.ref, r.impact, r.reason]), r]));
  const numericSummary =
    !conditions.length && !report.unresolved.length ? reviewedNumericSummary(report) : undefined;
  return (
    <section className="rd-section rd-report-lead">
      <h3 className="rd-section-title">
        {proposal.actionKind === 'REVIEW'
          ? t('评价结果')
          : stage.state === 'UNCONFIRMED'
            ? t('待确认的下一步')
            : t('下一步')}
      </h3>
      <ChatContent text={numericSummary ?? proposal.nextStep} />
      {stage.unreadOffer && (
        <p className="rd-conditions">
          {t('对方已收到提案文本的')} {stage.unreadOffer.seen} / {stage.unreadOffer.total}{' '}
          {t('个字符。')}
        </p>
      )}
      <dl className="rd-report-scope">
        <dt>{t('适用范围')}</dt>
        <dd>
          <ChatContent text={proposal.use} />
        </dd>
      </dl>
      {numericSummary && (
        <Disclosure label={t('提案原文')}>
          <ChatContent text={proposal.nextStep} />
        </Disclosure>
      )}
      {proposal.comparison && (
        <Disclosure label={t('路线在什么情形下不同')}>
          <ChatContent text={proposal.comparison.scenario} />
          <dl className="rd-conditions">
            {proposal.comparison.routes.map(({ ref, implication }) => (
              <div key={ref}>
                <dt>
                  {report.points.find((point) => point.ref === ref)?.alternative?.mechanism ?? ref}
                </dt>
                <dd>
                  <ChatContent text={implication} />
                </dd>
              </div>
            ))}
          </dl>
        </Disclosure>
      )}
      {proposal.experiment && (
        <Disclosure label={t('比较判据')}>
          <dl className="rd-conditions">
            <dt>{t('观察')}</dt>
            <dd>
              <ChatContent text={proposal.experiment.observation} />
            </dd>
            <dt>{t('第一种结果')}</dt>
            <dd>
              <ChatContent text={proposal.experiment.ifFirst} />
            </dd>
            <dt>{t('第二种结果')}</dt>
            <dd>
              <ChatContent text={proposal.experiment.ifSecond} />
            </dd>
            <dt>{t('仍难区分时')}</dt>
            <dd>
              <ChatContent text={proposal.experiment.inconclusive} />
            </dd>
          </dl>
        </Disclosure>
      )}
      {distinct.size > 0 && (
        <Disclosure label={t('保留意见')} count={distinct.size}>
          <ul className="rd-report-list">
            {[...distinct.entries()].map(([key, r]) => (
              <li key={key}>
                <strong>
                  {r.impact === 'BLOCKS_ACTION'
                    ? t('影响下一步')
                    : r.impact === 'LIMITS_CONCLUSION'
                      ? t('限定结论')
                      : t('可后查')}
                </strong>
                <ChatContent text={r.reason} />
              </li>
            ))}
          </ul>
        </Disclosure>
      )}
      {review && (
        <Disclosure label={t('复核意见')}>
          <ChatContent text={review.reason} />
        </Disclosure>
      )}
    </section>
  );
}

function groupReportPoints(report: DialogueReport) {
  const finalTurns = new Set(report.decisions.map((decision) => decision.turnId));
  const replies = new Map<string, Reply[]>();
  for (const reply of report.replies) {
    const list = replies.get(reply.target) ?? [];
    list.push(reply);
    replies.set(reply.target, list);
  }
  const disputed = report.points.filter(
    (point) =>
      point.status === 'UNRESOLVED' ||
      (!usesDialogueEvidence(report.version) &&
        replies
          .get(point.ref)
          ?.some((reply) => finalTurns.has(reply.turnId) && reply.disposition === 'RETAIN')),
  );
  const disputedRefs = new Set(disputed.map((point) => point.ref));
  const current = report.points.filter(
    (point) => point.status === 'CURRENT' && !disputedRefs.has(point.ref),
  );
  const conclusions = current.filter(
    (point) => point.kind !== 'objection' && point.kind !== 'assumption',
  );
  const finalConclusions = conclusions.filter((point) => finalTurns.has(point.turnId));
  const shared = report.discussionResults?.at(-1);
  const staged = !!report.intent?.stageGoal;
  const action = report.stage?.proposal.actionKind;
  const stageRefs = new Set(report.stage?.proposal.items.flatMap((item) => item.refs));
  const spotlight =
    action && action !== 'APPLY'
      ? report.points.filter((point) => stageRefs.has(point.ref))
      : staged
        ? report.points.filter((point) => report.accepted?.includes(point.ref))
        : shared
          ? report.points.filter((point) => shared.agreedRefs.includes(point.ref))
          : (finalConclusions.length > 0 ? finalConclusions : conclusions).slice(0, 4);
  const spotlightRefs = new Set(spotlight.map((point) => point.ref));
  const other = current.filter((point) => !spotlightRefs.has(point.ref));
  const unreviewed = report.points.filter(
    (point) =>
      point.status === 'UNREVIEWED' &&
      !disputedRefs.has(point.ref) &&
      !spotlightRefs.has(point.ref),
  );
  const addressed = report.points.filter(
    (point) =>
      point.status === 'ADDRESSED' && !disputedRefs.has(point.ref) && !spotlightRefs.has(point.ref),
  );
  const displayedReasons = new Set(
    disputed.flatMap((point) => (replies.get(point.ref) ?? []).map((reply) => reply.reason)),
  );
  const unresolved = report.unresolved.filter((item) => !displayedReasons.has(item));
  return {
    replies,
    disputed,
    other,
    addressed,
    unreviewed,
    unresolved,
    spotlight,
    shared,
    staged,
    action,
  };
}

export function ReasoningSidebarReport({
  report,
  reportHash,
  rounds,
  onArtifact,
}: {
  report: DialogueReport;
  reportHash: string;
  rounds: readonly DialogueRound[];
  onArtifact: OpenArtifact;
}) {
  const receipts = pairedReceipts(rounds);
  const {
    replies,
    disputed,
    other,
    addressed,
    unreviewed,
    unresolved,
    spotlight,
    shared,
    staged,
    action,
  } = groupReportPoints(report);
  const showPoints = (points: Point[]) => (
    <ReportPoints points={points} replies={replies} receipts={receipts} />
  );
  if (report.unreviewedInputs)
    return (
      <div className="rd-report">
        <p>{report.unresolved[0]}</p>
        <Disclosure
          label={t('待复核的补充')}
          count={report.unreviewedInputs.length}
          className="rd-section"
        >
          {report.unreviewedInputs.map((item) => (
            <article className="rd-point" key={item.id}>
              <ChatContent text={report.supplements![item.supplementIndex]!} />
            </article>
          ))}
        </Disclosure>
      </div>
    );
  return (
    <div className="rd-report">
      {report.stage && <StageResult report={report} />}
      {spotlight.length > 0 && (
        <section className="rd-section">
          <h3 className="rd-section-title">
            {action === 'COMPARE'
              ? t('候选路线')
              : action === 'EXPERIMENT'
                ? t('实验所据观点')
                : action === 'REVIEW'
                  ? t('评价依据')
                  : staged
                    ? t('已核查的判断')
                    : shared
                      ? t('共同结论')
                      : t('主要结论')}
          </h3>
          {showPoints(spotlight)}
        </section>
      )}
      {(disputed.length > 0 || unresolved.length > 0) && (
        <section className="rd-section">
          <h3 className="rd-section-title">{t('分歧与待验证项')}</h3>
          {disputed.length > 0 && showPoints(disputed)}
          {unresolved.length > 0 && (
            <ul className="rd-report-list">
              {unresolved.map((item, index) => (
                <li key={index}>{item}</li>
              ))}
            </ul>
          )}
        </section>
      )}
      {report.nextSteps.length > 0 && (
        <section className="rd-section">
          <h3 className="rd-section-title">{t('后续建议')}</h3>
          <ul className="rd-report-list">
            {report.nextSteps.map((step, index) => (
              <li key={index}>{step}</li>
            ))}
          </ul>
        </section>
      )}
      {report.verification && (
        <ReportVerification result={report.verification} onArtifact={onArtifact} />
      )}
      <Disclosure className="rd-section" label={t('双方最终判断')} count={report.decisions.length}>
        <div className="rd-decisions">
          {report.decisions.map((decision) => (
            <article key={decision.seat} className="rd-point">
              <div className="rd-point-body">
                <ChatContent text={decision.summary} />
              </div>
            </article>
          ))}
        </div>
      </Disclosure>
      {other.length > 0 && (
        <Disclosure className="rd-section" label={t('其他观察与前提')} count={other.length}>
          {showPoints(other)}
        </Disclosure>
      )}
      {unreviewed.length > 0 && (
        <Disclosure className="rd-section" label={t('尚未比较的观点')} count={unreviewed.length}>
          {showPoints(unreviewed)}
        </Disclosure>
      )}
      {addressed.length > 0 && (
        <Disclosure className="rd-section" label={t('已回应的讨论')} count={addressed.length}>
          {showPoints(addressed)}
        </Disclosure>
      )}
      <footer className="rd-report-footer">
        <ArtifactButton hash={reportHash} onArtifact={onArtifact}>
          {t('查看报告原文')}
        </ArtifactButton>
      </footer>
    </div>
  );
}
