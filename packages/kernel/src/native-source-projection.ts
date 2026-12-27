import { canonicalJson } from '../../contracts/src/index.js';
import type { ContextSourceRef, ToolResultPruning } from '../../contracts/src/context-runtime.js';
import { chatReference } from './coding-chat-receipts.js';
import { snapshotDisclosure } from './coding-chat-content.js';
import type { ArtifactStore } from '../../storage/src/index.js';
import { markWireReferences } from './coding-wire.js';
import { factoredSource } from './coding-wire-tail.js';

/** Match pruning and forwarded results to the operation that owned them.
 * Another turn can still retain a literal copy of the same artifact. */
export function survivingNativeSources(
  exchanges: readonly { sources: ContextSourceRef[] }[],
  turns: readonly { operationId: string }[],
  pruning: readonly ToolResultPruning[],
  forwarded: ReadonlySet<string>,
  references: ReadonlySet<string> | undefined,
) {
  const replaced = new Set(pruning.map((r) => r.sourceOperationId + ':' + r.originalArtifactHash));
  return exchanges.flatMap((exchange, offset) => {
    const operationId = turns[offset]!.operationId;
    return exchange.sources.map((source) =>
      factoredSource(references, offset, source) ||
      (source.kind === 'tool' &&
        (replaced.has(operationId + ':' + source.artifactHash) ||
          forwarded.has(JSON.stringify([operationId, source.id, source.artifactHash]))))
        ? { ...source, exposure: 'REFERENCE' as const }
        : source,
    );
  });
}

/** A projected read reference affects the current packet only. A literal
 * retained copy still counts as disclosed. A chat receipt, in contrast,
 * substitutes for all copies of that observation in this transcript. */
export function projectNativeSources(
  sources: ContextSourceRef[],
  retained?: readonly ContextSourceRef[],
  references?: ReadonlySet<string>,
  artifacts?: ArtifactStore,
) {
  markWireReferences(sources, references);
  if (retained?.length) {
    const seen = new Set(sources.map(canonicalJson));
    for (const source of retained) {
      const key = canonicalJson(source);
      if (seen.has(key)) continue;
      seen.add(key);
      sources.push(source);
    }
  }
  if (!references?.size) return;
  for (const [index, source] of sources.entries()) {
    if (chatReference(references, source)) sources[index] = { ...source, exposure: 'REFERENCE' };
    else sources[index] = snapshotDisclosure(source, references, artifacts) ?? source;
  }
}
