import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import type { KnowledgeCorpus } from '../packages/knowledge/src/corpus.js';
import {
  splitTextBlocks,
  rankTextBlocks,
  BLOCK_INDEX_VERSION,
} from '../packages/knowledge/src/text-blocks.js';
import type { ArtifactStore } from '../packages/storage/src/index.js';
import {
  knowledgeNeighbors,
  unmatchedIdentifiers,
} from '../packages/kernel/src/context-knowledge-neighbors.js';
import { projectKnowledgeSnippets } from '../packages/kernel/src/context-management-search-projection.js';
import type { ContextJob } from '../packages/contracts/src/context-management.js';

function fixture(text: string, query: string) {
  const bytes = Buffer.from(text),
    hash = createHash('sha256').update(bytes).digest('hex');
  const blocks = splitTextBlocks(bytes, hash).map((b) => ({
    ...b,
    documentId: 'd',
    path: 'd.md',
    title: 'd',
    text: bytes.toString('utf8', b.offsetBytes, b.offsetBytes + b.lengthBytes),
  }));
  const hits = rankTextBlocks(blocks, query, BLOCK_INDEX_VERSION, false, { fields: true }).slice(
    0,
    1,
  );
  expect(hits).toHaveLength(1);
  const corpus = {
    generation: {
      sparseIndex: {},
      documents: [{ id: 'd', artifactHash: hash, size: bytes.length }],
    },
  } as unknown as KnowledgeCorpus;
  const artifacts = {
    readRange(key: string, offset: number, max: number) {
      expect(key).toBe(hash);
      return { bytes: bytes.subarray(offset, offset + max), size: bytes.length };
    },
  } as unknown as ArtifactStore;
  const get = (
    budget = 256,
    scan = bytes.length,
    seen: Parameters<typeof knowledgeNeighbors>[4] = [],
  ) => knowledgeNeighbors(artifacts, corpus, query, { blocks, hits }, seen, budget, scan);
  return { bytes, hash, blocks, hits, corpus, get };
}
it('preserves original block ids and receipts and stops before another heading', () => {
  const f = fixture(
    '# ERR_Q-17\n\n第一步按蓝键。\n\n第二步选择 Drain。\n\n# 隔壁\n\n不要带上。',
    'ERR_Q-17',
  );
  const { items, scannedBytes } = f.get();
  expect(scannedBytes).toBe(f.bytes.length);
  expect(items.map((x) => x.snippet.excerpt.trim())).toEqual([
    '第一步按蓝键。',
    '第二步选择 Drain。',
  ]);
  const directory = items.map(({ block }) => ({
    ...block,
    kind: 'knowledge',
    label: block.path,
    required: false,
    document: {
      documentId: 'd',
      collectionId: 'c',
      generationHash: f.hash,
      totalBytes: f.bytes.length,
    },
  }));
  const receipts = projectKnowledgeSnippets(
    { id: 'test' } as ContextJob,
    items.map((i) => i.snippet),
    directory,
    (_, id) => id,
  );
  for (const [i, r] of receipts.entries()) {
    expect(r.blockId).toBe(items[i]!.block.blockId);
    expect(f.bytes.subarray(r.offsetBytes, r.offsetBytes + r.lengthBytes).toString()).toBe(
      r.content,
    );
    expect(r.contentHash).toBe(createHash('sha256').update(r.content).digest('hex'));
  }
  expect(f.get(1).items).toHaveLength(0);
  expect(f.get(256, f.bytes.length - 1)).toEqual({ items: [], scannedBytes: 0 });
  expect(f.get(256, f.bytes.length, receipts).items).toHaveLength(0);
  delete f.corpus.generation.sparseIndex;
  expect(f.get().items).toHaveLength(0);
});
it('adds one exact paragraph supplement, flags a neighboring identifier and never crosses sections', () => {
  const f = fixture('故障 ERR_Q-17。\n\n请选择 Drain。\n\n第二条。', 'ERR_Q-17');
  expect(f.get().items.map((i) => i.snippet.excerpt.trim())).toEqual(['请选择 Drain。']);
  expect(unmatchedIdentifiers('ERR_Q-170', f.hits[0]!)).toEqual(['err_q-170']);
  expect(fixture('故障 ERR_Q-17。\n\n# 别节\n\n不可带出。', 'ERR_Q-17').get().items).toHaveLength(
    0,
  );
  expect(fixture('故障 ERR_Q-17。\n\n' + '字'.repeat(90), 'ERR_Q-17').get().items).toHaveLength(0);
});
