import { createHash } from 'node:crypto';
import { PdfPageLayoutSchema } from '../../contracts/src/document-block.js';
import { basename, dirname } from 'node:path';
import { canonicalJson } from '../../contracts/src/canonical-json.js';
import {
  KNOWLEDGE_PROFILE,
  KnowledgeGenerationSchema,
  KnowledgeSummarySchema,
  PdfKnowledgeDocumentSchema,
  type KnowledgeDocument,
  type KnowledgeGeneration,
  type KnowledgeSummary,
} from '../../contracts/src/knowledge.js';
import {
  PDF_LIMITS,
  PDF_TEXT_SEPARATOR,
  PDF_KNOWLEDGE_EXTRACTOR,
  ParsedPdfDocumentSchema,
  PdfExtractionManifestSchema,
  PdfInputManifestSchema,
  PdfTextProvenanceSchema,
  computePdfCoverage,
  type ParsedPdfDocument,
  type PdfExtractionManifest,
  type PdfTextProvenance,
} from '../../contracts/src/pdf.js';
import { ArtifactStore } from '../../storage/src/artifacts.js';
import { BLOCK_INDEX_VERSION } from './text-blocks.js';
import { buildSparseIndex } from './sparse-index.js';

const sha = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const decode = (bytes: Uint8Array) =>
  new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
export function matchesParsedPdfPage(
  stored: PdfExtractionManifest['pages'][number],
  page: ParsedPdfDocument['pages'][number],
): boolean {
  return (
    stored.status === page.status &&
    stored.pageLabel === page.pageLabel &&
    canonicalJson(stored.diagnostics) === canonicalJson(page.diagnostics) &&
    canonicalJson(stored.recognition ?? null) === canonicalJson(page.recognition ?? null) &&
    stored.layoutHash === (page.layout ? sha(canonicalJson(page.layout)) : undefined) &&
    stored.textArtifactHash === (page.status === 'EXTRACTED' ? sha(page.text) : null)
  );
}
const storeAt = (directory: string) => {
  if (basename(directory) !== 'artifacts') throw new Error('INVALID_PDF_ARTIFACT_DIRECTORY');
  return new ArtifactStore(dirname(directory), { readOnly: true });
};
export function loadPdfExtractionManifest(
  artifactsDirectory: string,
  extractionHash: string,
): PdfExtractionManifest {
  return readManifest(artifactsDirectory, extractionHash).manifest;
}
function readManifest(artifactsDirectory: string, extractionHash: string) {
  const artifacts = storeAt(artifactsDirectory);
  try {
    const bytes = artifacts.read(extractionHash, PDF_LIMITS.manifestBytes);
    return {
      manifest: PdfExtractionManifestSchema.parse(JSON.parse(decode(bytes))),
      manifestBytes: bytes.length,
    };
  } finally {
    artifacts.close();
  }
}
/** Checks frozen derivation identity. This does not validate PDF semantics or extraction accuracy. */
export function validatePdfKnowledgeDocument(
  artifactsDirectory: string,
  rawDocument: KnowledgeDocument,
  options: { verifyOriginal?: boolean; verifyPageArtifacts?: boolean } = {},
): { manifest: PdfExtractionManifest; bytes: Buffer; manifestBytes: number } {
  const document = PdfKnowledgeDocumentSchema.parse(rawDocument),
    artifacts = storeAt(artifactsDirectory);
  try {
    const { manifest, manifestBytes } = readManifest(
      artifactsDirectory,
      document.origin.extractionHash,
    );
    if (
      document.origin.originalHash !== manifest.originalHash ||
      document.origin.originalSize !== manifest.originalSize ||
      document.origin.pageCount !== manifest.pageCount ||
      canonicalJson(document.origin.coverage) !== canonicalJson(manifest.coverage) ||
      document.artifactHash !== manifest.aggregateHash ||
      document.size !== manifest.aggregateBytes
    )
      throw new Error('PDF_DOCUMENT_IDENTITY_MISMATCH');
    if (options.verifyOriginal !== false) {
      const original = artifacts.read(manifest.originalHash, PDF_LIMITS.originalBytes);
      if (original.length !== manifest.originalSize) throw new Error('PDF_ORIGINAL_SIZE_MISMATCH');
    }
    const bytes = artifacts.read(manifest.aggregateHash, PDF_LIMITS.textBytes);
    if (bytes.length !== manifest.aggregateBytes) throw new Error('PDF_AGGREGATE_SIZE_MISMATCH');
    let cursor = 0,
      extracted = 0;
    for (const page of manifest.pages) {
      if (page.layoutHash) {
        const layout = PdfPageLayoutSchema.parse(
          JSON.parse(artifacts.read(page.layoutHash, 2 * 1024 * 1024).toString('utf8')),
        );
        const blockIds = new Set(layout.blocks.map((b) => b.id));
        if (
          blockIds.size !== layout.blocks.length ||
          new Set(layout.blocks.map((b) => b.order)).size !== layout.blocks.length ||
          layout.blocks.some(
            (b) =>
              b.offsetBytes + b.lengthBytes > page.textBytes ||
              b.relatedIds.some((id) => !blockIds.has(id)),
          )
        )
          throw new Error('PDF_LAYOUT_RANGE_MISMATCH');
      }
      if (page.status !== 'EXTRACTED') continue;
      if (extracted++ > 0) {
        const separator = Buffer.from(PDF_TEXT_SEPARATOR, 'utf8');
        if (!bytes.subarray(cursor, cursor + separator.length).equals(separator))
          throw new Error('PDF_SYNTHETIC_SEPARATOR_MISMATCH');
        cursor += separator.length;
      }
      const text = bytes.subarray(page.startBytes, page.endBytes);
      if (
        page.startBytes !== cursor ||
        text.length !== page.textBytes ||
        sha(text) !== page.textArtifactHash
      )
        throw new Error('PDF_PAGE_TEXT_MISMATCH');
      const value = decode(text);
      if (!value.trim() || value.includes('\0') || value.includes('\r'))
        throw new Error('INVALID_PDF_PAGE_TEXT');
      if (
        options.verifyPageArtifacts !== false &&
        !artifacts.read(page.textArtifactHash!, PDF_LIMITS.pageTextBytes).equals(text)
      )
        throw new Error('PDF_PAGE_ARTIFACT_MISMATCH');
      cursor = page.endBytes;
    }
    if (cursor !== bytes.length) throw new Error('PDF_AGGREGATE_COVERAGE_MISMATCH');
    return { manifest, bytes, manifestBytes };
  } finally {
    artifacts.close();
  }
}
/** Only registered PDF origins are mapped; page labels are never interpreted as physical indices. */
export function getPdfTextProvenance(
  manifest: PdfExtractionManifest,
  origin: Extract<KnowledgeDocument, { mediaType: 'application/pdf' }>['origin'],
  offsetBytes: number,
  bytesLength: number,
): PdfTextProvenance {
  return pdfRangeLookup(manifest, origin)(offsetBytes, bytesLength);
}

/** Validate one private extraction snapshot once, then project spans for all of its excerpts. */
export function pdfRangeLookup(
  manifest: PdfExtractionManifest,
  origin: Extract<KnowledgeDocument, { mediaType: 'application/pdf' }>['origin'],
) {
  if (
    sha(canonicalJson(manifest)) !== origin.extractionHash ||
    origin.originalHash !== manifest.originalHash ||
    origin.originalSize !== manifest.originalSize ||
    origin.pageCount !== manifest.pageCount ||
    canonicalJson(origin.coverage) !== canonicalJson(manifest.coverage)
  )
    throw new Error('PDF_ORIGIN_MISMATCH');
  return (offsetBytes: number, bytesLength: number): PdfTextProvenance => {
    if (
      !Number.isSafeInteger(offsetBytes) ||
      !Number.isSafeInteger(bytesLength) ||
      offsetBytes < 0 ||
      bytesLength < 0 ||
      offsetBytes + bytesLength > manifest.aggregateBytes
    )
      throw new Error('INVALID_PDF_TEXT_RANGE');
    const end = offsetBytes + bytesLength;
    let low = 0;
    let high = manifest.pages.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (manifest.pages[middle]!.endBytes <= offsetBytes) low = middle + 1;
      else high = middle;
    }
    const pdfSpans: PdfTextProvenance['pdfSpans'] = [];
    for (let index = low; index < manifest.pages.length; index++) {
      const page = manifest.pages[index]!;
      if (page.startBytes >= end) break;
      if (page.status !== 'EXTRACTED') continue;
      const startBytes = Math.max(offsetBytes, page.startBytes),
        endBytes = Math.min(end, page.endBytes);
      if (endBytes > startBytes)
        pdfSpans.push({
          pageIndex: page.pageIndex,
          pageTextHash: page.textArtifactHash!,
          startBytes,
          endBytes,
          pageStartBytes: startBytes - page.startBytes,
          pageEndBytes: endBytes - page.startBytes,
          ...(page.recognition && {
            recognition: page.recognition,
            layoutHash: page.layoutHash!,
          }),
        });
    }
    return PdfTextProvenanceSchema.parse({
      origin,
      pdfSpans,
      includesSyntheticSeparator:
        pdfSpans.reduce((sum, span) => sum + span.endBytes - span.startBytes, 0) !== bytesLength,
    });
  };
}
export interface PdfKnowledgeInput {
  originalHash: string;
  originalSize: number;
  documentPath: string;
  title?: string;
  parsed: ParsedPdfDocument;
}
export function createPdfKnowledgeGeneration(
  dataDir: string,
  inputs: PdfKnowledgeInput[],
  collection: { id: string; label: string },
  previousGenerationHash: string | null = null,
): {
  summary: KnowledgeSummary;
  manifests: Array<{
    documentId: string;
    path: string;
    extractionHash: string;
    manifest: PdfExtractionManifest;
  }>;
} {
  const artifacts = new ArtifactStore(dataDir);
  try {
    const ordered = [...inputs].sort((a, b) =>
      a.documentPath < b.documentPath ? -1 : a.documentPath > b.documentPath ? 1 : 0,
    );
    const inputManifest = PdfInputManifestSchema.parse({
      version: 1,
      kind: 'pdf-input-manifest',
      files: ordered.map((input) => ({
        path: input.documentPath,
        originalHash: input.originalHash,
        originalSize: input.originalSize,
      })),
      totalBytes: ordered.reduce((sum, input) => sum + input.originalSize, 0),
    });
    const previous = previousGenerationHash
      ? KnowledgeGenerationSchema.parse(JSON.parse(decode(artifacts.read(previousGenerationHash))))
      : undefined;
    if (previous && previous.collectionId !== collection.id)
      throw new Error('KNOWLEDGE_COLLECTION_MISMATCH');
    const manifests: ReturnType<typeof createPdfKnowledgeGeneration>['manifests'] = [];
    const documents = ordered.map((input) => {
      const parsed = ParsedPdfDocumentSchema.parse(input.parsed);
      if (parsed.originalHash !== input.originalHash || parsed.originalSize !== input.originalSize)
        throw new Error('PDF_PARSED_ORIGINAL_MISMATCH');
      if (
        artifacts.read(input.originalHash, PDF_LIMITS.originalBytes).length !== input.originalSize
      )
        throw new Error('PDF_ORIGINAL_SIZE_MISMATCH');
      const chunks: Buffer[] = [];
      let cursor = 0,
        extracted = 0;
      const pages = parsed.pages.map((page) => {
        const text = Buffer.from(page.text, 'utf8');
        if (page.recognition) artifacts.read(page.recognition.imageArtifactHash, 1024 * 1024);
        if (page.status === 'EXTRACTED' && extracted++ > 0) {
          const separator = Buffer.from(PDF_TEXT_SEPARATOR, 'utf8');
          chunks.push(separator);
          cursor += separator.length;
        }
        const startBytes = cursor;
        chunks.push(text);
        cursor += text.length;
        return {
          pageIndex: page.pageIndex,
          status: page.status,
          textArtifactHash: page.status === 'EXTRACTED' ? artifacts.put(text).hash : null,
          textBytes: text.length,
          startBytes,
          endBytes: cursor,
          diagnostics: page.diagnostics,
          ...(page.layout ? { layoutHash: artifacts.put(canonicalJson(page.layout)).hash } : {}),
          ...(page.recognition && { recognition: page.recognition }),
          ...(page.pageLabel === undefined ? {} : { pageLabel: page.pageLabel }),
        };
      });
      const aggregate = artifacts.put(Buffer.concat(chunks));
      const manifest = PdfExtractionManifestSchema.parse({
        version: 1,
        kind: 'pdf-extraction',
        originalHash: parsed.originalHash,
        originalSize: parsed.originalSize,
        extractor: parsed.extractor,
        pageCount: parsed.pageCount,
        pages,
        aggregateHash: aggregate.hash,
        aggregateBytes: aggregate.size,
        separator: PDF_TEXT_SEPARATOR,
        coverage: computePdfCoverage(parsed.pages),
        diagnostics: parsed.diagnostics,
      });
      const manifestText = canonicalJson(manifest);
      if (Buffer.byteLength(manifestText) > PDF_LIMITS.manifestBytes)
        throw new Error('PDF_MANIFEST_LIMIT');
      const extractionHash = artifacts.put(manifestText).hash;
      const document = PdfKnowledgeDocumentSchema.parse({
        id: sha(input.documentPath),
        path: input.documentPath,
        title: input.title ?? basename(input.documentPath),
        artifactHash: aggregate.hash,
        size: aggregate.size,
        mediaType: 'application/pdf',
        provenance: 'user-imported-pdf',
        extractor: PDF_KNOWLEDGE_EXTRACTOR,
        origin: {
          originalHash: parsed.originalHash,
          originalSize: parsed.originalSize,
          extractionHash,
          pageCount: parsed.pageCount,
          coverage: manifest.coverage,
        },
      });
      manifests.push({ documentId: document.id, path: document.path, extractionHash, manifest });
      return document;
    });
    const generation = KnowledgeGenerationSchema.parse({
      version: 2,
      kind: 'knowledge-generation',
      collectionId: collection.id,
      label: collection.label,
      createdAt: new Date().toISOString(),
      previousGenerationHash,
      inputManifestHash: artifacts.put(canonicalJson(inputManifest)).hash,
      consistency: 'per-file-capture',
      indexVersion: BLOCK_INDEX_VERSION,
      sparseIndex: buildSparseIndex(artifacts, documents, previous?.sparseIndex, true),
      documents,
      totalBytes: documents.reduce((sum, document) => sum + document.size, 0),
      excludedCount: 0,
      partial: documents.some((document) => !document.origin.coverage.complete),
    });
    const summary = KnowledgeSummarySchema.parse({
      id: generation.collectionId,
      label: generation.label,
      generationHash: artifacts.put(canonicalJson(generation)).hash,
      previousGenerationHash,
      createdAt: generation.createdAt,
      documentCount: documents.length,
      totalBytes: generation.totalBytes,
      excludedCount: generation.excludedCount,
      partial: generation.partial,
      profile: KNOWLEDGE_PROFILE,
    });
    return { summary, manifests };
  } finally {
    artifacts.close();
  }
}

/** Registration checks input membership before trusting a derived text or original reference. */
export function validatePdfKnowledgeGeneration(
  artifactsDirectory: string,
  generation: KnowledgeGeneration,
  options: { metadataOnly?: boolean } = {},
): { scannedBytes: number } {
  if (generation.version !== 2) return { scannedBytes: 0 };
  const artifacts = storeAt(artifactsDirectory);
  try {
    const inputBytes = artifacts.read(generation.inputManifestHash, PDF_LIMITS.inputManifestBytes);
    const input = PdfInputManifestSchema.parse(JSON.parse(decode(inputBytes)));
    const pdfs = generation.documents.filter(
      (document) => document.mediaType === 'application/pdf',
    );
    if (
      canonicalJson(input.files) !==
      canonicalJson(
        pdfs.map((document) => ({
          path: document.path,
          originalHash: document.origin.originalHash,
          originalSize: document.origin.originalSize,
        })),
      )
    )
      throw new Error('PDF_INPUT_MANIFEST_MISMATCH');
    if (!options.metadataOnly)
      for (const document of pdfs) validatePdfKnowledgeDocument(artifactsDirectory, document);
    return { scannedBytes: inputBytes.length };
  } finally {
    artifacts.close();
  }
}
