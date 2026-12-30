import type {
  KnowledgeDocument,
  KnowledgeGeneration,
  SparseIndex,
} from '../../contracts/src/knowledge.js';
import type { ArtifactStore } from '../../storage/src/artifacts.js';
import { encodePostings, Postings, type PostingSource } from './postings.js';
import { loadPostings, postingSize, storePostings } from './postings-storage.js';
import type { BlockIndexVersion } from './text-blocks.js';

type Segment = SparseIndex['segments'][number];
type Source = Pick<KnowledgeDocument, 'artifactHash' | 'size'>;
type Read = (hash: string, maximum: number) => Buffer;
const budget = 128 * 1024 * 1024;
const targetBytes = 512 * 1024;
const maxSources = 256;
const cacheBudget = 32 * 1024 * 1024;

function inputs(read: Read, sizes: Map<string, number>, hashes: string[]) {
  return hashes.map((hash) => {
    const size = sizes.get(hash);
    if (size === undefined) throw Error('UNBOUND_SPARSE_SOURCE');
    const bytes = read(hash, size);
    if (bytes.length !== size) throw Error('KNOWLEDGE_DOCUMENT_SIZE_MISMATCH');
    return { hash, bytes };
  });
}

function checkScope(postings: Postings, hashes: string[], sizes: Map<string, number>) {
  if (
    postings.sources.length !== hashes.length ||
    postings.sources.some((s, i) => s.hash !== hashes[i] || s.bytes !== sizes.get(s.hash))
  )
    throw Error('SPARSE_INDEX_SCOPE_MISMATCH');
}

/** Build before publishing the generation. If a segment exceeds a resource bound
 * the original scan covers it. No mutable side database and no inference here. */
export function buildSparseIndex(
  store: Pick<ArtifactStore, 'read' | 'put' | 'has'>,
  documents: Source[],
  previous?: SparseIndex,
  separate = false,
): SparseIndex {
  const missing = new Map(documents.map((doc) => [doc.artifactHash, doc.size]));
  const segments: Segment[] = [];
  // Envelopes are smaller than their decoded data. Bounding the canonical
  // representation also bounds the stored bytes, across old and new segments.
  let space = budget,
    reuseBudget = budget;
  // Reuse complete immutable segments across appends, moves and revisions. A
  // deleted or changed member invalidates its segment, not its neighbors.
  for (const prior of previous?.segments ?? []) {
    if (!prior.sources.every((hash) => missing.has(hash))) continue;
    let bytes: Buffer;
    try {
      bytes = store.read(prior.hash, prior.size);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      if (
        !(error instanceof Error) ||
        !(
          error.message.startsWith('ARTIFACT_CORRUPT:') ||
          error.message === 'ARTIFACT_TOO_LARGE_OR_INVALID'
        )
      )
        throw error;
      // Do not republish into a corrupt immutable slot. This generation will
      // scan the originals. Source integrity and unsafe paths still fail closed.
      for (const hash of prior.sources) missing.delete(hash);
      continue;
    }
    if (bytes.length !== prior.size) continue;
    let length: number;
    try {
      length = postingSize(bytes, reuseBudget);
      reuseBudget -= length;
      checkScope(new Postings(loadPostings(bytes, length)), prior.sources, missing);
    } catch {
      // Rebuild incompatible versions or envelopes unavailable on this runtime.
      continue;
    }
    segments.push(prior);
    space -= length;
    for (const hash of prior.sources) missing.delete(hash);
  }
  let pending: string[] = [],
    bytes = 0;
  function publish(sources: string[]) {
    if (!sources.length || !space) return;
    const packed = encodePostings(inputs(store.read.bind(store), missing, sources));
    if (!packed || packed.length > space) {
      if (sources.length > 1) {
        const middle = sources.length >>> 1;
        publish(sources.slice(0, middle));
        publish(sources.slice(middle));
      }
      return;
    }
    const artifact = store.put(storePostings(packed));
    segments.push({ ...artifact, sources });
    space -= packed.length;
  }
  for (const [hash, size] of missing) {
    if (
      pending.length &&
      (separate || pending.length >= maxSources || bytes + size > targetBytes)
    ) {
      publish(pending);
      pending = [];
      bytes = 0;
    }
    pending.push(hash);
    bytes += size;
  }
  publish(pending);
  return { version: 1, segments };
}

/** Verify at the producer/registration boundary. Hash-valid bytes alone cannot
 * establish that a provider supplied the correct document frequencies or offsets. */
export function verifySparseIndex(store: ArtifactStore, generation: KnowledgeGeneration) {
  const sizes = new Map(generation.documents.map((doc) => [doc.artifactHash, doc.size]));
  const checked = new Set<string>();
  let remaining = budget;
  for (const segment of generation.sparseIndex?.segments ?? []) {
    const stored = store.read(segment.hash, segment.size);
    if (stored.length !== segment.size) throw Error('SPARSE_INDEX_SIZE_MISMATCH');
    const length = postingSize(stored, remaining);
    remaining -= length;
    const expected = encodePostings(inputs(store.read.bind(store), sizes, segment.sources));
    // Compressed output can differ between native runtime versions. Compare
    // lossless canonical bytes with a rebuild from the authorized originals.
    if (expected?.length !== length || !loadPostings(stored, length).equals(expected))
      throw Error('SPARSE_INDEX_SOURCE_MISMATCH');
    for (const hash of segment.sources) checked.add(hash);
  }
  for (const document of generation.documents) {
    if (checked.has(document.artifactHash) && sizes.get(document.artifactHash) === document.size)
      continue;
    if (store.read(document.artifactHash).length !== document.size)
      throw Error('KNOWLEDGE_DOCUMENT_MISMATCH');
  }
}

export function grantedIndex(index: SparseIndex, documents: Source[]): SparseIndex {
  const allowed = new Set(documents.map((doc) => doc.artifactHash));
  // Do not even open a segment containing bytes from a source outside the grant.
  return {
    version: 1,
    segments: index.segments.filter((s) => s.sources.every((hash) => allowed.has(hash))),
  };
}

export type SourceMatches = {
  source: PostingSource;
  matches: Map<number, number[]>;
};
export interface IndexDiagnostics {
  indexedSources: number;
  scannedSources: number;
  sourceBytesRead: number;
  postingBytesRead: number;
  postingBytesParsed: number;
  candidateBlocks: number;
  unavailableSegments: number;
}
export function emptyDiagnostics(): IndexDiagnostics {
  return {
    indexedSources: 0,
    scannedSources: 0,
    sourceBytesRead: 0,
    postingBytesRead: 0,
    postingBytesParsed: 0,
    candidateBlocks: 0,
    unavailableSegments: 0,
  };
}

/** The parsed directory lives no longer than the authorized corpus. Re-read and
 * hash each segment on every lookup, including warm hits. No cross-task results. */
export class SparseReader {
  private cache = new Map<string, Postings>();
  private cacheBytes = 0;
  lookup(
    generation: KnowledgeGeneration,
    read: Read,
    terms: string[],
    version: BlockIndexVersion,
    diagnostics: IndexDiagnostics,
  ) {
    const hits = new Map<string, SourceMatches>();
    if (!generation.sparseIndex) return hits;
    let remaining = budget;
    const sizes = new Map(generation.documents.map((doc) => [doc.artifactHash, doc.size]));
    for (const { hash, size, sources } of generation.sparseIndex.segments) {
      if (!sources.every((source) => sizes.has(source))) continue;
      try {
        const bytes = read(hash, size);
        diagnostics.postingBytesRead += bytes.length;
        if (bytes.length !== size) throw Error('SPARSE_INDEX_SIZE_MISMATCH');
        const length = postingSize(bytes, remaining);
        remaining -= length;
        const cached = this.cache.get(hash);
        const postings = cached ?? new Postings(loadPostings(bytes, length));
        if (!cached) diagnostics.postingBytesParsed += length;
        checkScope(postings, sources, sizes);
        const matches = postings.lookup(terms, version);
        if (!cached && this.cacheBytes + length <= cacheBudget) {
          this.cache.set(hash, postings);
          this.cacheBytes += length;
        }
        for (const source of postings.sources) hits.set(source.hash, { source, matches });
      } catch {
        // Missing, corrupted or incompatible accelerators cannot suppress evidence.
        // The caller re-reads these original sources, propagating any source error.
        diagnostics.unavailableSegments++;
      }
    }
    return hits;
  }
}
