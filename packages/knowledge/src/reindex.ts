import { createHash } from 'node:crypto';
import { canonicalJson } from '../../contracts/src/canonical-json.js';
import {
  KnowledgeGenerationSchema,
  KnowledgeSummarySchema,
  KNOWLEDGE_PROFILE,
  type KnowledgeGeneration,
  type KnowledgeSummary,
  type SparseIndex,
} from '../../contracts/src/knowledge.js';
import type { ArtifactStore } from '../../storage/src/artifacts.js';
import { loadKnowledgeGenerationFromArtifacts } from './corpus.js';
import { validatePdfKnowledgeGeneration } from './pdf-generation.js';
import { buildSparseIndex, verifySparseIndex } from './sparse-index.js';
import { BLOCK_INDEX_VERSION, CHUNKER_VERSION } from './text-blocks.js';

export const REINDEX_FORMAT = Object.freeze({
  indexVersion: BLOCK_INDEX_VERSION,
  chunkerVersion: CHUNKER_VERSION,
  sparseIndexVersion: 1,
});

function summaryOf(generation: KnowledgeGeneration, generationHash: string) {
  return KnowledgeSummarySchema.parse({
    id: generation.collectionId,
    label: generation.label,
    generationHash,
    previousGenerationHash: generation.previousGenerationHash,
    createdAt: generation.createdAt,
    documentCount: generation.documents.length,
    totalBytes: generation.totalBytes,
    excludedCount: generation.excludedCount,
    partial: generation.partial,
    profile: KNOWLEDGE_PROFILE,
  });
}

/** The caller must first authorize this exact public registration. */
export function readRegisteredGeneration(artifacts: ArtifactStore, summary: KnowledgeSummary) {
  const generation = loadKnowledgeGenerationFromArtifacts(
    artifacts.directory,
    summary.generationHash,
  );
  if (canonicalJson(summaryOf(generation, summary.generationHash)) !== canonicalJson(summary))
    throw Error('KNOWLEDGE_SUMMARY_MISMATCH');
  return generation;
}

export function verifyReindexSource(artifacts: ArtifactStore, generation: KnowledgeGeneration) {
  if (generation.version === 1) artifacts.read(generation.sourceManifestHash);
  else validatePdfKnowledgeGeneration(artifacts.directory, generation);
  // Also verify unindexed sources. The bounded builder may omit them when space runs out.
  verifySparseIndex(artifacts, generation);
}

export function generationInfo(summary: KnowledgeSummary, generation: KnowledgeGeneration) {
  return {
    collectionId: summary.id,
    generationHash: summary.generationHash,
    previousGenerationHash: summary.previousGenerationHash,
    createdAt: summary.createdAt,
    documents: summary.documentCount,
    pdfDocuments: generation.documents.filter((d) => d.mediaType === 'application/pdf').length,
    totalBytes: summary.totalBytes,
    partial: summary.partial,
    excludedCount: summary.excludedCount,
    indexVersion: generation.indexVersion,
    // An empty segment directory still selects the new chunker with the scan fallback.
    indexedFormat: generation.sparseIndex !== undefined,
  };
}

export function indexInfo(generation: KnowledgeGeneration, index: SparseIndex) {
  const distinctSources = new Set(generation.documents.map((d) => d.artifactHash)).size;
  const indexedSources = index.segments.reduce((n, segment) => n + segment.sources.length, 0);
  return {
    ...REINDEX_FORMAT,
    segments: index.segments.length,
    postingBytes: index.segments.reduce((n, segment) => n + segment.size, 0),
    distinctSources,
    indexedSources,
    scanSources: distinctSources - indexedSources,
  };
}

/** Run the actual encoder for preview, without publishing any artifact. */
export function reindexSegments(
  artifacts: ArtifactStore,
  generation: KnowledgeGeneration,
  apply: boolean,
) {
  const writer: Pick<ArtifactStore, 'read' | 'has' | 'put'> = {
    read: artifacts.read.bind(artifacts),
    has: artifacts.has.bind(artifacts),
    put: apply
      ? artifacts.put.bind(artifacts)
      : (bytes) => ({
          hash: createHash('sha256').update(bytes).digest('hex'),
          size: Buffer.byteLength(bytes),
        }),
  };
  // Keep PDF segments separate, matching the normal PDF importer's scope rules.
  return buildSparseIndex(writer, generation.documents, undefined, generation.version === 2);
}

export function publishReindex(
  artifacts: ArtifactStore,
  source: KnowledgeGeneration,
  previousGenerationHash: string,
  sparseIndex: SparseIndex,
) {
  const generation = KnowledgeGenerationSchema.parse({
    ...source,
    createdAt: new Date().toISOString(),
    previousGenerationHash,
    indexVersion: BLOCK_INDEX_VERSION,
    sparseIndex,
  });
  return summaryOf(generation, artifacts.put(canonicalJson(generation)).hash);
}

export function assertReindexSuccessor(
  source: KnowledgeGeneration,
  previousGenerationHash: string,
  target: KnowledgeGeneration,
) {
  const expected = {
    ...source,
    createdAt: target.createdAt,
    previousGenerationHash,
    indexVersion: BLOCK_INDEX_VERSION,
    sparseIndex: target.sparseIndex,
  };
  if (!target.sparseIndex || canonicalJson(expected) !== canonicalJson(target))
    throw Error('KNOWLEDGE_REINDEX_RECEIPT_MISMATCH');
  return target.sparseIndex;
}
