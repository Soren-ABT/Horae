import { createHash } from 'node:crypto';
import { canonicalJson, HoraeError } from '../../contracts/src/index.js';
import type {
  BilateralDialogueState,
  DialogueReadState,
  DialogueSeat,
  DialogueStageReport,
} from '../../contracts/src/reasoning-dialogue.js';
import type { currentStageOffer } from './directed-dialogue-stage.js';

type Offer = NonNullable<ReturnType<typeof currentStageOffer>>;
type Pending = NonNullable<DialogueStageReport['pendingReservations']>;
type Request = DialogueReadState['discussion'];
type Page = { offset: number; total: number; nextOffset: number | null; content: string };
type StageFields = { stageOffer?: Offer | undefined; pendingStageReservations: Pending };
export type StageWindow = {
  stageOffer?: Offer;
  stageOfferPage?: Page & { turnId: string };
  pendingStageReservations?: Pending;
  pendingStageReservationsPage?: Page & { version: string };
  stageReadingNote?: NonNullable<DialogueReadState['stageNote']>;
};
const bytes = (value: unknown) => Buffer.byteLength(canonicalJson(value));
const versionOf = (text: string) => createHash('sha256').update(text).digest('hex');

// Size the serialized field in its outer JSON object. Quotes and backslashes in
// a canonical stage document are escaped again when placed inside page.content.
function fitPage<T extends object>(
  text: string,
  offset: number,
  identity: T,
  key: string,
  budget: number,
) {
  const chars = Array.from(text);
  const pageAt = (end: number) => ({
    ...identity,
    offset,
    total: chars.length,
    nextOffset: end < chars.length ? end : null,
    content: chars.slice(offset, end).join(''),
  });
  let low = offset,
    high = Math.min(chars.length, offset + budget);
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (bytes({ [key]: pageAt(mid) }) <= budget) low = mid;
    else high = mid - 1;
  }
  return low > offset ? pageAt(low) : undefined;
}

/** Each returned excerpt addresses a single immutable, canonical JSON document. */
export function projectStageWindow(
  fields: StageFields,
  request: Request,
  availableBytes: number,
  previousNote?: DialogueReadState['stageNote'],
): StageWindow {
  const offer = fields.stageOffer,
    pending = fields.pendingStageReservations;
  if (!offer && !pending.length) return {};
  const noteMatches =
    previousNote &&
    (previousNote.kind === 'stage_offer'
      ? offer?.turnId === previousNote.version
      : pending.length > 0 && versionOf(canonicalJson(pending)) === previousNote.version);
  // Keep space to deliver the original. A note can never replace its source.
  const note =
    noteMatches && bytes({ stageReadingNote: previousNote }) <= availableBytes / 3
      ? { stageReadingNote: previousNote }
      : {};
  const budget = Math.max(0, Math.floor(availableBytes - bytes(note)));
  const wantsOffer = request?.kind === 'stage_offer' && request.turnId === offer?.turnId;
  const wantsPending = request?.kind === 'stage_reservations';
  const fullPending = pending.length ? bytes({ pendingStageReservations: pending }) : 0;
  const fullOffer = offer ? bytes({ stageOffer: offer }) : 0;
  // Prefer to keep a small companion document intact. If both need pages,
  // reserve most of the available space for the document actually requested.
  let offerBudget = budget;
  if (pending.length && offer) {
    const share = wantsPending ? 0.25 : 0.75;
    offerBudget =
      fullPending <= budget / 2 && !wantsPending
        ? budget - fullPending
        : Math.min(!wantsOffer ? fullOffer : budget, Math.floor(budget * share));
  }
  const window: StageWindow = {};
  if (offer && fullOffer <= offerBudget && !wantsOffer) window.stageOffer = offer;
  else if (offer) {
    const page = fitPage(
      canonicalJson(offer),
      wantsOffer ? request.offset : 0,
      { turnId: offer.turnId },
      'stageOfferPage',
      offerBudget,
    );
    if (page) window.stageOfferPage = page;
  }
  const left = budget - (Object.keys(window).length ? bytes(window) : 0);
  if (pending.length && fullPending <= left && !wantsPending)
    window.pendingStageReservations = pending;
  else if (pending.length) {
    const text = canonicalJson(pending);
    const version = versionOf(text);
    const page = fitPage(
      text,
      wantsPending && request.version === version ? request.offset : 0,
      { version },
      'pendingStageReservationsPage',
      left,
    );
    if (page) window.pendingStageReservationsPage = page;
  }
  return { ...window, ...note };
}

export function validateStageRead(fields: StageFields, request: NonNullable<Request>) {
  if (request.kind !== 'stage_offer' && request.kind !== 'stage_reservations') return;
  const offer = fields.stageOffer;
  const text =
    request.kind === 'stage_offer'
      ? offer && offer.turnId === request.turnId
        ? canonicalJson(offer)
        : undefined
      : fields.pendingStageReservations.length
        ? canonicalJson(fields.pendingStageReservations)
        : undefined;
  if (
    !text ||
    request.offset >= Array.from(text).length ||
    (request.kind === 'stage_reservations' && request.version !== versionOf(text))
  )
    throw new HoraeError(
      'REASONING_DIALOGUE_INVALID',
      'Select an existing page of the visible stage version',
    );
}

/** Repeated and overlapping pages count once. Noncontiguous reads leave a gap. */
export function mergeRanges(previous: [number, number][], start: number, end: number) {
  const ranges: [number, number][] = [...previous, [start, end]];
  ranges.sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [];
  for (const [from, to] of ranges) {
    const last = merged.at(-1);
    if (last && from <= last[1]) last[1] = Math.max(last[1], to);
    else merged.push([from, to]);
  }
  return merged;
}

export function recordStageNote(
  state: Pick<BilateralDialogueState, 'reads'>,
  seat: DialogueSeat,
  request: NonNullable<Request>,
  packet: StageWindow,
) {
  if ((request.kind !== 'stage_offer' && request.kind !== 'stage_reservations') || !request.note)
    return;
  const page =
    request.kind === 'stage_offer' ? packet.stageOfferPage : packet.pendingStageReservationsPage;
  const version = request.kind === 'stage_offer' ? request.turnId : request.version;
  if (!page || ('turnId' in page ? page.turnId : page.version) !== version) return;
  const reads = (state.reads ??= {});
  const local = (reads[seat] ??= { requests: 0, sourceIds: [], pages: [] });
  local.stageNote = {
    kind: request.kind,
    version,
    offset: page.offset,
    end: page.nextOffset ?? page.total,
    summary: request.note,
  };
}

/** Record the ranges actually delivered in the durable turn context, independent of the model reply. */
export function recordStageExposure(
  state: Pick<BilateralDialogueState, 'phase' | 'rounds' | 'reads'>,
  seat: DialogueSeat,
  packet: StageWindow,
) {
  const pendingPage = packet.pendingStageReservationsPage;
  if (packet.pendingStageReservations?.length || pendingPage) {
    const text = packet.pendingStageReservations && canonicalJson(packet.pendingStageReservations);
    const version = text ? versionOf(text) : pendingPage!.version;
    const total = text ? Array.from(text).length : pendingPage!.total;
    const start = text ? 0 : pendingPage!.offset,
      end = text ? total : (pendingPage!.nextOffset ?? total);
    const local = ((state.reads ??= {})[seat] ??= { requests: 0, sourceIds: [], pages: [] });
    const prior = local.reservationRead;
    local.reservationRead = {
      version,
      total,
      ranges: mergeRanges(prior?.version === version ? prior.ranges : [], start, end),
    };
  }
  if (seat !== 'B' || state.phase !== 'RESPOND') return;
  const current = state.rounds.at(-1)?.replies.A;
  if (current?.answer.stage?.kind !== 'PROPOSE') return;
  const full = packet.stageOffer?.turnId === current.turnId ? packet.stageOffer : undefined;
  const page = packet.stageOfferPage?.turnId === current.turnId ? packet.stageOfferPage : undefined;
  if (!full && !page) return;
  const total = full ? Array.from(canonicalJson(full)).length : page!.total;
  const start = full ? 0 : page!.offset,
    end = full ? total : (page!.nextOffset ?? total);
  const reads = (state.reads ??= {});
  const local = (reads.B ??= { requests: 0, sourceIds: [], pages: [] });
  const previous = local.stageRead;
  const prior =
    previous?.turnId === current.turnId && previous.total === total ? previous.ranges : [];
  local.stageRead = { turnId: current.turnId, total, ranges: mergeRanges(prior, start, end) };
}

export function unreadReservationIds(
  state: Pick<BilateralDialogueState, 'reads'>,
  seat: DialogueSeat,
  pending: Pending,
  addressed: ReadonlySet<string>,
) {
  if (!addressed.size) return [];
  const coverage = state.reads?.[seat]?.reservationRead;
  if (!coverage || coverage.version !== versionOf(canonicalJson(pending))) return [...addressed];
  let offset = 1; // '[' then comma-separated canonical objects
  const unread: string[] = [];
  for (const entry of pending) {
    const end = offset + Array.from(canonicalJson(entry)).length;
    if (
      addressed.has(entry.id) &&
      !coverage.ranges.some(([from, to]) => from <= offset && to >= end)
    )
      unread.push(entry.id);
    offset = end + 1;
  }
  return unread;
}

export function unreadStageOffer(state: BilateralDialogueState, offer: Offer) {
  const read = state.reads?.B?.stageRead;
  const coverage = read?.turnId === offer.turnId ? read : undefined;
  const total = coverage?.total ?? Array.from(canonicalJson(offer)).length;
  const seen = coverage?.ranges.reduce((sum, [start, end]) => sum + end - start, 0) ?? 0;
  return seen < total ? { seen, total } : undefined;
}
