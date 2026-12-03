import { createHash } from 'node:crypto';
import { validateDialogueWitnesses } from './directed-dialogue-witness.js';
import type { DialogueHistoryProjection } from './reasoning-dialogue-context.js';
import {
  directedLedger,
  settleDirectedRound,
  validateDirectedAnswer,
} from './directed-dialogue.js';
import {
  currentStageOffer,
  unreadAddressedReservations,
  unreadStageOffer,
} from './directed-dialogue-stage.js';
import { directedPosition, directedPredecessor } from './directed-dialogue-routing.js';
import { canonicalJson, HoraeError } from '../../contracts/src/index.js';
import type { ReasoningWorkUnit } from '../../contracts/src/reasoning-assist.js';
import type { CollaborationSlot } from '../../contracts/src/collaboration.js';
import {
  DialogueAnswerSchema,
  DialogueSeats,
  DialogueSubmissionSchema,
  DirectedDialogueVersion,
  usesDialogueEvidence,
  ReasoningDialogueMinimumCalls,
  ReasoningDiscussionCallsPerRound,
  ReasoningDialogueVersion,
  type BilateralDialogueMarker,
  type BilateralDialogueState,
  type DialogueAnswer,
  type DialogueFocus,
  type DialoguePurpose,
  type DialogueReceipt,
  type DialogueReport,
  type DialogueSeat,
} from '../../contracts/src/reasoning-dialogue.js';

export const DialogueReplyLimitBytes = 64 * 1024;
const otherSeat = { A: 'B', B: 'A' } as const;

export function createBilateralDialogueState(
  execution: {
    kind?: 'BILATERAL_DIALOGUE';
    purpose: DialoguePurpose;
    dependsOnResult?: boolean | undefined;
    minDiscussionRounds?: number | undefined;
    maxDiscussionRounds?: number | undefined;
    completedBeforeSupplement?: number | undefined;
  },
  slots: Record<DialogueSeat, CollaborationSlot>,
): BilateralDialogueState {
  return {
    version: ReasoningDialogueVersion,
    purpose: execution.purpose,
    dependsOnResult: execution.dependsOnResult ?? true,
    ...(execution.minDiscussionRounds === undefined && execution.maxDiscussionRounds === undefined
      ? {}
      : {
          discussion: {
            ...(execution.maxDiscussionRounds !== undefined
              ? { maximumRounds: execution.maxDiscussionRounds }
              : { minimumRounds: execution.minDiscussionRounds! }),
            ...(execution.completedBeforeSupplement
              ? { completedBeforeSupplement: execution.completedBeforeSupplement }
              : {}),
            results: [],
          },
        }),
    slots,
    phase: 'DRAFT',
    round: 0,
    generation: 1,
    rounds: [{ round: 0, phase: 'DRAFT', generation: 1, replies: {} }],
    exploredFocuses: [],
    pendingFocuses: [],
  };
}

export function restartSupplementedDialogue(
  u: ReasoningWorkUnit,
  old: BilateralDialogueState,
  supplementId: string,
) {
  const rounds = old.rounds.flatMap(({ round, phase, generation, focus, replies: { A, B } }) =>
    A && B ? [{ round, phase, generation, focus, replies: { A, B } }] : [],
  );
  const verification = old.verification?.result;
  const discussion = old.discussion;
  if (rounds.length || verification)
    u.dialogueInterventions = [
      ...(u.dialogueInterventions ?? []),
      {
        supplementId,
        rounds,
        verification,
        ...(discussion ? { discussionResults: discussion.results } : {}),
      },
    ];
  u.dialogue = createBilateralDialogueState(
    {
      kind: 'BILATERAL_DIALOGUE',
      purpose: old.purpose,
      dependsOnResult: old.dependsOnResult,
      minDiscussionRounds: discussion?.minimumRounds,
      completedBeforeSupplement: discussion
        ? (discussion.completedBeforeSupplement ?? 0) + discussion.results.length
        : undefined,
    },
    old.slots,
  );
  if (old.verification) {
    const { result: _result, ...verification } = old.verification;
    u.dialogue.verification = verification;
  }
}

export function dialogueRound(state: BilateralDialogueState) {
  const round = state.rounds.at(-1);
  if (
    !round ||
    round.round !== state.round ||
    round.phase !== state.phase ||
    round.generation !== state.generation
  )
    throw new HoraeError('REASONING_DIALOGUE_STALE', 'The active dialogue round is unavailable');
  return round;
}

export function dialogueReplyPointId(receipt: DialogueReceipt, pointId: string): string {
  return receipt.turnId + '#' + pointId;
}

export function dialogueVisibleReplies(state: BilateralDialogueState): DialogueReceipt[] {
  dialogueRound(state);
  return state.rounds.slice(0, -1).flatMap(({ replies }) => {
    if (!replies.A || !replies.B)
      throw new HoraeError('REASONING_DIALOGUE_STALE', 'An earlier dialogue round was not sealed');
    return [replies.A, replies.B];
  });
}

export function dialogueRequiredReplies(state: BilateralDialogueState, seat: DialogueSeat) {
  if (state.phase === 'FOCUS') return state.focus ? [state.focus.pointRef] : [];
  if (state.phase !== 'RESPOND') return [];
  const peer = state.rounds.at(-2)?.replies[otherSeat[seat]];
  if (!peer) throw new HoraeError('REASONING_DIALOGUE_STALE', 'The peer critique is unavailable');
  return critiqueObligations(peer, Boolean(state.discussion), state.focus);
}

function critiqueObligations(peer: DialogueReceipt, discussion = false, focus?: DialogueFocus) {
  const required = peer.answer.points
    .filter((point) => point.kind === 'objection' || point.kind === undefined)
    .map((point) => dialogueReplyPointId(peer, point.id));
  if (!discussion) return required;
  const position = peer.answer.points.find(isConclusion);
  if (position && !required.length) required.push(dialogueReplyPointId(peer, position.id));
  if (focus && !required.includes(focus.pointRef)) required.push(focus.pointRef);
  return required;
}

function invalid(detail: string): never {
  throw new HoraeError('REASONING_DIALOGUE_INVALID', detail);
}

export function parseDialogueJson(raw: string): unknown {
  if (Buffer.byteLength(raw) > DialogueReplyLimitBytes) invalid('Dialogue reply exceeds 64 KiB');
  const text = raw.trim();
  const fenced = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/iu.exec(text);
  try {
    const value = JSON.parse(fenced?.[1] ?? text);
    // Both forms explicitly decline a numeric claim or attestation. Keep the
    // stored receipt canonical and preserve the original bytes in its artifact.
    if (value?.proposal && Array.isArray(value.points) && Array.isArray(value.replies)) {
      for (const point of value.points) {
        if (point?.result === null) delete point.result;
        if (point?.challenge?.forResult === false) delete point.challenge.forResult;
      }
      for (const reply of value.replies) {
        if (Array.isArray(reply?.checks)) {
          for (const check of reply.checks) if (check?.forResult === false) delete check.forResult;
        }
      }
    }
    return value;
  } catch {
    invalid('Dialogue reply must be a complete JSON value');
  }
}

export function parseDialogueSubmission(raw: string) {
  const parsed = DialogueSubmissionSchema.safeParse(parseDialogueJson(raw));
  if (!parsed.success) invalid('Dialogue reply does not match the issued protocol');
  return parsed.data;
}

function validateDialogueAnswer(
  state: BilateralDialogueState,
  seat: DialogueSeat,
  answer: DialogueAnswer,
  visibleSources: ReadonlySet<string>,
) {
  const visible = dialogueVisibleReplies(state);
  const priorPoints = new Set(
    pointsFrom(state.discussion ? visible.slice(-2) : visible).map(({ ref }) => ref),
  );
  if (state.discussion) {
    const progress = previousDiscussion(state);
    for (const point of progress?.agreed ?? []) priorPoints.add(point.ref);
    for (const issue of discussionConcerns(state)) priorPoints.add(issue.target);
    if (state.focus) priorPoints.add(state.focus.pointRef);
  }
  const currentPoints = new Set(answer.points.map((point) => point.id));
  if (currentPoints.size !== answer.points.length) invalid('Duplicate point identifier');
  const sourcesAreVisible = (sources: string[]) => {
    if (sources.some((source) => !visibleSources.has(source)))
      invalid('Reply cites a source which was not visible to this seat');
  };
  for (const point of answer.points) {
    if (point.target && !priorPoints.has(point.target)) invalid('Point addresses an unseen claim');
    if (point.basis === '原件' && !point.sources.length)
      invalid('Claims attributed to an original source require a source reference');
    if (point.kind === 'no_gain' && !point.conditions.length)
      invalid('A statement of no new finding requires explicit coverage');
    sourcesAreVisible(point.sources);
  }
  const addressed = new Set(answer.replies.map((reply) => reply.target));
  if (addressed.size !== answer.replies.length) invalid('Duplicate response to the same remark');
  if (answer.replies.some((reply) => !priorPoints.has(reply.target)))
    invalid('Reply addresses a remark outside the visible rounds');
  if (dialogueRequiredReplies(state, seat).some((target) => !addressed.has(target)))
    invalid('Reply omits a required response to a peer remark');
  for (const item of answer.followUps) {
    sourcesAreVisible(item.sources ?? []);
    if (!priorPoints.has(item.target) && !currentPoints.has(item.target))
      invalid('Follow-up addresses an unseen claim');
  }
  if (state.discussion) validateDiscussionAssessment(state, seat, answer);
}

function validateDiscussionAssessment(
  state: BilateralDialogueState,
  seat: DialogueSeat,
  answer: DialogueAnswer,
) {
  if (state.phase === 'DRAFT') {
    if (answer.discussion) invalid('Independent answers cannot claim agreement before exchange');
    if (answer.proposal.kind === 'candidate' && !answer.points.some(isConclusion))
      invalid('An independent answer must provide a position for the other seat to assess');
    return;
  }
  const assessment = answer.discussion;
  if (!assessment) {
    if (answer.proposal.kind !== 'needs_input')
      invalid('An exchanged answer must declare its decision and agreed references');
    return;
  }
  const opening = state.rounds.at(-2)?.replies;
  const permitted = new Map(
    pointsFrom(opening?.A && opening.B ? [opening.A, opening.B] : [])
      .filter(isConclusion)
      .map((point) => [point.ref, point.seat]),
  );
  if (
    new Set(assessment.agreedRefs).size !== assessment.agreedRefs.length ||
    assessment.agreedRefs.some((ref) => !permitted.has(ref))
  )
    invalid('Agreement must cite unique points from the two opening answers');
  if (
    assessment.agreedRefs.some((ref) => {
      const reply = answer.replies.find((item) => item.target === ref);
      return reply ? reply.disposition !== 'ACCEPT' : permitted.get(ref) !== seat;
    })
  )
    invalid('Agreement cannot contradict the issued reply to that point');
  if (
    assessment.status === 'RESOLVED' &&
    (answer.proposal.kind !== 'candidate' || !answer.points.some(isConclusion))
  )
    invalid('A resolved assessment requires a supported conclusion or scoped no-gain claim');
}

export function acceptDialogueReply(
  state: BilateralDialogueState,
  marker: BilateralDialogueMarker,
  receipt: DialogueReceipt,
  visibleSources: ReadonlySet<string>,
  readSource?: (hash: string) => Buffer,
  history?: DialogueHistoryProjection,
): BilateralDialogueState {
  const round = dialogueRound(state);
  if (
    state.outcome ||
    marker.version !== state.version ||
    marker.round !== state.round ||
    marker.phase !== state.phase ||
    marker.generation !== state.generation ||
    marker.seat !== receipt.seat ||
    marker.snapshotHash !== round.snapshotHash
  )
    throw new HoraeError('REASONING_DIALOGUE_STALE', 'Seat or frozen dialogue round has changed');
  const existing = round.replies[marker.seat];
  if (existing) {
    const { unreadOffer, unreadReservationIds, ...original } = existing;
    if (
      canonicalJson(original) === canonicalJson(receipt) ||
      canonicalJson(existing) === canonicalJson(receipt)
    )
      return state;
    throw new HoraeError('REASONING_DIALOGUE_STALE', 'Seat already has an accepted dialogue reply');
  }
  const answer = DialogueAnswerSchema.safeParse(receipt.answer);
  if (!answer.success) invalid('Dialogue reply does not match the issued protocol');
  if (
    !usesDialogueEvidence(state.version) &&
    (answer.data.points.some((p) => p.challenge) ||
      answer.data.replies.some((r) => r.checks) ||
      answer.data.followUps.some((f) => f.change || f.method || f.condition))
  )
    invalid('Use the answer format frozen for this discussion');
  if (state.version !== DirectedDialogueVersion && answer.data.stage)
    invalid('Stage assessments were not issued for this frozen discussion');
  if (
    state.version !== DirectedDialogueVersion &&
    (answer.data.points.some((p) => p.result || p.challenge?.witness) ||
      answer.data.replies.some((r) => r.checks?.some((c) => c.witness || c.forResult)))
  )
    invalid('Exact result witnesses require the directed discussion protocol.');
  if (state.directed) {
    if (
      marker.routing ||
      marker.topicVersion !== state.directed.topicVersion ||
      marker.position !== directedPosition(state, marker.seat) ||
      marker.predecessor !== directedPredecessor(state, marker.seat) ||
      (!round.independent &&
        marker.seat === 'B' &&
        round.replies.A?.turnId !== marker.predecessor) ||
      (!round.independent && marker.seat === 'B' && !round.replies.A)
    )
      invalid('The previous speaker or active topic has changed');
    validateDialogueWitnesses(answer.data, state, marker.seat, readSource, history);
    validateDirectedAnswer(state, marker.seat, answer.data, visibleSources);
    const offer = marker.seat === 'B' && currentStageOffer(state);
    const unread = offer ? unreadStageOffer(state, offer) : undefined;
    if (unread) receipt = { ...receipt, unreadOffer: unread };
    if (answer.data.stage) {
      const active = new Set(directedLedger(state, marker.seat).current.map((p) => p.ref));
      const ids = unreadAddressedReservations(state, marker.seat, answer.data.stage, active);
      if (ids.length) receipt = { ...receipt, unreadReservationIds: ids };
    }
  } else validateDialogueAnswer(state, marker.seat, answer.data, visibleSources);
  return {
    ...state,
    rounds: [
      ...state.rounds.slice(0, -1),
      {
        ...round,
        replies: { ...round.replies, [marker.seat]: { ...receipt, answer: answer.data } },
      },
    ],
  };
}

function normalize(value: string) {
  return value
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\p{P}\p{Z}\s]+/gu, '');
}

function pointsFrom(receipts: DialogueReceipt[]) {
  return receipts.flatMap((receipt) =>
    receipt.answer.points.map((point) => ({
      ...point,
      ref: dialogueReplyPointId(receipt, point.id),
      seat: receipt.seat,
      turnId: receipt.turnId,
      artifactHash: receipt.artifactHash,
    })),
  );
}

function liveFocuses(state: BilateralDialogueState, pair: DialogueReceipt[]) {
  const earlier = dialogueVisibleReplies(state);
  const points = new Map(pointsFrom([...earlier, ...pair]).map((point) => [point.ref, point]));
  const focuses = new Map<string, DialogueFocus>(
    state.pendingFocuses
      .filter(
        (focus) =>
          !pair.every((receipt) =>
            receipt.answer.replies.some(
              (reply) => reply.target === focus.pointRef && reply.disposition === 'ACCEPT',
            ),
          ),
      )
      .map((focus) => [focus.id, focus]),
  );
  function originalTarget(ref: string): string {
    let target = points.get(ref)?.target;
    while (target) {
      ref = target;
      target = points.get(target)?.target;
    }
    return ref;
  }
  for (const receipt of pair) {
    for (const follow of receipt.answer.followUps) {
      const pointRef = points.has(follow.target)
        ? follow.target
        : dialogueReplyPointId(receipt, follow.target);
      const point = points.get(pointRef);
      const sources = [...new Set(follow.sources ?? point?.sources ?? [])].sort();
      if (
        (!sources.length && !(state.discussion && point)) ||
        !normalize(follow.check) ||
        !normalize(follow.impact)
      )
        continue;
      const id = createHash('sha256')
        .update(
          canonicalJson([
            state.discussion ? state.purpose : originalTarget(pointRef),
            sources,
            normalize(follow.check),
          ]),
        )
        .digest('hex');
      if (state.exploredFocuses.includes(id)) continue;
      if (!focuses.has(id))
        focuses.set(id, {
          ...follow,
          id,
          pointRef,
          sources,
          suppliedBy: receipt.seat,
        });
    }
  }
  return [...focuses.values()].sort(
    (a, b) => (a.sources?.length ?? 0) - (b.sources?.length ?? 0) || a.id.localeCompare(b.id),
  );
}

function beginRound(
  state: BilateralDialogueState,
  phase: BilateralDialogueState['phase'],
  focus?: DialogueFocus,
  pendingFocuses = state.pendingFocuses,
): BilateralDialogueState {
  const round = state.round + 1;
  const generation = state.generation + 1;
  return {
    ...state,
    round,
    phase,
    generation,
    focus,
    pendingFocuses,
    reads: undefined,
    exploredFocuses:
      focus && focus.id !== state.focus?.id
        ? [...state.exploredFocuses, focus.id]
        : state.exploredFocuses,
    rounds: [
      ...state.rounds,
      { round, phase, generation, replies: {}, ...(focus ? { focus } : {}) },
    ],
  };
}

function unresolvedDeferredIssues(state: BilateralDialogueState, sealedOnly = false) {
  const deferred = new Map<string, { target: string; reason: string; round: number }>();
  const rounds = sealedOnly ? state.rounds.slice(0, -1) : state.rounds;
  for (const [index, round] of rounds.entries()) {
    if (round.phase !== 'RESPOND' && round.phase !== 'FOCUS') continue;
    for (const seat of DialogueSeats) {
      const own = round.replies[seat];
      if (!own) continue;
      const peer = state.rounds[index - 1]?.replies[otherSeat[seat]];
      const obligations =
        round.phase === 'RESPOND' && peer
          ? critiqueObligations(peer, Boolean(state.discussion), round.focus)
          : round.focus
            ? [round.focus.pointRef]
            : [];
      for (const reply of own.answer.replies) {
        const key = seat + ':' + reply.target;
        if (reply.disposition !== 'DEFER') deferred.delete(key);
        else if (obligations.includes(reply.target) || deferred.has(key))
          deferred.set(key, { target: reply.target, reason: reply.reason, round: round.round });
      }
    }
  }
  return [...deferred.values()];
}

export function discussionConcerns(state: BilateralDialogueState) {
  return unresolvedDeferredIssues(state, true).filter((issue) =>
    uncoveredIssue(state, [issue], true),
  );
}

export function previousDiscussion(state: BilateralDialogueState) {
  const result = state.discussion?.results.at(-1);
  if (!result) return undefined;
  const index = state.rounds.findIndex((round) => round.generation === result.exchangeGeneration);
  const opening = state.rounds[index - 1]?.replies;
  const exchange = state.rounds[index]?.replies;
  if (!opening?.A || !opening.B || !exchange?.A || !exchange.B)
    throw new HoraeError('REASONING_DIALOGUE_STALE', 'Previous discussion is not sealed');
  return {
    ...result,
    agreed: pointsFrom([opening.A, opening.B]).filter((point) =>
      result.agreedRefs.includes(point.ref),
    ),
    decisions: [exchange.A, exchange.B].map(({ seat, answer }) => ({
      seat,
      summary: answer.proposal.frontier.summary,
      unresolved: answer.proposal.frontier.unresolved,
    })),
  };
}

function isConclusion(point: DialogueAnswer['points'][number]) {
  return point.kind !== 'objection' && point.kind !== 'assumption';
}

function buildReport(
  state: BilateralDialogueState,
  question: string,
  pair: DialogueReceipt[],
  deferred: ReturnType<typeof unresolvedDeferredIssues>,
): DialogueReport {
  const latest = state.discussion?.results.at(-1);
  const visible = dialogueVisibleReplies(state);
  const accepted = [...(latest ? visible.slice(-2) : visible), ...pair];
  const drafts = state.rounds[latest ? state.round - 1 : 0]?.replies;
  const draftTurns = new Set([drafts?.A?.turnId, drafts?.B?.turnId]);
  const replies = accepted.flatMap((receipt) =>
    receipt.answer.replies.map((reply) => ({
      ...reply,
      seat: receipt.seat,
      turnId: receipt.turnId,
      artifactHash: receipt.artifactHash,
    })),
  );
  const points = pointsFrom(accepted);
  const assessed = new Set([
    ...replies.map((reply) => reply.target),
    ...points.map((point) => point.target),
  ]);
  const unresolved = new Set(
    pair.flatMap((receipt) => receipt.answer.proposal.frontier.unresolved),
  );
  for (const issue of deferred) unresolved.add(issue.reason);
  const unresolvedPoints = new Set(deferred.map((issue) => issue.target));
  for (const receipt of pair) {
    for (const follow of receipt.answer.followUps) unresolved.add(follow.impact);
  }
  return {
    version: state.version,
    purpose: state.purpose,
    question,
    decisions: pair.map((receipt) => ({
      seat: receipt.seat,
      turnId: receipt.turnId,
      summary: receipt.answer.proposal.frontier.summary,
    })),
    snapshots: state.rounds.flatMap((round) =>
      round.snapshotHash && round.replies.A && round.replies.B
        ? [
            {
              round: round.round,
              generation: round.generation,
              snapshotHash: round.snapshotHash,
              turns: { A: round.replies.A.turnId, B: round.replies.B.turnId },
            },
          ]
        : [],
    ),
    points: points.map((point) => ({
      ...point,
      status: unresolvedPoints.has(point.ref)
        ? 'UNRESOLVED'
        : assessed.has(point.ref)
          ? 'ADDRESSED'
          : draftTurns.has(point.turnId)
            ? 'UNREVIEWED'
            : 'CURRENT',
    })),
    replies,
    unresolved: [...unresolved],
    nextSteps: [...new Set(pair.flatMap((receipt) => receipt.answer.proposal.frontier.nextSteps))],
    ...(latest ? { discussionResults: [latest] } : {}),
  };
}

function uncoveredIssue(
  state: BilateralDialogueState,
  deferred: ReturnType<typeof unresolvedDeferredIssues>,
  sealedOnly = false,
) {
  const scopeLimits = new Map<string, number>();
  for (const round of sealedOnly ? state.rounds.slice(0, -1) : state.rounds) {
    for (const seat of DialogueSeats) {
      for (const point of round.replies[seat]?.answer.points ?? []) {
        if (point.target && point.conditions.length && isConclusion(point))
          scopeLimits.set(point.target, round.round);
      }
    }
  }
  return deferred.find((issue) => (scopeLimits.get(issue.target) ?? -1) < issue.round);
}

function advanceDiscussion(
  state: BilateralDialogueState,
  question: string,
  callsLeft: number,
  pair: [DialogueReceipt, DialogueReceipt],
): BilateralDialogueState {
  const discussion = state.discussion!;
  if (state.phase === 'DRAFT') {
    return callsLeft >= DialogueSeats.length
      ? beginRound(state, 'RESPOND', state.focus, state.pendingFocuses)
      : { ...state, outcome: { kind: 'STOPPED', reason: 'REASONING_BUDGET_OR_STEPS_PROTECTED' } };
  }
  const [a, b] = pair;
  const shared = new Set(b.answer.discussion?.agreedRefs);
  const result = {
    number: (discussion.completedBeforeSupplement ?? 0) + discussion.results.length + 1,
    exchangeGeneration: state.generation,
    turns: { A: a.turnId, B: b.turnId },
    agreedRefs: (a.answer.discussion?.agreedRefs ?? []).filter((ref) => shared.has(ref)),
  };
  const nextState = {
    ...state,
    discussion: { ...discussion, results: [...discussion.results, result] },
  };
  const deferred = unresolvedDeferredIssues(nextState);
  const uncovered = uncoveredIssue(nextState, deferred);
  const missing = pair.find((receipt) => receipt.answer.proposal.kind === 'needs_input');
  if (missing)
    return {
      ...nextState,
      outcome: { kind: 'NEEDS_INPUT', reason: missing.answer.proposal.frontier.summary },
    };
  const [focus, ...pending] = liveFocuses(nextState, pair);
  const resolved =
    result.number >= (discussion.minimumRounds ?? 1) &&
    result.agreedRefs.length > 0 &&
    !focus &&
    !uncovered &&
    pair.every(({ answer }) => answer.discussion?.status === 'RESOLVED');
  if (resolved)
    return {
      ...nextState,
      outcome: { kind: 'CONVERGED', report: buildReport(nextState, question, pair, deferred) },
    };
  if (callsLeft < ReasoningDiscussionCallsPerRound)
    return {
      ...nextState,
      outcome: { kind: 'STOPPED', reason: 'REASONING_BUDGET_OR_STEPS_PROTECTED' },
    };
  if (result.number >= (discussion.minimumRounds ?? 1) && !focus) {
    return uncovered
      ? { ...nextState, outcome: { kind: 'NEEDS_INPUT', reason: uncovered.reason } }
      : {
          ...nextState,
          outcome: { kind: 'STOPPED', reason: 'REASONING_DISCUSSION_NO_NEXT_CHECK' },
        };
  }
  return beginRound(nextState, 'DRAFT', focus, pending);
}

export function advanceDialogue(
  state: BilateralDialogueState,
  question: string,
  callsLeft: number,
  nextRoundFunded = true,
): BilateralDialogueState {
  if (state.outcome) return state;
  const { replies } = dialogueRound(state);
  if (state.directed) return settleDirectedRound(state, question, callsLeft, nextRoundFunded);
  if (!replies.A || !replies.B) return state;
  if (state.discussion)
    return advanceDiscussion(state, question, callsLeft, [replies.A, replies.B]);
  const pair = [replies.A, replies.B];
  const missingInput = pair.find((receipt) => receipt.answer.proposal.kind === 'needs_input');
  if (missingInput && (state.phase === 'RESPOND' || state.phase === 'FOCUS')) {
    const summary = missingInput.answer.proposal.frontier.summary;
    return {
      ...state,
      outcome:
        callsLeft >= DialogueSeats.length
          ? { kind: 'NEEDS_INPUT', reason: summary }
          : { kind: 'STOPPED', reason: '本次调用额度已用完。' + summary },
    };
  }
  const [focus, ...pendingFocuses] =
    state.phase === 'RESPOND' || state.phase === 'FOCUS' ? liveFocuses(state, pair) : [];
  const next = { DRAFT: 'CRITIQUE', CRITIQUE: 'RESPOND' } as const;
  const nextPhase =
    state.phase === 'DRAFT' || state.phase === 'CRITIQUE'
      ? next[state.phase]
      : focus
        ? 'FOCUS'
        : undefined;
  if (nextPhase) {
    if (callsLeft >= DialogueSeats.length)
      return beginRound(state, nextPhase, focus, pendingFocuses);
    return {
      ...state,
      outcome: {
        kind: 'STOPPED',
        reason: focus
          ? `剩余额度不足以完成下一轮核查。${focus.impact}`
          : 'Remaining allowance cannot fund both replies in the next round',
      },
    };
  }
  const deferred = unresolvedDeferredIssues(state);
  const uncovered = uncoveredIssue(state, deferred);
  if (uncovered)
    return {
      ...state,
      outcome:
        callsLeft >= ReasoningDialogueMinimumCalls
          ? { kind: 'NEEDS_INPUT', reason: uncovered.reason }
          : { kind: 'STOPPED', reason: 'REASONING_DIALOGUE_RESTART_ALLOWANCE' },
    };
  const hasSubstantiveAnswer = pair.some((receipt) => receipt.answer.points.some(isConclusion));
  if (!hasSubstantiveAnswer)
    return {
      ...state,
      outcome: {
        kind: 'STOPPED',
        reason: 'Both assistants omitted an answer or a scoped statement of no new finding',
      },
    };
  return {
    ...state,
    outcome: { kind: 'CONVERGED', report: buildReport(state, question, pair, deferred) },
  };
}
