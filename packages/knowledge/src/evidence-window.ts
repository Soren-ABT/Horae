import type { TextBlock } from './text-blocks.js';
import type { pdfRangeLookup } from './pdf-generation.js';
import { exactIdentifier } from './field-ranking.js';

function identifiers(text: string) {
  return [...new Set(text.toLowerCase().match(/[a-z0-9]+(?:[._:/-][a-z0-9]+)+/g))];
}

/** These constraints have no literal support in the returned bytes. A caller
 * can still find the exact version elsewhere in the same document. */
export function missingIdentifiers(query: string, excerpt: string) {
  const text = excerpt.toLowerCase();
  return identifiers(query).filter((id) => exactIdentifier(text, id) < 0);
}

export function requestedNeighbors(query: string, excerpt: string, blockType: string) {
  if (!excerpt.trim() || Buffer.byteLength(excerpt) > 256) return 0;
  const requested = identifiers(query);
  const exact = requested.some((id) => exactIdentifier(excerpt.toLowerCase(), id) >= 0);
  if (blockType === 'heading' && (!requested.length || exact)) return 2;
  return blockType === 'paragraph' && exact ? 1 : 0;
}

/** For single-result-per-document views the source range may include one or
 * two following short paragraphs. The score and indexed block remain unchanged.
 * Keep the intervening whitespace, so every byte in the excerpt is verifiable. */
export function documentContinuation(
  query: string,
  block: TextBlock,
  text: string,
  bytes: Buffer,
  next: (steps: number) => TextBlock | undefined,
) {
  let remaining = requestedNeighbors(query, text, block.blockType);
  if (!remaining) return '';
  const start = block.offsetBytes + block.lengthBytes;
  let end = start,
    cursor = start;
  for (let step = 1; remaining > 0; step++) {
    const part = next(step);
    if (
      !part ||
      part.blockType !== 'paragraph' ||
      part.offsetBytes !== cursor ||
      part.parentId !== (block.blockType === 'heading' ? block.blockId : block.parentId)
    )
      break;
    cursor += part.lengthBytes;
    if (cursor - start > 256 || cursor > bytes.length) break;
    const value = bytes.toString('utf8', part.offsetBytes, cursor);
    if (value.includes('\f')) break;
    if (!value.trim()) continue;
    end = cursor;
    remaining--;
  }
  return bytes.toString('utf8', start, end);
}

export function finishSentence(text: string, start: number, terms: readonly string[]) {
  const edge = start + 512;
  if (edge >= text.length || /[。！？!?.\n]\s*$/u.test(text.slice(start, edge))) return start;
  const next = text.slice(edge, edge + 96).match(/^[^\f\n]*?(?:[。！？!?]|\.(?=\s|$)|\n)/u)?.[0];
  if (!next || Buffer.byteLength(next) > 96) return start;
  let moved = start + next.length;
  if (/[\uDC00-\uDFFF]/u.test(text[moved] ?? '')) moved++;
  // Never move the start past a potential hit, even a partial match.
  const leading = text
    .slice(start, moved + Math.max(0, ...terms.map((t) => t.length)) - 1)
    .toLowerCase();
  if (terms.some((t) => leading.includes(t))) return start;
  return moved;
}

type Excerpt = {
  excerpt: string;
  excerptOffsetBytes: number;
  excerptBytes: number;
  excerptStartLine: number;
  excerptEndLine: number;
};

/** Generated PDF separators are useful for navigation but cannot be quoted as
 * page text. An explicit read is still allowed to cross several pages. */
export function pageExcerpt<T extends Excerpt>(
  hit: T,
  lookup: ReturnType<typeof pdfRangeLookup> | undefined,
  query: string,
) {
  if (!lookup) return hit;
  const { includesSyntheticSeparator, pdfSpans } = lookup(hit.excerptOffsetBytes, hit.excerptBytes);
  if (!includesSyntheticSeparator || !pdfSpans.length) return hit;
  const bytes = Buffer.from(hit.excerpt);
  const terms = [...new Set(query.toLowerCase().match(/[\p{Script=Han}]|[\p{L}\p{N}_]+/gu))];
  const parts = pdfSpans.map(({ startBytes, endBytes }) => {
    const lo = startBytes - hit.excerptOffsetBytes;
    const excerpt = bytes.toString('utf8', lo, endBytes - hit.excerptOffsetBytes);
    const folded = excerpt.toLowerCase();
    const matches = terms.filter((term) => folded.includes(term)).length;
    return { lo, excerpt, matches };
  });
  const { lo, excerpt } = parts.sort(
    (a, b) => b.matches - a.matches || b.excerpt.length - a.excerpt.length,
  )[0]!;
  const line = hit.excerptStartLine + (bytes.toString('utf8', 0, lo).match(/\n/g)?.length ?? 0);
  return {
    ...hit,
    excerpt,
    excerptOffsetBytes: hit.excerptOffsetBytes + lo,
    excerptBytes: Buffer.byteLength(excerpt),
    excerptStartLine: line,
    excerptEndLine: line + (excerpt.match(/\n/g)?.length ?? 0),
  };
}
