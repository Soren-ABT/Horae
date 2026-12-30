import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { canonicalJson } from '../packages/contracts/src/index.js';
import { CHUNKER_VERSION } from '../packages/knowledge/src/text-blocks.js';
import { ArtifactStore, openStore, type Store } from '../packages/storage/src/index.js';
import { normalizeVector } from '../packages/kernel/src/context-retrieval.js';
import {
  acceptVectors,
  nextPlanBatch,
  plannedCalls,
  preparePlan,
  publishVectors,
  semanticScores,
  type SemanticIndex,
} from '../packages/kernel/src/context-vector-index.js';
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const embedding = {
  dimensions: 3,
  version: 'fixed-model-v1',
  normalization: 'L2' as const,
  sendInputType: true as const,
};
const plan = (input: string[]) =>
  input.map((text, i) => ({
    blockId: 'block-' + i,
    artifactHash: hash('artifact' + i),
    contentHash: hash(text),
    offsetBytes: 0,
    lengthBytes: Buffer.byteLength(text),
    wireBytes: Buffer.byteLength(JSON.stringify(text)),
  }));
it('preflights escaped UTF-8, input type and JSON separators exactly including a late oversized row', () => {
  const text = '中文\r\n"q" 🚀',
    rows = plan([text, text, text, text, text]);
  const exact =
    Buffer.byteLength(
      canonicalJson({ input: [text, text], dimensions: 3, inputType: 'document' }),
    ) + 1;
  expect(plannedCalls(rows, embedding, exact)).toBe(3);
  expect(plannedCalls(rows, embedding, exact - 1)).toBe(5);
  expect(plannedCalls(plan(Array(17).fill('a')), embedding, 10000)).toBe(3);
  expect(() => plannedCalls([...rows, ...plan([text.repeat(8)])], embedding, exact)).toThrow(
    /capacity/,
  );
});
it('packs a continuous 64 MiB prefix and scores a skipped page and short tail from JSON', () => {
  // Each full page is 6 MiB. Page 11 cannot fit the remaining 4 MiB. The
  // single-row page after it would fit by itself, but has to stay in JSON too.
  const dimensions = 3072;
  const rows = plan(Array.from({ length: 11 * 256 + 1 }, (_, i) => 'entry-' + i));
  const files = new Map<string, Buffer>();
  const reads: string[] = [];
  const artifacts = {
    put(value: string | Uint8Array) {
      const bytes = Buffer.from(value);
      const hash = createHash('sha256').update(bytes).digest('hex');
      files.set(hash, bytes);
      return { hash, size: bytes.length };
    },
    read(key: string, limit = Infinity) {
      const bytes = files.get(key);
      if (!bytes || bytes.length > limit) throw Error('unexpected artifact');
      reads.push(key);
      return bytes;
    },
  } as unknown as ArtifactStore;
  const index = {
    ...preparePlan(artifacts, rows),
    id: hash('prefix'),
    generationHash: hash('generation'),
    modelBinding: { model: 'fixture' },
    embedding: { ...embedding, dimensions },
    cursor: rows.length,
    status: 'BUILDING',
  } as SemanticIndex;
  const vector = (x: number, y: number) => [x, y, ...Array<number>(dimensions - 2).fill(0)];
  const query = vector(0.6, 0.8);
  const variants = [vector(0.28, 0.96), vector(0.96, -0.28), vector(-0.28, 0.96)].map((v) => ({
    vectorHash: artifacts.put(canonicalJson(v)).hash,
    score: v.reduce((sum, n, i) => sum + n * query[i]!, 0),
  }));
  const expected = new Map<string, number>();
  const records = new Map<string, unknown>();
  const tail: string[] = [];
  for (const [i, row] of rows.entries()) {
    const { vectorHash, score } = variants[i % variants.length]!;
    const id = hash(canonicalJson([index.id, row.blockId]));
    records.set(id, { indexId: index.id, blockId: row.blockId, vectorHash });
    expected.set(row.contentHash, score);
    if (i >= 10 * 256) tail.push(vectorHash);
  }
  const store = {
    getRecord: (_kind: string, id: string) => records.get(id),
    putRecord: (_kind: string, id: string, value: unknown) => records.set(id, value),
  } as unknown as Store;
  publishVectors(store, artifacts, index);
  const manifest = JSON.parse(artifacts.read(index.manifestHash!).toString());
  expect(manifest.packed).toHaveLength(10);
  for (const page of manifest.packed) expect(files.get(page)).toHaveLength(6 * 1024 * 1024);
  reads.length = 0;
  expect(semanticScores(artifacts, index, query)).toEqual(expected);
  expect(reads).toEqual([index.manifestHash, ...manifest.packed, ...tail]);
});
it('resumes on a split plan page, preserves exact float64 scores and falls back on source vectors', () => {
  const root = mkdtempSync(join(tmpdir(), 'horae-vector-page-')),
    store = openStore(root),
    artifacts = new ArtifactStore(root);
  try {
    const input = Array.from({ length: 271 }, (_, i) => 'item ' + i + ' 合并');
    const rows = plan(input);
    let index: SemanticIndex = {
      id: hash('index'),
      generationHash: hash('generation'),
      authorizationHash: hash('authority'),
      embedding,
      modelBinding: {
        provider: 'openai',
        model: 'fixture',
        revision: 1,
        connectionId: 'dummy',
        connectionRevision: 1,
        endpoint: 'https://fixture.invalid/v1',
        adapterProfile: 'embedding-v1',
        priceProfileId: 'free',
        priceProfileRevision: 1,
        priceProfileHash: hash('profile'),
      },
      chunkerVersion: CHUNKER_VERSION,
      status: 'BUILDING',
      calls: [],
      indexedBytes: 0,
      manifestHash: null,
      startedAt: Date.now(),
      ...preparePlan(artifacts, rows),
    };
    expect(index.planPages).toHaveLength(2);
    const expected = new Map<string, number>();
    const q = normalizeVector([1, -3, 0.00000017], 3);
    let crossed = false;
    for (let i = 0; i < input.length; i += 7) {
      const batch = nextPlanBatch(artifacts, index, 7),
        text = input.slice(i, i + 7);
      if (i < 256 && i + batch.length > 256) crossed = true;
      expect(batch.map((b) => b.blockId)).toEqual(rows.slice(i, i + 7).map((b) => b.blockId));
      const vectors = batch.map((b, j) => {
        const v = normalizeVector([i + j + 1, Math.cos(i + j), -(i + j) / 3], 3);
        expected.set(
          b.contentHash,
          v.reduce((s, x, k) => s + x * q[k]!, 0),
        );
        return v;
      });
      const aux = {
        request: {
          prompt: 'Encode text',
          maxOutputTokens: 1,
          embedding: { input: text, dimensions: 3, inputType: 'document' as const },
        },
        metadata: {
          blockIds: batch.map((b) => b.blockId),
          inputBytes: text.reduce((n, t) => n + Buffer.byteLength(t), 0),
        },
      };
      if (!i) {
        expect(() => publishVectors(store, artifacts, index)).toThrow(/differs/);
        expect(() =>
          acceptVectors(
            store,
            artifacts,
            index,
            aux,
            'bad',
            vectors.map((v, k) => (k === 6 ? [1, 2] : v)),
          ),
        ).toThrow(/differs/);
        expect(store.listRecords('context-semantic-vector')).toHaveLength(0);
        expect(index.cursor).toBe(0);
      }
      store.transaction(() => acceptVectors(store, artifacts, index, aux, 'run-' + i, vectors));
      index = store.getRecord<SemanticIndex>('context-semantic-index', index.id)!;
      expect(index.cursor).toBe(i + batch.length);
      acceptVectors(store, artifacts, index, aux, 'run-' + i, vectors);
      expect(index.cursor).toBe(i + batch.length);
    }
    expect(crossed).toBe(true);
    expect(index.indexedBytes).toBe(rows.reduce((sum, r) => sum + r.lengthBytes, 0));
    expect(nextPlanBatch(artifacts, index, 8)).toEqual([]);
    expect(store.listRecords('context-semantic-vector')).toHaveLength(271);
    publishVectors(store, artifacts, index);
    expect(index.status).toBe('READY');
    const manifest = JSON.parse(artifacts.read(index.manifestHash!).toString());
    expect(manifest.packed).toHaveLength(2);
    expect(artifacts.read(manifest.packed[0])).toHaveLength(256 * 3 * 8);
    expect(artifacts.read(manifest.packed[1])).toHaveLength(15 * 3 * 8);
    expect(semanticScores(artifacts, index, q)).toEqual(expected);
    expect(() =>
      semanticScores(artifacts, { ...index, embedding: { ...embedding, version: 'other' } }, q),
    ).toThrow(/differs/);
    expect(() => semanticScores(artifacts, index, [1, 2])).toThrow(/differs/);
    unlinkSync(artifacts.pathFor(manifest.packed[0]));
    expect(semanticScores(artifacts, index, q)).toEqual(expected);
    unlinkSync(artifacts.pathFor(manifest.packed[1]));
    expect(semanticScores(artifacts, index, q)).toEqual(expected);
    unlinkSync(artifacts.pathFor(manifest.blocks[0].vectorHash));
    expect(() => semanticScores(artifacts, index, q)).toThrow();
  } finally {
    store.close();
    artifacts.close();
    if (
      dirname(resolve(root)) !== resolve(tmpdir()) ||
      !basename(root).startsWith('horae-vector-page-')
    )
      throw Error('UNSAFE_ROOT');
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
});
