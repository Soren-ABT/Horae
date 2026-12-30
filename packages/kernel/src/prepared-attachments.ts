import { canonicalJson, HoraeError } from '../../contracts/src/index.js';
import { ZodError } from 'zod';
import {
  ATTACHMENT_LIMITS,
  AttachmentManifestSchema,
  AttachmentSelectionsSchema,
  type AttachmentSelection,
  type PreparedAttachmentItem,
} from '../../contracts/src/attachments.js';
import {
  KnowledgeSummarySchema,
  type KnowledgeSummary,
  type KnowledgeCatalog,
} from '../../contracts/src/knowledge.js';
import { expectedKnowledgeCatalog } from '../../knowledge/src/catalog.js';
import { loadKnowledgeGenerationFromArtifacts } from '../../knowledge/src/corpus.js';
import { validatePdfKnowledgeDocument } from '../../knowledge/src/pdf-generation.js';
import type { ArtifactStore, Store } from '../../storage/src/index.js';

function fail(message: string): never {
  throw new HoraeError('ATTACHMENT_INVALID', message);
}
export function registeredAttachmentCollection(
  store: Pick<Store, 'getRecord'>,
  collectionId: string,
  generationHash: string,
  includePrivate = false,
): { summary: KnowledgeSummary; catalog: KnowledgeCatalog } {
  const key = collectionId + ':' + generationHash;
  let record = store.getRecord<{ summary: KnowledgeSummary; catalog: KnowledgeCatalog }>(
    'knowledge-collection',
    key,
  );
  if (!record && includePrivate) {
    const index = store.getRecord<{ requestId: string; manifestHash: string }>(
      'attachment-generation-index',
      key,
    );
    if (index) {
      const marker = store.getRecord<{ requestId: string; manifestHash: string }>(
        'prepared-attachment',
        index.requestId,
      );
      const candidate = store.getRecord<{
        requestId: string;
        manifestHash: string;
        summary: KnowledgeSummary;
        catalog: KnowledgeCatalog;
      }>('attachment-collection', index.requestId + ':' + key);
      if (
        !marker ||
        marker.requestId !== index.requestId ||
        marker.manifestHash !== index.manifestHash ||
        !candidate ||
        candidate.requestId !== index.requestId ||
        candidate.manifestHash !== index.manifestHash
      )
        fail('Private collection publication is not registered.');
      record = candidate;
    }
  }
  if (!record)
    throw new HoraeError('KNOWLEDGE_NOT_REGISTERED', 'Knowledge generation is not registered');
  const summary = KnowledgeSummarySchema.parse(record.summary);
  if (
    summary.id !== collectionId ||
    summary.generationHash !== generationHash ||
    canonicalJson(record.catalog) !== canonicalJson(expectedKnowledgeCatalog())
  )
    fail('Collection registration differs from its identity or tool profile.');
  return { summary, catalog: record.catalog };
}
export function loadPreparedAttachmentManifest(
  store: Store,
  artifacts: ArtifactStore,
  selection: Pick<AttachmentSelection, 'requestId' | 'manifestHash'>,
) {
  const marker = store.getRecord<{ requestId: string; manifestHash: string }>(
    'prepared-attachment',
    selection.requestId,
  );
  if (
    !marker ||
    marker.requestId !== selection.requestId ||
    marker.manifestHash !== selection.manifestHash
  )
    fail('The exact prepared attachment manifest is unavailable.');
  const manifest = AttachmentManifestSchema.parse(
    JSON.parse(artifacts.read(selection.manifestHash, 128 * 1024).toString('utf8')),
  );
  if (manifest.requestId !== selection.requestId)
    fail('The prepared manifest belongs to another request.');
  return manifest;
}
export function validatePreparedSelections(
  store: Store,
  artifacts: ArtifactStore,
  raw: unknown,
): PreparedAttachmentItem[] {
  try {
    return inspectPreparedSelections(store, artifacts, raw);
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
    const message = error instanceof Error ? error.message : '';
    if (
      error instanceof ZodError ||
      error instanceof SyntaxError ||
      [
        'ENOENT',
        'ENOTDIR',
        'ELOOP',
        'ERR_ENCODING_INVALID_ENCODED_DATA',
        'KNOWLEDGE_NOT_REGISTERED',
      ].includes(code) ||
      /^ARTIFACT_CORRUPT: [a-f0-9]{64}$/.test(message) ||
      [
        'INVALID_ARTIFACT_HASH',
        'UNSAFE_ARTIFACT',
        'ARTIFACT_TOO_LARGE_OR_INVALID',
        'INVALID_KNOWLEDGE_HASH',
        'UNSAFE_KNOWLEDGE_ARTIFACT',
        'INVALID_KNOWLEDGE_ARTIFACT',
        'CORRUPT_KNOWLEDGE_ARTIFACT',
        'KNOWLEDGE_DOCUMENT_ID_MISMATCH',
        'PDF_DOCUMENT_IDENTITY_MISMATCH',
        'PDF_ORIGINAL_SIZE_MISMATCH',
        'PDF_AGGREGATE_SIZE_MISMATCH',
        'PDF_SYNTHETIC_SEPARATOR_MISMATCH',
        'PDF_PAGE_TEXT_MISMATCH',
        'INVALID_PDF_PAGE_TEXT',
        'PDF_PAGE_ARTIFACT_MISMATCH',
        'PDF_AGGREGATE_COVERAGE_MISMATCH',
      ].includes(message)
    )
      fail(
        'A frozen attachment is missing, corrupt or inconsistent. Prepare it again or remove it.',
      );
    throw error;
  }
}
function inspectPreparedSelections(
  store: Store,
  artifacts: ArtifactStore,
  raw: unknown,
): PreparedAttachmentItem[] {
  const selections = AttachmentSelectionsSchema.parse(raw),
    items: PreparedAttachmentItem[] = [];
  for (const selection of selections) {
    const manifest = loadPreparedAttachmentManifest(store, artifacts, selection);
    for (const id of selection.selectedItemIds) {
      const item = manifest.items.find((candidate) => candidate.id === id);
      if (!item) fail('A selected attachment has no successful frozen document.');
      const registration = registeredAttachmentCollection(
        store,
        item.binding.collectionId,
        item.binding.generationHash,
        true,
      );
      if (
        registration.catalog.catalogHash !== item.binding.catalogHash ||
        (item.binding.documentIds && !item.binding.documentIds.includes(item.document.id))
      )
        fail('Prepared attachment binding differs.');
      const privateIndex = store.getRecord<{ requestId: string; manifestHash: string }>(
        'attachment-generation-index',
        item.binding.collectionId + ':' + item.binding.generationHash,
      );
      if (
        privateIndex &&
        (privateIndex.requestId !== selection.requestId ||
          privateIndex.manifestHash !== selection.manifestHash)
      )
        fail('Private attachment belongs to another preparation.');
      const generation = loadKnowledgeGenerationFromArtifacts(
        artifacts.directory,
        item.binding.generationHash,
      );
      if (
        generation.collectionId !== registration.summary.id ||
        canonicalJson(generation.documents.find((document) => document.id === item.document.id)) !==
          canonicalJson(item.document)
      )
        fail('Attachment document differs from the registered generation.');
      items.push(item);
    }
  }
  const identities = items.map(
    (item) =>
      item.binding.collectionId + ':' + item.binding.generationHash + ':' + item.document.id,
  );
  if (new Set(identities).size !== identities.length)
    fail('A document may be selected only once per message.');
  if (
    items.reduce((sum, item) => sum + item.originalSize, 0) >
      ATTACHMENT_LIMITS.originalBatchBytes ||
    items.reduce((sum, item) => sum + item.document.size, 0) > ATTACHMENT_LIMITS.derivedBatchBytes
  )
    fail('The selected message attachments exceed their aggregate byte allowance.');
  for (const item of items) {
    if (
      artifacts.read(item.originalHash, item.originalSize).length !== item.originalSize ||
      artifacts.read(item.document.artifactHash, item.document.size).length !== item.document.size
    )
      fail('Attachment original or derived bytes differ.');
    if (item.document.mediaType === 'application/pdf')
      validatePdfKnowledgeDocument(artifacts.directory, item.document, {
        verifyOriginal: false,
        verifyPageArtifacts: true,
      });
  }
  return items;
}
