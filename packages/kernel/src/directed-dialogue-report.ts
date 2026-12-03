import {
  usesDialogueEvidence,
  type DialogueReport,
  type BilateralDialogueState,
} from '../../contracts/src/reasoning-dialogue.js';

import type { DirectedAssessment } from './directed-dialogue.js';
import { changesDeliverable, representativeRoutes } from './directed-dialogue-evidence.js';

export const fullDialogueReportBytes = 16_384;

export function reportStageReservations(stage: NonNullable<DialogueReport['stage']>) {
  return [
    ...stage.proposal.reservations,
    ...(stage.review?.reservations ?? []),
    ...(stage.pendingReservations ?? []),
  ];
}

/** Only published points in the unresolved scope can be cited in a final receipt. */
export function unresolvedStageRefs(
  report: DialogueReport,
  stage: NonNullable<DialogueReport['stage']>,
) {
  const eligible = new Set([
    ...reportStageReservations(stage).map((entry) => entry.ref),
    ...stage.proposal.items
      .filter((item) => stage.state === 'UNCONFIRMED' || item.status === 'DEFERRED')
      .flatMap((item) => item.refs),
  ]);
  return new Set(
    report.points
      .filter((point) => eligible.has(point.ref) || point.status === 'UNRESOLVED')
      .map((point) => point.ref),
  );
}

type ReportAssessment = Pick<
  DirectedAssessment,
  | 'ledger'
  | 'intent'
  | 'allReceipts'
  | 'thisRound'
  | 'exchanges'
  | 'supported'
  | 'accepted'
  | 'openChecks'
  | 'full'
  | 'diversity'
  | 'notes'
  | 'unresolved'
  | 'ready'
  | 'stage'
>;

export function sealDirectedReport(
  state: BilateralDialogueState,
  question: string,
  assessment: ReportAssessment,
  limitReason: DialogueReport['limitReason'],
): DialogueReport {
  const {
    ledger,
    intent,
    allReceipts,
    thisRound,
    exchanges,
    accepted,
    supported,
    openChecks,
    full,
    diversity,
    notes,
    unresolved,
    ready,
  } = assessment;
  const evidenceRequired = usesDialogueEvidence(state.version);
  const stage = assessment.stage;
  const maximum = state.discussion!.maximumRounds;
  const report: DialogueReport = {
    version: state.version,
    completion: ready ? 'CONVERGED' : 'LIMITED',
    ...(limitReason && maximum !== undefined ? { limitReason } : {}),
    purpose: state.purpose,
    question,
    intent,
    topicVersion: state.directed!.topicVersion,
    accepted,
    ...(stage ? { stage } : {}),
    decisions: exchanges.map((r) => ({
      seat: r.seat,
      turnId: r.turnId,
      summary: r.answer.proposal.frontier.summary,
    })),
    snapshots: state.rounds.flatMap((r) =>
      r.snapshotHash && r.replies.A && r.replies.B
        ? [
            {
              round: r.round,
              generation: r.generation,
              snapshotHash: r.snapshotHash,
              turns: { A: r.replies.A.turnId, B: r.replies.B.turnId },
            },
          ]
        : [],
    ),
    points: ledger.points.map((p) => ({
      ...p,
      status: ledger.objections.includes(p)
        ? 'UNRESOLVED'
        : accepted.includes(p.ref)
          ? 'CURRENT'
          : ledger.current.includes(p) && !ledger.addressed.has(p.ref)
            ? 'UNREVIEWED'
            : 'ADDRESSED',
    })),
    replies: allReceipts.flatMap((r) =>
      r.answer.replies.map((p) => ({
        ...p,
        seat: r.seat,
        turnId: r.turnId,
        artifactHash: r.artifactHash,
      })),
    ),
    unresolved,
    nextSteps: [
      ...new Set([
        ...exchanges.flatMap((r) => r.answer.proposal.frontier.nextSteps),
        ...(evidenceRequired
          ? [
              ...notes,
              ...thisRound.flatMap((r) =>
                r.answer.followUps.filter((f) => !changesDeliverable(f)).map((f) => f.check),
              ),
              ...ledger.current
                .filter((p) => p.kind === 'objection' && !p.challenge)
                .map((p) => p.text),
            ]
          : []),
      ]),
    ],
    discussionResults: state.discussion!.results,
  };
  if (limitReason && maximum !== undefined) {
    report.unresolved = [...new Set([...unresolved, ...ledger.pendingReview.map((p) => p.text)])];
    if (evidenceRequired)
      report.unresolved.push(
        ...new Set(
          exchanges.flatMap((r) =>
            r.answer.points.some((p) => p.kind === 'no_gain')
              ? r.answer.proposal.frontier.unresolved
              : [],
          ),
        ),
      );
    report.nextSteps = [...new Set(openChecks.map((f) => f.check).concat(report.nextSteps))];
    if (limitReason === 'ROUND_LIMIT')
      report.unresolved.unshift(
        stage?.state === 'CONDITIONAL'
          ? `已达到 ${maximum} 轮上限，原题仍有待核实的条件。`
          : `已达到 ${maximum} 轮上限，双方尚未完成确认。`,
      );
    if (limitReason === 'CALL_ALLOWANCE')
      report.unresolved.unshift('剩余调用额度不足以再完成一轮。');
    if (limitReason === 'BUDGET') report.unresolved.unshift('剩余费用额度不足以再完成一轮。');
  }
  if (stage && limitReason) {
    const deferred = new Map(
      stage.proposal.items
        .filter((i) => i.status === 'DEFERRED')
        .map((i) => [i.requirement, i.reason]),
    );
    for (const [index, requirement] of intent.requirements.entries()) {
      const id = 'q' + (index + 1);
      if (deferred.has(id)) {
        const reason = deferred.get(id);
        report.unresolved.push(
          reason ? (requirement + ' · ' + reason).slice(0, 8192) : requirement,
        );
      }
    }
    if (stage.state === 'CONDITIONAL' && !deferred.size) report.unresolved.push(intent.deliverable);
    if (stage.state === 'UNCONFIRMED' && !report.unresolved.length)
      report.unresolved.push('所提下一步仍待确认。');
  }
  if (!stage && intent.stageGoal && limitReason)
    report.unresolved.push('本轮没有经双方核查的阶段提案。');
  if (!stage && limitReason && state.purpose === 'EXPLORE' && !diversity)
    report.unresolved.push('现有证据支持的不同可行路线少于两条。');
  if (!stage && limitReason && !full) {
    if (evidenceRequired) {
      for (const [i, requirement] of intent.requirements.entries()) {
        if (!supported.some((p) => p.addresses?.includes('q' + (i + 1))))
          report.unresolved.push(('缺少经对方核查且可交付的回答 · ' + requirement).slice(0, 8192));
      }
    } else report.unresolved.push('仍有原题要求缺少双方确认的回答。');
  }
  if (!stage && limitReason && !report.unresolved.length)
    report.unresolved.push(
      '双方尚未确认可以交付的版本，现有材料也没有给出能区分判断的下一项核查。',
    );
  return report;
}

function projectReportEvidence(report: DialogueReport, short: (s: string) => string) {
  const stage = report.stage;
  const evidenceRequired = usesDialogueEvidence(report.version);
  const accepted = new Set(report.accepted);
  const supported = report.points.filter((p) => accepted.has(p.ref));
  const selected = new Set<DialogueReport['points'][number]>();
  const stageRefs = new Set([
    ...(stage?.proposal.items.flatMap((item) => item.refs) ?? []),
    ...(stage?.proposal.reservations.map((item) => item.ref) ?? []),
    ...(stage?.review?.reservations.map((item) => item.ref) ?? []),
    ...(stage?.pendingReservations?.map((item) => item.ref) ?? []),
  ]);
  if (stage) {
    const byRef = new Map(report.points.map((p) => [p.ref, p]));
    const ordered = [
      ...stage.proposal.items.flatMap((item) => item.refs.slice(0, 1)),
      ...[
        ...stage.proposal.reservations,
        ...(stage.review?.reservations ?? []),
        ...(stage.pendingReservations ?? []),
      ]
        .filter((r) => r.impact === 'BLOCKS_ACTION')
        .map((r) => r.ref),
      ...stageRefs,
    ];
    for (const ref of ordered) {
      if (selected.size >= 16) break;
      const point = byRef.get(ref);
      if (point) selected.add(point);
    }
  }
  for (const [i] of (report.intent?.requirements ?? []).entries()) {
    const found = supported.find((p) => p.addresses?.includes('q' + (i + 1)));
    if (found) selected.add(found);
  }
  const mechanisms = new Set<string>();
  if (evidenceRequired && report.purpose === 'EXPLORE')
    for (const p of representativeRoutes(supported, stage?.proposal.comparison)) selected.add(p);
  for (const p of supported) {
    if (p.alternative && !mechanisms.has(p.alternative.mechanism) && selected.size < 16) {
      selected.add(p);
      mechanisms.add(p.alternative.mechanism);
    }
  }
  const remaining = evidenceRequired
    ? [
        ...report.points.filter((p) => p.status === 'UNRESOLVED'),
        ...report.points.filter((p) => p.status === 'UNREVIEWED'),
      ]
    : report.points;
  for (const p of remaining) {
    if (selected.size >= 16) break;
    if (p.status === 'UNREVIEWED' || p.status === 'UNRESOLVED') selected.add(p);
  }
  const points = [...selected].map((p) => ({
    ...p,
    text: short(p.text),
    conditions: p.conditions.slice(0, 3).map(short),
    ...(p.alternative
      ? {
          alternative: {
            mechanism: short(p.alternative.mechanism),
            tradeoff: short(p.alternative.tradeoff),
          },
        }
      : {}),
  }));
  const refs = points.filter((p) => accepted.has(p.ref)).map((p) => p.ref);
  const evidence: DialogueReport['replies'] = [];
  if (evidenceRequired) {
    const seen = new Set<string>();
    const projected = new Set(points.map((p) => p.ref));
    for (const reply of [...report.replies].reverse()) {
      if (stage && !projected.has(reply.target)) continue;
      if (
        !stageRefs.has(reply.target) &&
        (reply.disposition !== 'ACCEPT' || !refs.includes(reply.target))
      )
        continue;
      const checks = reply.checks?.filter((c) => {
        const key = JSON.stringify([
          reply.target,
          c.requirement,
          ...(stageRefs.has(reply.target) ? [reply.seat, reply.disposition, c.method] : []),
        ]);
        if (seen.has(key) || (stage && seen.size >= 32)) return false;
        seen.add(key);
        return true;
      });
      if (checks?.length)
        evidence.push({
          ...reply,
          reason: short(reply.reason),
          checks: checks.map((c) => ({
            ...c,
            probe: short(c.probe),
            observed: short(c.observed),
            consequence: short(c.consequence),
          })),
        });
    }
  }
  return { evidence, refs, points };
}

/** Locate the exact reviewable terms in the canonical UTF-16 string used by readDialogueReport. */
function indexStageTerms(stage: NonNullable<DialogueReport['stage']>, original: string) {
  const member = (key: string, start: number) => {
    const token = JSON.stringify(key) + ':';
    return original.indexOf(token, start) + token.length;
  };
  const start = member('stage', 0);
  return {
    state: stage.state,
    stage: start,
    proposal: member('proposal', start),
    ...(stage.review ? { review: member('review', start) } : {}),
    ...(stage.pendingReservations?.length
      ? { pendingReservations: member('pendingReservations', start) }
      : {}),
    ...(stage.unreadOffer ? { unreadOffer: stage.unreadOffer } : {}),
    ...(stage.readRequestTurnId
      ? {
          interruptedRead: {
            offerTurnId: stage.offerTurnId,
            ...(stage.reviewTurnId ? { reviewTurnId: stage.reviewTurnId } : {}),
            readRequestTurnId: stage.readRequestTurnId,
          },
        }
      : {}),
  };
}

export function indexUnreviewedInputs(report: DialogueReport, original: string) {
  if (!report.unreviewedInputs || !report.supplements) return undefined;
  const key = '"supplements":[';
  let start = original.indexOf(key) + key.length;
  const offsets = report.supplements.map((text) => {
    const end = start + JSON.stringify(text).length;
    const position = { start, end };
    start = end + 1;
    return position;
  });
  return report.unreviewedInputs.map(({ id, supplementIndex }) => ({
    id,
    ...offsets[supplementIndex]!,
  }));
}

/** Keep the durable report intact. Long reports expose an overview and pages of that exact artifact. */
export function projectDirectedReport(
  report: DialogueReport,
  original: string,
  requestedOffset?: number,
) {
  if (
    Buffer.byteLength(original, 'utf8') <= fullDialogueReportBytes &&
    requestedOffset === undefined
  )
    return { report };
  const stage = report.stage;
  const short = (s: string) => {
    const characters = Array.from(s);
    return stage && characters.length > 256
      ? characters.slice(0, 255).join('') + '…'
      : characters.slice(0, 256).join('');
  };
  const { evidence, refs, points } = projectReportEvidence(report, short);
  const longStage = !!stage && Buffer.byteLength(JSON.stringify(stage)) > 16384;
  const pending = stage?.pendingReservations ?? [];
  // Every recalled page includes the overview. Keep a long history of pending objections
  // in the original, with the action blockers first in the excerpt.
  const compactPending = longStage
    ? [
        ...pending.filter((r) => r.impact === 'BLOCKS_ACTION'),
        ...pending.filter((r) => r.impact !== 'BLOCKS_ACTION'),
      ].slice(0, 12)
    : pending;
  const omittedPending = pending.length - compactPending.length;
  const compact: DialogueReport = {
    ...report,
    ...(stage && longStage
      ? {
          stage: {
            ...stage,
            proposal: {
              ...stage.proposal,
              reservations: stage.proposal.reservations.map((r) => ({
                ...r,
                reason: short(r.reason),
              })),
            },
            ...(stage.review
              ? {
                  review: {
                    ...stage.review,
                    reason: short(stage.review.reason),
                    reservations: stage.review.reservations.map((r) => ({
                      ...r,
                      reason: short(r.reason),
                    })),
                  },
                }
              : {}),
            ...(stage.pendingReservations
              ? {
                  pendingReservations: compactPending.map((r) => ({
                    ...r,
                    reason: short(r.reason),
                  })),
                }
              : {}),
          },
        }
      : {}),
    accepted: refs,
    points,
    replies: evidence,
    snapshots: [],
    decisions: report.decisions.map((d) => ({ ...d, summary: short(d.summary) })),
    discussionResults: (report.discussionResults ?? [])
      .slice(-1)
      .map((r) => ({ ...r, agreedRefs: refs })),
    unresolved: [
      ...(omittedPending > 0 ? [`原件另有 ${omittedPending} 项待回应的保留意见。`] : []),
      ...report.unresolved.slice(0, 12).map(short),
    ],
    nextSteps: report.nextSteps.slice(0, 8).map(short),
    supplements: (report.supplements ?? []).map((text) => {
      const characters = Array.from(text);
      return characters.length > 256 ? characters.slice(0, 255).join('') + '…' : text;
    }),
  };
  let offset = Math.min(requestedOffset ?? 0, original.length);
  if (offset > 0 && offset < original.length && /[\uDC00-\uDFFF]/.test(original[offset]!)) offset--;
  let end = requestedOffset === undefined ? 0 : Math.min(offset + 2048, original.length);
  if (end > offset && end < original.length && /[\uD800-\uDBFF]/.test(original[end - 1]!)) end--;
  let overview = compact;
  let stageIndex;
  if (
    stage &&
    ((longStage && stage.state !== 'UNCONFIRMED') ||
      Buffer.byteLength(JSON.stringify(compact)) > 16384)
  ) {
    stageIndex = indexStageTerms(stage, original);
    // Do not publish truncated terms as an adoptable stage. The parent can go straight
    // to the original proposal/review, and its receipt is checked against the full artifact.
    overview = {
      version: report.version,
      purpose: report.purpose,
      question: short(report.question),
      ...(report.completion ? { completion: report.completion } : {}),
      ...(report.limitReason ? { limitReason: report.limitReason } : {}),
      ...(report.topicVersion ? { topicVersion: report.topicVersion } : {}),
      ...(report.intent
        ? {
            intent: {
              ...report.intent,
              subject: short(report.intent.subject),
              deliverable: short(report.intent.deliverable),
              requirements: report.intent.requirements.map(
                (r, i) => 'q' + (i + 1) + ' · ' + short(r),
              ),
            },
          }
        : {}),
      decisions: compact.decisions,
      snapshots: [],
      points: [],
      replies: [],
      unresolved: compact.unresolved.slice(0, 3),
      nextSteps: [
        stage.state === 'UNCONFIRMED'
          ? '待确认提案 · ' + short(stage.proposal.nextStep)
          : short(stage.proposal.nextStep),
        '适用范围 · ' + short(stage.proposal.use),
      ],
    };
  }
  return {
    report: overview,
    page: {
      offset,
      total: original.length,
      nextOffset: end < original.length ? end : null,
      content: requestedOffset === undefined ? '' : original.slice(offset, end),
      ...(stageIndex ? { stageIndex } : {}),
      ...(report.unreviewedInputs
        ? { supplementIndex: indexUnreviewedInputs(report, original) }
        : {}),
    },
  };
}
