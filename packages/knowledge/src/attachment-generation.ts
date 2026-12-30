import { createHash } from 'node:crypto';
import { canonicalJson } from '../../contracts/src/index.js';
import { ATTACHMENT_LIMITS } from '../../contracts/src/attachments.js';
import type { AttachmentIntakeAttemptSource } from '../../contracts/src/attachment-intake-internal.js';
import {
  KNOWLEDGE_PROFILE,
  KnowledgeGenerationSchema,
  KnowledgeSummarySchema,
  type KnowledgeSummary,
} from '../../contracts/src/knowledge.js';
import { PROJECT_POLICY_VERSION, ProjectManifestSchema } from '../../contracts/src/project.js';
import { ParsedPdfDocumentSchema } from '../../contracts/src/pdf.js';
import { ArtifactStore } from '../../storage/src/index.js';
import { createPdfKnowledgeGeneration } from './pdf-generation.js';
import { BLOCK_INDEX_VERSION } from './text-blocks.js';
import { buildSparseIndex } from './sparse-index.js';

const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
export const attachmentPrivateCollectionId = (requestId: string, kind: 'TEXT' | 'PDF') =>
  `att-${sha(requestId).slice(0, 48)}-${kind.toLowerCase()}`;
export function validateAttachmentText(bytes: Uint8Array): string {
  if (bytes.length > ATTACHMENT_LIMITS.textFileBytes) throw new Error('ATTACHMENT_TEXT_LIMIT');
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  if (text.includes('\0')) throw new Error('ATTACHMENT_BINARY_TEXT');
  return text;
}
/** Builds private CAS generations only. This does not register any global library collection. */
export function createAttachmentGenerations(
  dataDir: string,
  requestId: string,
  sources: readonly AttachmentIntakeAttemptSource[],
): KnowledgeSummary[] {
  const artifacts = new ArtifactStore(dataDir),
    summaries: KnowledgeSummary[] = [];
  try {
    const eligible = sources.filter((s) => !s.failed && (s.kind === 'TEXT' || s.kind === 'PDF'));
    if (eligible.length > ATTACHMENT_LIMITS.filesPerSelection)
      throw new Error('ATTACHMENT_FILE_LIMIT');
    const texts = eligible
      .filter((s) => s.kind === 'TEXT')
      .sort((a, b) => (a.documentPath < b.documentPath ? -1 : 1));
    if (texts.length) {
      const entries = texts.map((s) => {
        if (!s.originalHash || s.originalSize === undefined)
          throw new Error('ATTACHMENT_CAPTURE_REQUIRED');
        const bytes = artifacts.read(s.originalHash, ATTACHMENT_LIMITS.textFileBytes);
        if (bytes.length !== s.originalSize) throw new Error('ATTACHMENT_ORIGINAL_MISMATCH');
        validateAttachmentText(bytes);
        return { path: s.documentPath, artifactHash: s.originalHash, size: s.originalSize };
      });
      const createdAt = new Date().toISOString();
      const manifest = ProjectManifestSchema.parse({
        version: 1,
        kind: 'project-snapshot',
        policyVersion: PROJECT_POLICY_VERSION,
        createdAt,
        consistency: 'per-file-capture',
        entries,
        totalBytes: entries.reduce((n, e) => n + e.size, 0),
        excludedCount: 0,
        partial: false,
        exclusions: [],
      });
      const sourceManifestHash = artifacts.put(canonicalJson(manifest)).hash;
      const generation = KnowledgeGenerationSchema.parse({
        version: 1,
        kind: 'knowledge-generation',
        collectionId: attachmentPrivateCollectionId(requestId, 'TEXT'),
        label: 'Message text attachments',
        createdAt,
        previousGenerationHash: null,
        consistency: 'per-file-capture',
        indexVersion: BLOCK_INDEX_VERSION,
        sparseIndex: buildSparseIndex(artifacts, entries, undefined, true),
        sourceManifestHash,
        documents: texts.map((s) => ({
          id: sha(s.documentPath),
          path: s.documentPath,
          title: s.fileName,
          artifactHash: s.originalHash!,
          size: s.originalSize!,
          mediaType: /\.(md|markdown)$/i.test(s.fileName) ? 'text/markdown' : 'text/plain',
          provenance: 'user-imported-text',
          extractor: 'utf8-identity-v1',
        })),
        totalBytes: manifest.totalBytes,
        excludedCount: 0,
        partial: false,
      });
      summaries.push(
        KnowledgeSummarySchema.parse({
          id: generation.collectionId,
          label: generation.label,
          generationHash: artifacts.put(canonicalJson(generation)).hash,
          previousGenerationHash: null,
          createdAt,
          documentCount: texts.length,
          totalBytes: generation.totalBytes,
          excludedCount: 0,
          partial: false,
          profile: KNOWLEDGE_PROFILE,
        }),
      );
    }
    const pdfs = eligible.filter((s) => s.kind === 'PDF');
    if (pdfs.length)
      summaries.push(
        createPdfKnowledgeGeneration(
          dataDir,
          pdfs.map((s) => {
            if (!s.originalHash || s.originalSize === undefined || !s.parsedArtifactHash)
              throw new Error('ATTACHMENT_PARSE_REQUIRED');
            return {
              originalHash: s.originalHash,
              originalSize: s.originalSize,
              documentPath: s.documentPath,
              title: s.fileName,
              parsed: ParsedPdfDocumentSchema.parse(
                JSON.parse(artifacts.read(s.parsedArtifactHash, 32 * 1024 * 1024).toString('utf8')),
              ),
            };
          }),
          { id: attachmentPrivateCollectionId(requestId, 'PDF'), label: 'Message PDF attachments' },
        ).summary,
      );
    if (summaries.reduce((n, s) => n + s.totalBytes, 0) > ATTACHMENT_LIMITS.derivedBatchBytes)
      throw new Error('ATTACHMENT_DERIVED_LIMIT');
    return summaries;
  } finally {
    artifacts.close();
  }
}
