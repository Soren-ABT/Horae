import {
  BLOCK_INDEX_VERSION,
  CHUNKER_VERSION,
  PREVIOUS_BLOCK_INDEX_VERSION,
  lexicalTokens,
  splitTextBlocks,
  type BlockIndexVersion,
  type TextBlock,
} from './text-blocks.js';

// Layout: magic, metadata bytes, dictionary size, JSON block directory, uint32 byte
// offsets (including sentinel), then UTF-8 term + NUL + delta-coded postings.
// Terms cannot contain NUL. Use exact keys, including astral characters, with no
// hash collisions. Store old and current TF together only where the analyzers differ.
const magic = Buffer.from('HKB1');
const prefix = 12;
const maxRows = 16_384;
const maxDistinct = 180_000;
const maxPairs = 900_000;
type PackedBlock = [
  string,
  string,
  number,
  number,
  number,
  number,
  TextBlock['blockType'],
  string[],
  number,
  number,
  number,
  number,
];
type DirectoryEntry = [
  hash: string,
  bytes: number,
  oldLength: number,
  length: number,
  blocks: PackedBlock[],
];
type Header = [string, string, string, DirectoryEntry[]];

export type IndexSource = { hash: string; bytes: Buffer };
type Frequencies = Map<string, number>;

function count(text: string, version: BlockIndexVersion) {
  const counts: Frequencies = new Map();
  let length = 0;
  for (const term of lexicalTokens(text, version)) {
    length++;
    if (version === BLOCK_INDEX_VERSION && /^\p{Script=Han}$/u.test(term)) continue;
    counts.set(term, (counts.get(term) ?? 0) + 1);
  }
  // A single-character Han lookup counts all raw occurrences. These are not
  // extra BM25 length units, which remain the ordinary unigram/bigram count.
  if (version === BLOCK_INDEX_VERSION)
    for (const [term] of text.matchAll(/\p{Script=Han}/gu))
      counts.set(term, (counts.get(term) ?? 0) + 1);
  return { length, counts };
}

function varInt(bytes: number[], n: number) {
  while (n >= 128) {
    bytes.push(128 | (n & 127));
    n >>>= 7;
  }
  bytes.push(n);
}
type Posting = { last: number; bytes: number[] };
function add(
  dictionary: Map<string, Posting>,
  term: string,
  ordinal: number,
  old: number,
  current: number,
) {
  let list = dictionary.get(term);
  if (!list) {
    list = { last: -1, bytes: [] };
    dictionary.set(term, list);
  }
  varInt(list.bytes, ordinal - list.last);
  list.last = ordinal;
  if (old === current) varInt(list.bytes, current);
  else {
    varInt(list.bytes, 0);
    varInt(list.bytes, old);
    varInt(list.bytes, current);
  }
}

function pack(directory: DirectoryEntry[], dictionary: Map<string, Posting>) {
  const header: Header = [
    CHUNKER_VERSION,
    PREVIOUS_BLOCK_INDEX_VERSION,
    BLOCK_INDEX_VERSION,
    directory,
  ];
  const metadata = Buffer.from(JSON.stringify(header));
  const terms = [...dictionary.keys()].sort();
  const body = prefix + metadata.length + 4 * (terms.length + 1);
  const size = terms.reduce(
    (n, t) => n + Buffer.byteLength(t) + 1 + dictionary.get(t)!.bytes.length,
    body,
  );
  if (size > 24 * 1024 * 1024) return null;
  const result = Buffer.allocUnsafe(size);
  magic.copy(result);
  result.writeUInt32LE(metadata.length, 4);
  result.writeUInt32LE(terms.length, 8);
  metadata.copy(result, prefix);
  let offset = body;
  for (const [i, term] of terms.entries()) {
    result.writeUInt32LE(offset, prefix + metadata.length + i * 4);
    offset += result.write(term, offset, 'utf8');
    result[offset++] = 0;
    const { bytes } = dictionary.get(term)!;
    result.set(bytes, offset);
    offset += bytes.length;
  }
  result.writeUInt32LE(offset, body - 4);
  if (offset !== size) throw Error('SPARSE_INDEX_SIZE_MISMATCH');
  return result;
}

/** A null result is a resource bound, never permission to omit a document from search. */
export function encodePostings(sources: IndexSource[]): Buffer | null {
  const directory: DirectoryEntry[] = [];
  const dictionary = new Map<string, Posting>();
  let ordinal = 0,
    pairs = 0;
  for (const { hash, bytes } of sources) {
    const blocks = splitTextBlocks(bytes, hash);
    if (blocks.length + ordinal > maxRows) return null;
    const ids = new Map(blocks.map((b, i) => [b.blockId, i]));
    const packed: PackedBlock[] = [];
    let oldLength = 0,
      length = 0;
    for (const block of blocks) {
      const text = bytes.toString('utf8', block.offsetBytes, block.offsetBytes + block.lengthBytes);
      const current = count(text, BLOCK_INDEX_VERSION);
      const old = /\p{Script=Han}/u.test(text)
        ? count(text, PREVIOUS_BLOCK_INDEX_VERSION)
        : current;
      packed.push([
        block.blockId,
        block.contentHash,
        block.offsetBytes,
        block.lengthBytes,
        block.startLine,
        block.endLine,
        block.blockType,
        block.sectionPath,
        ids.get(block.parentId ?? '') ?? -1,
        ids.get(block.relatedIds[0] ?? '') ?? -1,
        old.length,
        current.length,
      ]);
      oldLength += old.length;
      length += current.length;
      for (const [term, frequency] of current.counts) {
        add(dictionary, term, ordinal, old.counts.get(term) ?? 0, frequency);
        pairs++;
      }
      if (old !== current)
        for (const [term, frequency] of old.counts)
          if (!current.counts.has(term)) {
            add(dictionary, term, ordinal, frequency, 0);
            pairs++;
          }
      if (dictionary.size > maxDistinct || pairs > maxPairs) return null;
      ordinal++;
    }
    directory.push([hash, bytes.length, oldLength, length, packed]);
  }
  return pack(directory, dictionary);
}

export type PostingSource = {
  hash: string;
  bytes: number;
  length: number;
  oldLength: number;
  first: number;
  blocks: PackedBlock[];
};
export function unpackBlock(source: PostingSource, index: number): TextBlock {
  const blocks = source.blocks;
  const [
    blockId,
    contentHash,
    offsetBytes,
    lengthBytes,
    startLine,
    endLine,
    blockType,
    sectionPath,
    parent,
    related,
  ] = blocks[index]!;
  return {
    blockId,
    artifactHash: source.hash,
    contentHash,
    offsetBytes,
    lengthBytes,
    startLine,
    endLine,
    blockType,
    sectionPath: [...sectionPath],
    parentId: blocks[parent]?.[0] ?? null,
    previousId: blocks[index - 1]?.[0] ?? null,
    nextId: blocks[index + 1]?.[0] ?? null,
    relatedIds: related < 0 ? [] : [blocks[related]![0]],
  };
}

/** Created only from hash-verified local CAS segments. Registration validates
 * their bytes against a rebuild, and source excerpts always come from originals. */
export class Postings {
  readonly sources: PostingSource[];
  private readonly table: number;
  private readonly terms: number;
  private readonly rows: number;
  constructor(private readonly data: Buffer) {
    if (!data.subarray(0, 4).equals(magic)) throw Error('INVALID_SPARSE_INDEX');
    this.table = prefix + data.readUInt32LE(4);
    this.terms = data.readUInt32LE(8);
    if (
      this.terms > maxDistinct ||
      this.address(this.terms) !== data.length ||
      this.address(0) !== this.table + 4 * (this.terms + 1)
    )
      throw Error('INVALID_SPARSE_DIRECTORY');
    const [chunker, old, current, directory] = JSON.parse(
      data.toString('utf8', prefix, this.table),
    ) as Header;
    if (
      chunker !== CHUNKER_VERSION ||
      old !== PREVIOUS_BLOCK_INDEX_VERSION ||
      current !== BLOCK_INDEX_VERSION
    )
      throw Error('INCOMPATIBLE_SPARSE_INDEX');
    let first = 0;
    this.sources = directory.map(([hash, bytes, oldLength, length, blocks]) => {
      const source = { hash, bytes, oldLength, length, first, blocks };
      first += blocks.length;
      return source;
    });
    if (!Number.isSafeInteger(first) || first > maxRows) throw Error('INVALID_SPARSE_ROWS');
    this.rows = first;
  }
  private address(index: number) {
    return this.data.readUInt32LE(this.table + 4 * index);
  }
  private find(term: string) {
    let lo = 0,
      hi = this.terms;
    while (lo < hi) {
      const i = (lo + hi) >>> 1;
      const from = this.address(i),
        end = this.address(i + 1);
      const separator = this.data.indexOf(0, from);
      if (separator < from || separator >= end || end > this.data.length)
        throw Error('INVALID_SPARSE_KEY');
      const key = this.data.toString('utf8', from, separator);
      if (key === term) return { start: separator + 1, end };
      if (key < term) lo = i + 1;
      else hi = i;
    }
    return null;
  }
  lookup(terms: string[], version: BlockIndexVersion) {
    const matches = new Map<number, number[]>();
    for (const [column, term] of terms.entries()) {
      const range = this.find(term);
      if (!range) continue;
      let at = range.start,
        row = -1;
      const next = () => {
        let result = 0;
        for (let shift = 0; shift <= 14 && at < range.end; shift += 7) {
          const byte = this.data[at++]!;
          result |= (byte & 127) << shift;
          if (byte < 128) return result;
        }
        throw Error('INVALID_SPARSE_COUNT');
      };
      while (at < range.end) {
        const delta = next();
        row += delta;
        if (!delta || row >= this.rows) throw Error('INVALID_SPARSE_ROW');
        let count = next();
        if (!count) {
          const old = next(),
            current = next();
          count = version === BLOCK_INDEX_VERSION ? current : old;
        }
        if (!count) continue;
        let tf = matches.get(row);
        if (!tf) {
          tf = new Array<number>(terms.length).fill(0);
          matches.set(row, tf);
        }
        tf[column] = count;
      }
    }
    return matches;
  }
}
