import { createHash } from 'node:crypto';
import { basename, dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync, rmSync } from 'node:fs';
import { describe, it, expect } from 'vitest';
import { canonicalJson } from '../packages/contracts/src/index.js';
import {
  KNOWLEDGE_PROFILE,
  type KnowledgeGeneration,
} from '../packages/contracts/src/knowledge.js';
import { QueryKnowledgeLibraryInputSchema } from '../packages/contracts/src/knowledge-library.js';
import { getExpectedKnowledgeCatalog } from '../packages/knowledge/src/catalog.js';
import { KnowledgeCorpus } from '../packages/knowledge/src/corpus.js';
import { buildSparseIndex } from '../packages/knowledge/src/sparse-index.js';
import { hybridSearch } from '../packages/kernel/src/context-hybrid-search.js';
import {
  splitTextBlocks,
  LEGACY_CHUNKER_VERSION,
  CHUNKER_VERSION,
  BLOCK_INDEX_VERSION,
} from '../packages/knowledge/src/text-blocks.js';
import { KnowledgeAuthority, knowledgeRanking } from '../packages/kernel/src/knowledge-state.js';
import { ArtifactStore, openStore } from '../packages/storage/src/index.js';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
function fixture(run: (api: ReturnType<typeof make>) => void) {
  const root = mkdtempSync(join(tmpdir(), 'horae-kb-library-'));
  const api = make(root);
  try {
    run(api);
  } finally {
    api.store.close();
    api.artifacts.close();
    if (
      dirname(resolve(root)) !== resolve(tmpdir()) ||
      !basename(root).startsWith('horae-kb-library-')
    )
      throw Error('UNSAFE_TEST_ROOT');
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
}
function make(root: string) {
  const artifacts = new ArtifactStore(root),
    store = openStore(root);
  const authority = new KnowledgeAuthority(store, artifacts);
  const publish = (
    collectionId: string,
    text: string,
    options: { legacy?: boolean; orphan?: boolean; path?: string } = {},
  ) => {
    const file = artifacts.put(text),
      path = options.path ?? 'same.md';
    const sourceManifestHash = artifacts.put(
      canonicalJson({ entries: [{ path, artifactHash: file.hash, size: file.size }] }),
    ).hash;
    const documents = [
      {
        id: sha(path),
        path,
        title: 'Record',
        artifactHash: file.hash,
        size: file.size,
        mediaType: path.endsWith('.txt') ? ('text/plain' as const) : ('text/markdown' as const),
        provenance: 'user-imported-text' as const,
        extractor: 'utf8-identity-v1' as const,
      },
    ];
    const attrs = {
      label: 'Notebook ' + collectionId,
      previousGenerationHash: null,
      createdAt: '2026-12-01T12:34:56.000Z',
      totalBytes: file.size,
      excludedCount: 0,
      partial: false,
    };
    const generation: KnowledgeGeneration = {
      ...attrs,
      version: 1,
      kind: 'knowledge-generation',
      collectionId,
      sourceManifestHash,
      consistency: 'per-file-capture',
      indexVersion: BLOCK_INDEX_VERSION,
      documents,
      ...(!options.legacy ? { sparseIndex: buildSparseIndex(artifacts, documents) } : {}),
    };
    const generationHash = artifacts.put(canonicalJson(generation)).hash;
    const summary = {
      ...attrs,
      id: collectionId,
      documentCount: 1,
      profile: KNOWLEDGE_PROFILE,
      generationHash,
    };
    const catalog = getExpectedKnowledgeCatalog();
    if (!options.orphan) authority.register({ summary, catalog });
    const corpus = new KnowledgeCorpus(
      artifacts.directory,
      generationHash,
      undefined,
      knowledgeRanking('research', !options.legacy),
    );
    return { summary, generation, corpus, catalog };
  };
  return { store, artifacts, authority, publish };
}
describe('registered library full text', () => {
  it('scores registered generations together, keeps aliases separate and excludes private/orphan data', () =>
    fixture(({ authority, publish, artifacts }) => {
      const text = '# A\n\n🚤 在这里\n夜航仪器 v1.2\n';
      publish('east', text);
      publish('west', text, { legacy: true });
      publish('elsewhere', 'v1.2.3 is mentioned here', { path: 'alt.txt' });
      publish('not-visible', text, { orphan: true });
      expect(authority.library({ query: '夜航' }).items).toEqual([]);
      const args = { query: '夜航', scope: 'content', limit: 1 } as const;
      const first = authority.library(args);
      expect(first).toMatchObject({ total: 2, searchScope: 'all-registered-document-content' });
      const second = authority.library({ ...args, cursor: first.nextCursor });
      const both = [first.items[0]!, second.items[0]!];
      expect(both.map((r) => r.collectionId)).toEqual(['east', 'west']);
      expect(both[0]!.match!.score).toBe(both[1]!.match!.score);
      for (const row of both) {
        const m = row.match!;
        expect(m.excerpt).toContain('夜航');
        expect(
          artifacts
            .read(row.artifactHash)
            .toString('utf8', m.offsetBytes, m.offsetBytes + m.bytesRead),
        ).toBe(m.excerpt);
        expect(m).toMatchObject({ startLine: 3, endLine: 5 });
        expect(m.pageIndex).toBeUndefined();
      }
      expect(authority.library({ ...args, folder: 'west' }).items[0]!.collectionId).toBe('west');
      expect(authority.library({ ...args, mediaType: 'text/plain' }).total).toBe(0);
      expect(() =>
        authority.library({ ...args, scope: 'metadata', cursor: first.nextCursor }),
      ).toThrow(/library or search/i);
      publish('new', 'continuation');
      expect(() => authority.library({ ...args, cursor: first.nextCursor })).toThrow(
        /library or search/i,
      );
    }));
  it('keeps metadata default compatible while rejecting ambiguous or excessive content queries', () =>
    fixture(({ authority }) => {
      expect(QueryKnowledgeLibraryInputSchema.safeParse({}).success).toBe(true);
      for (const query of [' ', '\x7f', '长'.repeat(86), '\ud800', 'a\nb'])
        expect(
          QueryKnowledgeLibraryInputSchema.safeParse({ scope: 'content', query }).success,
        ).toBe(false);
      for (const query of ['?!', Array.from({ length: 65 }, (_, i) => String(i)).join(' ')])
        expect(() => authority.library({ scope: 'content', query })).toThrow(/searchable terms/i);
    }));
  it('prefers the complete version over extensions and punctuation-linked substrings', () =>
    fixture(({ publish, authority }) => {
      publish('shorter', 'v1.2.3');
      publish('right', 'v1.2 is compatible.');
      publish('left', 'a-v1.2');
      const rows = authority.library({ scope: 'content', query: 'v1.2' }).items;
      expect(rows).toHaveLength(3);
      expect(rows[0]!.collectionId).toBe('right');
      expect(rows[0]!.match!.score).toBeGreaterThan(rows[1]!.match!.score);
      expect(rows[0]!.match!.unmatchedIdentifiers).toBeUndefined();
      expect(rows[1]!.match!.unmatchedIdentifiers).toEqual(['v1.2']);
      expect(rows[2]!.match!.unmatchedIdentifiers).toEqual(['v1.2']);
    }));
  it('keeps historical mixed-script receipts while new standard and research tools find the term', () =>
    fixture(({ publish, artifacts }) => {
      const body = 'LoopTransformer信号分类';
      const legacy = publish('mixed-before', body, { legacy: true }),
        indexed = publish('mixed-after', body);
      for (const [generation, mode, totalMatches] of [
        [legacy, 'standard-v1', 0],
        [legacy, 'research-v2', 1],
        [indexed, 'standard-v2', 1],
        [indexed, 'research-v3', 1],
      ] as const) {
        const corpus = new KnowledgeCorpus(
          artifacts.directory,
          generation.summary.generationHash,
          undefined,
          mode,
        );
        const result = corpus.execute({
          name: 'knowledge.search',
          arguments: { query: 'LoopTransformer', cursor: 0, limit: 1 },
        });
        expect(result.payload).toMatchObject({ kind: 'search', totalMatches });
        expect(result.sourceRefs).toHaveLength(totalMatches);
        if (totalMatches) expect(result.payload).toMatchObject({ hits: [{ excerpt: body }] });
      }
    }));
  it('delivers short identifier follow-ups as verifiable document ranges while block receipts stay within their parents', () =>
    fixture(({ publish, authority }) => {
      const text =
        '## Manual\n\nERR_Q-17 means a stalled actuator.\n\n按住蓝色旋钮两秒，选 Drain。\n\nDo not attach this.\n## Other\nNot here.';
      const { corpus } = publish('follow', text);
      const query = 'ERR_Q-17 出现时要选哪个动作？';
      const result = corpus.execute({
        name: 'knowledge.search',
        arguments: { query, limit: 5, cursor: 0 },
      });
      const quote = 'ERR_Q-17 means a stalled actuator.\n\n按住蓝色旋钮两秒，选 Drain。\n';
      expect(result.payload).toMatchObject({ kind: 'search', hits: [{ excerpt: quote }] });
      const ref = result.sourceRefs[0]!;
      expect(
        Buffer.from(text).toString('utf8', ref.offsetBytes!, ref.offsetBytes! + ref.bytesRead!),
      ).toBe(quote);
      expect(authority.library({ scope: 'content', query }).items[0]!.match!.excerpt).toBe(quote);
      const block = corpus.searchBlocks(query, true).hits[0]!;
      expect(block.excerpt).not.toContain('Drain');
      expect(block.excerptOffsetBytes + block.excerptBytes).toBeLessThanOrEqual(
        block.offsetBytes + block.lengthBytes,
      );
    }));
  it('never joins a different heading, oversized paragraph or an unsupported model suffix', () =>
    fixture(({ publish }) => {
      for (const [i, text] of [
        '# Project\n\nFirst.\n\nSecond.\n\nThird.\n',
        '# Project\n\nFirst.\n\n# Next\nSecond.\n',
        '# Project\n\nFirst.\n\n' + '多'.repeat(99) + '\n',
      ].entries()) {
        const { corpus } = publish('chapters-' + i, text);
        const out = corpus.execute({
          name: 'knowledge.search',
          arguments: { query: 'Project', cursor: 0, limit: 1 },
        });
        expect(out.payload).toMatchObject({
          hits: [
            { excerpt: i === 0 ? '# Project\n\nFirst.\n\nSecond.\n' : '# Project\n\nFirst.\n' },
          ],
        });
      }
      const { corpus } = publish('wrong', 'NP-042-B\n\nCabinet 6.');
      const result = corpus.execute({
        name: 'knowledge.search',
        arguments: { query: 'Where is NP-042-C?', cursor: 0, limit: 1 },
      });
      expect(result.payload).toMatchObject({
        hits: [{ excerpt: 'NP-042-B\n', unmatchedIdentifiers: ['np-042-c'] }],
      });
    }));
  it('projects offsets in original UTF-8 when Unicode lowercasing expands text', () =>
    fixture(({ publish }) => {
      const text = 'İ'.repeat(573) + ' 🚤 命中 x100 keyword.';
      const { corpus } = publish('original', text);
      const [hit] = corpus.searchBlocks('x100 keyword').hits;
      expect(hit!.excerpt).toContain('x100 keyword');
      expect(
        Buffer.from(text).toString(
          'utf8',
          hit!.excerptOffsetBytes,
          hit!.excerptOffsetBytes + hit!.excerptBytes,
        ),
      ).toBe(hit!.excerpt);
    }));
  it('rejects a hash-correct but unrelated postings directory at registration', () =>
    fixture(({ publish, authority, artifacts }) => {
      const a = publish('east', 'text to protect', { orphan: true });
      const b = publish('west', 'a different source', { orphan: true });
      const segment = a.generation.sparseIndex!.segments[0]!;
      const unrelated = b.generation.sparseIndex!.segments[0]!;
      segment.hash = unrelated.hash;
      segment.size = unrelated.size;
      const generationHash = artifacts.put(canonicalJson(a.generation)).hash;
      expect(() =>
        authority.register({ catalog: a.catalog, summary: { ...a.summary, generationHash } }),
      ).toThrow(/SPARSE_INDEX_SOURCE_MISMATCH/);
      expect(authority.library({}).total).toBe(0);
    }));
  it('uses legacy IDs for prior snapshots and v2 IDs after a new indexed import', () =>
    fixture(({ publish }) => {
      const text = 'head\n\nbody\n';
      const before = publish('legacy', text, { legacy: true }),
        after = publish('upgraded', text);
      expect(before.corpus.chunkerVersion).toBe(LEGACY_CHUNKER_VERSION);
      expect(after.corpus.chunkerVersion).toBe(CHUNKER_VERSION);
      expect(before.corpus.searchBlocks('head').hits[0]!.blockId).toBe(
        splitTextBlocks(text, sha(text), LEGACY_CHUNKER_VERSION)[0]!.blockId,
      );
      expect(after.corpus.searchBlocks('head').hits[0]!.blockId).toBe(
        splitTextBlocks(text, sha(text))[0]!.blockId,
      );
      expect(before.corpus.searchBlocks('head').hits[0]!.blockId).not.toBe(
        after.corpus.searchBlocks('head').hits[0]!.blockId,
      );
    }));
});
describe('source-preserving structural boundaries', () => {
  it('places real analyzer hits in the excerpt instead of earlier substring lookalikes', () =>
    fixture(({ publish }) => {
      const text = 'targeting '.repeat(200) + ' target and 真正命中';
      const { corpus } = publish('anchored', text);
      const hit = corpus.searchBlocks('target').hits[0]!;
      expect(hit.excerpt).toContain(' target and');
      expect(hit.excerptOffsetBytes).toBeGreaterThan(1500);
    }));
  it('uses the most compact complete match so a repeated term cannot cut off the answer', () =>
    fixture(({ publish }) => {
      const text =
        '试播状态正常，请记录左右声道电平。'.repeat(47) +
        '中场休息时，音控把备用监听器移到了舞台东角。' +
        '试播状态正常，请记录左右声道电平。'.repeat(16);
      const { corpus } = publish('tight', text);
      const hit = corpus.searchBlocks('试播会中场时备用监听器搬到了什么地方？').hits[0]!;
      expect(hit.excerpt).toContain('中场休息时，音控把备用监听器移到了舞台东角。');
      expect(hit.excerpt.length).toBeLessThanOrEqual(512);
      expect(
        Buffer.from(text).toString(
          'utf8',
          hit.excerptOffsetBytes,
          hit.excerptOffsetBytes + hit.excerptBytes,
        ),
      ).toBe(hit.excerpt);
    }));
  it('retains the last evidence and physical lines in a dense short-paragraph file', () =>
    fixture(({ publish }) => {
      const text = 'x\n\n'.repeat(65537) + '终点 needle';
      const { corpus } = publish('dense', text);
      const result = corpus.searchBlocks('needle');
      expect(result.blocks.length).toBeLessThan(60);
      expect(result.hits[0]!.excerpt).toContain('needle');
      expect(result.hits[0]!.excerptEndLine).toBe(131075);
      expect(corpus.indexDiagnostics.indexedSources).toBe(1);
      for (const block of result.blocks) {
        expect(block.lengthBytes).toBeLessThanOrEqual(4096);
        expect(
          createHash('sha256')
            .update(
              Buffer.from(text).subarray(block.offsetBytes, block.offsetBytes + block.lengthBytes),
            )
            .digest('hex'),
        ).toBe(block.contentHash);
      }
    }));
  it('preserves distinct evidence from overlapping parent chunks and collapses aliases', () =>
    fixture(({ publish, artifacts }) => {
      const text = 'alpha ' + 'a '.repeat(2300) + ' beta';
      const { corpus } = publish('split', text);
      const vectors = new Map(corpus.indexBlocks('alpha beta').map((b) => [b.contentHash, 0.5]));
      const result = hybridSearch(corpus, 'alpha beta', vectors, artifacts);
      expect(result.hits).toHaveLength(2);
      expect(result.hits.some((h) => h.excerpt.includes('alpha'))).toBe(true);
      expect(result.hits.some((h) => h.excerpt.includes('beta'))).toBe(true);
    }));
  it('keeps offsets in Unicode text even when the selected ranker has no field weights', () =>
    fixture(({ publish, artifacts }) => {
      const text = 'İ'.repeat(240) + ' target';
      const { summary } = publish('unicode', text);
      const corpus = new KnowledgeCorpus(
        artifacts.directory,
        summary.generationHash,
        undefined,
        'research-v2',
      );
      const [hit] = corpus.searchBlocks('target').hits;
      expect(hit!.excerpt).toContain('target');
      expect(hit!.excerptOffsetBytes + hit!.excerptBytes).toBe(Buffer.byteLength(text));
    }));
  it('keeps dollar-prefixed inline terms within display formulas', () => {
    const text = '$$\n$x$\n# symbol\n$$\ntext\n';
    expect(splitTextBlocks(text, sha(text)).map((b) => b.blockType)).toEqual([
      'formula',
      'paragraph',
    ]);
  });
  it('does not pop parents on comments or close fenced code on a different or shorter delimiter', () => {
    const text = '# Outer\n~~~~python\n# comment\n~~~\n' + '```\n$$\n~~~~\nbody\n';
    const blocks = splitTextBlocks(text, sha(text));
    expect(blocks.map((b) => b.blockType)).toEqual(['heading', 'code', 'paragraph']);
    expect(blocks[2]!.sectionPath).toEqual(['Outer']);
    expect(blocks[2]!.parentId).toBe(blocks[0]!.blockId);
    expect(
      blocks
        .map((b) =>
          Buffer.from(text).toString('utf8', b.offsetBytes, b.offsetBytes + b.lengthBytes),
        )
        .join(''),
    ).toBe(text);
  });
  it('coalesces long blank runs without losing physical line numbers or issuing empty embeddings', () =>
    fixture(({ publish }) => {
      const text = '# Heading\r\n' + '\n'.repeat(8192) + '终点\n';
      const { corpus } = publish('blank', text);
      const result = corpus.searchBlocks('终点');
      expect(result.hits[0]!.excerptStartLine).toBe(8194);
      expect(result.blocks).toHaveLength(4);
      expect(corpus.indexBlocks('终点')).toHaveLength(2);
      expect(corpus.indexDiagnostics.indexedSources).toBe(1);
    }));
});
