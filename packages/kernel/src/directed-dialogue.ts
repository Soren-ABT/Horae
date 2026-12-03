import { sealDirectedReport } from './directed-dialogue-report.js';
import {
  assessStage,
  currentStageOffer,
  stageReservations,
  unreadStageOffer,
  validateStage,
} from './directed-dialogue-stage.js';
import { createHash } from 'node:crypto';
import { canonicalJson, HoraeError } from '../../contracts/src/index.js';
import {
  DirectedDialogueVersion,
  usesDialogueEvidence,
  ReasoningDiscussionCallsPerRound,
} from '../../contracts/src/reasoning-dialogue.js';
import {
  alreadyTested,
  changesDeliverable,
  checkStillApplies,
  checkText,
  isDeliverable,
  validateClaimChecks,
} from './directed-dialogue-evidence.js';
import type {
  BilateralDialogueState,
  DialogueAnswer,
  DialogueReceipt,
  DialogueSeat,
  DialogueReport,
} from '../../contracts/src/reasoning-dialogue.js';

import {
  claimKey,
  directedLedger,
  hasRouteDiversity,
  normalized,
  refOf,
  seats,
  substanceKey,
  uniqueClaims,
  visibleDirectedReceipts,
} from './directed-dialogue-ledger.js';

export { directedLedger, visibleDirectedReceipts } from './directed-dialogue-ledger.js';

const invalid = (reason: string): never => {
  throw new HoraeError('REASONING_DIALOGUE_INVALID', reason);
};

export function validateDirectedAnswer(
  state: BilateralDialogueState,
  seat: DialogueSeat,
  answer: DialogueAnswer,
  sources: ReadonlySet<string>,
) {
  const ledger = directedLedger(state, seat);
  const current = new Map(ledger.current.map((p) => [p.ref, p]));
  const visible = new Set(ledger.points.map((p) => p.ref));
  const own = new Set(answer.points.map((p) => p.id));
  const criteria = new Set(state.directed!.intent!.requirements.map((_, i) => 'q' + (i + 1)));
  const obligations = pendingInputs(state, seat);
  const inputAnswers = new Set(answer.inputReplies?.map((r) => r.supplementId) ?? []);
  if (
    inputAnswers.size !== (answer.inputReplies?.length ?? 0) ||
    inputAnswers.size !== obligations.length ||
    obligations.some((o) => !inputAnswers.has(o.id))
  )
    invalid('Respond to the current user supplements before continuing');
  if (own.size !== answer.points.length) invalid('Duplicate claim ID');
  if (usesDialogueEvidence(state.version))
    validateClaimChecks(
      answer,
      seat,
      current,
      ledger.assigned.issued,
      sources,
      state.version === DirectedDialogueVersion,
    );
  if (answer.stage) validateStage(state, seat, answer.stage, current, criteria);
  for (const p of answer.points) {
    if ((p.target && !visible.has(p.target)) || (p.supersedes && !visible.has(p.supersedes)))
      invalid('Claim targets a version outside this seat’s visible material');
    if (p.sources.some((s) => !sources.has(s)) || (p.basis === '原件' && !p.sources.length))
      invalid(
        `观点 ${p.id} 的 points[].sources 只填本席已读原件的 ID。对方观点 ref 放在 replies[].target。比较发言得出的判断可填 basis:"推断"、sources:[]；basis:"原件" 至少需要一个已读来源。`,
      );
    if (!p.kind || !p.addresses?.length || p.addresses.some((id) => !criteria.has(id)))
      invalid('Every claim must identify the original deliverable it addresses');
    if (p.kind === 'route' && (!p.alternative || !p.conditions.length))
      invalid('A route needs its mechanism, applicable conditions and tradeoff');
    if (p.kind === 'no_gain' && !p.conditions.length) invalid('Specify the checked scope');
    if (p.result && p.kind !== 'finding') invalid('Publish an exact result on a finding.');
  }
  const replies = new Map(answer.replies.map((r) => [r.target, r.disposition]));
  if (replies.size !== answer.replies.length || answer.replies.some((r) => !visible.has(r.target)))
    invalid(
      'replies[].target 使用本轮可见的观点 ref，每个 ref 只写一条 reply。对同一观点的多项核查放在该条 reply 的 checks 中。',
    );
  if (
    answer.proposal.kind !== 'needs_input' &&
    [...ledger.objections, ...ledger.pendingReview]
      .filter((p) => p.seat !== seat)
      .slice(0, 32)
      .some((p) => !replies.has(p.ref) && !answer.discussion?.agreedRefs.includes(p.ref))
  )
    invalid('Answer the outstanding objections addressed to this seat');
  for (const check of answer.followUps) {
    const target = current.get(check.target) ?? answer.points.find((p) => p.id === check.target);
    if (check.method && check.change && check.check.length > 1024)
      invalid('Keep the concrete probe within 1024 characters so the next speaker can cite it');
    if (check.change?.confirmedRef || check.change?.refutedRef) {
      const left = current.get(check.change.confirmedRef ?? ''),
        right = current.get(check.change.refutedRef ?? '');
      if (
        !left ||
        !right ||
        !isDeliverable(left) ||
        !isDeliverable(right) ||
        ![left, right].every((p) => p.addresses?.includes(check.requirement!)) ||
        substanceKey(left) === substanceKey(right)
      )
        invalid('Identify the two distinct current outcomes for this requirement');
    }
    if (
      (!visible.has(check.target) && !own.has(check.target)) ||
      !criteria.has(check.requirement ?? '') ||
      !target?.addresses?.includes(check.requirement!) ||
      (check.condition !== undefined && !target.conditions.includes(check.condition)) ||
      (usesDialogueEvidence(state.version) &&
        changesDeliverable(check) &&
        !isDeliverable(target)) ||
      !check.ifConfirmed ||
      !check.ifRefuted ||
      (usesDialogueEvidence(state.version)
        ? checkText(check.ifConfirmed) === checkText(check.ifRefuted)
        : normalized(check.ifConfirmed) === normalized(check.ifRefuted)) ||
      check.sources?.some((s) => !sources.has(s)) ||
      (check.missingDirection && state.purpose !== 'EXPLORE')
    )
      invalid('A further check needs a visible claim and an affected deliverable');
  }
  if (
    state.phase === 'RESPOND' &&
    answer.proposal.kind !== 'needs_input' &&
    !answer.discussion &&
    !answer.stage
  )
    invalid('The exchange must include a decision');
  if (state.phase === 'DRAFT' && answer.discussion)
    invalid('Give the opening position before declaring closure');
  if (
    answer.discussion?.agreedRefs.some(
      (id) =>
        (!visible.has(id) && !own.has(id)) || (replies.has(id) && replies.get(id) !== 'ACCEPT'),
    )
  )
    invalid('Agreement must identify a supported version');
  if (
    !answer.points.length &&
    !answer.replies.length &&
    !answer.discussion?.agreedRefs.length &&
    !answer.stage &&
    answer.proposal.kind !== 'needs_input'
  )
    invalid('Return a position or an explicit response to a position');
}

function pendingInputs(state: BilateralDialogueState, seat: DialogueSeat) {
  const answered = new Set(
    state.rounds.flatMap(
      (r) => r.replies[seat]?.answer.inputReplies?.map((response) => response.supplementId) ?? [],
    ),
  );
  return (state.directed!.inputObligations ?? []).filter((o) => !answered.has(o.id));
}

export function directedPacket(state: BilateralDialogueState, seat: DialogueSeat) {
  const ledger = directedLedger(state, seat);
  const evidenceRequired = usesDialogueEvidence(state.version);
  const visible = visibleDirectedReceipts(state, seat);
  const recent = visible.slice(-3);
  const request = state.reads?.[seat]?.discussion;
  const offset = request?.kind === 'claims' ? request.offset : 0;
  const focused =
    evidenceRequired && state.focus
      ? ledger.current.find((p) => p.ref === state.focus!.pointRef)
      : undefined;
  const active = uniqueClaims([
    ...(focused ? [focused] : []),
    ...ledger.accepted,
    ...(evidenceRequired ? ledger.current.filter((p) => p.seat !== seat) : []),
    ...ledger.current,
  ]);
  const page = active.slice(offset, offset + 12);
  const preview = (s: string) => (s.length <= 360 ? s : Array.from(s).slice(0, 360).join('') + '…');
  const pending = [...ledger.objections, ...ledger.pendingReview]
    .filter((p) => p.seat !== seat)
    .slice(0, 32);
  const recentlyAccepted = new Set(ledger.accepted.map((p) => p.ref));
  const speech =
    request?.kind === 'speech' ? visible.find((r) => r.turnId === request.turnId) : undefined;
  const original = speech
    ? Array.from(
        request?.kind === 'speech' && request.view === 'message'
          ? speech.answer.proposal.message
          : canonicalJson(speech.answer),
      )
    : [];
  return {
    stageOffer: seat === 'B' ? currentStageOffer(state) : undefined,
    pendingStageReservations: stageReservations(state, new Set(ledger.current.map((p) => p.ref)))
      .pending,
    intent: state.directed!.intent,
    requirements: state.directed!.intent!.requirements.map((text, i) => ({
      id: 'q' + (i + 1),
      text,
    })),
    priorRounds: recent.map((r) => ({
      seat: r.seat,
      turnId: r.turnId,
      message:
        r.answer.proposal.message.length <= 2000
          ? r.answer.proposal.message
          : Array.from(r.answer.proposal.message).slice(0, 2000).join('') + '…',
      points: r.answer.points
        .slice(0, 6)
        .map((p) => ({ ref: refOf(r, p.id), kind: p.kind, text: preview(p.text) })),
      replies: r.answer.replies.slice(0, 4).map((p) => ({
        target: p.target,
        disposition: p.disposition,
        reason: preview(p.reason),
        ...(p.checks
          ? {
              checks: p.checks.slice(0, 2).map((c) => ({
                requirement: c.requirement,
                method: c.method,
                observed: preview(c.observed),
              })),
            }
          : {}),
      })),
      pointCount: r.answer.points.length,
      replyCount: r.answer.replies.length,
    })),
    claims: page.map(
      ({ ref, seat: author, kind, text, addresses, conditions, alternative, result }) => ({
        ref,
        ...(result ? { result } : {}),
        ...(evidenceRequired
          ? { seat: author, checkedRequirements: [...(ledger.checked.get(ref) ?? [])] }
          : {}),
        kind,
        text: preview(text),
        addresses,
        conditions: conditions.map(preview),
        ...(alternative
          ? {
              alternative: {
                mechanism: preview(alternative.mechanism),
                tradeoff: preview(alternative.tradeoff),
              },
            }
          : {}),
      }),
    ),
    claimPage: {
      offset,
      total: active.length,
      nextOffset: offset + page.length < active.length ? offset + page.length : null,
    },
    ...(request?.kind === 'speech' && speech
      ? {
          speechPage: {
            turnId: speech.turnId,
            ...(request.view === 'message' ? { view: 'message' as const } : {}),
            offset: request.offset,
            content: original.slice(request.offset, request.offset + 1024).join(''),
            nextOffset: request.offset + 1024 < original.length ? request.offset + 1024 : null,
          },
        }
      : {}),
    accepted: page.filter((p) => recentlyAccepted.has(p.ref)).map((p) => p.ref),
    outstandingChecks: ledger.assigned.outstanding
      .filter((f) => f.id !== state.focus?.id && page.some((p) => p.ref === f.pointRef))
      .map((f) => ({
        id: f.id,
        pointRef: f.pointRef,
        method: f.method,
        requirement: f.requirement,
        check: f.check,
      })),
    requiredReplies: [...new Set(pending.map((p) => p.ref))],
    pendingClaims: pending.map((p) => ({
      ref: p.ref,
      text: preview(p.text),
      ...(p.challenge
        ? {
            target: p.kind === 'objection' ? p.target! : p.supersedes!,
            challenge: {
              requirement: p.challenge.requirement,
              method: p.challenge.method,
              probe: preview(p.challenge.probe),
              observed: preview(p.challenge.observed),
              consequence: preview(p.challenge.consequence),
            },
          }
        : {}),
    })),
    requiredInputs: pendingInputs(state, seat).map((o) => ({
      id: o.id,
      claims: ledger.points
        .filter((p) => o.affected.includes(p.ref))
        .map((p) => ({ ref: p.ref, text: preview(p.text) })),
    })),
  };
}

function nextDirectedPhase(
  state: BilateralDialogueState,
  phaseName: 'DRAFT' | 'RESPOND',
  independent: boolean,
  focus?: BilateralDialogueState['focus'],
): BilateralDialogueState {
  const round = state.round + 1,
    generation = state.generation + 1;
  return {
    ...state,
    round,
    generation,
    phase: phaseName,
    reads: undefined,
    focus,
    exploredFocuses:
      focus && !state.exploredFocuses.includes(focus.id)
        ? [...state.exploredFocuses, focus.id]
        : state.exploredFocuses,
    rounds: [
      ...state.rounds,
      {
        round,
        generation,
        phase: phaseName,
        independent,
        replies: {},
        ...(focus ? { focus } : {}),
      },
    ],
  };
}

function exchangeEvidence(state: BilateralDialogueState, exchanges: DialogueReceipt[]) {
  const evidenceRequired = usesDialogueEvidence(state.version);
  const ledger = directedLedger(state);
  const intent = state.directed!.intent!;
  const allReceipts = visibleDirectedReceipts(state);
  const phases = state.phase === 'RESPOND' ? state.rounds.slice(-2) : state.rounds.slice(-1);
  const thisRound = phases.flatMap((r) => seats.flatMap((s) => r.replies[s] ?? []));
  const allPoints = new Map(ledger.points.map((p) => [p.ref, p]));
  const currentRefs = new Set(ledger.current.map((p) => p.ref));
  const checks = thisRound
    .flatMap((receipt) =>
      receipt.answer.followUps
        .filter((f) => !evidenceRequired || changesDeliverable(f))
        .map((f) => {
          const pointRef = allPoints.has(f.target) ? f.target : refOf(receipt, f.target);
          let original = allPoints.get(pointRef);
          while (!evidenceRequired && original && (original.supersedes || original.target))
            original = allPoints.get((original.supersedes ?? original.target)!);
          const sources = [...new Set([...(f.sources ?? []), ...(original?.sources ?? [])])].sort();
          const id = createHash('sha256')
            .update(
              canonicalJson([
                state.directed!.topicVersion,
                f.requirement,
                original
                  ? evidenceRequired
                    ? substanceKey(original)
                    : claimKey(original)
                  : pointRef,
                sources,
                !!f.missingDirection,
                ...(evidenceRequired ? [f.method] : []),
                ...(f.condition ? [f.condition] : []),
                ...(f.change?.confirmedRef && f.change.refutedRef
                  ? [
                      [f.change.confirmedRef, f.change.refutedRef]
                        .map((ref) => substanceKey(allPoints.get(ref)!))
                        .sort(),
                    ]
                  : []),
              ]),
            )
            .digest('hex');
          return { ...f, id, pointRef, sources, suppliedBy: receipt.seat };
        }),
    )
    .filter(
      (f) =>
        currentRefs.has(f.pointRef) &&
        (!evidenceRequired || !alreadyTested(f, f.pointRef, thisRound)),
    );
  const remainingChecks = new Map(
    [...state.pendingFocuses, ...checks]
      .filter((f) => !state.exploredFocuses.includes(f.id) && checkStillApplies(f, currentRefs))
      .map((f) => [f.id, f]),
  );
  const [focus, ...pendingFocuses] = remainingChecks.values();
  const openChecks = [
    ...remainingChecks.values(),
    ...(evidenceRequired ? ledger.assigned.outstanding : []),
  ];
  const heldClaims = new Set(openChecks.map((f) => substanceKey(allPoints.get(f.pointRef)!)));
  const supported = evidenceRequired
    ? ledger.accepted.filter((p) => !heldClaims.has(substanceKey(p)))
    : ledger.accepted;
  const accepted = uniqueClaims(supported).map((p) => p.ref);
  const full = intent.requirements.every((_, i) =>
    supported.some((p) => p.addresses?.includes('q' + (i + 1))),
  );
  const diversity = hasRouteDiversity(supported, evidenceRequired);
  const notes = exchanges.flatMap((r) => r.answer.proposal.frontier.unresolved);
  const unresolved = [
    ...new Set([
      ...(evidenceRequired ? openChecks.map((f) => f.check) : notes),
      ...ledger.objections.map((p) => p.text),
    ]),
  ];
  const lateRevision = ledger.pendingReview.length > 0;
  const reservations = stageReservations(state, currentRefs);
  return {
    evidenceRequired,
    ledger,
    intent,
    allReceipts,
    thisRound,
    exchanges,
    supported,
    accepted,
    focus,
    pendingFocuses,
    openChecks,
    full,
    diversity,
    notes,
    unresolved,
    lateRevision,
    reservations,
  };
}

function assessExchange(state: BilateralDialogueState, A: DialogueReceipt, B: DialogueReceipt) {
  const evidence = exchangeEvidence(state, [A, B]);
  const {
    evidenceRequired,
    ledger,
    intent,
    thisRound,
    supported,
    focus,
    openChecks,
    full,
    diversity,
    unresolved,
    lateRevision,
    reservations,
  } = evidence;
  const discussion = state.discussion!;
  const result = {
    number: discussion.results.length + 1,
    exchangeGeneration: state.generation,
    turns: { A: A.turnId, B: B.turnId },
    agreedRefs: evidence.accepted,
  };
  const stage = assessStage(
    state,
    A,
    B,
    ledger,
    supported,
    openChecks.length > 0,
    reservations.pending,
  );
  const requiresStage = state.version === DirectedDialogueVersion && !!intent.stageGoal;
  const ready = requiresStage
    ? stage?.state === 'READY'
    : !lateRevision &&
      full &&
      (state.purpose !== 'EXPLORE' || diversity) &&
      !unresolved.length &&
      [A, B].every((r) => r.answer.discussion?.status === 'RESOLVED') &&
      !focus;
  const maximum = discussion.maximumRounds;
  const noOutstandingCheck = !focus && !lateRevision && !ledger.objections.length;
  const recentTurns = new Set(thisRound.map((r) => r.turnId));
  const noFurtherCheck =
    stage?.state === 'CONDITIONAL' ||
    (evidenceRequired
      ? !focus &&
        !reservations.needsResponse &&
        ![...ledger.objections, ...ledger.pendingReview].some((p) => recentTurns.has(p.turnId))
      : noOutstandingCheck &&
        (maximum === undefined ||
          (full && (state.purpose !== 'EXPLORE' || diversity) && !unresolved.length) ||
          [A, B].every((r) => r.answer.points.some((p) => p.kind === 'no_gain'))));
  return {
    ...evidence,
    stage,
    result,
    ready,
    noFurtherCheck,
  };
}

export type DirectedAssessment = ReturnType<typeof assessExchange>;

/** A recall consumes a model turn, but supplies no public opinion and completes no round. */
export function closeUnreadStage(
  state: BilateralDialogueState,
  question: string,
  turnId: string,
  limitReason: 'CALL_ALLOWANCE' | 'BUDGET',
): BilateralDialogueState {
  const phase = state.rounds.at(-1)!;
  const last = state.rounds.findLast(
    (r) => r.phase === 'RESPOND' && r.replies.A?.answer.stage?.kind === 'PROPOSE',
  );
  const a = last?.replies.A;
  if (
    state.version !== DirectedDialogueVersion ||
    !state.directed?.intent?.stageGoal ||
    a?.answer.stage?.kind !== 'PROPOSE'
  )
    return invalid('A stage read must belong to a published offer or its unresolved reservations');
  const exchanges =
    phase.phase === 'RESPOND' ? seats.flatMap((seat) => phase.replies[seat] ?? []) : [];
  const published =
    phase.independent && (!phase.replies.A || !phase.replies.B)
      ? { ...state, rounds: [...state.rounds.slice(0, -1), { ...phase, replies: {} }] }
      : state;
  const evidence = exchangeEvidence(published, exchanges);
  const offer = currentStageOffer(state);
  const review = last!.replies.B;
  const unread = offer?.turnId === a.turnId ? unreadStageOffer(state, offer) : review?.unreadOffer;
  const stage: NonNullable<DialogueReport['stage']> = {
    offerTurnId: a.turnId,
    proposal: a.answer.stage,
    state: 'UNCONFIRMED',
    readRequestTurnId: turnId,
    ...(unread ? { unreadOffer: unread } : {}),
    ...(review?.answer.stage?.kind === 'ASSESS'
      ? { reviewTurnId: review.turnId, review: review.answer.stage }
      : {}),
    ...(evidence.reservations.pending.length
      ? { pendingReservations: evidence.reservations.pending }
      : {}),
  };
  const assessment = { ...evidence, stage, ready: false };
  const report = sealDirectedReport(state, question, assessment, limitReason);
  report.unresolved.unshift('最后一次调用请求继续阅读，本次交流尚未完成。');
  return { ...state, outcome: { kind: 'LIMITED', report } };
}

export function settleDirectedRound(
  state: BilateralDialogueState,
  question: string,
  callsLeft: number,
  nextRoundFunded = true,
) {
  const phase = state.rounds.at(-1)!;
  const { A, B } = phase.replies;
  const needsInput = [A, B].find((r) => r?.answer.proposal.kind === 'needs_input');
  if (needsInput && (!phase.independent || (A && B)))
    return {
      ...state,
      outcome: {
        kind: 'NEEDS_INPUT' as const,
        reason: needsInput.answer.proposal.frontier.summary,
      },
    };
  if (!A || !B) return state;
  const discussion = state.discussion!;
  if (phase.phase === 'DRAFT') return nextDirectedPhase(state, 'RESPOND', false, state.focus);
  const assessment = assessExchange(state, A, B);
  const { result, focus, pendingFocuses, ready, noFurtherCheck } = assessment;
  state = {
    ...state,
    pendingFocuses,
    discussion: { ...discussion, results: [...discussion.results, result] },
  };
  const maximum = discussion.maximumRounds;
  const mayFinish = result.number >= (discussion.minimumRounds ?? 1);
  let limitReason: DialogueReport['limitReason'];
  if (!ready && mayFinish) {
    if (maximum !== undefined && result.number >= maximum) limitReason = 'ROUND_LIMIT';
    else if (noFurtherCheck) limitReason = 'NO_FURTHER_CHECK';
    else if (maximum !== undefined && callsLeft < ReasoningDiscussionCallsPerRound)
      limitReason = 'CALL_ALLOWANCE';
    else if (maximum !== undefined && !nextRoundFunded) limitReason = 'BUDGET';
  }
  if (mayFinish && (ready || limitReason)) {
    const report = sealDirectedReport(state, question, assessment, limitReason);
    return {
      ...state,
      outcome: { kind: ready ? ('CONVERGED' as const) : ('LIMITED' as const), report },
    };
  }
  if (callsLeft < ReasoningDiscussionCallsPerRound)
    return {
      ...state,
      outcome: { kind: 'STOPPED' as const, reason: 'REASONING_BUDGET_OR_STEPS_PROTECTED' },
    };
  return nextDirectedPhase(state, 'DRAFT', !!focus?.missingDirection, focus);
}
