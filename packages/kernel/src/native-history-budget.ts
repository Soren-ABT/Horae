import type { ToolResultPruning } from '../../contracts/src/context-runtime.js';
import type { NativeExchange } from '../../providers/src/native-conversation.js';
import { estimateModelInput } from '../../providers/src/input-meter.js';
import type { ProviderRequest } from '../../providers/src/types.js';

type Projection = { exchange: NativeExchange; pruning: ToolResultPruning[] };

/** A pressure notice is a one-turn projection, not part of the next user's
 * input. Replaying it would silently carry retired sources across a later
 * CLEAR, even though the source turns are no longer in the active session.
 * Keep the immutable wire prompt for receipts and only unwrap our own envelope. */
export function replayNativeUser(user: string): string {
  if (!user.startsWith('{"currentPacket":') || !user.includes('"retiredHistory":')) return user;
  try {
    const outer = JSON.parse(user);
    const retired = outer.retiredHistory;
    if (
      Object.keys(outer).length === 2 &&
      typeof outer.currentPacket === 'string' &&
      retired?.authority === 'public-history-extract-not-new-evidence' &&
      Number.isSafeInteger(retired.retiredCount) &&
      Array.isArray(retired.recallable) &&
      Array.isArray(retired.notes)
    )
      return outer.currentPacket;
  } catch {
    // A structured fallback can also contain plain text.
  }
  return user;
}

/** Never split a call from its result. Probe suffixes without optional retired-history
 * notes so adding a JSON wrapper cannot evict recent exchanges or the current input.
 * The extra reminder in the header is identical for all candidates after a cut. */
export function fitNativeHistory(
  floor: number,
  end: number,
  target: number,
  project: (index: number, pruning: ToolResultPruning[]) => NativeExchange,
  build: (start: number, exchanges: NativeExchange[], notes: boolean) => ProviderRequest,
) {
  const cache = new Map<number, Projection>();
  const probe = (start: number, notes = false) => {
    const pruning: ToolResultPruning[] = [];
    const exchanges: NativeExchange[] = [];
    for (let index = start; index < end; index++) {
      let entry = cache.get(index);
      if (!entry) {
        const records: ToolResultPruning[] = [];
        entry = { exchange: project(index, records), pruning: records };
        cache.set(index, entry);
      }
      pruning.push(...entry.pruning);
      exchanges.push(entry.exchange);
    }
    const request = build(start, exchanges, notes);
    const estimated = estimateModelInput(request).inputTokens + request.maxOutputTokens;
    return { request, estimated, start, pruning, notes };
  };
  let best = probe(floor);
  if (best.estimated > target && floor < end) {
    let lo = floor + 1;
    best = probe(end);
    if (best.estimated <= target) {
      while (lo < best.start) {
        const mid = Math.floor((lo + best.start) / 2);
        const candidate = probe(mid);
        if (candidate.estimated <= target) best = candidate;
        else lo = mid + 1;
      }
    }
  }
  if (best.start > floor && best.estimated < target) {
    const extended = probe(best.start, true);
    if (extended.estimated <= target) return extended;
  }
  return best;
}
