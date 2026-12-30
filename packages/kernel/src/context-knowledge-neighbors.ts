import { createHash } from 'node:crypto';
import { missingIdentifiers, requestedNeighbors } from '../../knowledge/src/evidence-window.js';
import type { KnowledgeCorpus } from '../../knowledge/src/corpus.js';
import type { ArtifactStore, Store } from '../../storage/src/index.js';
import { USER_TASK_LIMITS, type UserToolBudget } from '../../contracts/src/user-task.js';
import type { ContextRetrievalAuthority } from './context-retrieval.js';
import type { KnowledgeSnippet } from './context-management-search-projection.js';

type Ranked = ReturnType<ContextRetrievalAuthority['result']>;
type Block = Ranked['blocks'][number];
type Hit = Ranked['hits'][number];
type Range = Pick<Block, 'artifactHash' | 'offsetBytes' | 'lengthBytes'>;
export type KnowledgeNeighbor = {
  anchor: Hit;
  block: Block;
  snippet: KnowledgeSnippet;
};

export function remainingSearchBudget(store: Store, taskId: string) {
  const budget = store.getRecord<UserToolBudget>('user-tool-budget', taskId);
  return {
    result: budget
      ? USER_TASK_LIMITS.toolResultBytes - budget.resultBytesUsed - budget.resultBytesReserved
      : Infinity,
    scan: budget
      ? USER_TASK_LIMITS.toolScannedBytes - budget.scannedBytesUsed - budget.scannedBytesReserved
      : Infinity,
  };
}

export function unmatchedIdentifiers(query: string, hit: Hit) {
  return missingIdentifiers(query, hit.excerpt).filter((id) => Buffer.byteLength(id) <= 64);
}

function overlaps(visited: Range[], next: Range) {
  return visited.some(
    (seen) =>
      seen.artifactHash === next.artifactHash &&
      seen.offsetBytes < next.offsetBytes + next.lengthBytes &&
      next.offsetBytes < seen.offsetBytes + seen.lengthBytes,
  );
}

/** Project only a real paragraph on the anchor's physical PDF page. A final LF
 * can belong to the synthetic separator, so use the extraction span as the end. */
function paragraph(anchor: Hit, block: Block, bytes: Buffer): KnowledgeSnippet | undefined {
  let end = block.offsetBytes + block.lengthBytes;
  if (anchor.origin || block.origin) {
    const page = anchor.pdfSpans?.[0],
      target = block.pdfSpans?.[0];
    if (
      !page ||
      !target ||
      anchor.pdfSpans!.length !== 1 ||
      block.pdfSpans!.length !== 1 ||
      anchor.origin?.extractionHash !== block.origin?.extractionHash ||
      page.pageIndex !== target.pageIndex ||
      target.startBytes !== block.offsetBytes ||
      target.endBytes > end
    )
      return;
    end = target.endBytes;
  }
  const excerptBytes = end - block.offsetBytes;
  if (
    excerptBytes <= 0 ||
    bytes.length !== block.lengthBytes ||
    createHash('sha256').update(bytes).digest('hex') !== block.contentHash
  )
    return;
  const excerpt = bytes.toString('utf8', 0, excerptBytes);
  if (excerpt.includes('\f') || Buffer.byteLength(excerpt) !== excerptBytes) return;
  return {
    ...block,
    excerptOffsetBytes: block.offsetBytes,
    excerptBytes,
    excerpt,
    ...(block.origin ? { includesSyntheticSeparator: false } : {}),
  };
}

/** Discover bounded, non-scoring supplements. The original ranked list, its
 * scores and totalMatches stay intact. Recheck the full immutable source once
 * per eligible document, accounting for its entire size, even on a duplicate. */
export function knowledgeNeighbors(
  artifacts: ArtifactStore,
  corpus: KnowledgeCorpus,
  query: string,
  result: Pick<Ranked, 'blocks' | 'hits'>,
  prior: readonly Range[],
  remainingBytes: number,
  scanBudget: number,
) {
  const items: KnowledgeNeighbor[] = [];
  let scannedBytes = 0;
  if (!corpus.generation.sparseIndex || remainingBytes <= 0 || scanBudget <= 0)
    return { items, scannedBytes };
  const used = [...prior];
  const anchors = new Map<string, { hit: Hit; count: number; index: number }>();
  const visited = new Set<string>();
  for (const hit of result.hits) {
    if (visited.has(hit.documentId)) continue;
    visited.add(hit.documentId);
    const count = requestedNeighbors(query, hit.excerpt, hit.blockType);
    if (
      !count ||
      hit.excerptOffsetBytes !== hit.offsetBytes ||
      hit.excerptBytes !== hit.lengthBytes ||
      hit.includesSyntheticSeparator
    )
      continue;
    anchors.set(hit.documentId, { hit, count, index: -1 });
  }
  if (!anchors.size) return { items, scannedBytes };
  for (const [i, block] of result.blocks.entries()) {
    const entry = anchors.get(block.documentId);
    if (entry && entry.hit.blockId === block.blockId) entry.index = i;
  }
  const docs = new Map(corpus.generation.documents.map((d) => [d.id, d]));
  for (const { hit, count, index } of anchors.values()) {
    const doc = docs.get(hit.documentId);
    if (
      index < 0 ||
      !doc ||
      doc.artifactHash !== hit.artifactHash ||
      remainingBytes <= 0 ||
      scannedBytes + doc.size > scanBudget
    )
      continue;
    const start = hit.offsetBytes + hit.lengthBytes;
    const parent = hit.blockType === 'heading' ? hit.blockId : hit.parentId;
    let cursor = start,
      needed = count,
      source: Buffer | undefined;
    for (let i = index + 1; needed > 0 && i < result.blocks.length; i++) {
      const block = result.blocks[i]!;
      if (
        block.documentId !== hit.documentId ||
        block.artifactHash !== hit.artifactHash ||
        block.blockType !== 'paragraph' ||
        block.parentId !== parent ||
        block.offsetBytes !== cursor ||
        block.lengthBytes <= 0 ||
        cursor + block.lengthBytes - start > 256
      )
        break;
      if (!source) {
        scannedBytes += doc.size;
        const verified = artifacts.readRange(doc.artifactHash, start, 256);
        if (verified.size !== doc.size) break;
        source = verified.bytes;
      }
      const from = cursor - start;
      cursor += block.lengthBytes;
      const snippet = paragraph(hit, block, source.subarray(from, cursor - start));
      if (!snippet) break;
      if (!snippet.excerpt.trim()) continue;
      needed--;
      const range = {
        artifactHash: block.artifactHash,
        offsetBytes: block.offsetBytes,
        lengthBytes: snippet.excerptBytes,
      };
      if (overlaps(used, range)) continue;
      if (range.lengthBytes > remainingBytes) break;
      remainingBytes -= range.lengthBytes;
      used.push(range);
      items.push({ anchor: hit, block, snippet });
    }
  }
  return { items, scannedBytes };
}
