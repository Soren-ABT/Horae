import { createHash } from 'node:crypto';
import { isUtf8 } from 'node:buffer';
import { canonicalJson } from '../../contracts/src/canonical-json.js';
import { fieldTerms, questionExcerpt, questionScore, researchQuestion } from './research-query.js';
import { fieldRanking } from './field-ranking.js';
import { finishSentence } from './evidence-window.js';

export const BLOCK_INDEX_VERSION = 'unicode-block-bm25-v3' as const;
export const PREVIOUS_BLOCK_INDEX_VERSION = 'unicode-block-bm25-v2' as const;
export type BlockIndexVersion = typeof BLOCK_INDEX_VERSION | typeof PREVIOUS_BLOCK_INDEX_VERSION;
export const LEGACY_CHUNKER_VERSION = 'structure-utf8-4096-overlap256-v1' as const;
export const CHUNKER_VERSION = 'structure-utf8-4096-overlap256-v2' as const;
export type ChunkerVersion = typeof CHUNKER_VERSION | typeof LEGACY_CHUNKER_VERSION;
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
function tokenPattern(version: BlockIndexVersion): RegExp {
  // v2's second alternative could join "Transformer模型" into a single unsearchable token.
  return version === BLOCK_INDEX_VERSION
    ? /\p{Script=Han}+|(?:(?!\p{Script=Han})[\p{L}\p{N}_])+/gu
    : /[\p{Script=Han}]+|[\p{L}\p{N}_]+/gu;
}
export function* lexicalTokens(
  text: string,
  version: BlockIndexVersion = PREVIOUS_BLOCK_INDEX_VERSION,
): Generator<string> {
  if (version === BLOCK_INDEX_VERSION && !/\p{Script=Han}/u.test(text)) {
    yield* text.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];
    return;
  }
  const pattern = tokenPattern(version);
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
export function splitTextBlocks(
  input: string | Buffer,
  artifactHash: string,
  version: ChunkerVersion = CHUNKER_VERSION,
): TextBlock[] {
  const legacy = version === LEGACY_CHUNKER_VERSION;
  if (typeof input !== 'string' && !isUtf8(input)) throw new Error('INVALID_KNOWLEDGE_TEXT');
  const text = typeof input === 'string' ? input : input.toString('utf8'),
    bytes = typeof input === 'string' ? Buffer.from(input) : input,
    blocks: TextBlock[] = [];
  const sections: Array<{ level: number; label: string; id: string }> = [];
  // An input such as repeated one-character paragraphs can otherwise create
  // hundreds of thousands of objects in a few hundred KiB. If structural
  // boundaries overwhelm the directory, preserve the entire original with
  // bounded, overlapping UTF-8 windows, including its physical line numbers.
  const structuralLimit = legacy
    ? 131072
    : Math.min(16384, Math.max(128, Math.ceil(bytes.length / 32)));
  let offset = 0,
    lineNo = 1,
    start = 0,
    startLine = 1;
  let kind: TextBlock['blockType'] = 'paragraph',
    fence: string | null = null;
  let marker = '',
    blankRun = false;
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
        'block-' + sha(canonicalJson([version, artifactHash, from, end])).slice(0, 48);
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
    if (blocks.length >= structuralLimit) {
      blocks.length = 0;
      sections.length = 0;
      start = 0;
      startLine = 1;
      offset = bytes.length;
      kind = 'paragraph';
      break;
    }
    const line = match[0],
      trimmed = line.trim(),
      heading = !legacy && fence ? null : /^(#{1,6})\s+(.+)/.exec(trimmed);
    const fenceMatch = /^(\x60{3,}|~{3,})/.exec(trimmed);
    // Inside code, a comment is not a heading. Only a matching fence
    // of at least the opening width, with no trailing text, can close it.
    if (!legacy && fence) {
      offset += Buffer.byteLength(line);
      if (line.endsWith('\n')) lineNo++;
      const close =
        fence === 'formula'
          ? trimmed.startsWith('$$')
          : !!fenceMatch && trimmed.startsWith(marker) && trimmed === fenceMatch[0];
      if (close) {
        fence = null;
        flush();
      }
      continue;
    }
    const nextKind: TextBlock['blockType'] = heading
      ? 'heading'
      : fenceMatch || fence === 'code'
        ? 'code'
        : trimmed.startsWith('$$') || fence === 'formula'
          ? 'formula'
          : /^\|.*\|/.test(trimmed)
            ? 'table'
            : 'paragraph';
    // Consecutive blank lines share a bounded block instead of allocating
    // one directory entry and one content hash for each newline.
    if (!legacy && !trimmed) {
      if (!blankRun) flush();
      blankRun = true;
      kind = 'paragraph';
      offset += Buffer.byteLength(line);
      if (line.endsWith('\n')) lineNo++;
      if (offset - start >= 4096) flush();
      continue;
    }
    if (!fence && (heading || nextKind !== kind || !trimmed || blankRun)) flush();
    blankRun = false;
    if (!fence) kind = nextKind;
    if (heading)
      while (sections.length && sections.at(-1)!.level >= heading[1]!.length) sections.pop();
    offset += Buffer.byteLength(line);
    if (line.endsWith('\n')) lineNo++;
    if (fenceMatch) {
      if (fence === 'code') {
        fence = null;
        flush();
      } else {
        fence = 'code';
        marker = fenceMatch[0];
      }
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
  /** Display context only. Never enters term counts, embeddings or block receipts. */
  continuation?: string;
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

export interface RankingOptions {
  /** Reproduce offsets only when replaying pre-index receipts with an older ranker. */
  legacyOffsets?: boolean;
  retainResearchTerms?: boolean;
  naturalQueries?: boolean;
  fields?: boolean;
}
function analyze(query: string, version: BlockIndexVersion, options: RankingOptions) {
  const original = [...new Set(lexicalTokens(query, version))];
  if (!original.length || original.length > 64) throw new Error('INVALID_QUERY');
  const enhanced = version === BLOCK_INDEX_VERSION;
  const question =
    enhanced && options.naturalQueries ? researchQuestion(query, original) : undefined;
  const terms = question?.terms ?? (options.fields ? fieldTerms(original) : original);
  const singleHan = new Set(enhanced ? terms.filter((term) => /^\p{Script=Han}$/u.test(term)) : []);
  const phrase = enhanced && terms.length > 1 ? query.toLowerCase().trim() : '';
  return { query, version, question, terms, singleHan, phrase, options };
}
type Match = { row: SearchBlockInput; tf: number[]; length: number; coverage: number };
/** Only the authorized rows supplied for this request contribute to the denominator and df. */
export class BlockRanking {
  private readonly analysis: ReturnType<typeof analyze>;
  readonly terms: string[];
  private readonly df: Uint32Array;
  private readonly stats: Match[] = [];
  private readonly lengths = new Map<string, number>();
  private totalLength = 0;
  private rowCount = 0;
  constructor(
    readonly query: string,
    version: BlockIndexVersion,
    options: RankingOptions = {},
  ) {
    this.analysis = analyze(query, version, options);
    this.terms = this.analysis.terms;
    this.df = new Uint32Array(this.terms.length);
  }
  include(rowCount: number, totalLength: number, documentId: string) {
    this.rowCount += rowCount;
    this.totalLength += totalLength;
    if (this.analysis.options.fields && rowCount > 0)
      this.lengths.set(documentId, (this.lengths.get(documentId) ?? 0) + totalLength);
  }
  get candidateCount() {
    return this.stats.length;
  }
  match(row: SearchBlockInput, tf: number[], length: number) {
    let coverage = 0;
    for (let i = 0; i < tf.length; i++) {
      if (!tf[i]) continue;
      this.df[i]!++;
      coverage++;
    }
    if (coverage) this.stats.push({ row, tf, length, coverage });
  }
  scan(row: SearchBlockInput) {
    const { singleHan, terms, version, options } = this.analysis;
    const { frequencies, length } = blockTerms(
      row,
      version,
      version === BLOCK_INDEX_VERSION && !!options.retainResearchTerms,
    );
    this.include(1, length, row.documentId);
    if (!length) return;
    const tf = terms.map((term) =>
      singleHan.has(term) ? singleHanCount(row.text, term) : (frequencies.get(term) ?? 0),
    );
    this.match(row, tf, length);
  }
  finish(documentsOnly = false, limit = Infinity) {
    const { ranked, render } = this.ranked(documentsOnly);
    return ranked.slice(0, limit).map(render);
  }
  ranked(documentsOnly = false) {
    return scoreMatches(
      this.analysis,
      this.stats,
      this.df,
      this.totalLength,
      this.rowCount,
      documentsOnly,
      this.lengths,
    );
  }
}
export function rankTextBlocks(
  rows: Iterable<SearchBlockInput>,
  query: string,
  version: BlockIndexVersion = PREVIOUS_BLOCK_INDEX_VERSION,
  documentsOnly = false,
  options: RankingOptions = {},
) {
  const ranking = new BlockRanking(query, version, options);
  for (const row of rows) ranking.scan(row);
  return ranking.finish(documentsOnly);
}
// Unicode default lowercasing may expand a single code point (for example İ).
// Excerpts and evidence offsets always address the original source.
function sourceOffset(original: string, folded: number) {
  let offset = 0;
  for (const character of original) {
    folded -= character.toLowerCase().length;
    if (folded < 0) break;
    offset += character.length;
  }
  return offset;
}

/** Anchor the window on occurrences accepted by the analyzer. A substring
 * such as "target" inside "targeting" did not contribute term frequency. */
function passageWindow(
  lower: string,
  version: BlockIndexVersion,
  terms: string[],
  tf: number[],
  weights: number[],
  exact: number,
) {
  if (lower.length <= 512) return 0;
  const active = new Map(terms.flatMap((t, i) => (tf[i] ? [[t, i] as const] : [])));
  const positions: { at: number; end: number; index: number }[] = [];
  const note = (term: string, at: number) => {
    const index = active.get(term);
    if (index !== undefined) positions.push({ at, end: at + term.length, index });
  };
  for (const match of lower.matchAll(tokenPattern(version))) {
    const word = match[0];
    if (!/^\p{Script=Han}+$/u.test(word)) {
      note(word, match.index);
      continue;
    }
    const chars = Array.from(word);
    let at = match.index;
    for (const [i, c] of chars.entries()) {
      if (chars.length === 1 || version === BLOCK_INDEX_VERSION) note(c, at);
      if (i + 1 < chars.length) note(c + chars[i + 1]!, at);
      at += c.length;
    }
  }
  if (exact >= 0 && positions.some((p) => p.at >= exact && p.end <= exact + 256))
    return Math.max(0, exact - 96);
  // Prefer the tightest occurrence of the same weighted terms. A frequent
  // term far before the answer must not push the final words past the edge.
  // Each position enters and leaves the window at most once.
  const counts = new Uint16Array(terms.length);
  let left = 0,
    score = 0,
    best = -1,
    shortest = Infinity,
    start = 0;
  for (const [right, pos] of positions.entries()) {
    if (counts[pos.index]!++ === 0) score += weights[pos.index]!;
    while (left <= right) {
      const first = positions[left]!;
      if (pos.end - first.at <= 510 && counts[first.index] === 1) break;
      if (--counts[first.index]! === 0) score -= weights[first.index]!;
      left++;
    }
    if (left > right) continue;
    const at = positions[left]!.at,
      span = pos.end - at;
    if (score > best + 1e-12 || (Math.abs(best - score) <= 1e-12 && span < shortest)) {
      best = score;
      shortest = span;
      start = Math.max(0, at - 96, pos.end - 510);
    }
  }
  return start;
}

function scoreMatches(
  { query, terms, question, phrase, options, version }: ReturnType<typeof analyze>,
  stats: Match[],
  df: Uint32Array,
  totalLength: number,
  rowCount: number,
  documentsOnly: boolean,
  lengths: Map<string, number>,
) {
  const average = Math.max(1, totalLength / Math.max(1, rowCount));
  const fields = options.fields
    ? fieldRanking(stats, lengths, totalLength, query, terms, question?.factors)
    : undefined;
  const weights =
    fields?.weights ??
    Array.from(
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
    if (fields) {
      ({ score, exact } = fields.score(row, tf, length));
    } else if (phrase) {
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
  ranked.sort(
    (a, b) =>
      b.score - a.score ||
      (a.row.path < b.row.path ? -1 : a.row.path > b.row.path ? 1 : 0) ||
      a.row.offsetBytes - b.row.offsetBytes,
  );
  function render({ row, tf, score, exact }: Scored) {
    const lower = row.text.toLowerCase();
    let start = 0;
    if (!options.legacyOffsets) start = passageWindow(lower, version, terms, tf, weights, exact);
    else if (exact >= 0) start = Math.max(0, exact - 96);
    else if (question || fields) start = questionExcerpt(lower, terms, tf, weights);
    else {
      const hit = Math.min(
        ...terms
          .filter((_, i) => tf[i])
          .map((term) => lower.indexOf(term))
          .filter((i) => i >= 0),
      );
      if (Number.isFinite(hit)) start = Math.max(0, hit - 96);
    }
    if (!options.legacyOffsets && start > 0 && lower.length !== row.text.length)
      start = sourceOffset(row.text, start);
    if (start > 0 && /[\uDC00-\uDFFF]/u.test(row.text[start]!)) start--;
    if (options.fields && !options.legacyOffsets) start = finishSentence(row.text, start, terms);
    const { text, continuation, ...block } = row;
    const display = documentsOnly && options.fields && continuation ? text + continuation : text;
    const excerpt = display.slice(start, start + 512).replace(/[\uD800-\uDBFF]$/u, '');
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
  }
  return { ranked, render };
}
