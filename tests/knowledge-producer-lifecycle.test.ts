import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { canonicalJson } from '../packages/contracts/src/index.js';
import type { ParsedPdfDocument } from '../packages/contracts/src/pdf.js';
import { ArtifactStore, withOfflineMaintenance } from '../packages/storage/src/index.js';
import { createAttachmentGenerations } from '../packages/knowledge/src/attachment-generation.js';
import {
  createKnowledgeGeneration,
  loadKnowledgeGeneration,
} from '../packages/knowledge/src/corpus.js';
import {
  createPdfKnowledgeGeneration,
  loadPdfExtractionManifest,
  validatePdfKnowledgeDocument,
  validatePdfKnowledgeGeneration,
} from '../packages/knowledge/src/pdf-generation.js';

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) {
    if (
      dirname(resolve(directory)) !== resolve(tmpdir()) ||
      !basename(directory).startsWith('horae-knowledge-producer-')
    )
      throw new Error('UNSAFE_TEST_CLEANUP');
    rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'horae-knowledge-producer-'));
  directories.push(directory);
  const artifacts = new ArtifactStore(directory),
    text = artifacts.put('source text'),
    original = artifacts.put('%PDF explicit parser-boundary fixture');
  const createdAt = new Date().toISOString(),
    manifest = artifacts.put(
      canonicalJson({
        version: 1,
        kind: 'project-snapshot',
        policyVersion: 'project-readonly-v1',
        createdAt,
        consistency: 'per-file-capture',
        entries: [{ path: 'source.txt', artifactHash: text.hash, size: text.size }],
        totalBytes: text.size,
        excludedCount: 0,
        partial: false,
        exclusions: [],
      }),
    );
  artifacts.close();
  const hash = createHash('sha256').update('parser-resource-fixture').digest('hex');
  const parsed: ParsedPdfDocument = {
    version: 1,
    originalHash: original.hash,
    originalSize: original.size,
    extractor: {
      id: 'pdfjs-dist',
      version: '6.4.299',
      profile: 'pdf-text-v1',
      profileHash: hash,
      resourceHash: hash,
      normalization: 'pdfjs-items-lf-v1',
    },
    pageCount: 1,
    pages: [{ pageIndex: 0, status: 'EXTRACTED', text: 'physical page text', diagnostics: [] }],
    diagnostics: [],
  };
  const source = {
    id: 'source',
    label: 'source',
    manifestHash: manifest.hash,
    createdAt,
    fileCount: 1,
    totalBytes: text.size,
    excludedCount: 0,
    partial: false,
    policyVersion: 'project-readonly-v1' as const,
  };
  return { directory, text, original, source, parsed };
}
const available = (directory: string) => withOfflineMaintenance(directory, () => true);
describe('knowledge temporary ArtifactStore ownership', () => {
  it('releases text attachment producer pins after success and validation failure', async () => {
    const f = fixture();
    const source = {
      index: 0,
      id: 'source',
      failed: false,
      kind: 'TEXT' as const,
      fileName: 'source.txt',
      documentPath: 'source.txt',
      originalHash: f.text.hash,
      originalSize: f.text.size,
    };
    expect(createAttachmentGenerations(f.directory, 'attachment', [source])).toHaveLength(1);
    expect(await available(f.directory)).toBe(true);
    expect(() =>
      createAttachmentGenerations(f.directory, 'bad-attachment', [
        { ...source, originalSize: f.text.size + 1 },
      ]),
    ).toThrow('ATTACHMENT_ORIGINAL_MISMATCH');
    expect(await available(f.directory)).toBe(true);
  });
  it('releases collection producer pins even when the first manifest validation throws', async () => {
    const f = fixture();
    expect(
      createKnowledgeGeneration(f.directory, f.source, { id: 'collection', label: 'Source' })
        .documentCount,
    ).toBe(1);
    expect(await available(f.directory)).toBe(true);
    expect(() =>
      createKnowledgeGeneration(
        f.directory,
        { ...f.source, fileCount: 2 },
        { id: 'bad', label: 'Bad source' },
      ),
    ).toThrow('PROJECT_MANIFEST_MISMATCH');
    expect(await available(f.directory)).toBe(true);
  });
  it('releases PDF publishers and keeps repeated validation and failing reads free of producer pins', async () => {
    const f = fixture(),
      input = {
        originalHash: f.original.hash,
        originalSize: f.original.size,
        documentPath: 'paper.pdf',
        parsed: f.parsed,
      };
    const published = createPdfKnowledgeGeneration(f.directory, [input], {
      id: 'pdf',
      label: 'PDF',
    });
    expect(await available(f.directory)).toBe(true);
    const generation = loadKnowledgeGeneration(f.directory, published.summary.generationHash),
      document = generation.documents[0]!;
    validatePdfKnowledgeDocument(join(f.directory, 'artifacts'), document);
    validatePdfKnowledgeGeneration(join(f.directory, 'artifacts'), generation);
    loadPdfExtractionManifest(
      join(f.directory, 'artifacts'),
      published.manifests[0]!.extractionHash,
    );
    expect(await available(f.directory)).toBe(true);
    expect(() =>
      createPdfKnowledgeGeneration(f.directory, [{ ...input, originalSize: f.original.size + 1 }], {
        id: 'bad',
        label: 'Bad PDF',
      }),
    ).toThrow('PDF_PARSED_ORIGINAL_MISMATCH');
    expect(() =>
      loadPdfExtractionManifest(join(f.directory, 'artifacts'), '0'.repeat(64)),
    ).toThrow();
    expect(await available(f.directory)).toBe(true);
  });
});
