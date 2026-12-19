import { createHash } from 'node:crypto';
import { isUtf8 } from 'node:buffer';
import { canonicalJson } from '../../contracts/src/canonical-json.js';
import { questionExcerpt, questionScore, researchQuestion } from './research-query.js';

export const BLOCK_INDEX_VERSION = 'unicode-block-bm25-v3' as const;
export const PREVIOUS_BLOCK_INDEX_VERSION = 'unicode-block-bm25-v2' as const;
export type BlockIndexVersion = typeof BLOCK_INDEX_VERSION | typeof PREVIOUS_BLOCK_INDEX_VERSION;
export const CHUNKER_VERSION = 'structure-utf8-4096-overlap256-v1' as const;
export interface TextBlock {
  blockId: string;
  artifactHash: string;
  contentHash: string;
  offsetBytes: number;
  lengthBytes: number;
  startLine: number;
  endLine: number;
  blockType: 'heading' | 'paragraph' | 'code' | 'table' | 'formula';
  sectionPath: string[];
  parentId: string | null;
  previousId: string | null;
  nextId: string | null;
  relatedIds: string[];
}
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
export function* lexicalTokens(
  text: string,
  version: BlockIndexVersion = PREVIOUS_BLOCK_INDEX_VERSION,
): Generator<string> {
  if (version === BLOCK_INDEX_VERSION && !/\p{Script=Han}/u.test(text)) {
    yield* text.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];
    return;
  }
  // v2's second alternative could join "Transformer模型" into a single unsearchable token.
  const pattern =
    version === BLOCK_INDEX_VERSION
      ? /\p{Script=Han}+|(?:(?!\p{Script=Han})[\p{L}\p{N}_])+/gu
      : /[\p{Script=Han}]+|[\p{L}\p{N}_]+/gu;
  for (const match of text.toLowerCase().matchAll(pattern)) {
    const value = match[0];
    if (/^\p{Script=Han}+$/u.test(value)) {
      const chars = Array.from(value);
      if (chars.length === 1) yield value;
      else for (let i = 0; i < chars.length - 1; i++) yield chars[i]! + chars[i + 1]!;
    } else yield value;
  }
}
/** Derived offsets always address the immutable UTF-8 original, including line endings. */
export function splitTextBlocks(input: string | Buffer, artifactHash: string): TextBlock[] {
  if (typeof input !== 'string' && !isUtf8(input)) throw new Error('INVALID_KNOWLEDGE_TEXT');
  const text = typeof input === 'string' ? input : input.toString('utf8'),
    bytes = typeof input === 'string' ? Buffer.from(input) : input,
    blocks: TextBlock[] = [];
  const sections: Array<{ level: number; label: string; id: string }> = [];
  let offset = 0,
    lineNo = 1,
    start = 0,
    startLine = 1;
  let kind: TextBlock['blockType'] = 'paragraph',
    fence: string | null = null;
  const flush = () => {
    if (offset === start) return;
    let from = start,
      atLine = startLine,
      first: string | null = null;
    while (from < offset) {
      let end = Math.min(offset, from + 4096);
      while (end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end--;
      const content = bytes.subarray(from, end);
      const blockId =
        'block-' + sha(canonicalJson([CHUNKER_VERSION, artifactHash, from, end])).slice(0, 48);
      const endLine = atLine + countNewlines(content, content.length);
      blocks.push({
        blockId,
        artifactHash,
        contentHash: sha(content),
        offsetBytes: from,
        lengthBytes: end - from,
        startLine: atLine,
        endLine,
        blockType: kind,
        sectionPath: sections.map((s) => s.label),
        parentId: sections.at(-1)?.id ?? null,
        previousId: blocks.at(-1)?.blockId ?? null,
        nextId: null,
        relatedIds: first && ['table', 'code', 'formula'].includes(kind) ? [first] : [],
      });
      if (blocks.length > 1) blocks[blocks.length - 2]!.nextId = blockId;
      first ??= blockId;
      let next = end < offset ? Math.max(from + 1, end - 256) : end;
      while (next < bytes.length && (bytes[next]! & 0xc0) === 0x80) next++;
      atLine = endLine - countNewlines(bytes.subarray(next, end), end - next);
      from = next;
    }
    start = offset;
    startLine = lineNo;
  };
  for (const match of text.matchAll(/[^\n]*\n|[^\n]+$/g)) {
    const line = match[0],
      trimmed = line.trim(),
      heading = /^(#{1,6})\s+(.+)/.exec(trimmed);
    const fenceMatch = /^(\x60{3,}|~{3,})/.exec(trimmed);
    const nextKind: TextBlock['blockType'] = heading
      ? 'heading'
      : fenceMatch || fence === 'code'
        ? 'code'
        : trimmed.startsWith('$$') || fence === 'formula'
          ? 'formula'
          : /^\|.*\|/.test(trimmed)
            ? 'table'
            : 'paragraph';
    if (!fence && (heading || nextKind !== kind || !trimmed)) flush();
    if (!fence) kind = nextKind;
    if (heading)
      while (sections.length && sections.at(-1)!.level >= heading[1]!.length) sections.pop();
    offset += Buffer.byteLength(line);
    if (line.endsWith('\n')) lineNo++;
    if (fenceMatch) {
      if (fence === 'code') {
        fence = null;
        flush();
      } else fence = 'code';
    } else if (trimmed.startsWith('$$')) {
      if (fence === 'formula' || trimmed.slice(2).includes('$$')) {
        fence = null;
        flush();
      } else fence = 'formula';
    } else if (!fence && (heading || !trimmed)) {
      flush();
      if (heading)
        sections.push({
          level: heading[1]!.length,
          label: heading[2]!.slice(0, 160),
          id: blocks.at(-1)!.blockId,
        });
    }
  }
  flush();
  return blocks;
}

export function countNewlines(bytes: Buffer, end: number) {
  const prefix = end < bytes.length ? bytes.subarray(0, end) : bytes;
  let lines = 0;
  for (let i = prefix.indexOf(10); i >= 0; i = prefix.indexOf(10, i + 1)) lines++;
  return lines;
}
export interface SearchBlockInput extends TextBlock {
  text: string;
  documentId: string;
  path: string;
  title: string;
}

interface TermCounts {
  frequencies: Pick<Map<string, number>, 'get'>;
  length: number;
}

// One flat string per content block avoids keeping a Map and a separate string
// allocation for every distinct word. Tokens contain neither NUL nor private-use
// characters. A count fits in one private-use character even for a 4096-byte block.
class PackedTerms {
  private readonly data: string;
  constructor(terms: Map<string, number>) {
    const fields: string[] = [];
    for (const [term, count] of terms) fields.push(term, '\0', String.fromCharCode(0xe000 + count));
    this.data = fields.join('');
  }
  get(term: string) {
    const needle = term + '\0';
    for (
      let at = this.data.indexOf(needle);
      at >= 0;
      at = this.data.indexOf(needle, at + needle.length)
    ) {
      const previous = this.data.charCodeAt(at - 1);
      // Skip suffixes of longer words. Only count markers can start a new field.
      if (at === 0 || (previous > 0xe000 && previous <= 0xf000))
        return this.data.charCodeAt(at + needle.length) - 0xe000;
    }
    return undefined;
  }
}

// Only research queries retain bounded, query-independent statistics between reads.
// The caller must still verify each source and grant.
// No text windows, document names, scoped frequencies or rankings are retained here.
const termCache = new Map<string, TermCounts & { weight: number }>();
const maxCacheWeight = 12 * 1024 * 1024;
let usedWeight = 0;
let overflowMisses = 0;
function blockTerms(
  row: SearchBlockInput,
  version: BlockIndexVersion,
  retain: boolean,
): TermCounts {
  const key = row.contentHash;
  const saved = retain && termCache.get(key);
  if (saved) {
    termCache.delete(key);
    termCache.set(key, saved);
    return saved;
  }
  const frequencies = new Map<string, number>();
  let length = 0;
  for (const term of lexicalTokens(row.text, version)) {
    length++;
    frequencies.set(term, (frequencies.get(term) ?? 0) + 1);
  }
  if (!retain || length > 4096) return { frequencies, length };
  let weight = 512 + 4 * frequencies.size;
  for (const term of frequencies.keys()) weight += term.length * 2;
  if (weight > maxCacheWeight) return { frequencies, length };
  // After saturation, limit admissions so a sequential pass over a larger
  // library does not displace every hot block just before its next use.
  if (usedWeight + weight > maxCacheWeight && ++overflowMisses % 16 !== 0)
    return { frequencies, length };
  while (usedWeight + weight > maxCacheWeight && termCache.size) {
    const oldest = termCache.keys().next().value!;
    usedWeight -= termCache.get(oldest)!.weight;
    termCache.delete(oldest);
  }
  const counts = { frequencies: new PackedTerms(frequencies), length, weight };
  termCache.set(key, counts);
  usedWeight += weight;
  return { frequencies, length };
}

function singleHanCount(text: string, term: string) {
  let count = 0;
  for (let i = text.indexOf(term); i >= 0; i = text.indexOf(term, i + term.length)) count++;
  return count;
}

export function rankTextBlocks(
  rows: Iterable<SearchBlockInput>,
  query: string,
  version: BlockIndexVersion = PREVIOUS_BLOCK_INDEX_VERSION,
  documentsOnly = false,
  options: { retainResearchTerms?: boolean; naturalQueries?: boolean } = {},
) {
  const original = [...new Set(lexicalTokens(query, version))];
  if (!original.length || original.length > 64) throw new Error('INVALID_QUERY');
  const enhanced = version === BLOCK_INDEX_VERSION;
  const question =
    enhanced && options.naturalQueries ? researchQuestion(query, original) : undefined;
  const terms = question?.terms ?? original;
  const singleHan = new Set(enhanced ? terms.filter((term) => /^\p{Script=Han}$/u.test(term)) : []);
  const phrase = enhanced && terms.length > 1 ? query.toLowerCase().trim() : '';
  const df = new Uint32Array(terms.length);
  const stats: { row: SearchBlockInput; tf: number[]; length: number; coverage: number }[] = [];
  let totalLength = 0;
  let rowCount = 0;
  for (const row of rows) {
    const { frequencies, length } = blockTerms(
      row,
      version,
      enhanced && !!options.retainResearchTerms,
    );
    rowCount++;
    totalLength += length;
    if (!length) continue;
    let coverage = 0;
    const tf = terms.map((term, index) => {
      const count = singleHan.has(term)
        ? singleHanCount(row.text, term)
        : (frequencies.get(term) ?? 0);
      if (count) {
        df[index]!++;
        coverage++;
      }
      return count;
    });
    if (coverage) stats.push({ row, tf, length, coverage });
  }
  const average = Math.max(1, totalLength / Math.max(1, rowCount));
  const weights = Array.from(
    df,
    (count, i) =>
      Math.log(1 + (rowCount - count + 0.5) / (count + 0.5)) * (question?.factors[i] ?? 1),
  );
  type Scored = { row: SearchBlockInput; tf: number[]; score: number; exact: number };
  const ranked: Scored[] = [];
  const best = new Map<string, Scored>();
  for (const { row, tf, length, coverage } of stats) {
    const norm = 1.2 * (0.25 + (0.75 * length) / average);
    let score = tf.reduce((sum, f, i) => sum + (weights[i]! * f * 2.2) / (f + norm), 0);
    let exact = -1;
    if (phrase) {
      score *= 0.65 + (0.35 * coverage) / terms.length;
      if (question || coverage === terms.length) {
        const lower = row.text.toLowerCase();
        exact = lower.indexOf(phrase);
        if (exact !== -1) score *= 1.5;
        if (question) score *= questionScore(question, tf, lower, row.offsetBytes === 0);
      }
    }
    if (!documentsOnly) ranked.push({ row, tf, score, exact });
    else {
      const prior = best.get(row.documentId);
      if (
        !prior ||
        score > prior.score ||
        (score === prior.score && row.offsetBytes < prior.row.offsetBytes)
      )
        best.set(row.documentId, { row, tf, score, exact });
    }
  }
  if (documentsOnly) ranked.push(...best.values());
  return ranked
    .sort(
      (a, b) =>
        b.score - a.score ||
        (a.row.path < b.row.path ? -1 : a.row.path > b.row.path ? 1 : 0) ||
        a.row.offsetBytes - b.row.offsetBytes,
    )
    .map(({ row, tf, score, exact }) => {
      const lower = row.text.toLowerCase();
      let start = 0;
      if (exact >= 0) start = Math.max(0, exact - 96);
      else if (question) start = questionExcerpt(lower, terms, tf, weights);
      else {
        const hit = Math.min(
          ...terms
            .filter((_, i) => tf[i])
            .map((term) => lower.indexOf(term))
            .filter((i) => i >= 0),
        );
        if (Number.isFinite(hit)) start = Math.max(0, hit - 96);
      }
      if (start > 0 && /[\uDC00-\uDFFF]/u.test(row.text[start]!)) start--;
      const excerpt = row.text.slice(start, start + 512).replace(/[\uD800-\uDBFF]$/u, '');
      const { text: _text, ...block } = row;
      const excerptOffsetBytes = row.offsetBytes + Buffer.byteLength(row.text.slice(0, start));
      const startLine = row.startLine + (row.text.slice(0, start).match(/\n/g)?.length ?? 0);
      return {
        ...block,
        score,
        excerpt,
        excerptOffsetBytes,
        excerptBytes: Buffer.byteLength(excerpt),
        excerptStartLine: startLine,
        excerptEndLine: startLine + (excerpt.match(/\n/g)?.length ?? 0),
      };
    });
}
