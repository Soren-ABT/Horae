import { HoraeError } from '../../contracts/src/index.js';
import {
  DirectedDialogueVersion,
  type BilateralDialogueState,
  type DialogueAnswer,
  type DialogueIntent,
  type DialogueReceipt,
  type DialogueStageReport,
  type DialogueSeat,
} from '../../contracts/src/reasoning-dialogue.js';
import { checkText, isDeliverable, representativeRoutes } from './directed-dialogue-evidence.js';
import type { directedLedger } from './directed-dialogue.js';
import { unreadReservationIds, unreadStageOffer } from './directed-dialogue-stage-window.js';
export {
  projectStageWindow,
  recordStageExposure,
  recordStageNote,
  validateStageRead,
  unreadStageOffer,
} from './directed-dialogue-stage-window.js';

type Stage = NonNullable<DialogueAnswer['stage']>;
type Ledger = ReturnType<typeof directedLedger>;
type Claim = Ledger['current'][number];
type Pending = NonNullable<DialogueStageReport['pendingReservations']>[number];
type Reservation = DialogueStageReport['proposal']['reservations'][number];
const invalid = (message: string): never => {
  throw new HoraeError('REASONING_DIALOGUE_INVALID', message);
};
const reservationId = (turn: string, index: number) => turn + '#reservation-' + (index + 1);
const severity = { LATER: 0, LIMITS_CONCLUSION: 1, BLOCKS_ACTION: 2 };
type Goal = NonNullable<DialogueIntent['stageGoal']>;
export const requestedStageAction = {
  DECISION: 'APPLY',
  OPTIONS: 'COMPARE',
  EXPERIMENT: 'EXPERIMENT',
  EVALUATION: 'REVIEW',
} as const;
function deliveryScope(goal: Goal, action: DialogueStageReport['proposal']['actionKind']) {
  if (requestedStageAction[goal] === action) return 'REQUESTED';
  // These are research designs that can inform a later choice. Execution still uses the original grant.
  if (goal === 'DECISION' && (action === 'COMPARE' || action === 'EXPERIMENT'))
    return 'PREPARATORY';
  return 'OUTSIDE';
}
function identifies(later: Reservation, earlier: Reservation, id: string) {
  return (
    later.ref === earlier.ref &&
    (later.respondsTo === id ||
      (later.impact === earlier.impact && checkText(later.reason) === checkText(earlier.reason)))
  );
}

export function stageReservations(state: BilateralDialogueState, active: ReadonlySet<string>) {
  const pending = new Map<string, Pending>();
  const seen = new Set<string>();
  let needsResponse = false;
  if (state.version !== DirectedDialogueVersion) return { pending: [], needsResponse };
  for (const round of state.rounds) {
    const a = round.replies.A,
      b = round.replies.B;
    if (round.phase !== 'RESPOND' || !a || !b) continue;
    needsResponse = false;
    const proposal = a.answer.stage,
      review = b.answer.stage;
    if (
      proposal?.kind !== 'PROPOSE' ||
      review?.kind !== 'ASSESS' ||
      review.offerTurnId !== a.turnId
    )
      continue;
    const goal = state.directed?.intent?.stageGoal;
    if (!goal || deliveryScope(goal, proposal.actionKind) === 'OUTSIDE') continue;
    const offeredRefs = new Set([
      ...proposal.items.flatMap((item) => item.refs),
      ...proposal.reservations.map((r) => r.ref),
    ]);
    if (review.readiness === 'READY' && !b.unreadOffer)
      for (const [id, prior] of pending) {
        if (
          !a.unreadReservationIds?.includes(id) &&
          !b.unreadReservationIds?.includes(id) &&
          proposal.reservations.some((r) => identifies(r, prior, id))
        )
          pending.delete(id);
      }
    for (const [i, reservation] of review.reservations.entries()) {
      if (
        !active.has(reservation.ref) ||
        reservation.impact === 'LATER' ||
        !offeredRefs.has(reservation.ref)
      )
        continue;
      if (
        proposal.reservations.some(
          (r, j) =>
            identifies(reservation, r, reservationId(a.turnId, j)) &&
            severity[reservation.impact] <= severity[r.impact],
        )
      )
        continue;
      const bucket = JSON.stringify([reservation.ref, reservation.impact]);
      const id = reservationId(b.turnId, i);
      if (![...pending.values()].some((prior) => identifies(reservation, prior, prior.id)))
        pending.set(id, { ...reservation, id, reviewTurnId: b.turnId });
      if (!seen.has(bucket)) needsResponse = true;
      seen.add(bucket);
    }
  }
  return { pending: [...pending.values()], needsResponse };
}

export function currentStageOffer(state: BilateralDialogueState) {
  if (state.version !== DirectedDialogueVersion || state.phase !== 'RESPOND') return undefined;
  const a = state.rounds.at(-1)?.replies.A;
  if (a?.answer.stage?.kind === 'PROPOSE')
    return {
      turnId: a.turnId,
      proposal: a.answer.stage,
      reservationIds: a.answer.stage.reservations.map((_, i) => reservationId(a.turnId, i)),
    };
  return undefined;
}

/** Only an earlier objection acknowledged by both seats can be discharged. */
export function unreadAddressedReservations(
  state: BilateralDialogueState,
  seat: DialogueSeat,
  proposal: Stage,
  active: ReadonlySet<string>,
) {
  const reservations =
    proposal.kind === 'PROPOSE'
      ? proposal.reservations
      : currentStageOffer(state)?.proposal.reservations;
  if (!reservations?.length) return [];
  const pending = stageReservations(state, active).pending;
  const addressed = new Set(
    pending.filter((p) => reservations.some((r) => identifies(r, p, p.id))).map((p) => p.id),
  );
  return unreadReservationIds(state, seat, pending, addressed);
}

function reservationCorrection(
  state: BilateralDialogueState,
  seat: DialogueSeat,
  prior: Pending[],
  offer: ReturnType<typeof currentStageOffer>,
  reservation: Reservation,
  current: ReadonlyMap<string, Claim>,
) {
  const problem = current.has(reservation.ref)
    ? 'ref 与保留项不匹配。'
    : 'ref 需要已发表的当前观点。';
  const retry = '重交完整对象，保留顶层 followUps，没有后续核查填 []。';
  const id = reservation.respondsTo ?? reservation.ref;
  const index = offer?.reservationIds.indexOf(id) ?? -1;
  let ref: string | undefined;
  if (seat === 'B' && offer && index >= 0 && !unreadStageOffer(state, offer))
    ref = offer.proposal.reservations[index]!.ref;
  else {
    const pending = prior.find((r) => r.id === id);
    if (pending && !unreadReservationIds(state, seat, prior, new Set([id])).length)
      ref = pending.ref;
  }
  if (ref && current.has(ref)) {
    const pair = JSON.stringify({ respondsTo: id, ref });
    const hint = `stage.reservations 的 ${problem}回应这条保留项用 ${pair}。${retry}`;
    if (hint.length <= 256) return hint;
  }
  const source =
    seat === 'B' && offer
      ? 'stageOffer 的 reservationIds 与 proposal.reservations 按相同下标配对。'
      : '';
  return `stage.reservations 的 ${problem}回应已有保留项时，respondsTo 填该项 id，ref 复制同一项的 ref。${source}${retry}`;
}

export function validateStage(
  state: BilateralDialogueState,
  seat: DialogueSeat,
  stage: Stage,
  current: ReadonlyMap<string, Claim>,
  criteria: ReadonlySet<string>,
) {
  if (
    state.version !== DirectedDialogueVersion ||
    state.phase !== 'RESPOND' ||
    !state.directed?.intent?.stageGoal
  )
    return invalid('Only an exchange for an issued stage goal can propose or review a handoff');
  const prior = stageReservations(state, new Set(current.keys())).pending;
  const offer = currentStageOffer(state);
  const visibleReservations = new Map(prior.map((r) => [r.id, r.ref]));
  if (seat === 'B' && offer)
    offer.reservationIds.forEach((id, i) =>
      visibleReservations.set(id, offer.proposal.reservations[i]!.ref),
    );
  for (const reservation of stage.reservations) {
    if (
      !current.has(reservation.ref) ||
      (reservation.respondsTo &&
        visibleReservations.get(reservation.respondsTo) !== reservation.ref)
    )
      invalid(reservationCorrection(state, seat, prior, offer, reservation, current));
  }
  if (stage.kind === 'ASSESS') {
    if (seat !== 'B' || currentStageOffer(state)?.turnId !== stage.offerTurnId)
      invalid('Assess the exact offer actually published in this exchange');
    return;
  }
  if (seat !== 'A') invalid('Only the first exchange speaker proposes this version');
  const ids = new Set(stage.items.map((item) => item.requirement));
  if (
    ids.size !== stage.items.length ||
    ids.size !== criteria.size ||
    [...ids].some((q) => !criteria.has(q))
  )
    invalid(
      `stage.items 须逐项列出 ${[...criteria].join('、')}，每项一次。待核实项也要列出，status 填 DEFERRED。`,
    );
  for (const item of stage.items) {
    if (
      item.resultRef &&
      (item.status !== 'ANSWERED' ||
        !item.refs.includes(item.resultRef) ||
        !current.get(item.resultRef)?.result)
    )
      invalid(
        'stage.items[].resultRef 仅用于 ANSWERED 项，请从该项 refs 中选择有明确 result 的已发布 finding。普通观点省略 resultRef。',
      );
    if (
      new Set(item.refs).size !== item.refs.length ||
      item.refs.some((ref) => {
        const point = current.get(ref);
        return !point || !isDeliverable(point) || !point.addresses?.includes(item.requirement);
      })
    )
      invalid(
        `stage.items 中 ${item.requirement} 的 refs 须指向已发布、addresses 含该要求的当前 finding 或 route，且 ref 不重复。暂无这种依据时填 DEFERRED、refs:[] 和具体 reason。`,
      );
  }
  if (stage.comparison) {
    const { requirement, routes } = stage.comparison;
    const item = stage.items.find((i) => i.requirement === requirement);
    if (
      stage.actionKind !== 'COMPARE' ||
      routes[0].ref === routes[1].ref ||
      routes.some(({ ref }) => !item?.refs.includes(ref) || current.get(ref)?.kind !== 'route')
    )
      invalid('Compare two different published routes for the same issued requirement');
  }
  if (stage.actionKind === 'EXPERIMENT' && !stage.experiment)
    invalid('Specify the observation, two different implications and an inconclusive result');
  if (
    stage.experiment &&
    (stage.actionKind !== 'EXPERIMENT' ||
      new Set(Object.values(stage.experiment).map(checkText)).size !== 4)
  )
    invalid('An experiment needs distinguishable observations and branches');
}

/** A confirms its own published package. B can assess that package, never edit it on A’s behalf. */
export function assessStage(
  state: BilateralDialogueState,
  a: DialogueReceipt,
  b: DialogueReceipt,
  ledger: Ledger,
  supported: Claim[],
  hasOpenCheck: boolean,
  pending: Pending[],
): DialogueStageReport | undefined {
  const goal = state.directed?.intent?.stageGoal;
  const proposal = a.answer.stage;
  if (state.version !== DirectedDialogueVersion || !goal) return undefined;
  if (proposal?.kind !== 'PROPOSE') {
    const previous =
      pending.length &&
      state.rounds.find((r) => r.replies.B?.turnId === pending[0]!.reviewTurnId)?.replies;
    if (
      !previous ||
      previous.A?.answer.stage?.kind !== 'PROPOSE' ||
      previous.B?.answer.stage?.kind !== 'ASSESS'
    )
      return undefined;
    return {
      offerTurnId: previous.A.turnId,
      reviewTurnId: previous.B.turnId,
      proposal: previous.A.answer.stage,
      review: previous.B.answer.stage,
      state: 'UNCONFIRMED',
      pendingReservations: pending,
    };
  }
  const review =
    b.answer.stage?.kind === 'ASSESS' && b.answer.stage.offerTurnId === a.turnId
      ? b.answer.stage
      : undefined;
  const result: DialogueStageReport = {
    offerTurnId: a.turnId,
    reviewTurnId: b.turnId,
    proposal,
    ...(review ? { review } : {}),
    ...(b.unreadOffer ? { unreadOffer: b.unreadOffer } : {}),
    state: 'UNCONFIRMED',
    ...(pending.length ? { pendingReservations: pending } : {}),
  };
  const scope = deliveryScope(goal, proposal.actionKind);
  if (scope === 'OUTSIDE' || b.unreadOffer) return result;
  if (
    review?.readiness !== 'READY' ||
    pending.length ||
    hasOpenCheck ||
    ledger.pendingReview.length
  )
    return result;
  const reservations = [...proposal.reservations, ...review.reservations];
  if (reservations.some((r) => r.impact === 'BLOCKS_ACTION')) return result;
  // Even if B marks its reply READY, A has not seen a substantive new limitation asserted by B.
  const knownLimits = new Set(
    proposal.reservations.filter((r) => r.impact === 'LIMITS_CONCLUSION').map((r) => r.ref),
  );
  if (
    ledger.objections.some(
      (p) => p.turnId === b.turnId || proposal.actionKind === 'APPLY' || !knownLimits.has(p.ref),
    )
  )
    return result;
  const current = new Map(ledger.current.map((p) => [p.ref, p]));
  const accepted = new Set(supported.map((p) => p.ref));
  const versions = new Set<string>();
  for (const item of proposal.items) {
    if (
      item.status === 'ANSWERED' &&
      state.directed?.intent?.numericRequirements?.includes(item.requirement) &&
      !item.resultRef
    )
      return result;
    if (
      item.resultRef &&
      (!accepted.has(item.resultRef) ||
        !ledger.verifiedResults.get(item.resultRef)?.has(item.requirement))
    )
      return result;
    for (const ref of item.refs) {
      if (!current.has(ref)) return result;
      const examined = ledger.examined.get(ref)?.has(item.requirement);
      if (
        !examined &&
        !(item.status === 'DEFERRED' && ledger.deferredChecks.get(ref)?.has(item.requirement))
      )
        return result;
      if (item.status === 'DEFERRED') {
        // An unresolved scientific question may still support a reviewed comparison or experiment.
        if (examined && (proposal.actionKind === 'COMPARE' || proposal.actionKind === 'EXPERIMENT'))
          versions.add(ref);
        continue;
      }
      if (proposal.actionKind === 'APPLY' && !accepted.has(ref)) return result;
      versions.add(ref);
    }
  }
  // A package containing only gaps has no reviewed action to hand off.
  if (!versions.size) return result;
  const claims = [...versions].map((ref) => current.get(ref)!);
  if (proposal.actionKind === 'COMPARE') {
    if (state.directed?.optionComparison && !proposal.comparison) return result;
    if (representativeRoutes(claims, proposal.comparison).length < 2) return result;
  }
  if (
    proposal.actionKind === 'EXPERIMENT' &&
    state.purpose === 'EXPLORE' &&
    new Set(claims.map((p) => checkText(p.alternative?.mechanism ?? p.text))).size < 2
  )
    return result;
  result.state =
    scope === 'REQUESTED' && proposal.items.every((item) => item.status === 'ANSWERED')
      ? 'READY'
      : 'CONDITIONAL';
  return result;
}
