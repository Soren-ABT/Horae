import { canonicalJson } from '../../contracts/src/index.js';
import {
  DirectedDialogueVersion,
  type BilateralDialogueState,
  type DialogueAnswer,
  type DialogueReceipt,
  type DialogueSeat,
} from '../../contracts/src/reasoning-dialogue.js';
import { checkStillApplies } from './directed-dialogue-evidence.js';
import {
  directedLedger,
  refOf,
  substanceKey,
  visibleDirectedReceipts,
} from './directed-dialogue-ledger.js';

type Section = 'message' | 'points' | 'replies' | 'inputReplies' | 'reservations' | 'followUps';
type Kind = 'PUBLIC_ARGUMENT' | 'POSITION' | 'REPLY' | 'INPUT_REPLY' | 'RESERVATION' | 'OPEN_CHECK';
interface Note {
  kind: Kind;
  turnId: string;
  text: string;
  ref?: string;
  target?: string;
  pointKind?: string;
  result?: NonNullable<DialogueAnswer['points'][number]['result']>;
  requirements?: string[];
  disposition?: string;
  basis?: string;
  conditions?: string[];
  conditionCount?: number;
  mechanism?: string;
  tradeoff?: string;
  supplementId?: string;
  impact?: string;
  checkId?: string;
  observation?: string;
  consequence?: string;
  sources?: string[];
  unresolvedAtTurn?: string[];
}
interface Located {
  note: Note;
  receipt: DialogueReceipt;
  section: Section;
  index: number;
}
type AddNote = (key: string, section: Section, index: number, data: Omit<Note, 'turnId'>) => void;
const excerpt = (s: string) => {
  const characters = Array.from(s);
  return characters.length <= 160 ? s : characters.slice(0, 159).join('') + '…';
};

// readDiscussion uses code-point offsets in the canonical answer, or the message-only view.
type SpeechIndex = { original: string; offsets: Map<Section, number[]> };
function locate(
  { note, receipt, section, index }: Located,
  cache: Map<DialogueReceipt, SpeechIndex>,
) {
  if (section === 'message') return { ...note, view: 'message' as const, offset: 0 };
  let speech = cache.get(receipt);
  if (!speech) {
    speech = { original: canonicalJson(receipt.answer), offsets: new Map() };
    cache.set(receipt, speech);
  }
  let offsets = speech.offsets.get(section);
  if (!offsets) {
    const start = section === 'reservations' ? speech.original.indexOf('"stage":') : 0;
    const key = JSON.stringify(section) + ':[';
    const arrayStart = speech.original.indexOf(key, start) + key.length;
    offsets = [Array.from(speech.original.slice(0, arrayStart)).length];
    speech.offsets.set(section, offsets);
  }
  const items =
    section === 'reservations' ? receipt.answer.stage!.reservations : receipt.answer[section]!;
  while (offsets.length <= index) {
    const previous = offsets.length - 1;
    offsets.push(offsets[previous]! + Array.from(canonicalJson(items[previous])).length + 1);
  }
  return { ...note, offset: offsets[index]! };
}

function currentOffer(receipt: DialogueReceipt, visible: DialogueReceipt[], active: Set<string>) {
  const stage = receipt.answer.stage;
  const offer =
    stage?.kind === 'ASSESS'
      ? visible.find((r) => r.turnId === stage.offerTurnId && r.seat !== receipt.seat)?.answer.stage
      : stage;
  return (
    offer?.kind === 'PROPOSE' &&
    offer.items.every((item) => item.refs.every((ref) => active.has(ref))) &&
    offer.reservations.every((r) => active.has(r.ref))
  );
}

function positionNote(p: DialogueAnswer['points'][number], ref: string): Omit<Note, 'turnId'> {
  const sources = [...new Set([...p.sources, ...(p.challenge?.sources ?? [])])];
  return {
    kind: 'POSITION',
    ref,
    text: excerpt(p.text),
    basis: p.basis,
    ...(p.result ? { result: p.result } : {}),
    ...(p.kind ? { pointKind: p.kind } : {}),
    ...(p.addresses?.length ? { requirements: p.addresses } : {}),
    ...(p.conditions.length ? { conditions: p.conditions.slice(0, 2).map(excerpt) } : {}),
    ...(p.conditions.length > 2 ? { conditionCount: p.conditions.length } : {}),
    ...(p.alternative
      ? { mechanism: excerpt(p.alternative.mechanism), tradeoff: excerpt(p.alternative.tradeoff) }
      : {}),
    ...(sources.length ? { sources } : {}),
  };
}

function branchOrder(positions: Located[]) {
  const routes = new Set<string>();
  const branches: Located[] = [],
    remaining: Located[] = [];
  for (const position of positions) {
    const p = position.receipt.answer.points[position.index]!;
    const key = p.alternative && canonicalJson([p.alternative.mechanism, [...p.conditions].sort()]);
    if (key && !routes.has(key)) {
      routes.add(key);
      branches.push(position);
    } else remaining.push(position);
  }
  return [...branches, ...remaining];
}

function addReplies(
  answer: DialogueAnswer,
  active: ReadonlySet<string>,
  permitted: (ids: string[]) => boolean,
  seen: Set<string>,
  add: AddNote,
) {
  answer.replies.forEach((r, i) => {
    if (!active.has(r.target)) return;
    const sources = [...new Set(r.checks?.flatMap((c) => c.sources ?? []))];
    // A later disposition replaces the earlier one even when its evidence cannot be disclosed.
    if (!permitted(sources)) {
      seen.add('REPLY:' + r.target);
      return;
    }
    const check = r.checks?.[0];
    add(r.target, 'replies', i, {
      kind: 'REPLY',
      target: r.target,
      disposition: r.disposition,
      text: excerpt(r.reason),
      ...(check
        ? { observation: excerpt(check.observed), consequence: excerpt(check.consequence) }
        : {}),
      ...(sources.length ? { sources } : {}),
    });
  });
}

function collectSeatNotes(
  state: BilateralDialogueState,
  seat: DialogueSeat,
  visibleSources: ReadonlySet<string>,
) {
  const ledger = directedLedger(state, seat);
  const receipts = visibleDirectedReceipts(state, seat);
  const own = receipts.filter((r) => r.seat === seat).reverse();
  const permitted = (sources: readonly string[] = []) =>
    sources.every((id) => visibleSources.has(id));
  const active = new Set(
    ledger.current
      .filter((p) => permitted(p.sources) && permitted(p.challenge?.sources))
      .map((p) => p.ref),
  );
  for (const p of ledger.current) if (p.target && !active.has(p.target)) active.delete(p.ref);
  const obligations = state.directed!.inputObligations ?? [];
  const latestInput = obligations.at(-1)?.id;
  const answeredLatestAt = latestInput
    ? own.findIndex((r) => r.answer.inputReplies?.some((i) => i.supplementId === latestInput))
    : own.length;
  const latestStageAt = own.findIndex((r) => r.answer.stage);
  const checks = new Map(
    [...ledger.assigned.outstanding, ...state.pendingFocuses]
      .filter((f) => f.suppliedBy === seat && checkStillApplies(f, active) && permitted(f.sources))
      .map((f) => [f.id, f]),
  );
  const buckets: Record<Kind, Located[]> = {
    POSITION: [],
    REPLY: [],
    INPUT_REPLY: [],
    RESERVATION: [],
    OPEN_CHECK: [],
    PUBLIC_ARGUMENT: [],
  };
  const seen = new Set<string>();
  for (const [age, receipt] of own.entries()) {
    const { answer, turnId } = receipt;
    const add: AddNote = (key, section, index, data) => {
      const identity = data.kind + ':' + key;
      if (seen.has(identity)) return;
      seen.add(identity);
      buckets[data.kind].push({ section, index, receipt, note: { turnId, ...data } });
    };
    answer.points.forEach((p, i) => {
      const ref = refOf(receipt, p.id);
      if (!active.has(ref) || ledger.addressed.has(ref)) return;
      add(substanceKey(p), 'points', i, positionNote(p, ref));
    });
    addReplies(answer, active, permitted, seen, add);
    const sourcesVisible =
      answer.points.every((p) => permitted(p.sources) && permitted(p.challenge?.sources)) &&
      answer.replies.every((r) => r.checks?.every((c) => permitted(c.sources)) !== false) &&
      answer.followUps.every((f) => permitted(f.sources));
    const stage = answer.stage;
    const stageCurrent =
      !stage || (currentOffer(receipt, receipts, active) && !receipt.unreadOffer);
    if (sourcesVisible)
      answer.inputReplies?.forEach((r, i) => {
        const o = obligations.find((o) => o.id === r.supplementId);
        if (
          o &&
          (o.id === latestInput ||
            (o.affected.length && o.affected.every((ref) => active.has(ref))))
        )
          add(o.id, 'inputReplies', i, {
            kind: 'INPUT_REPLY',
            supplementId: o.id,
            disposition: r.disposition,
            text: excerpt(r.reason),
          });
      });
    if (
      stage &&
      sourcesVisible &&
      stageCurrent &&
      age === latestStageAt &&
      age <= answeredLatestAt
    ) {
      stage.reservations.forEach((r, i) => {
        if (active.has(r.ref))
          add(String(i), 'reservations', i, {
            kind: 'RESERVATION',
            target: r.ref,
            impact: r.impact,
            text: excerpt(r.reason),
          });
      });
    }
    answer.followUps.forEach((f, i) => {
      const target = active.has(f.target) ? f.target : refOf(receipt, f.target);
      for (const [id, pending] of checks)
        if (
          pending.pointRef === target &&
          f.requirement === pending.requirement &&
          f.method === pending.method &&
          f.clue === pending.clue &&
          f.check === pending.check &&
          f.impact === pending.impact
        ) {
          add(id, 'followUps', i, {
            kind: 'OPEN_CHECK',
            target,
            checkId: id,
            text: excerpt(f.check),
            impact: excerpt(f.impact),
            ...(pending.sources?.length ? { sources: pending.sources } : {}),
          });
          checks.delete(id);
        }
    });
    // Free prose is a dated excerpt, never an inferred present position. Only retain the last
    // public argument when its anchors and cited sources still belong to this topic and seat.
    if (
      age === 0 &&
      age <= answeredLatestAt &&
      stageCurrent &&
      sourcesVisible &&
      safeArgument(answer, receipt, active, ledger.addressed)
    ) {
      add(turnId, 'message', 0, {
        kind: 'PUBLIC_ARGUMENT',
        text: excerpt(answer.proposal.message),
        ...(answer.proposal.frontier.unresolved.length
          ? { unresolvedAtTurn: answer.proposal.frontier.unresolved.slice(0, 2).map(excerpt) }
          : {}),
      });
    }
  }
  if (state.purpose === 'EXPLORE') buckets.POSITION = branchOrder(buckets.POSITION);
  return buckets;
}

function safeArgument(
  answer: DialogueAnswer,
  receipt: DialogueReceipt,
  active: ReadonlySet<string>,
  addressed: ReadonlySet<string>,
) {
  return (
    (answer.points.length > 0 || answer.replies.length > 0) &&
    answer.points.every(
      (p) => active.has(refOf(receipt, p.id)) && !addressed.has(refOf(receipt, p.id)),
    ) &&
    answer.replies.every((r) => active.has(r.target)) &&
    answer.followUps.every((f) => active.has(f.target) || active.has(refOf(receipt, f.target))) &&
    (!answer.stage ||
      (answer.stage.reservations.every((r) => active.has(r.ref)) &&
        (answer.stage.kind !== 'PROPOSE' ||
          answer.stage.items.every((item) => item.refs.every((ref) => active.has(ref))))))
  );
}

/** A reproducible projection of this seat's own public receipts. It adds no votes or source rights. */
export function projectSeatMemory(
  state: BilateralDialogueState,
  seat: DialogueSeat,
  maxBytes: number,
  visibleSourceIds: ReadonlySet<string> = new Set(),
) {
  if (
    state.version !== DirectedDialogueVersion ||
    !state.directed?.intent ||
    state.directed.routing ||
    state.outcome ||
    !Number.isFinite(maxBytes) ||
    maxBytes < 96
  )
    return undefined;
  const groups = Object.values(collectSeatNotes(state, seat, visibleSourceIds));
  const total = groups.reduce((n, entries) => n + entries.length, 0);
  const entries: ReturnType<typeof locate>[] = [];
  const coordinates = new Map<DialogueReceipt, SpeechIndex>();
  const result = { seat, topicVersion: state.directed.topicVersion, entries, omitted: total };
  let bytes = Buffer.byteLength(canonicalJson(result));
  for (let i = 0; groups.some((group) => i < group.length); i++) {
    for (const group of groups) {
      const item = group[i];
      if (!item) continue;
      // Coordinates add at most a handful of bytes. Skip long entries before paging their originals.
      if (bytes + Buffer.byteLength(canonicalJson(item.note)) > maxBytes) continue;
      const entry = locate(item, coordinates);
      const cost = Buffer.byteLength(canonicalJson(entry)) + Number(entries.length > 0);
      if (bytes + cost > maxBytes) continue;
      entries.push(entry);
      bytes += cost;
      result.omitted--;
    }
    if (bytes + 64 > maxBytes) break;
  }
  if (!entries.length) {
    const first = groups.find((group) => group.length)?.[0];
    if (!first) return undefined;
    const at = locate(first, coordinates);
    const pointer = {
      kind: at.kind,
      turnId: at.turnId,
      offset: at.offset,
      text: '…',
      ...('view' in at ? { view: 'message' as const } : {}),
    };
    if (
      Buffer.byteLength(canonicalJson({ ...result, entries: [pointer], omitted: total - 1 })) <=
      maxBytes
    ) {
      entries.push(pointer);
      result.omitted--;
    }
  }
  return entries.length ? result : undefined;
}
