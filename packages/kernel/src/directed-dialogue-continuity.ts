import { canonicalJson } from '../../contracts/src/index.js';
import {
  DirectedDialogueVersion,
  type BilateralDialogueState,
  type DialogueReceipt,
  type DialogueSeat,
} from '../../contracts/src/reasoning-dialogue.js';
import { visibleDirectedReceipts } from './directed-dialogue-ledger.js';
import { projectDeliveredReadings } from './directed-dialogue-readings.js';
import { projectSeatMemory } from './directed-dialogue-seat-memory.js';

const bytes = (value: unknown) => Buffer.byteLength(canonicalJson(value));

type SpeechEntry = {
  seat: DialogueSeat;
  turnId: string;
  pointCount: number;
  replyCount: number;
  points?: string[];
  replies?: Array<Pick<DialogueReceipt['answer']['replies'][number], 'target' | 'disposition'>>;
};

function discussionPage(visible: DialogueReceipt[], offset: number, budget: number) {
  const page = {
    offset,
    total: visible.length,
    entries: [] as SpeechEntry[],
    nextOffset: null as number | null,
  };
  for (let i = offset; i < Math.min(visible.length, offset + 12); i++) {
    const { seat, turnId, answer } = visible[visible.length - 1 - i]!;
    const entry: SpeechEntry = {
      seat,
      turnId,
      pointCount: answer.points.length,
      replyCount: answer.replies.length,
    };
    page.entries.push(entry);
    page.nextOffset = i + 1 < visible.length ? i + 1 : null;
    if (bytes({ sharedDiscussion: page }) > budget) {
      page.entries.pop();
      page.nextOffset = i;
      break;
    }
    // Preserve the original speaker and the target of their response. No implied peer vote.
    if (answer.points.length) entry.points = answer.points.slice(0, 4).map((p) => p.id);
    if (answer.replies.length)
      entry.replies = answer.replies.slice(0, 4).map(({ target, disposition }) => ({
        target,
        disposition,
      }));
    if (bytes({ sharedDiscussion: page }) > budget) {
      delete entry.points;
      delete entry.replies;
    }
  }
  return page.entries.length ? page : undefined;
}

/** Derived only from settled, visible speeches. Reading either projection cannot settle a claim. */
export function projectDialogueContinuity(
  state: BilateralDialogueState,
  seat: DialogueSeat,
  maxBytes: number,
  visibleSourceIds: ReadonlySet<string>,
  canRead: (id: string, hash: string) => boolean = () => false,
) {
  if (state.version !== DirectedDialogueVersion || !state.directed || maxBytes < 1) return {};
  const visible = visibleDirectedReceipts(state, seat);
  const request = state.reads?.[seat]?.discussion;
  const paging = request?.kind === 'timeline';
  const records = state.deliveredReadings?.[seat] ?? [];
  const reading = request?.kind === 'readings';
  const readings = records.length
    ? projectDeliveredReadings(
        records,
        new Set(visible.map((r) => r.turnId)),
        canRead,
        reading ? maxBytes : Math.floor(maxBytes / (paging ? 5 : 3)),
        reading ? request.offset : 0,
      )
    : {};
  // A larger explicit window can open an abbreviated automatic directory. If even
  // that window cannot hold one pointer, don't advertise the same cursor again.
  if (reading && readings.readingPage?.windowLimited) readings.readingPage.nextOffset = null;
  const remaining = maxBytes - bytes(readings);
  const sharedDiscussion = discussionPage(
    visible,
    paging ? request.offset : 0,
    paging ? remaining : Math.floor(remaining / 2),
  );
  const shared = sharedDiscussion ? { ...readings, sharedDiscussion } : readings;
  const memoryBudget = maxBytes - bytes(shared) - Buffer.byteLength(',"seatMemory":');
  const seatMemory =
    memoryBudget > 0 && projectSeatMemory(state, seat, memoryBudget, visibleSourceIds);
  return seatMemory ? { ...shared, seatMemory } : shared;
}
