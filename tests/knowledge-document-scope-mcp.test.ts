import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { canonicalJson } from '../packages/contracts/src/index.js';
import {
  KnowledgeGenerationSchema,
  type KnowledgeBinding,
} from '../packages/contracts/src/knowledge.js';
import { ArtifactStore } from '../packages/storage/src/index.js';
import { expectedKnowledgeCatalog } from '../packages/knowledge/src/catalog.js';
import { validateKnowledgeResult } from '../packages/knowledge/src/corpus.js';
import type * as Broker from '../packages/knowledge/src/broker.js';
const brokerUrl = new URL('../dist/packages/knowledge/src/broker.js', import.meta.url).href;
const { executeKnowledgeTool } = (await import(brokerUrl)) as typeof Broker;
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    if (
      dirname(resolve(root)) !== resolve(tmpdir()) ||
      !basename(root).startsWith('horae-docscope-mcp-')
    )
      throw new Error('UNSAFE_CLEANUP');
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
it('passes a 4999-document scope through a CAS hash to the actual fixed MCP process and never indexes excluded bytes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'horae-docscope-mcp-'));
  roots.push(root);
  const artifacts = new ArtifactStore(root),
    body = artifacts.put('allowed scope token\n'),
    forbidden = artifacts.put('private forbidden token\n');
  const documents = Array.from({ length: 5000 }, (_, index) => {
    const path = String(index).padStart(4, '0') + '.txt',
      file = index === 4999 ? forbidden : body;
    return {
      id: createHash('sha256').update(path).digest('hex'),
      path,
      title: path,
      artifactHash: file.hash,
      size: file.size,
      mediaType: 'text/plain',
      provenance: 'user-imported-text',
      extractor: 'utf8-identity-v1',
    };
  });
  const generation = KnowledgeGenerationSchema.parse({
    version: 1,
    kind: 'knowledge-generation',
    collectionId: 'large-scope',
    label: 'Scope fixture',
    createdAt: '2026-11-01T00:00:00.000Z',
    previousGenerationHash: null,
    sourceManifestHash: artifacts.put('{}').hash,
    consistency: 'per-file-capture',
    indexVersion: 'unicode-bm25-v1',
    documents,
    totalBytes: documents.reduce((sum, document) => sum + document.size, 0),
    excludedCount: 0,
    partial: false,
  });
  const binding: KnowledgeBinding = {
    collectionId: generation.collectionId,
    generationHash: artifacts.put(canonicalJson(generation)).hash,
    catalogHash: expectedKnowledgeCatalog().catalogHash,
    documentIds: documents
      .slice(0, 4999)
      .map((document) => document.id)
      .sort(),
  };
  expect(Buffer.byteLength(canonicalJson(binding.documentIds))).toBeGreaterThan(32768);
  unlinkSync(artifacts.pathFor(forbidden.hash));
  const call = {
    name: 'knowledge.search' as const,
    arguments: { query: 'allowed', cursor: 0, limit: 8 },
  };
  const result = await executeKnowledgeTool(root, binding, call);
  expect(result.status).toBe('OK');
  expect(result.scannedBytes).toBe(body.size * 4999);
  expect(result.payload.kind).toBe('search');
  if (result.payload.kind === 'search') expect(result.payload.totalMatches).toBe(4999);
  expect(result.sourceRefs.every((ref) => ref.documentId !== documents[4999]!.id)).toBe(true);
  expect(validateKnowledgeResult(root, binding, call, result)).toEqual(result);
  // The process-level ranking option preserves both the original v1 semantics and the document scope.
  expect(await executeKnowledgeTool(root, binding, call, { ranking: 'research-v1' })).toEqual(
    result,
  );
  const denied = await executeKnowledgeTool(root, binding, {
    name: 'knowledge.read',
    arguments: { documentId: documents[4999]!.id, offsetBytes: 0, maxBytes: 4096 },
  });
  expect(denied.status).toBe('ERROR');
  expect(denied.sourceRefs).toEqual([]);
  expect(denied.scannedBytes).toBe(0);
}, 30000);
