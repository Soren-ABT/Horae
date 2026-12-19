import { canonicalJson, HoraeError } from '../../contracts/src/index.js';
import type { ClusterScope } from '../../contracts/src/cluster.js';
import type { ArtifactStore, Store } from '../../storage/src/index.js';
import type { ClusterTurnContext } from './cluster-turn-context.js';
import {
  encodedPromptBytes,
  rootContextBudget,
  userHistoryExcerpts,
} from './context-user-window.js';
import { disclosedToolCuts } from './scope-tool-history.js';

type Context = ReturnType<ClusterTurnContext['build']>;
const cost = (value: unknown, native: boolean) => encodedPromptBytes(canonicalJson(value), native);

export function workerContextBytes(slot: ClusterScope['slot']) {
  if (slot.priceProfile.unit === 'modelCalls') return rootContextBudget(slot).maxBytes!;
  return Math.min(256 * 1024, slot.priceProfile.inputTokenCeiling);
}

function compactTools(context: Context, count: number, native: boolean) {
  const { packet, recentTools } = context;
  // No raw arguments, result contents, paths or model-generated summaries in the index.
  const retiredTools = recentTools.slice(0, count).map((tool, i) => {
    const result = packet.toolResults[i]!.result;
    return {
      id: tool.resultId ?? tool.requestId,
      artifactHash: tool.artifactHash,
      scopeEpoch: tool.scopeEpoch ?? 1,
      turn: tool.turn,
      ...(tool.call ? { name: tool.call.name } : {}),
      status: result?.status === 'OK' ? 'OK' : 'CHECK_RECEIPT',
      bytes: Buffer.byteLength(canonicalJson(result)),
    };
  });
  // Very small successful observations can cost less than their summary.
  if (cost({ retiredTools }, native) >= cost(packet.toolResults.slice(0, count), native)) return;
  Object.assign(packet.localHistory, { retiredTools });
  packet.toolResults = packet.toolResults.slice(count);
}

/** The actor keeps complete originals. Re-project only the transient packet and
 * its aligned manifest. An excerpt never becomes an authoritative supplement. */
function compactSupplements(context: Context, available: number, native: boolean) {
  const { packet, supplementRecords, instructions } = context;
  const latest = supplementRecords.findLast((m) => !m.internal);
  // Explicit reads already have their own immutable pages in localHistory.
  // Counting the same older supplement again can itself exhaust the budget.
  const entries = supplementRecords.map((record, i) => ({
    record,
    text: packet.userSupplements[i]!,
    pinned: !record.pageable || record === latest,
  }));
  const older = entries.filter((entry) => !entry.pinned);
  if (!older.length) return;
  const window = {
    omittedCount: older.length,
    pageBytes: 8192,
    instruction:
      'Older supplements are in localHistory.messages. Excerpts are separate literal ranges, never complete instructions. Check relevant originals via kind recall, history {kind:messages,offset} or recallSources [{kind:message,id,expectedArtifactHash,offsetBytes,maxBytes}] before acting.',
    entries: [] as Array<{
      id: string;
      artifactHash: string;
      inputVersion: number;
      contractVersion: number;
      sequence: number;
      totalBytes: number;
      excerpts: ReturnType<typeof userHistoryExcerpts>;
    }>,
  };
  const selected = new Set(entries.filter((e) => e.pinned).map((e) => e.record.id));
  const pinned = entries.filter((e) => e.pinned).map((e) => e.text);
  // The serialized list adds one comma per additional element. The latest user
  // input is always present, so individual costs include their comma.
  let room = available - cost(pinned, native) - cost({ userHistoryWindow: window }, native);
  const reserve = Math.max(0, Math.min(8192, Math.floor(room / 4)));
  window.pageBytes = Math.min(8192, Math.max(4, Math.floor((room - 512) / (native ? 4 : 2))));
  for (const { record, text } of older.slice().reverse()) {
    const bytes = cost(text, native) + 1;
    if (bytes > room - reserve) continue;
    selected.add(record.id);
    room -= bytes;
    window.omittedCount--;
  }
  if (!window.omittedCount) return;
  const omitted = older.filter(({ record }) => !selected.has(record.id));
  for (const { record, text } of omitted.slice(-8).reverse()) {
    const { id, artifactHash, inputVersion, contractVersion, sequence } = record;
    const item = {
      id,
      artifactHash,
      inputVersion,
      contractVersion,
      sequence,
      totalBytes: Buffer.byteLength(text),
      excerpts: userHistoryExcerpts(text, 96),
    };
    const bytes = cost(item, native) + 1;
    if (bytes > room - Math.floor(reserve / 2)) break;
    window.entries.unshift(item);
    room -= bytes;
  }
  Object.assign(packet, { userHistoryWindow: window });
  const kept = entries.filter((e) => selected.has(e.record.id));
  packet.userSupplements = kept.map((e) => e.text);
  supplementRecords.splice(0, supplementRecords.length, ...kept.map((e) => e.record));
  instructions.rootSources = instructions.rootSources.filter(
    (source) => source.kind !== 'user-supplement' || selected.has(source.id),
  );
}

/** Compute byte costs over the final JSON representation. Never trim required
 * inbox entries, explicit pages, current tool batches or the root contract. */
export function fitScopeHistory(
  store: Store,
  artifacts: ArtifactStore,
  scope: ClusterScope,
  context: Context,
  packetBudget: number,
) {
  const { packet, recentTools } = context;
  const native = scope.slot.modelBinding.adapterProfile === 'native-client-tools-v1';
  const cuts = disclosedToolCuts(store, artifacts, scope, recentTools);
  const count = cuts.at(-1) ?? 0;
  if (recentTools.length)
    Object.assign(packet.localHistory, { requiredToolResults: recentTools.length - count });
  const room = () => packetBudget - cost({ ...packet, userSupplements: [] }, native) + 2;
  let available = room();
  const supplements =
    packet.userSupplements.reduce((bytes, text) => bytes + cost(text, native) + 1, 1) +
    Number(!packet.userSupplements.length);
  if (supplements <= available) return;
  if (count) {
    compactTools(context, count, native);
    available = room();
  }
  if (supplements > available) compactSupplements(context, available, native);
  if (native && cost(packet, native) > packetBudget)
    throw new HoraeError(
      'CONTEXT_CAPACITY',
      'Required worker inputs exceed the serialized native packet budget',
    );
}
