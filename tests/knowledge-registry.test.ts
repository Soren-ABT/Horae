import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { canonicalJson } from '../packages/contracts/src/index.js';
import { KnowledgeAuthority } from '../packages/kernel/src/knowledge-state.js';
import { ArtifactStore, openStore, type Store } from '../packages/storage/src/index.js';
import { getExpectedKnowledgeCatalog } from '../packages/knowledge/src/catalog.js';
import { KNOWLEDGE_PROFILE, type KnowledgeSummary } from '../packages/contracts/src/knowledge.js';
import { DesktopCallSchema } from '../apps/desktop/src/shared/security.js';
const roots: string[] = [],
  stores: Store[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const root of roots.splice(0)) {
    if (
      dirname(resolve(root)) !== resolve(tmpdir()) ||
      !basename(root).startsWith('horae-knowledge-registry-')
    )
      throw new Error('UNSAFE_CLEANUP');
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'horae-knowledge-registry-'));
  roots.push(root);
  const store = openStore(root);
  stores.push(store);
  const artifacts = new ArtifactStore(root);
  return { store, artifacts, authority: new KnowledgeAuthority(store, artifacts) };
}
function generation(
  artifacts: ArtifactStore,
  id: string,
  createdAt: string,
  previous: KnowledgeSummary | null = null,
): KnowledgeSummary {
  const path = 'notes.md',
    file = artifacts.put('# Evidence\n' + id + createdAt + (previous?.generationHash ?? '')),
    source = artifacts.put(
      canonicalJson({ entries: [{ path, artifactHash: file.hash, size: file.size }] }),
    );
  const value = {
    version: 1,
    kind: 'knowledge-generation',
    collectionId: id,
    label: 'Research ' + id,
    createdAt,
    previousGenerationHash: previous?.generationHash ?? null,
    sourceManifestHash: source.hash,
    consistency: 'per-file-capture',
    indexVersion: 'unicode-bm25-v1',
    documents: [
      {
        id: createHash('sha256').update(path).digest('hex'),
        path,
        title: 'Evidence',
        artifactHash: file.hash,
        size: file.size,
        mediaType: 'text/markdown',
        provenance: 'user-imported-text',
        extractor: 'utf8-identity-v1',
      },
    ],
    totalBytes: file.size,
    excludedCount: 0,
    partial: false,
  };
  return {
    id,
    label: value.label,
    createdAt,
    generationHash: artifacts.put(canonicalJson(value)).hash,
    previousGenerationHash: value.previousGenerationHash,
    documentCount: 1,
    totalBytes: file.size,
    excludedCount: 0,
    partial: false,
    profile: KNOWLEDGE_PROFILE,
  };
}
describe('registered knowledge collection directory', () => {
  it('searches names and sources across all registered collections beyond the first fifty rows', () => {
    const { authority, artifacts } = fixture();
    for (let index = 0; index < 64; index++) {
      const summary = generation(
        artifacts,
        'source-' + String(index).padStart(3, '0'),
        '2026-01-01T00:00:00.000Z',
      );
      authority.register({ summary, catalog: getExpectedKnowledgeCatalog() });
    }
    const first = authority.library({ limit: 50 });
    expect(first.total).toBe(64);
    expect(first.items).toHaveLength(50);
    const second = authority.library({ limit: 50, cursor: first.nextCursor! });
    expect(second.items).toHaveLength(14);
    expect(new Set([...first.items, ...second.items].map((row) => row.collectionId))).toHaveLength(
      64,
    );
    const found = authority.library({ query: 'Research source-063' });
    expect(found.total).toBe(1);
    expect(found.items[0]).toMatchObject({
      collectionId: 'source-063',
      collectionLabel: 'Research source-063',
      importedAt: '2026-01-01T00:00:00.000Z',
    });
    expect(found.searchScope).toBe('all-registered-document-names-and-sources');
    expect(() => authority.library({ query: 'different', cursor: first.nextCursor! })).toThrow(
      /search changed/,
    );
  });
  it('invalidates library cursors after catalog changes and never includes unregistered generations', () => {
    const { authority, artifacts } = fixture();
    for (const id of ['first', 'second'])
      authority.register({
        summary: generation(artifacts, id, '2026-01-01T00:00:00.000Z'),
        catalog: getExpectedKnowledgeCatalog(),
      });
    generation(artifacts, 'orphan-not-registered', '2026-01-01T00:00:00.000Z');
    const first = authority.library({ limit: 1, sort: 'name' });
    expect(first.total).toBe(2);
    authority.register({
      summary: generation(artifacts, 'new', '2026-02-01T00:00:00.000Z'),
      catalog: getExpectedKnowledgeCatalog(),
    });
    expect(() => authority.library({ limit: 1, sort: 'name', cursor: first.nextCursor! })).toThrow(
      /library or search changed/,
    );
    expect(authority.library({ query: 'orphan-not-registered' }).items).toHaveLength(0);
  });
  it('lists every registered generation deterministically and excludes orphan imported artifacts', () => {
    const { authority, artifacts, store } = fixture();
    expect(authority.list({})).toEqual({ collections: [], total: 0, nextOffset: null });
    const older = generation(artifacts, 'papers', '2026-01-01T00:00:00.000Z');
    const newest = generation(artifacts, 'papers', '2026-02-01T00:00:00.000Z', older);
    const sibling = generation(artifacts, 'alpha', '2026-02-01T00:00:00.000Z');
    const tied = generation(artifacts, 'papers', '2026-02-01T00:00:00.000Z', newest);
    generation(artifacts, 'unregistered', '2026-03-01T00:00:00.000Z');
    for (const summary of [tied, older, newest, sibling])
      authority.register({ summary, catalog: getExpectedKnowledgeCatalog() });
    const expected = [
      sibling,
      ...[newest, tied].sort((a, b) => (a.generationHash < b.generationHash ? -1 : 1)),
      older,
    ];
    const first = authority.list({ limit: 2 });
    expect(first).toEqual({ collections: expected.slice(0, 2), total: 4, nextOffset: 2 });
    expect(authority.list({ offset: first.nextOffset!, limit: 2 })).toEqual({
      collections: expected.slice(2),
      total: 4,
      nextOffset: null,
    });
    expect(authority.list({ offset: 100 })).toEqual({
      collections: [],
      total: 4,
      nextOffset: null,
    });
    expect(authority.list(undefined).collections).toEqual(expected);
    expect(store.listRecords('user-knowledge-grant')).toEqual([]);
    expect(store.listRecords('user-tool-request')).toEqual([]);
  });
  it('bounds pages and validates the same read-only input across the renderer bridge', () => {
    const { authority, artifacts } = fixture();
    for (let index = 0; index < 51; index++)
      authority.register({
        summary: generation(
          artifacts,
          'collection-' + String(index).padStart(2, '0'),
          '2026-01-01T00:00:00.000Z',
        ),
        catalog: getExpectedKnowledgeCatalog(),
      });
    expect(authority.list({})).toMatchObject({ total: 51, nextOffset: 50 });
    expect(authority.list({}).collections).toHaveLength(50);
    expect(authority.list({ offset: 50 }).collections).toHaveLength(1);
    expect(DesktopCallSchema.parse({ method: 'listKnowledgeCollections' })).toEqual({
      method: 'listKnowledgeCollections',
      args: { offset: 0, limit: 50 },
    });
    expect(
      DesktopCallSchema.parse({
        method: 'listKnowledgeCollections',
        args: { offset: 2, limit: 100 },
      }),
    ).toMatchObject({ args: { offset: 2, limit: 100 } });
    for (const input of [
      { offset: -1 },
      { offset: 0.5 },
      { limit: 0 },
      { limit: 101 },
      { rootPath: 'C:/' },
      { taskId: 'forged' },
      null,
    ]) {
      expect(() => authority.list(input)).toThrow();
      expect(
        DesktopCallSchema.safeParse({ method: 'listKnowledgeCollections', args: input }).success,
      ).toBe(false);
    }
  });
});
