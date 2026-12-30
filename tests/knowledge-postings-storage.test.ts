import { createHash } from 'node:crypto';
import { mkdtempDisposableSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { constants, zstdCompressSync, zstdDecompressSync } from 'node:zlib';
import { expect, it, vi } from 'vitest';
import { canonicalJson } from '../packages/contracts/src/canonical-json.js';
import type { KnowledgeGeneration, SparseIndex } from '../packages/contracts/src/knowledge.js';
import { KnowledgeCorpus } from '../packages/knowledge/src/corpus.js';
import { encodePostings, Postings } from '../packages/knowledge/src/postings.js';
import {
  loadPostings,
  postingSize,
  storePostings,
} from '../packages/knowledge/src/postings-storage.js';
import {
  buildSparseIndex,
  emptyDiagnostics,
  SparseReader,
  verifySparseIndex,
} from '../packages/knowledge/src/sparse-index.js';
import { BLOCK_INDEX_VERSION } from '../packages/knowledge/src/text-blocks.js';
import { ArtifactStore } from '../packages/storage/src/artifacts.js';

const budget = 128 * 1024 ** 2;
const hash = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
function article(id: number) {
  const bytes = Buffer.from(
    '# Item ' +
      id +
      '\n\n' +
      '词典覆盖 mixed models and exact identifiers. '.repeat(5) +
      'SKU_' +
      id,
  );
  return { bytes, hash: hash(bytes) };
}
const samples = Array.from({ length: 36 }, (_, i) => article(i));
const original = encodePostings(samples)!;
const envelope = storePostings(original);

// Substitute a different native encoding of the canonical data. Registration
// must compare the decoded representation and never require byte-identical zstd.
function reframe(stored: Buffer, edit: (b: Buffer) => void) {
  const delta = zstdDecompressSync(stored.subarray(12), {
    maxOutputLength: stored.readUInt32LE(4),
  });
  edit(delta);
  const payload = zstdCompressSync(delta, {
    params: {
      [constants.ZSTD_c_compressionLevel]: 6,
      [constants.ZSTD_c_checksumFlag]: 1,
    },
  });
  const result = Buffer.concat([stored.subarray(0, 12), payload]);
  result.writeUInt32LE(payload.length, 8);
  return result;
}

function withStore(run: (store: ArtifactStore) => void) {
  const temp = mkdtempDisposableSync(join(tmpdir(), 'horae-hkz1-'));
  try {
    const store = new ArtifactStore(temp.path);
    try {
      run(store);
    } finally {
      store.close();
    }
  } finally {
    temp.remove();
  }
}

function published(store: ArtifactStore, inputs = samples) {
  const documents = inputs.map(({ bytes }, i) => {
    const file = store.put(bytes);
    const path = 'item-' + String(i).padStart(4, '0') + '.md';
    return {
      id: hash(path),
      path,
      title: path,
      artifactHash: file.hash,
      size: file.size,
      mediaType: 'text/markdown' as const,
      provenance: 'user-imported-text' as const,
      extractor: 'utf8-identity-v1' as const,
    };
  });
  const generation = (sparseIndex: SparseIndex): KnowledgeGeneration => ({
    version: 1,
    kind: 'knowledge-generation',
    collectionId: 'hkz1',
    label: 'Storage parity',
    createdAt: '2026-01-01T00:00:00.000Z',
    previousGenerationHash: null,
    consistency: 'per-file-capture',
    sourceManifestHash: store.put(canonicalJson(documents)).hash,
    indexVersion: BLOCK_INDEX_VERSION,
    documents,
    sparseIndex,
    totalBytes: documents.reduce((n, d) => n + d.size, 0),
    excludedCount: 0,
    partial: false,
  });
  function corpus(index: SparseIndex, ids?: string[]) {
    const id = store.put(canonicalJson(generation(index))).hash;
    return new KnowledgeCorpus(store.directory, id, ids, 'standard-v2');
  }
  return { documents, generation, corpus };
}

it('keeps HKB1 available, skips tiny and low-gain segments, and preserves every original byte', () => {
  const tiny = encodePostings([article(0)])!;
  expect(storePostings(tiny)).toBe(tiny);
  expect(loadPostings(original, budget)).toBe(original);
  expect(envelope.toString('latin1', 0, 4)).toBe('HKZ1');
  expect(envelope.length).toBeLessThan((original.length * 7) / 8);
  expect(loadPostings(envelope, budget).equals(original)).toBe(true);
  expect(encodePostings(samples)!.equals(original)).toBe(true);
  expect(new Postings(loadPostings(envelope, budget)).sources).toHaveLength(samples.length);
  // Storage-layer control with an empty offset table and incompressible bytes.
  // Its opaque payload intentionally does not contain a semantic directory.
  const highEntropy = Buffer.concat(
    Array.from({ length: 256 }, (_, i) => createHash('sha256').update(String(i)).digest()),
  );
  highEntropy.write('HKB1', 0);
  highEntropy.writeUInt32LE(highEntropy.length - 16, 4);
  highEntropy.writeUInt32LE(0, 8);
  highEntropy.writeUInt32LE(highEntropy.length, highEntropy.length - 4);
  expect(storePostings(highEntropy)).toBe(highEntropy);
});

it('bounds declared length, actual expansion, decoded offsets and remaining generation capacity', () => {
  expect(() => postingSize(envelope, original.length - 1)).toThrow('POSTING_BUDGET_EXCEEDED');
  expect(() => postingSize(original, original.length - 1)).toThrow('POSTING_BUDGET_EXCEEDED');
  const declared = (length: number) => {
    const copy = Buffer.from(envelope);
    copy.writeUInt32LE(length, 4);
    return copy;
  };
  expect(() => loadPostings(declared(24 * 1024 ** 2 + 1), budget)).toThrow(
    'POSTING_BUDGET_EXCEEDED',
  );
  expect(() => loadPostings(declared(original.length - 1), budget)).toThrow();
  expect(() => loadPostings(declared(original.length + 1), budget)).toThrow(
    'INVALID_POSTING_LENGTH',
  );
  expect(() => loadPostings(envelope.subarray(0, -1), budget)).toThrow('INVALID_POSTING_SIZE');
  const altered = (change: (b: Buffer, start: number) => void) =>
    loadPostings(
      reframe(envelope, (b) => change(b, 12 + b.readUInt32LE(4))),
      budget,
    );
  expect(() => altered((b) => b.writeUInt32LE(0xffffffff, 4))).toThrow('INVALID_POSTING_TABLE');
  expect(() => altered((b) => b.writeUInt32LE(180001, 8))).toThrow('INVALID_POSTING_TABLE');
  expect(() => altered((b, start) => b.writeUInt32LE(1, start))).toThrow('INVALID_POSTING_TABLE');
  for (const invalid of [0, 0xffffffff]) {
    expect(() => altered((b, start) => b.writeUInt32LE(invalid, start + 4))).toThrow(
      'INVALID_POSTING_OFFSET',
    );
  }
  expect(() => altered((b, start) => b.writeUInt32LE(1, start + 4 * b.readUInt32LE(8)))).toThrow(
    'INVALID_POSTING_END',
  );
});

it('verifies the canonical bytes, accepts another encoding and refuses unrelated hash-valid data', () => {
  withStore((store) => {
    const { generation } = published(store);
    const verify = (bytes: Buffer) =>
      verifySparseIndex(
        store,
        generation({
          version: 1,
          segments: [{ ...store.put(bytes), sources: samples.map((s) => s.hash) }],
        }),
      );
    const alternate = reframe(envelope, () => {});
    expect(alternate.equals(envelope)).toBe(false);
    verify(original);
    verify(envelope);
    verify(alternate);
    const wrong = reframe(envelope, (bytes) => {
      bytes[bytes.length - 1] = bytes.at(-1)! ^ 1;
    });
    expect(() => verify(wrong)).toThrow('SPARSE_INDEX_SOURCE_MISMATCH');
  });
});

it('reuses mixed raw and compressed segments, rechecks warm CAS bytes and excludes mixed grants', () => {
  withStore((store) => {
    const all = [...samples, article(500)];
    const { corpus, documents, generation } = published(store, all);
    const index = buildSparseIndex(store, documents.slice(0, -1));
    expect(index.segments[0]!.size).toBe(envelope.length);
    const mixed = buildSparseIndex(store, documents, index);
    expect(mixed.segments).toHaveLength(2);
    expect(mixed.segments[0]).toEqual(index.segments[0]);
    verifySparseIndex(store, generation(mixed));
    const search = corpus(mixed);
    const scan = corpus({ version: 1, segments: [] }).searchBlocks('mixed');
    expect(search.searchBlocks('mixed')).toEqual(scan);
    const [packed, small] = mixed.segments;
    const stored = packed!.size + small!.size;
    expect(search.indexDiagnostics).toMatchObject({
      postingBytesRead: stored,
      postingBytesParsed: original.length + small!.size,
    });
    expect(search.searchBlocks('mixed')).toEqual(scan);
    expect(search.indexDiagnostics).toMatchObject({
      postingBytesRead: stored,
      postingBytesParsed: 0,
    });
    const ids = [documents[0]!.id, documents.at(-1)!.id].sort();
    const granted = corpus(mixed, ids);
    expect(granted.searchBlocks('mixed')).toEqual(
      corpus({ version: 1, segments: [] }, ids).searchBlocks('mixed'),
    );
    expect(granted.indexDiagnostics).toMatchObject({
      postingBytesRead: small!.size,
      indexedSources: 1,
      scannedSources: 1,
    });
    const path = store.pathFor(packed!.hash);
    const corrupt = Buffer.from(envelope);
    corrupt[corrupt.length - 1] = corrupt.at(-1)! ^ 1;
    writeFileSync(path, corrupt);
    expect(search.searchBlocks('mixed')).toEqual(scan);
    expect(search.indexDiagnostics.unavailableSegments).toBe(1);
    expect(() => verifySparseIndex(store, generation(mixed))).toThrow('ARTIFACT_CORRUPT');
    const rebuilt = buildSparseIndex(store, documents, mixed);
    expect(rebuilt.segments).toEqual([small]);
    expect(corpus(rebuilt).searchBlocks('mixed')).toEqual(scan);
    unlinkSync(path);
    expect(search.searchBlocks('mixed')).toEqual(scan);
    const repaired = buildSparseIndex(store, documents, mixed);
    verifySparseIndex(store, generation(repaired));
    expect(corpus(repaired).searchBlocks('mixed')).toEqual(scan);
  });
});

it('reserves decoded capacity before attempting any expansion, even when earlier frames fail', () => {
  withStore((store) => {
    const { generation } = published(store);
    // Each frame decodes to only a few KiB, then fails its larger declaration.
    // The advertised lengths alone exhaust 128 MiB, without allocating that much.
    const frames = [24, 24, 24, 24, 24, 8].map((mib, i) => {
      const declared = Buffer.from(envelope);
      declared.writeUInt32LE(mib * 1024 ** 2, 4);
      return { ...store.put(declared), sources: [samples[i]!.hash] };
    });
    const tail = samples.slice(frames.length);
    const valid = { ...store.put(encodePostings(tail)!), sources: tail.map((s) => s.hash) };
    const reader = new SparseReader();
    const diagnostics = emptyDiagnostics();
    const hits = reader.lookup(
      generation({ version: 1, segments: [...frames, valid] }),
      store.read.bind(store),
      ['mixed'],
      BLOCK_INDEX_VERSION,
      diagnostics,
    );
    expect(hits.size).toBe(0);
    expect(diagnostics.unavailableSegments).toBe(7);
    expect(
      reader.lookup(
        generation({ version: 1, segments: [valid] }),
        store.read.bind(store),
        ['mixed'],
        BLOCK_INDEX_VERSION,
        emptyDiagnostics(),
      ).size,
    ).toBe(tail.length);
  });
});

it('can build raw and scan existing compressed inputs when the runtime lacks zstd', async () => {
  vi.resetModules();
  vi.doMock('node:zlib', () => ({
    constants,
    zstdCompressSync: undefined,
    zstdDecompressSync: undefined,
  }));
  try {
    const storage = await import('../packages/knowledge/src/postings-storage.js');
    const { SparseReader: Reader } = await import('../packages/knowledge/src/sparse-index.js');
    expect(storage.storePostings(original)).toBe(original);
    expect(storage.loadPostings(original, budget)).toBe(original);
    expect(() => storage.loadPostings(envelope, budget)).toThrow('UNSUPPORTED_POSTING_STORAGE');
    withStore((store) => {
      const { generation } = published(store);
      const diagnostics = emptyDiagnostics();
      const index = {
        version: 1 as const,
        segments: [{ ...store.put(envelope), sources: samples.map((d) => d.hash) }],
      };
      const hits = new Reader().lookup(
        generation(index),
        store.read.bind(store),
        ['mixed'],
        BLOCK_INDEX_VERSION,
        diagnostics,
      );
      expect(hits.size).toBe(0);
      expect(diagnostics.unavailableSegments).toBe(1);
    });
  } finally {
    vi.doUnmock('node:zlib');
    vi.resetModules();
  }
});
