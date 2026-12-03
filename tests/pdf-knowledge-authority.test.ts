import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TaskSchema, canonicalJson } from '../packages/contracts/src/index.js';
import {
  KnowledgeToolCallSchema,
  KnowledgeSummarySchema,
} from '../packages/contracts/src/knowledge.js';
import { PDF_LIMITS, type ParsedPdfDocument } from '../packages/contracts/src/pdf.js';
import { Store, ArtifactStore } from '../packages/storage/src/index.js';
import { KnowledgeAuthority } from '../packages/kernel/src/knowledge-state.js';
import { createPdfKnowledgeGeneration } from '../packages/knowledge/src/pdf-generation.js';
import { KnowledgeCorpus } from '../packages/knowledge/src/corpus.js';
import { getExpectedKnowledgeCatalog } from '../packages/knowledge/src/catalog.js';

const entries: Array<{ root: string; store: Store }> = [];
const sha = (text: string | Uint8Array) => createHash('sha256').update(text).digest('hex');
afterEach(() => {
  vi.restoreAllMocks();
  for (const { root, store } of entries.splice(0)) {
    store.close();
    if (
      dirname(resolve(root)) !== resolve(tmpdir()) ||
      !basename(root).startsWith('horae-pdf-authority-')
    )
      throw new Error('UNSAFE_CLEANUP');
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
function fixture(texts = ['第一页原文', '', 'last physical page']) {
  const root = mkdtempSync(join(tmpdir(), 'horae-pdf-authority-')),
    store = new Store(root),
    artifacts = new ArtifactStore(root);
  entries.push({ root, store });
  const original = artifacts.put('%PDF-1.7\nParser output boundary fixture\n%%EOF');
  const parsed: ParsedPdfDocument = {
    version: 1,
    originalHash: original.hash,
    originalSize: original.size,
    extractor: {
      id: 'pdfjs-dist',
      version: '6.4.299',
      profile: 'pdf-text-v1',
      profileHash: sha('profile'),
      resourceHash: sha('resources'),
      normalization: 'pdfjs-items-lf-v1',
    },
    pageCount: texts.length,
    pages: texts.map((text, pageIndex) => ({
      pageIndex,
      status: text ? 'EXTRACTED' : 'NO_TEXT',
      text,
      diagnostics: [],
      pageLabel: pageIndex === 0 ? 'iv' : String(pageIndex + 9),
    })),
    diagnostics: [],
  };
  const published = createPdfKnowledgeGeneration(
    root,
    [
      {
        originalHash: original.hash,
        originalSize: original.size,
        documentPath: 'paper.pdf',
        parsed,
      },
    ],
    { id: 'collection', label: 'PDF research' },
  );
  const authority = new KnowledgeAuthority(store, artifacts);
  authority.register({ summary: published.summary, catalog: getExpectedKnowledgeCatalog() });
  const identity = {
    collectionId: published.summary.id,
    generationHash: published.summary.generationHash,
    documentId: sha('paper.pdf'),
  };
  const now = '2026-11-01T00:00:00.000Z';
  const task = TaskSchema.parse({
    id: 'task',
    title: 'Readonly task scope fixture',
    mode: 'research',
    revision: 1,
    contractVersion: 1,
    inputVersion: 1,
    ownerEpoch: 1,
    authorizationVersion: 1,
    allowedCapabilities: ['model.generate', 'knowledge.read'],
    status: 'READY',
    stopReason: null,
    budgetLimit: 1000,
    budgetUnit: 'fixture',
    spent: 0,
    criteria: [{ id: 'review', description: 'Human review', checkerId: 'human.review' }],
    frontier: { summary: '', nextSteps: [], unresolved: [] },
    modelBinding: { provider: 'mock', model: 'fixture', revision: 1 },
    createdAt: now,
    updatedAt: now,
  });
  store.putRecord('task', task.id, task);
  store.putRecord('user-root', task.id, { taskId: task.id });
  const grant = {
    taskId: task.id,
    collectionId: identity.collectionId,
    generationHash: identity.generationHash,
    catalogHash: getExpectedKnowledgeCatalog().catalogHash,
    authorizationVersion: task.authorizationVersion,
    state: 'ACTIVE' as const,
  };
  const scope = { kind: 'TASK' as const, taskId: task.id, expectedAuthorizationVersion: 1 };
  const authorize = () => store.putRecord('user-knowledge-grant', task.id, grant);
  const snapshot = () =>
    canonicalJson({
      records: store.db.prepare('SELECT kind,id,json FROM records ORDER BY kind,id').all(),
      events: store.db.prepare('SELECT * FROM events ORDER BY seq').all(),
      receipts: store.db.prepare('SELECT * FROM receipts ORDER BY id').all(),
    });
  return {
    root,
    store,
    artifacts,
    original,
    parsed,
    published,
    authority,
    identity,
    task,
    grant,
    scope,
    authorize,
    snapshot,
  };
}
describe('registered PDF metadata and bounded human reading authority', () => {
  it('registration gives library visibility but never grants a task or starts any execution', () => {
    const f = fixture(),
      before = f.snapshot();
    expect(f.authority.document({ ...f.identity, scope: { kind: 'LIBRARY' } })).toMatchObject({
      mediaType: 'application/pdf',
      origin: { pageCount: 3, coverage: { complete: false } },
    });
    expect(() => f.authority.document({ ...f.identity, scope: f.scope })).toThrow(
      'exact knowledge-read authority',
    );
    expect(f.store.getRecord('user-knowledge-grant', f.task.id)).toBeUndefined();
    expect(f.snapshot()).toBe(before);
  });
  it('task metadata/text/descriptor reads are exact, bounded and leave all durable authority unchanged', () => {
    const f = fixture();
    f.authorize();
    const before = f.snapshot();
    expect(f.authority.document({ ...f.identity, scope: f.scope })).toMatchObject({
      collectionId: 'collection',
      generationHash: f.identity.generationHash,
      id: f.identity.documentId,
    });
    const page = f.authority.documentTextPage({
      ...f.identity,
      scope: f.scope,
      pageIndex: 0,
      offsetBytes: 0,
      maxBytes: 4,
    });
    expect(page).toMatchObject({
      content: '第',
      bytesRead: 3,
      nextOffsetBytes: 3,
      pdfSpans: [{ pageIndex: 0 }],
      includesSyntheticSeparator: false,
    });
    expect(page.contentHash).toBe(sha('第'));
    const descriptor = f.authority.pdfPageDescriptor({
      ...f.identity,
      scope: f.scope,
      pageIndex: 0,
    });
    expect(descriptor).toMatchObject({
      originalHash: f.original.hash,
      originalSize: f.original.size,
      extractionStatus: 'EXTRACTED',
      pageLabel: 'iv',
      pageIndex: 0,
      textRange: { startBytes: 0, endBytes: Buffer.byteLength(f.parsed.pages[0]!.text) },
    });
    expect(descriptor).not.toHaveProperty('image');
    expect(f.snapshot()).toBe(before);
  });
  it('clamps page-specific reads at physical boundaries and never substitutes another page for no-text', () => {
    const f = fixture();
    const scope = { kind: 'LIBRARY' };
    const first = f.authority.documentTextPage({
      ...f.identity,
      scope,
      pageIndex: 0,
      offsetBytes: 0,
    });
    expect(first.content).toBe(f.parsed.pages[0]!.text);
    expect(first.nextOffsetBytes).toBeNull();
    const empty = f.authority.pdfPageDescriptor({ ...f.identity, scope, pageIndex: 1 });
    expect(empty.extractionStatus).toBe('NO_TEXT');
    expect(empty.textRange.textArtifactHash).toBeNull();
    const text = f.authority.documentTextPage({
      ...f.identity,
      scope,
      pageIndex: 1,
      offsetBytes: empty.textRange.startBytes,
    });
    expect(text).toMatchObject({ content: '', bytesRead: 0, nextOffsetBytes: null, pdfSpans: [] });
    expect(() =>
      f.authority.documentTextPage({ ...f.identity, scope, pageIndex: 2, offsetBytes: 0 }),
    ).toThrow('within the selected page');
    expect(() => f.authority.pdfPageDescriptor({ ...f.identity, scope, pageIndex: 3 })).toThrow(
      'outside this frozen PDF',
    );
    expect(() => f.authority.documentTextPage({ ...f.identity, scope, offsetBytes: 1 })).toThrow(
      'UTF-8',
    );
  });
  it.each([
    'revoked',
    'auth',
    'capability',
    'generation',
    'collection',
    'cross-task',
    'cancelled',
    'catalog',
  ])('rejects obsolete task source authority before source body I/O: %s', (caseName) => {
    const f = fixture();
    f.authorize();
    if (caseName === 'revoked')
      f.store.putRecord('user-knowledge-grant', f.task.id, { ...f.grant, state: 'REVOKED' });
    if (caseName === 'auth')
      f.store.putRecord('task', f.task.id, { ...f.task, authorizationVersion: 2 });
    if (caseName === 'capability')
      f.store.putRecord('task', f.task.id, { ...f.task, allowedCapabilities: ['model.generate'] });
    if (caseName === 'generation')
      f.store.putRecord('user-knowledge-grant', f.task.id, {
        ...f.grant,
        generationHash: sha('different'),
      });
    if (caseName === 'collection')
      f.store.putRecord('user-knowledge-grant', f.task.id, {
        ...f.grant,
        collectionId: 'different',
      });
    if (caseName === 'cross-task')
      f.store.putRecord('user-root', f.task.id, { taskId: 'different' });
    if (caseName === 'cancelled')
      f.store.putRecord('task', f.task.id, { ...f.task, status: 'CANCELLED' });
    if (caseName === 'catalog')
      f.store.putRecord('user-knowledge-grant', f.task.id, {
        ...f.grant,
        catalogHash: sha('different'),
      });
    const before = f.snapshot(),
      spy = vi.spyOn(ArtifactStore.prototype, 'read');
    expect(() => f.authority.documentTextPage({ ...f.identity, scope: f.scope })).toThrow(
      'exact knowledge-read authority',
    );
    expect(spy).not.toHaveBeenCalled();
    expect(f.snapshot()).toBe(before);
  });
  it('reads complete registered text beyond the ordinary 256KiB artifact preview in bounded pages', () => {
    const f = fixture(['\ufeff' + '中'.repeat(100000), 'last']),
      scope = { kind: 'LIBRARY' },
      before = f.snapshot();
    const chunks: string[] = [];
    let offsetBytes = 0;
    while (true) {
      const page = f.authority.documentTextPage({
        ...f.identity,
        scope,
        pageIndex: 0,
        offsetBytes,
      });
      expect(page.bytesRead).toBeLessThanOrEqual(16384);
      expect(page.contentHash).toBe(sha(Buffer.from(page.content)));
      chunks.push(page.content);
      if (page.nextOffsetBytes === null) break;
      offsetBytes = page.nextOffsetBytes;
    }
    expect(chunks.join('')).toBe(f.parsed.pages[0]!.text);
    expect(Buffer.byteLength(chunks.join(''))).toBeGreaterThan(256 * 1024);
    expect(chunks[0]!.charCodeAt(0)).toBe(0xfeff);
    expect(f.snapshot()).toBe(before);
  });
  it('meters input/extraction manifest reads, reserves a conservative bound, and never rereads raw PDF on a tool call', () => {
    const f = fixture(),
      binding = f.authority.binding(f.identity.collectionId, f.identity.generationHash);
    const call = KnowledgeToolCallSchema.parse({
      name: 'knowledge.read',
      arguments: { documentId: f.identity.documentId },
    });
    const spy = vi.spyOn(ArtifactStore.prototype, 'read'),
      corpus = new KnowledgeCorpus(f.artifacts.directory, f.identity.generationHash);
    const result = corpus.execute(call),
      bounds = f.authority.bounds(binding, call);
    expect(result.scannedBytes).toBeGreaterThan(f.published.summary.totalBytes);
    expect(result.scannedBytes).toBeLessThanOrEqual(bounds.maxScannedBytes);
    expect(bounds.maxScannedBytes).toBe(
      f.published.summary.totalBytes + PDF_LIMITS.manifestBytes + PDF_LIMITS.inputManifestBytes,
    );
    expect(spy.mock.calls.some(([hash]) => hash === f.original.hash)).toBe(false);
    expect(
      spy.mock.calls.some(
        ([hash]) => hash === f.published.manifests[0]!.manifest.pages[0]!.textArtifactHash,
      ),
    ).toBe(false);
    expect(f.authority.verifyResult(binding, call, result)).toEqual(result);
    const forged = structuredClone(result);
    forged.sourceRefs[0]!.pdfSpans![0]!.pageIndex = 2;
    expect(() => f.authority.verifyResult(binding, call, forged)).toThrow('EVIDENCE_MISMATCH');
  });
  it('rejects unregistered document hashes and a missing original at registration without publishing a partial registry', () => {
    const f = fixture();
    expect(() =>
      f.authority.document({
        ...f.identity,
        documentId: f.original.hash,
        scope: { kind: 'LIBRARY' },
      }),
    ).toThrow('not registered');
    const before = f.snapshot();
    unlinkSync(join(f.artifacts.directory, f.original.hash));
    expect(() =>
      f.authority.register({
        summary: f.published.summary,
        catalog: getExpectedKnowledgeCatalog(),
      }),
    ).toThrow();
    expect(f.snapshot()).toBe(before);
    expect(
      KnowledgeSummarySchema.safeParse({ ...f.published.summary, totalBytes: 32 * 1024 * 1024 + 1 })
        .success,
    ).toBe(false);
  });
});
