import { canonicalJson } from '../../contracts/src/index.js';
import { witnessSupportsValue } from './directed-dialogue-witness.js';
import {
  DirectedDialogueVersion,
  usesDialogueEvidence,
  type BilateralDialogueState,
  type DialogueAnswer,
  type DialogueReceipt,
  type DialogueSeat,
} from '../../contracts/src/reasoning-dialogue.js';
import {
  assignedChecks,
  changesDeliverable,
  checkStillApplies,
  checkText,
  isDeliverable,
  representativeRoutes,
} from './directed-dialogue-evidence.js';

export const seats = ['A', 'B'] as const;
export const normalized = (text: string) =>
  text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\p{P}\p{Z}\s]+/gu, '');
export const refOf = (receipt: DialogueReceipt, id: string) => receipt.turnId + '#' + id;
export function claimKey(p: DialogueAnswer['points'][number]) {
  const terms = (items: string[] = []) => items.map((s) => s.normalize('NFC').trim()).sort();
  return canonicalJson([
    p.kind ?? null,
    p.text.normalize('NFC').trim(),
    p.basis,
    terms(p.addresses),
    terms(p.conditions),
    terms(p.sources),
    p.alternative ?? null,
    ...(p.result ? [p.result] : []),
    p.supersedes ?? null,
    p.target ?? null,
  ]);
}
export function substanceKey(p: DialogueAnswer['points'][number]) {
  return claimKey({ ...p, supersedes: undefined, target: undefined });
}
/** The current independent pair may be physically serialized. Its first answer stays sealed. */
export function visibleDirectedReceipts(state: BilateralDialogueState, seat?: DialogueSeat) {
  return state.rounds.flatMap((round, index) => {
    const current = index === state.rounds.length - 1;
    if (current && seat && round.independent) return [];
    return seats.flatMap((actor) => {
      const receipt = round.replies[actor];
      return receipt && !(current && actor === seat) ? [receipt] : [];
    });
  });
}

function recordPoints(receipts: DialogueReceipt[]) {
  return receipts.flatMap((r) =>
    r.answer.points.map((p) => ({
      ...p,
      ref: refOf(r, p.id),
      seat: r.seat,
      turnId: r.turnId,
      artifactHash: r.artifactHash,
    })),
  );
}

export function uniqueClaims<T extends DialogueAnswer['points'][number]>(points: T[]): T[] {
  const seen = new Set<string>();
  return points.filter((p) => {
    const key = claimKey(p);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
export function hasRouteDiversity(points: DialogueAnswer['points'], evidenceRequired: boolean) {
  if (evidenceRequired) return representativeRoutes(points).length === 2;
  const routes = points.filter((p) => p.kind === 'route' && p.alternative);
  return (
    new Set(routes.map((p) => normalized(p.alternative!.mechanism))).size >= 2 &&
    new Set(routes.map((p) => p.conditions.map(normalized).sort().join('|'))).size >= 2
  );
}

function collectVotes(receipts: DialogueReceipt[], evidenceRequired: boolean) {
  const points = recordPoints(receipts);
  const endorsements = new Map<string, Set<DialogueSeat>>();
  const versions = new Map<string, Set<DialogueSeat>>();
  const disputed = new Set<string>();
  const answered = new Set<string>();
  const known = new Map(points.map((p) => [p.ref, p]));
  const checked = new Map<string, Set<string>>();
  const examined = new Map<string, Set<string>>();
  const deferredChecks = new Map<string, Set<string>>();
  const verifiedResults = new Map<string, Set<string>>();
  const counterexamples = new Map<string, 'OPEN' | 'UPHELD' | 'DISMISSED'>();
  const counterKey = (p: (typeof points)[number]) => {
    const target = known.get(p.target!);
    const c = p.challenge!;
    return canonicalJson([
      target ? substanceKey(target) : p.target,
      c.requirement,
      c.method,
      checkText(c.probe),
      checkText(c.observed),
      [...(c.sources ?? [])].sort(),
    ]);
  };
  for (const receipt of receipts) {
    for (const p of receipt.answer.points) {
      endorsements.set(refOf(receipt, p.id), new Set([receipt.seat]));
      const key = claimKey(p),
        authors = versions.get(key) ?? new Set<DialogueSeat>();
      authors.add(receipt.seat);
      versions.set(key, authors);
    }
    for (const reply of receipt.answer.replies) {
      const votes = endorsements.get(reply.target);
      const point = known.get(reply.target);
      if (point && point.seat !== receipt.seat && isDeliverable(point)) {
        if (point.result && reply.disposition === 'ACCEPT') {
          const covered = verifiedResults.get(point.ref) ?? new Set<string>();
          for (const check of reply.checks ?? []) {
            if (check.forResult && witnessSupportsValue(check, point.result))
              covered.add(check.requirement);
          }
          verifiedResults.set(point.ref, covered);
        } else verifiedResults.delete(point.ref);
        if (reply.disposition === 'DEFER' && reply.checks?.length)
          deferredChecks.set(point.ref, new Set(reply.checks.map((c) => c.requirement)));
        else deferredChecks.delete(point.ref);
        if (reply.disposition === 'ACCEPT' || reply.disposition === 'PARTIAL') {
          const covered = examined.get(point.ref) ?? new Set<string>();
          for (const check of reply.checks ?? []) covered.add(check.requirement);
          examined.set(point.ref, covered);
        } else examined.delete(point.ref);
      }
      if (reply.disposition === 'ACCEPT') {
        votes?.add(receipt.seat);
        if (point) disputed.delete(claimKey(point) + receipt.seat);
        if (
          evidenceRequired &&
          point &&
          point.seat !== receipt.seat &&
          isDeliverable(point) &&
          reply.checks
        ) {
          const covered = checked.get(reply.target) ?? new Set<string>();
          for (const check of reply.checks) covered.add(check.requirement);
          checked.set(reply.target, covered);
        }
      } else {
        votes?.delete(receipt.seat);
        if (point) disputed.add(claimKey(point) + receipt.seat);
        if (point?.seat !== receipt.seat) checked.delete(reply.target);
      }
      if (
        evidenceRequired &&
        point?.kind === 'objection' &&
        point.challenge &&
        point.seat !== receipt.seat
      ) {
        const decision =
          reply.disposition === 'ACCEPT'
            ? 'UPHELD'
            : reply.disposition === 'RETAIN' && reply.checks?.length
              ? 'DISMISSED'
              : 'OPEN';
        counterexamples.set(counterKey(point), decision);
      }
      if (known.get(reply.target)?.seat !== receipt.seat) {
        if (reply.disposition === 'RETAIN' || reply.disposition === 'ACCEPT')
          answered.add(reply.target);
        else answered.delete(reply.target);
      }
    }
    for (const id of receipt.answer.discussion?.agreedRefs ?? []) {
      const key = known.has(id) ? id : refOf(receipt, id);
      endorsements.get(key)?.add(receipt.seat);
    }
  }
  for (const p of points) {
    const key = claimKey(p);
    for (const actor of versions.get(key) ?? []) {
      if (!disputed.has(key + actor)) endorsements.get(p.ref)!.add(actor);
    }
  }
  return {
    points,
    known,
    endorsements,
    checked,
    examined,
    deferredChecks,
    verifiedResults,
    answered,
    counterexamples,
    counterKey,
  };
}

/** Rebuild from accepted, versioned receipts; a retry can never apply a vote twice. */
export function directedLedger(state: BilateralDialogueState, seat?: DialogueSeat) {
  const evidenceRequired = usesDialogueEvidence(state.version);
  const receipts = visibleDirectedReceipts(state, seat);
  const {
    points,
    known,
    endorsements,
    checked,
    examined,
    deferredChecks,
    verifiedResults,
    answered,
    counterexamples,
    counterKey,
  } = collectVotes(receipts, evidenceRequired);
  const retired = new Set(state.directed!.invalidated);
  for (const p of points) {
    if (
      p.supersedes &&
      (known.get(p.supersedes)?.seat === p.seat || endorsements.get(p.ref)?.size === 2)
    )
      retired.add(p.supersedes);
  }
  const current = points.filter((p) => !retired.has(p.ref));
  const endorsed = current.filter(
    (p) =>
      endorsements.get(p.ref)?.size === 2 &&
      p.addresses?.length &&
      (p.kind === 'finding' || p.kind === 'route'),
  );
  const answeredVersions = new Set(points.filter((p) => answered.has(p.ref)).map(claimKey));
  const openCases = new Set<string>();
  const objections = current.filter((p) => {
    if (p.kind !== 'objection') return false;
    if (!evidenceRequired) return !answeredVersions.has(claimKey(p));
    if (!p.challenge || retired.has(p.target!)) return false;
    const key = counterKey(p);
    if (openCases.has(key) || (counterexamples.get(key) ?? 'OPEN') !== 'OPEN') return false;
    openCases.add(key);
    return true;
  });
  const addressed = new Set<string>();
  const challenged = new Set<string>();
  for (const p of current) {
    if (p.kind !== 'objection' || !p.challenge) continue;
    const target = known.get(p.target!);
    const decision = counterexamples.get(counterKey(p)) ?? 'OPEN';
    if (decision !== 'OPEN' || retired.has(p.target!)) addressed.add(p.ref);
    if (target && decision !== 'DISMISSED') challenged.add(substanceKey(target));
    if (target && decision === 'UPHELD') addressed.add(target.ref);
  }
  const currentRefs = new Set(current.map((p) => p.ref));
  const assigned = assignedChecks(state, receipts, currentRefs);
  if (evidenceRequired)
    for (const f of [...assigned.outstanding, ...state.pendingFocuses]) {
      const target = known.get(f.pointRef);
      if (target && checkStillApplies(f, currentRefs)) challenged.add(substanceKey(target));
    }
  const accepted = evidenceRequired
    ? endorsed.filter(
        (p) =>
          !challenged.has(substanceKey(p)) && p.addresses!.every((q) => checked.get(p.ref)?.has(q)),
      )
    : endorsed;
  const diverse = hasRouteDiversity(accepted, evidenceRequired);
  const lastRevisions = new Set(
    state.rounds.flatMap((round) => {
      const last = round.phase === 'RESPOND' && round.replies.B;
      if (!last) return [];
      return last.answer.points
        .filter((p) =>
          evidenceRequired
            ? isDeliverable(p) &&
              ((p.supersedes &&
                known.has(p.supersedes) &&
                ((state.version === DirectedDialogueVersion &&
                  round.replies.A?.answer.stage?.kind === 'PROPOSE' &&
                  round.replies.A.answer.stage.items.some((item) =>
                    item.refs.includes(p.supersedes!),
                  )) ||
                  p.challenge ||
                  (p.target &&
                    known.get(p.target)?.challenge &&
                    known.get(p.target)?.target === p.supersedes)) &&
                substanceKey(p) !== substanceKey(known.get(p.supersedes)!)) ||
                (state.purpose === 'EXPLORE' &&
                  p.kind === 'route' &&
                  !diverse &&
                  last.answer.followUps.some((f) => f.target === p.id && changesDeliverable(f)) &&
                  !accepted.some(
                    (a) =>
                      a.alternative &&
                      normalized(a.alternative.mechanism) === normalized(p.alternative!.mechanism),
                  )))
            : p.supersedes ||
              (p.kind === 'route' && state.purpose === 'EXPLORE') ||
              last.answer.discussion?.agreedRefs.includes(p.id),
        )
        .map((p) => refOf(last, p.id));
    }),
  );
  const agreed = new Set((evidenceRequired ? endorsed : accepted).map(claimKey));
  const pendingReview = current.filter(
    (p) =>
      lastRevisions.has(p.ref) && !agreed.has(claimKey(p)) && !answeredVersions.has(claimKey(p)),
  );
  return {
    points,
    current,
    accepted,
    objections,
    pendingReview,
    checked,
    examined,
    deferredChecks,
    verifiedResults,
    assigned,
    addressed,
  };
}
