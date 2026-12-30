import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempDisposableSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { canonicalJson } from '../packages/contracts/src/canonical-json.js';
import { KnowledgeGenerationSchema } from '../packages/contracts/src/knowledge.js';
import { KnowledgeCorpus } from '../packages/knowledge/src/corpus.js';
import { encodePostings, Postings, unpackBlock } from '../packages/knowledge/src/postings.js';
import {
  buildSparseIndex,
  emptyDiagnostics,
  grantedIndex,
  SparseReader,
  verifySparseIndex,
} from '../packages/knowledge/src/sparse-index.js';
import {
  BLOCK_INDEX_VERSION,
  PREVIOUS_BLOCK_INDEX_VERSION,
  BlockRanking,
  rankTextBlocks,
  splitTextBlocks,
  type TextBlock,
} from '../packages/knowledge/src/text-blocks.js';
import { ArtifactStore } from '../packages/storage/src/artifacts.js';

const sha = (value: string) => createHash('sha256').update(value).digest('hex');
function sample(text: string, index: number) {
  const path = 'doc-' + index + '.md';
  return { hash: sha(text), bytes: Buffer.from(text), path, id: sha(path), title: path };
}
function asRow(doc: ReturnType<typeof sample>, block: TextBlock) {
  const { id, path, title, bytes } = doc;
  return {
    ...block,
    documentId: id,
    path,
    title,
    text: bytes.toString('utf8', block.offsetBytes, block.offsetBytes + block.lengthBytes),
  };
}

// The same corpus in every worker. Keep the full cross-product in memory so that
// it tests ranking and byte offsets without thousands of filesystem operations.
function samples() {
  const chunks = [
    '\n',
    '\r\n',
    '\n\n',
    '# Intro\n',
    '## 研究方法\n',
    '~~~js\n# event\n~~~\n',
    '$$\nF=ma\n$$\n',
    '|id|token|\n',
    '支付token ABC_42 API-v1.2.3 / 模 型 ',
    '𠮷野家 机器学习',
    'ABC模型 Transformer模型 V-42',
    '0.234e-04 ηελληνικά',
    'İstest  Straße',
    '😶‍🌫️𠮷茶 語 K',
    ' the most effective methods of regression ',
    'ALL field_5 AND OR',
    'kg 和 KG',
    '𠀀ππ',
  ];
  let seed = 7173221;
  const next = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return chunks[seed % chunks.length]!;
  };
  const texts = ['', '', '\n', '算法model'.repeat(494)];
  while (texts.length < 47) texts.push(Array.from({ length: 40 }, next).join(''));
  texts.push(texts[7]!);
  return texts.map(sample);
}

it('reproduces the full scan across analyzers, ranking options, aliases and answer units', () => {
  const docs = samples();
  const unique = [...new Map(docs.map((doc) => [doc.hash, doc])).values()];
  expect(unique).toHaveLength(46);
  const packed = encodePostings(unique);
  assert(packed);
  const postings = new Postings(packed);
  const originals = docs.flatMap((doc) =>
    splitTextBlocks(doc.bytes, doc.hash).map((block) => asRow(doc, block)),
  );
  const sources = docs.map((doc) => {
    const source = postings.sources.find((s) => s.hash === doc.hash)!;
    const rows = source.blocks.map((_, i) => asRow(doc, unpackBlock(source, i)));
    return { doc, source, rows };
  });
  assert.deepEqual(
    sources.flatMap(({ rows }) => rows),
    originals,
  );
  const queries = [
    '算法model',
    '模型',
    '型',
    '𠮷',
    '𠀀',
    'ABC_42',
    'kg',
    'V-42',
    'v1.2.3',
    'API-v1',
    'field_5',
    'F',
    'methods regression',
    'the most effective methods of regression',
    'ππ',
    'KI',
    '𠮷茶',
    'How reliable are these methods?',
    'École',
    '是什么 机器学习',
    'ππ - 支付token',
    '研究方法 ηελληνικά',
    'İstest',
  ];
  let comparisons = 0;
  for (const version of [BLOCK_INDEX_VERSION, PREVIOUS_BLOCK_INDEX_VERSION] as const) {
    const current = version === BLOCK_INDEX_VERSION;
    for (const fields of [false, true]) {
      for (const naturalQueries of [false, true]) {
        const options = { fields, naturalQueries, retainResearchTerms: naturalQueries };
        for (const query of queries) {
          const ranking = new BlockRanking(query, version, options);
          const matches = postings.lookup(ranking.terms, version);
          for (const { doc, source, rows } of sources) {
            ranking.include(rows.length, current ? source.length : source.oldLength, doc.id);
            for (const [i, row] of rows.entries()) {
              const tf = matches.get(source.first + i);
              if (tf) ranking.match(row, tf, source.blocks[i]![current ? 11 : 10]);
            }
          }
          for (const documentsOnly of [true, false]) {
            const expected = rankTextBlocks(originals, query, version, documentsOnly, options);
            assert.deepEqual(
              ranking.finish(documentsOnly),
              expected,
              JSON.stringify({ query, version, fields, naturalQueries, documentsOnly }),
            );
            comparisons++;
          }
        }
      }
    }
  }
  expect(comparisons).toBe(368);
});

function fixture(store: ArtifactStore) {
  const article =
    '# Guide\r\n## 说明\r\n### 𠮷野家\r\n' +
    '🧪研究 '.repeat(500) +
    'Transformer模型 shared reference\r\n';
  const documents = [article, article, '', 'shared privateonly', 'shared other'].map((text, i) => {
    const { hash, size } = store.put(text);
    const path = i + '.md';
    return {
      id: sha(path),
      path,
      title: path,
      artifactHash: hash,
      size,
      mediaType: 'text/markdown',
      provenance: 'user-imported-text',
      extractor: 'utf8-identity-v1',
    };
  });
  // One segment has a shared artifact and an empty file. The other includes
  // a source that will fall outside the narrower grant.
  const prior = buildSparseIndex(store, documents.slice(0, 3));
  const sparseIndex = buildSparseIndex(store, documents, prior);
  expect(sparseIndex.segments).toHaveLength(2);
  expect(sparseIndex.segments[0]).toEqual(prior.segments[0]);
  const generation = KnowledgeGenerationSchema.parse({
    version: 1,
    kind: 'knowledge-generation',
    collectionId: 'parity',
    label: 'Parity',
    createdAt: '2026-01-01T00:00:00.000Z',
    consistency: 'per-file-capture',
    previousGenerationHash: null,
    sourceManifestHash: store.put(canonicalJson(documents)).hash,
    indexVersion: BLOCK_INDEX_VERSION,
    documents,
    totalBytes: documents.reduce((sum, doc) => sum + doc.size, 0),
    excludedCount: 0,
    partial: false,
  });
  assert(generation.version === 1);
  const indexed = { ...generation, sparseIndex };
  verifySparseIndex(store, indexed);
  const indexedHash = store.put(canonicalJson(indexed)).hash;
  // An omitted sparseIndex replays the legacy chunker. An empty directory
  // selects the same current chunker while forcing an original-byte scan.
  const originalHash = store.put(
    canonicalJson({ ...generation, sparseIndex: { version: 1, segments: [] } }),
  ).hash;
  const corpus = (ids?: string[]) =>
    new KnowledgeCorpus(store.directory, indexedHash, ids, 'standard-v2');
  const scan = (ids?: string[]) =>
    new KnowledgeCorpus(store.directory, originalHash, ids, 'standard-v2');
  return { corpus, scan, indexed, documents, sparseIndex };
}

function withArtifacts(run: (store: ArtifactStore) => void) {
  const temp = mkdtempDisposableSync(join(tmpdir(), 'horae-postings-parity-'));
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

it('limits both cached reads and evidence to the current grant, preserving the authorized alias', () => {
  withArtifacts((store) => {
    const { corpus, scan, indexed, documents, sparseIndex } = fixture(store);
    const reader = new SparseReader();
    const opened: string[] = [];
    const read = (hash: string, size: number) => {
      opened.push(hash);
      return store.read(hash, size);
    };
    reader.lookup(indexed, read, ['shared'], BLOCK_INDEX_VERSION, emptyDiagnostics());
    expect(opened).toHaveLength(2);
    opened.length = 0;
    const visible = indexed.documents.filter((_, i) => i !== 0 && i !== 3);
    const allowed = grantedIndex(sparseIndex, visible);
    expect(allowed.segments).toEqual([sparseIndex.segments[0]]);
    // Even a caller passing the full directory cannot force reads of the mixed segment.
    reader.lookup(
      { ...indexed, documents: visible },
      read,
      ['shared'],
      BLOCK_INDEX_VERSION,
      emptyDiagnostics(),
    );
    expect(opened).toEqual([sparseIndex.segments[0]!.hash]);
    const ids = visible.map((doc) => doc.id).sort();
    const scoped = corpus(ids);
    const result = scoped.searchBlocks('shared');
    expect(result).toEqual(scan(ids).searchBlocks('shared'));
    expect(scoped.indexDiagnostics).toMatchObject({
      indexedSources: 2,
      scannedSources: 1,
      unavailableSegments: 0,
      postingBytesRead: sparseIndex.segments[0]!.size,
    });
    expect(result.blocks.every((b) => ids.includes(b.documentId))).toBe(true);
    const alias = result.hits.find((h) => h.documentId === documents[1]!.id)!;
    expect(alias.path).toBe('1.md');
    expect(alias.sectionPath).toEqual(['Guide', '说明', '𠮷野家']);
    const bytes = store.read(alias.artifactHash);
    expect(
      bytes.toString(
        'utf8',
        alias.excerptOffsetBytes,
        alias.excerptOffsetBytes + alias.excerptBytes,
      ),
    ).toBe(alias.excerpt);
    expect(alias.excerpt).toContain('shared');
    expect(scoped.searchBlocks('privateonly').hits).toHaveLength(0);
  });
});

it('revalidates warm segments, falls back on missing or corrupt bytes and rejects corrupt originals', () => {
  withArtifacts((store) => {
    const { corpus, scan, sparseIndex, documents } = fixture(store);
    const warm = corpus();
    const baseline = scan().searchBlocks('shared');
    expect(warm.searchBlocks('shared')).toEqual(baseline);
    expect(warm.indexDiagnostics).toMatchObject({ indexedSources: 5, scannedSources: 0 });
    const [first, second] = sparseIndex.segments;
    const damaged = store.read(first!.hash);
    damaged[damaged.length - 1] = damaged.at(-1)! ^ 1;
    writeFileSync(store.pathFor(first!.hash), damaged);
    expect(warm.searchBlocks('shared')).toEqual(baseline);
    expect(warm.indexDiagnostics).toMatchObject({
      unavailableSegments: 1,
      scannedSources: 3,
      indexedSources: 2,
    });
    unlinkSync(store.pathFor(second!.hash));
    expect(warm.searchBlocks('shared')).toEqual(baseline);
    expect(warm.indexDiagnostics).toMatchObject({
      unavailableSegments: 2,
      scannedSources: 5,
      indexedSources: 0,
    });
    writeFileSync(store.pathFor(documents[0]!.artifactHash), 'altered');
    expect(() => warm.searchBlocks('shared')).toThrow('CORRUPT_KNOWLEDGE_ARTIFACT');
  });
});
