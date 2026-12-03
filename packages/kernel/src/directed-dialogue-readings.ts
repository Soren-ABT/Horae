import { canonicalJson } from '../../contracts/src/index.js';
import type {
  BilateralDialogueState,
  DialogueDeliveredReading,
  DialogueSeat,
} from '../../contracts/src/reasoning-dialogue.js';
import type { DialogueHistoryPage } from './reasoning-dialogue-context.js';
import { mergeRanges } from './directed-dialogue-stage-window.js';

export type ReadingPacket = {
  readPages?: DialogueHistoryPage[];
  speechPage?: { turnId: string; offset: number; content: string; view?: 'message' };
  readingPage?: { offset: number; total: number; nextOffset: number | null; windowLimited?: true };
};

/** Record pages that reached the seat. A request for a page alone proves no exposure. */
export function recordDeliveredReadings(
  state: Pick<BilateralDialogueState, 'deliveredReadings'>,
  seat: DialogueSeat,
  packet: ReadingPacket,
) {
  const readings = state.deliveredReadings?.[seat] ?? [];
  for (const page of packet.readPages ?? []) {
    if (page.kind !== 'source' || !page.lengthBytes) continue;
    const entry = readings.find(
      (r) => r.kind === 'source' && r.id === page.id && r.artifactHash === page.artifactHash,
    );
    const end = page.offsetBytes + page.lengthBytes;
    if (entry?.kind === 'source')
      entry.byteRanges = mergeRanges(entry.byteRanges, page.offsetBytes, end);
    else
      readings.push({
        kind: 'source',
        id: page.id,
        artifactHash: page.artifactHash,
        byteRanges: [[page.offsetBytes, end]],
      });
  }
  const page = packet.speechPage;
  if (page?.content) {
    const view = page.view ?? 'answer';
    const entry = readings.find(
      (r) => r.kind === 'speech' && r.turnId === page.turnId && r.view === view,
    );
    const end = page.offset + Array.from(page.content).length;
    if (entry?.kind === 'speech')
      entry.codePointRanges = mergeRanges(entry.codePointRanges, page.offset, end);
    else
      readings.push({
        kind: 'speech',
        turnId: page.turnId,
        view,
        codePointRanges: [[page.offset, end]],
      });
  }
  if (readings.length) (state.deliveredReadings ??= {})[seat] = readings;
}

/** Pointers contain no excerpts and do not add any source to the current evidence allowlist. */
export function projectDeliveredReadings(
  records: DialogueDeliveredReading[],
  visibleTurns: Set<string>,
  canRead: (id: string, hash: string) => boolean,
  budget: number,
  offset = 0,
): {
  ownReadPages?: DialogueDeliveredReading[];
  readingPage?: NonNullable<ReadingPacket['readingPage']>;
} {
  const allowed = records
    .filter((r) =>
      r.kind === 'source' ? canRead(r.id, r.artifactHash) : visibleTurns.has(r.turnId),
    )
    .reverse();
  const total = allowed.reduce(
    (n, r) => n + (r.kind === 'source' ? r.byteRanges : r.codePointRanges).length,
    0,
  );
  if (offset < 0 || offset >= total) return {};
  const readingPage: NonNullable<ReadingPacket['readingPage']> = {
    offset,
    total,
    nextOffset: offset,
  };
  const ownReadPages: DialogueDeliveredReading[] = [];
  const packet = { ownReadPages, readingPage };
  let skip = offset,
    next = offset;
  // The cursor counts exact ranges in authorized records. Do not collapse a gap to
  // make an entry fit. Keep the original ascending range order inside each row.
  for (const record of allowed) {
    const ranges = record.kind === 'source' ? record.byteRanges : record.codePointRanges;
    if (skip >= ranges.length) {
      skip -= ranges.length;
      continue;
    }
    const selected: [number, number][] = [];
    ownReadPages.push(
      record.kind === 'source'
        ? { ...record, byteRanges: selected }
        : { ...record, codePointRanges: selected },
    );
    const start = ranges.length - 1 - skip;
    skip = 0;
    for (let j = start; j >= 0; j--) {
      selected.unshift(ranges[j]!);
      readingPage.nextOffset = next + 1 < total ? next + 1 : null;
      if (Buffer.byteLength(canonicalJson(packet)) > budget) {
        selected.shift();
        if (!selected.length) ownReadPages.pop();
        readingPage.nextOffset = next;
        if (ownReadPages.length) return packet;
        readingPage.windowLimited = true;
        return Buffer.byteLength(canonicalJson({ readingPage })) <= budget ? { readingPage } : {};
      }
      next++;
    }
  }
  return packet;
}

/** A seat may page only its issued index, or open it after receiving its first original. */
export function visibleReadingOffset(packet: ReadingPacket | undefined, offset: number) {
  if (packet?.readingPage && offset < packet.readingPage.total) return true;
  return (
    offset === 0 &&
    (!!packet?.speechPage?.content ||
      !!packet?.readPages?.some((p) => p.kind === 'source' && p.lengthBytes > 0))
  );
}
