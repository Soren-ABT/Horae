import type { KnowledgeCorpus } from '../../knowledge/src/corpus.js';
import { fusePassages, identifierFor, lexicalVote } from '../../knowledge/src/hybrid-ranking.js';
import type { ArtifactStore } from '../../storage/src/index.js';

type Result = ReturnType<KnowledgeCorpus['searchBlocks']>;
/** A short-lived, single-document window. Never persists beyond a single authorized operation. */
export function sourceReader(artifacts: ArtifactStore) {
  let last: { hash: string; bytes: Buffer } | undefined;
  return (hash: string) => {
    if (last?.hash !== hash) last = { hash, bytes: artifacts.read(hash) };
    return last.bytes;
  };
}

/** Count every non-overlapping match. Only open semantic-only originals
 * for the actual display window. Reopen searches may inspect later ranks. */
export function hybridSearch(
  corpus: KnowledgeCorpus,
  query: string,
  similarity: Map<string, number>,
  artifacts: ArtifactStore,
  maxHits = Infinity,
) {
  const { ranked: lexicalRows, render, ...result } = corpus.prepareSearch(query);
  const semantic = result.blocks
    .flatMap((b) => {
      const score = similarity.get(b.contentHash);
      return score === undefined ? [] : [{ blockId: b.blockId, score }];
    })
    .sort((a, b) => b.score - a.score || a.blockId.localeCompare(b.blockId));
  const identifier = identifierFor(query);
  const lexicalVotes = lexicalRows.map(({ row, score }) => lexicalVote(row, score, identifier));
  const scores = fusePassages(lexicalVotes, semantic);
  const ranked = result.blocks
    .flatMap((b) => {
      const score = scores.get(b.blockId);
      return score === undefined ? [] : [{ b, score }];
    })
    .sort((a, b) => b.score - a.score || a.b.blockId.localeCompare(b.b.blockId));
  const lexicalById = new Map(lexicalRows.map((h) => [h.row.documentId + h.row.blockId, h]));
  const read = sourceReader(artifacts);
  const seen = new Set<string>();
  let totalMatches = 0;
  const hits = ranked.flatMap(({ b, score }): Result['hits'] => {
    // Neighboring chunks intentionally share up to 256 bytes. Their evidence
    // can be at opposite ends of the two blocks. Suppress only actual aliases
    // of a physical block. An overlap alone cannot establish a duplicate.
    if (seen.has(b.blockId)) return [];
    seen.add(b.blockId);
    if (++totalMatches > maxHits) return [];
    const lexical = lexicalById.get(b.documentId + b.blockId);
    if (lexical) return [{ ...render(lexical), score }];
    const bytes = read(b.artifactHash);
    let end = Math.min(b.offsetBytes + b.lengthBytes, b.offsetBytes + 1536);
    while (end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end--;
    const excerpt = bytes.subarray(b.offsetBytes, end).toString('utf8');
    const pdfSpans = b.pdfSpans?.flatMap((span) => {
      const startBytes = Math.max(b.offsetBytes, span.startBytes);
      const endBytes = Math.min(end, span.endBytes);
      return endBytes > startBytes
        ? [
            {
              ...span,
              startBytes,
              endBytes,
              pageStartBytes: span.pageStartBytes + startBytes - span.startBytes,
              pageEndBytes: span.pageStartBytes + endBytes - span.startBytes,
            },
          ]
        : [];
    });
    return [
      {
        ...b,
        ...(pdfSpans
          ? {
              pdfSpans,
              includesSyntheticSeparator:
                pdfSpans.reduce((n, s) => n + s.endBytes - s.startBytes, 0) !== end - b.offsetBytes,
            }
          : {}),
        score,
        excerpt,
        excerptOffsetBytes: b.offsetBytes,
        excerptBytes: end - b.offsetBytes,
        excerptStartLine: b.startLine,
        excerptEndLine: b.startLine + (excerpt.match(/\n/g)?.length ?? 0),
      },
    ];
  });
  return { ...result, hits, totalMatches };
}
