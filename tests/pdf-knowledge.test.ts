import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { canonicalJson } from '../packages/contracts/src/index.js';
import {
  KnowledgeGenerationSchema,
  KnowledgeToolCallSchema,
} from '../packages/contracts/src/knowledge.js';
import {
  ParsedPdfDocumentSchema,
  PDF_LIMITS,
  PDF_TEXT_SEPARATOR,
  type ParsedPdfDocument,
} from '../packages/contracts/src/pdf.js';
import { ArtifactStore, openStore } from '../packages/storage/src/index.js';
import { KnowledgeAuthority } from '../packages/kernel/src/knowledge-state.js';
import { getExpectedKnowledgeCatalog } from '../packages/knowledge/src/catalog.js';
import { KnowledgeCorpus, loadKnowledgeGeneration } from '../packages/knowledge/src/corpus.js';
import {
  createPdfKnowledgeGeneration,
  getPdfTextProvenance,
  validatePdfKnowledgeGeneration,
} from '../packages/knowledge/src/pdf-generation.js';

const roots: string[] = [];
const sha = (text: string | Uint8Array) => createHash('sha256').update(text).digest('hex');
afterEach(() => {
  for (const root of roots.splice(0)) {
    if (
      dirname(resolve(root)) !== resolve(tmpdir()) ||
      !basename(root).startsWith('horae-pdf-knowledge-')
    )
      throw new Error('UNSAFE_CLEANUP');
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'horae-pdf-knowledge-'));
  roots.push(root);
  const artifacts = new ArtifactStore(root),
    original = artifacts.put('%PDF-1.7\nFrozen parser boundary fixture\n%%EOF');
  const parsed = (
    texts: string[] = ['第一页 中文证据\n## Page 999', 'second physical page needle'],
  ): ParsedPdfDocument => ({
    version: 1,
    originalHash: original.hash,
    originalSize: original.size,
    extractor: {
      id: 'pdfjs-dist',
      version: '6.4.299',
      profile: 'pdf-text-v1',
      profileHash: sha('fixed-profile'),
      resourceHash: sha('fixed-resources'),
      normalization: 'pdfjs-items-lf-v1',
    },
    pageCount: texts.length,
    pages: texts.map((text, pageIndex) => ({
      pageIndex,
      status: text ? 'EXTRACTED' : 'NO_TEXT',
      text,
      diagnostics: [],
      pageLabel: pageIndex === 0 ? 'iv' : String(pageIndex + 12),
    })),
    diagnostics: [],
  });
  const publish = (value = parsed(), documentPath = 'paper.pdf', previous: string | null = null) =>
    createPdfKnowledgeGeneration(
      root,
      [{ originalHash: original.hash, originalSize: original.size, documentPath, parsed: value }],
      { id: 'research', label: 'Frozen PDFs' },
      previous,
    );
  return { root, artifacts, original, parsed, publish };
}
const read = (documentId: string, offsetBytes = 0, maxBytes = 4096) =>
  KnowledgeToolCallSchema.parse({
    name: 'knowledge.read',
    arguments: { documentId, offsetBytes, maxBytes },
  });
describe('PDF knowledge derivation and physical-page evidence', () => {
  it('resolves a library content match to a physical page and exact original byte range', () => {
    const f = fixture(),
      { summary } = f.publish(),
      store = openStore(f.root);
    try {
      const authority = new KnowledgeAuthority(store, f.artifacts);
      authority.register({ summary, catalog: getExpectedKnowledgeCatalog() });
      const query = { scope: 'content', query: 'needle' };
      expect(authority.library({ ...query, mediaType: 'text/plain' }).total).toBe(0);
      const [row] = authority.library({ ...query, mediaType: 'application/pdf' }).items;
      expect(row!.match).toMatchObject({ pageIndex: 1, excerpt: 'second physical page needle' });
      const { offsetBytes, bytesRead, excerpt } = row!.match!;
      expect(
        f.artifacts.read(row!.artifactHash).toString('utf8', offsetBytes, offsetBytes + bytesRead),
      ).toBe(excerpt);
    } finally {
      store.close();
    }
  });
  it('publishes one logical PDF, immutable page texts and a separate input manifest', () => {
    const f = fixture(),
      result = f.publish(),
      generation = loadKnowledgeGeneration(f.root, result.summary.generationHash);
    expect(generation.version).toBe(2);
    expect(generation.documents).toHaveLength(1);
    expect(generation).not.toHaveProperty('sourceManifestHash');
    const doc = generation.documents[0]!;
    expect(doc).toMatchObject({
      mediaType: 'application/pdf',
      path: 'paper.pdf',
      provenance: 'user-imported-pdf',
      origin: {
        originalHash: f.original.hash,
        originalSize: f.original.size,
        pageCount: 2,
        coverage: { complete: true, extractedPages: 2 },
      },
    });
    expect(doc.artifactHash).not.toBe(f.original.hash);
    expect(f.artifacts.read(doc.artifactHash).toString()).toBe(
      f
        .parsed()
        .pages.map((p) => p.text)
        .join(PDF_TEXT_SEPARATOR),
    );
    expect(result.manifests[0]!.manifest.pages.map((p) => p.pageIndex)).toEqual([0, 1]);
    expect(result.summary.documentCount).toBe(1);
    expect(JSON.stringify(generation)).not.toContain(f.root);
    validatePdfKnowledgeGeneration(f.artifacts.directory, generation);
  });
  it('maps exact UTF-8 spans to physical page zero despite printed headings and Roman labels', () => {
    const f = fixture(),
      result = f.publish(),
      corpus = new KnowledgeCorpus(f.artifacts.directory, result.summary.generationHash);
    const doc = corpus.generation.documents[0]!,
      output = corpus.execute(read(doc.id, 0, 9));
    expect(output.payload).toMatchObject({
      kind: 'read',
      content: '第一页',
      bytesRead: 9,
      pdfSpans: [{ pageIndex: 0, startBytes: 0, endBytes: 9, pageStartBytes: 0, pageEndBytes: 9 }],
      includesSyntheticSeparator: false,
    });
    expect(output.sourceRefs[0]).toMatchObject({
      origin: { originalHash: f.original.hash },
      pdfSpans: [{ pageIndex: 0 }],
    });
    expect(output.payload).not.toHaveProperty('pageNumber');
    expect(corpus.execute(read(doc.id, 1)).payload).toMatchObject({
      kind: 'error',
      code: 'INVALID_OFFSET',
    });
  });
  it('marks generated separators and never attributes those bytes to a PDF page', () => {
    const f = fixture(),
      result = f.publish(),
      entry = result.manifests[0]!,
      doc = loadKnowledgeGeneration(f.root, result.summary.generationHash).documents[0]!;
    if (doc.mediaType !== 'application/pdf') throw new Error('fixture');
    const firstEnd = entry.manifest.pages[0]!.endBytes;
    const separator = getPdfTextProvenance(entry.manifest, doc.origin, firstEnd, 3);
    expect(separator.pdfSpans).toEqual([]);
    expect(separator.includesSyntheticSeparator).toBe(true);
    const cross = getPdfTextProvenance(entry.manifest, doc.origin, firstEnd - 1, 5);
    expect(cross.pdfSpans.map((p) => p.pageIndex)).toEqual([0, 1]);
    expect(cross.pdfSpans.reduce((sum, p) => sum + p.endBytes - p.startBytes, 0)).toBe(2);
    expect(cross.includesSyntheticSeparator).toBe(true);
  });
  it('clips indexed quotes to source page bytes without joining another page across missing text', () => {
    const f = fixture(),
      text = 'PAGE_STOP EVT-149';
    const published = f.publish(f.parsed([text, '', 'PAGE_START do not attach']));
    const corpus = new KnowledgeCorpus(
      f.artifacts.directory,
      published.summary.generationHash,
      undefined,
      'research-v3',
    );
    const result = corpus.execute({
      name: 'knowledge.search',
      arguments: { query: 'EVT-149', cursor: 0, limit: 2 },
    });
    expect(result.payload).toMatchObject({
      kind: 'search',
      hits: [{ excerpt: text, includesSyntheticSeparator: false }],
    });
    expect(result.sourceRefs[0]).toMatchObject({
      offsetBytes: 0,
      bytesRead: Buffer.byteLength(text),
      pdfSpans: [{ pageIndex: 0 }],
    });
    expect(corpus.searchBlocks('EVT-149').hits[0]).toMatchObject({
      excerpt: text,
      includesSyntheticSeparator: false,
    });
  });
  it('search returns actor-derived page spans on the actual matched excerpt', () => {
    const f = fixture(),
      result = f.publish(),
      corpus = new KnowledgeCorpus(f.artifacts.directory, result.summary.generationHash);
    const output = corpus.execute(
      KnowledgeToolCallSchema.parse({ name: 'knowledge.search', arguments: { query: 'needle' } }),
    );
    expect(output.payload).toMatchObject({
      kind: 'search',
      totalMatches: 1,
      hits: [{ pdfSpans: [{ pageIndex: 1 }], includesSyntheticSeparator: false }],
    });
    expect(output.sourceRefs[0]?.pdfSpans?.[0]?.pageIndex).toBe(1);
    const generation = corpus.generation;
    if (generation.version !== 2) throw new Error('fixture');
    expect(output.scannedBytes).toBe(
      result.summary.totalBytes +
        f.artifacts.read(generation.inputManifestHash).length +
        f.artifacts.read(result.manifests[0]!.extractionHash).length,
    );
  });
  it('charges already-read input metadata even when the query has no words or the document is absent', () => {
    const f = fixture(),
      result = f.publish(),
      corpus = new KnowledgeCorpus(f.artifacts.directory, result.summary.generationHash);
    if (corpus.generation.version !== 2) throw new Error('fixture');
    const inputBytes = f.artifacts.read(corpus.generation.inputManifestHash).length;
    const noWords = corpus.execute(
      KnowledgeToolCallSchema.parse({ name: 'knowledge.search', arguments: { query: '!!!' } }),
    );
    expect(noWords).toMatchObject({ status: 'ERROR', scannedBytes: inputBytes, sourceRefs: [] });
    expect(corpus.execute(read(sha('absent')))).toMatchObject({
      status: 'ERROR',
      scannedBytes: inputBytes,
      sourceRefs: [],
    });
  });
  it('keeps all five physical-page outcomes, including no-text and unattempted coverage', () => {
    const f = fixture(),
      parsed = f.parsed(['valid', '', '', '', '']);
    parsed.pages[2]!.status = 'FAILED';
    parsed.pages[2]!.diagnostics = ['Malformed page'];
    parsed.pages[3]!.status = 'NOT_ATTEMPTED';
    parsed.pages[4]!.status = 'LIMIT_EXCEEDED';
    const result = f.publish(parsed),
      manifest = result.manifests[0]!.manifest;
    expect(result.summary.partial).toBe(true);
    expect(result.summary.documentCount).toBe(1);
    expect(manifest.coverage).toEqual({
      extractedPages: 1,
      noTextPages: 1,
      failedPages: 1,
      notAttemptedPages: 1,
      limitExceededPages: 1,
      complete: false,
    });
    expect(
      manifest.pages
        .slice(1)
        .every((page) => page.startBytes === page.endBytes && page.textArtifactHash === null),
    ).toBe(true);
  });
  it('publishes an image-only PDF as a no-text logical document, never a complete text source', () => {
    const f = fixture(),
      result = f.publish(f.parsed(['', ''])),
      corpus = new KnowledgeCorpus(f.artifacts.directory, result.summary.generationHash);
    expect(result.summary).toMatchObject({ documentCount: 1, totalBytes: 0, partial: true });
    const output = corpus.execute(read(corpus.generation.documents[0]!.id));
    expect(output.payload).toMatchObject({
      kind: 'read',
      content: '',
      totalBytes: 0,
      pdfSpans: [],
      origin: { coverage: { noTextPages: 2, complete: false } },
    });
  });
  it('shrinks the real read range when hundreds of short-page provenance spans exceed 32KiB', () => {
    const f = fixture(),
      result = f.publish(f.parsed(Array(512).fill('x'))),
      corpus = new KnowledgeCorpus(f.artifacts.directory, result.summary.generationHash);
    const output = corpus.execute(read(corpus.generation.documents[0]!.id));
    expect(output.payload.kind).toBe('read');
    if (output.payload.kind !== 'read') throw new Error('fixture');
    expect(output.payload.bytesRead).toBeGreaterThan(0);
    expect(output.payload.bytesRead).toBeLessThan(result.summary.totalBytes);
    expect(output.nextOffsetBytes).toBe(output.payload.bytesRead);
    expect(output.truncated).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(output))).toBeLessThanOrEqual(32768);
    const spans = output.payload.pdfSpans!;
    expect(spans.at(-1)!.endBytes).toBeLessThanOrEqual(output.payload.bytesRead);
    expect(output.sourceRefs[0]?.bytesRead).toBe(output.payload.bytesRead);
  });
  it.each([
    'unordered',
    'missing',
    'over-pages',
    'NUL',
    'surrogate',
    'CR',
    'false-empty',
    'unexpected-text',
    'page-bytes',
    'aggregate-bytes',
  ])('rejects invalid parser boundary: %s', (kind) => {
    const f = fixture(),
      parsed = f.parsed();
    if (kind === 'unordered') parsed.pages.reverse();
    if (kind === 'missing') parsed.pages.pop();
    if (kind === 'over-pages') parsed.pageCount = 513;
    if (kind === 'NUL') parsed.pages[0]!.text += '\0';
    if (kind === 'surrogate') parsed.pages[0]!.text += '\ud800';
    if (kind === 'CR') parsed.pages[0]!.text += '\r';
    if (kind === 'false-empty') parsed.pages[0]!.text = ' \n';
    if (kind === 'unexpected-text') parsed.pages[0]!.status = 'NO_TEXT';
    if (kind === 'page-bytes')
      parsed.pages[0]!.text = '中'.repeat(Math.ceil(PDF_LIMITS.pageTextBytes / 3));
    if (kind === 'aggregate-bytes') {
      parsed.pageCount = 4;
      parsed.pages = Array.from({ length: 4 }, (_, pageIndex) => ({
        pageIndex,
        status: 'EXTRACTED',
        text: 'x'.repeat(PDF_LIMITS.pageTextBytes),
        diagnostics: [],
      }));
    }
    expect(ParsedPdfDocumentSchema.safeParse(parsed).success).toBe(false);
    expect(() => f.publish(parsed)).toThrow();
  });
  it('rejects original identity swaps, duplicate paths and input totals beyond the independent profile', () => {
    const f = fixture(),
      parsed = f.parsed();
    parsed.originalHash = sha('other');
    expect(() => f.publish(parsed)).toThrow('PDF_PARSED_ORIGINAL_MISMATCH');
    const item = {
      originalHash: f.original.hash,
      originalSize: f.original.size,
      documentPath: 'same.pdf',
      parsed: f.parsed(),
    };
    expect(() =>
      createPdfKnowledgeGeneration(f.root, [item, { ...item, documentPath: 'SAME.pdf' }], {
        id: 'research',
        label: 'PDFs',
      }),
    ).toThrow();
    expect(() =>
      createPdfKnowledgeGeneration(
        f.root,
        Array.from({ length: 5 }, (_, i) => ({
          ...item,
          documentPath: `${i}.pdf`,
          originalSize: PDF_LIMITS.originalBytes,
        })),
        { id: 'research', label: 'PDFs' },
      ),
    ).toThrow();
    expect(() => f.publish(f.parsed(), '../paper.pdf')).toThrow();
  });
  it('rejects corrupted original and missing page artifacts during registration validation', () => {
    const f = fixture(),
      result = f.publish(),
      generation = loadKnowledgeGeneration(f.root, result.summary.generationHash);
    writeFileSync(join(f.artifacts.directory, f.original.hash), 'changed after capture');
    expect(() => validatePdfKnowledgeGeneration(f.artifacts.directory, generation)).toThrow(
      'ARTIFACT_CORRUPT',
    );
    const second = fixture(),
      next = second.publish(),
      g = loadKnowledgeGeneration(second.root, next.summary.generationHash);
    unlinkSync(
      join(second.artifacts.directory, next.manifests[0]!.manifest.pages[0]!.textArtifactHash!),
    );
    expect(() => validatePdfKnowledgeGeneration(second.artifacts.directory, g)).toThrow();
  });
  it('rejects a validly hashed forged mapping or input manifest, and preserves old extraction generations', () => {
    const f = fixture(),
      first = f.publish(),
      second = f.publish(f.parsed(['different', 'new']), 'paper.pdf', first.summary.generationHash);
    expect(first.summary.generationHash).not.toBe(second.summary.generationHash);
    expect(
      new KnowledgeCorpus(f.artifacts.directory, first.summary.generationHash).execute(
        read(sha('paper.pdf')),
      ).payload,
    ).toMatchObject({ content: expect.stringContaining('第一页') });
    const g = loadKnowledgeGeneration(f.root, second.summary.generationHash);
    if (g.version !== 2 || g.documents[0]!.mediaType !== 'application/pdf')
      throw new Error('fixture');
    const manifest = structuredClone(second.manifests[0]!.manifest);
    manifest.pages[0]!.textArtifactHash = sha('invented');
    g.documents[0]!.origin.extractionHash = f.artifacts.put(canonicalJson(manifest)).hash;
    expect(() => validatePdfKnowledgeGeneration(f.artifacts.directory, g)).toThrow(
      'PDF_PAGE_TEXT_MISMATCH',
    );
    g.inputManifestHash = f.artifacts.put(
      canonicalJson({ version: 1, kind: 'project-snapshot', entries: [] }),
    ).hash;
    expect(() => validatePdfKnowledgeGeneration(f.artifacts.directory, g)).toThrow();
    expect(
      KnowledgeGenerationSchema.safeParse({
        ...g,
        version: 1,
        sourceManifestHash: g.inputManifestHash,
      }).success,
    ).toBe(false);
  });
});
