import type { ToolResultPruning } from '../../contracts/src/context-runtime.js';
import { canonicalJson } from '../../contracts/src/index.js';
import { WorkProposalSchema, type WorkProposal } from '../../contracts/src/user-task.js';
import type { ArtifactStore, Store } from '../../storage/src/index.js';
import type { NativeExchange } from '../../providers/src/native-conversation.js';
import { estimateModelInput } from '../../providers/src/input-meter.js';
import type { ProviderRequest } from '../../providers/src/types.js';
import { PRESSURE_LIMITS, type ToolResultLimits } from './native-tool-pruning.js';

type Projection = { exchange: NativeExchange; pruning: ToolResultPruning[] };

type RetiredTurn = {
  operationId: string;
  turnId: string;
  promptHash: string;
  completionHash: string;
};

/** Freeze the permitted history floor before probing different window sizes.
 * Resolve frontier notes lazily, only for the selected cut. */
export function nativeUserWindow(
  store: Store,
  artifacts: ArtifactStore,
  taskId: string,
  user: string,
  turns: readonly RetiredTurn[],
  floor: number,
) {
  return (index: number, notes: boolean) => {
    if (!notes) return user;
    return withRetiredHistory(user, turns, floor, index, (operationId) => {
      const op = store.getRecord<{ taskId: string; artifactHash: string | null }>(
        'operation',
        operationId,
      );
      if (!op?.artifactHash || op.taskId !== taskId) return;
      try {
        const proposal = WorkProposalSchema.parse(
          JSON.parse(artifacts.read(op.artifactHash).toString('utf8')),
        );
        return { sourceArtifactHash: op.artifactHash, frontier: proposal.frontier };
      } catch {
        return;
      }
    });
  };
}

/** Only the capacity cut after the policy, permission and CLEAR boundary
 * can supply references or notes. Preserve the exact original user bytes. */
export function withRetiredHistory(
  user: string,
  turns: readonly RetiredTurn[],
  floor: number,
  end: number,
  lookup: (
    operationId: string,
  ) => { sourceArtifactHash: string; frontier: WorkProposal['frontier'] } | undefined,
) {
  if (end <= floor || floor < 0 || end > turns.length) return user;
  const recallable = turns
    .slice(Math.max(floor, end - 8), end)
    .map(({ operationId, turnId, promptHash, completionHash }) => ({
      operationId,
      turnId,
      promptHash,
      completionHash,
    }));
  const notes = recallable.slice(-4).flatMap(({ operationId, turnId }) => {
    const found = lookup(operationId);
    return found
      ? [{ turnId, sourceArtifactHash: found.sourceArtifactHash, frontier: found.frontier }]
      : [];
  });
  return canonicalJson({
    currentPacket: user,
    retiredHistory: {
      authority: 'public-history-extract-not-new-evidence',
      retiredCount: end - floor,
      recallable,
      notes,
    },
  });
}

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
  project: (
    index: number,
    pruning: ToolResultPruning[],
    limits?: ToolResultLimits,
  ) => NativeExchange,
  build: (start: number, exchanges: NativeExchange[], notes: boolean) => ProviderRequest,
  projectSelected?: (request: ProviderRequest) => ProviderRequest,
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
  // Rescue only the nearest excluded exchange. Never shorten results that
  // already fit, cross a clear boundary, or apply a second cut to a projection.
  // At most two extra wire estimates regardless of the session's length.
  if (best.start > floor) {
    const index = best.start - 1;
    const { results } = cache.get(index)!.exchange;
    for (const limits of PRESSURE_LIMITS) {
      if (!results.some((r) => Buffer.byteLength(r.content) > limits.toolResultBytes)) continue;
      const pruning: ToolResultPruning[] = [];
      cache.set(index, { exchange: project(index, pruning, limits), pruning });
      const rescued = probe(index);
      if (rescued.estimated <= target) {
        best = rescued;
        break;
      }
    }
  }
  if (best.start > floor && best.estimated < target) {
    const extended = probe(best.start, true);
    if (extended.estimated <= target) best = extended;
  }
  // Decide retention, pruning and optional notes before transport compression.
  // Refilling the saved bytes with older exchanges can increase the metered
  // request (and cross a gateway reservation) despite a smaller projection.
  // Project even a mandatory, over-target current packet: it can now fit.
  if (projectSelected) {
    const request = projectSelected(best.request);
    if (request !== best.request && request.maxOutputTokens === best.request.maxOutputTokens) {
      const estimated = estimateModelInput(request).inputTokens + request.maxOutputTokens;
      if (estimated <= best.estimated) return { ...best, request, estimated };
    }
  }
  return best;
}
