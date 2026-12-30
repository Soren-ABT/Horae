import { z } from 'zod';
import {
  AttachmentManifestSchema,
  AttachmentAssociationSchema,
  type PreparedAttachmentItem,
} from '../../contracts/src/attachments.js';
import {
  KnowledgeGenerationSchema,
  KnowledgeDocumentSchema,
  KnowledgeSummarySchema,
  KnowledgeBindingSchema,
  KnowledgeToolResultSchema,
  type KnowledgeDocument,
} from '../../contracts/src/knowledge.js';
import {
  PdfInputManifestSchema,
  PdfExtractionManifestSchema,
  ParsedPdfDocumentSchema,
} from '../../contracts/src/pdf.js';
import { PdfPageLayoutSchema } from '../../contracts/src/document-block.js';
import { expectedKnowledgeCatalog } from '../../knowledge/src/catalog.js';
import { canonicalJson } from '../../contracts/src/index.js';
import {
  applyUserRecordRule,
  closedObject,
  combineRetention,
  referencedArtifacts,
  retentionEdge,
  retentionResult,
  type UserRetentionResult,
  type UserRecordRule,
} from './retention-user-common.js';

export function knowledgeDocumentRetention(raw: unknown, path = ''): UserRetentionResult {
  const value: KnowledgeDocument = KnowledgeDocumentSchema.parse(raw);
  return retentionResult([
    retentionEdge(value.artifactHash, 'opaque', `${path}.artifactHash`),
    ...(value.mediaType === 'application/pdf'
      ? [
          retentionEdge(value.origin.originalHash, 'opaque', `${path}.origin.originalHash`),
          retentionEdge(
            value.origin.extractionHash,
            'pdf-extraction',
            `${path}.origin.extractionHash`,
          ),
        ]
      : []),
  ]);
}
export function knowledgeBindingRetention(raw: unknown, path = ''): UserRetentionResult {
  const value = KnowledgeBindingSchema.parse(raw);
  // catalogHash identifies a fixed tool profile; documentIds hash paths, not file content.
  return retentionResult([
    retentionEdge(value.generationHash, 'knowledge-generation', `${path}.generationHash`),
  ]);
}
export function knowledgeSummaryRetention(raw: unknown, path = ''): UserRetentionResult {
  const value = KnowledgeSummarySchema.parse(raw);
  return retentionResult([
    retentionEdge(value.generationHash, 'knowledge-generation', `${path}.generationHash`),
    ...(value.previousGenerationHash
      ? [
          retentionEdge(
            value.previousGenerationHash,
            'knowledge-generation',
            `${path}.previousGenerationHash`,
          ),
        ]
      : []),
  ]);
}
function attachmentItems(items: PreparedAttachmentItem[], path: string): UserRetentionResult {
  return combineRetention(
    ...items.map((item, index) =>
      combineRetention(
        retentionResult([
          retentionEdge(item.originalHash, 'opaque', `${path}[${index}].originalHash`),
        ]),
        knowledgeBindingRetention(item.binding, `${path}[${index}].binding`),
        knowledgeDocumentRetention(item.document, `${path}[${index}].document`),
      ),
    ),
  );
}
function registration(raw: unknown): UserRetentionResult {
  const value = closedObject(
    raw,
    'summary catalog requestId manifestHash',
    'knowledge-registration',
  );
  if (canonicalJson(value.catalog) !== canonicalJson(expectedKnowledgeCatalog()))
    throw new Error('UNSUPPORTED_KNOWLEDGE_CATALOG');
  return combineRetention(
    knowledgeSummaryRetention(value.summary, 'summary'),
    retentionResult(referencedArtifacts(value, [['manifestHash', 'attachment-manifest']])),
  );
}
const importFields =
  'requestId intentHash revision state createdAt updatedAt sources profileHash resourceHash attempts attemptId ownerEpoch activeProcess exitUnconfirmed cancelRequested diagnostics registrationHash';
const sourceReferences = [
  ['sources.*.originalHash', 'opaque'],
  ['sources.*.captured.originalHash', 'opaque'],
  ['sources.*.parsedArtifactHash', 'parsed-pdf'],
] as const;
function intakeSources(value: Record<string, unknown>): UserRetentionResult {
  if (!Array.isArray(value.sources)) throw new Error('INVALID_IMPORT_SOURCES');
  return combineRetention(
    ...value.sources.map((raw) => {
      const source = closedObject(
        raw,
        'index id fileName documentPath kind failed sourcePath originalHash originalSize parsedArtifactHash captured diagnostics registered',
        'import-source',
      );
      const captured = source.captured;
      if (captured != null)
        closedObject(captured, 'originalHash originalSize volume fileId', 'import-capture');
      if (!source.registered) return retentionResult();
      const entry = closedObject(
        source.registered,
        'summary catalog document',
        'registered-attachment',
      );
      return combineRetention(
        registration({ summary: entry.summary, catalog: entry.catalog }),
        knowledgeDocumentRetention(entry.document, 'registered.document'),
      );
    }),
  );
}
const rules: Record<string, UserRecordRule> = {
  'paper-search': { fields: 'id taskId turnId createdAt source query goal total papers' },
  'paper-search-review': { fields: 'summary assessments' },
  'paper-library-entry': {
    fields: 'taskId paper receipt original downloadEpoch',
    references: [
      ['receipt.metadata.generationHash', 'knowledge-generation'],
      ['receipt.pdf.generationHash', 'knowledge-generation'],
      ['original.originalHash', 'opaque'],
    ],
  },
  'knowledge-collection': { fields: 'summary catalog', inspect: registration },
  'inherited-knowledge': {
    fields: 'taskId authorizationVersion bindings',
    references: [['bindings.*.generationHash', 'knowledge-generation']],
  },
  'user-knowledge-grant': {
    fields: 'taskId collectionId generationHash catalogHash authorizationVersion state documentIds',
    references: [['generationHash', 'knowledge-generation']],
  },
  'task-attachment': {
    fields: 'id taskId target selections items artifactHash createdAt state authorizationVersion',
    references: [['artifactHash', 'attachment-association']],
    inspect: (raw) => {
      const value = AttachmentAssociationSchema.parse(raw);
      return combineRetention(
        attachmentItems(value.items, 'items'),
        retentionResult(
          value.selections.map((selection, index) =>
            retentionEdge(
              selection.manifestHash,
              'attachment-manifest',
              `selections[${index}].manifestHash`,
            ),
          ),
        ),
      );
    },
  },
  'attachment-intake': {
    fields: importFields + ' manifestHash',
    references: [...sourceReferences, ['manifestHash', 'attachment-manifest']],
    inspect: intakeSources,
  },
  'attachment-intake-owner': { fields: 'ownerEpoch' },
  'knowledge-pdf-import': {
    fields: importFields + ' label collectionId collection',
    references: sourceReferences,
    inspect: (value) =>
      combineRetention(
        intakeSources(value),
        value.collection ? knowledgeSummaryRetention(value.collection, 'collection') : undefined,
      ),
  },
  'knowledge-pdf-import-owner': { fields: 'ownerEpoch' },
  'prepared-attachment': {
    fields: 'requestId manifestHash',
    requiredFields: 'requestId manifestHash',
    inspect: (v) =>
      retentionResult([retentionEdge(v.manifestHash, 'attachment-manifest', 'manifestHash')]),
  },
  'attachment-generation-index': {
    fields: 'requestId manifestHash',
    requiredFields: 'requestId manifestHash',
    inspect: (v) =>
      retentionResult([retentionEdge(v.manifestHash, 'attachment-manifest', 'manifestHash')]),
    recordLinks: [['requestId', 'prepared-attachment']],
  },
  'attachment-collection': {
    fields: 'requestId manifestHash summary catalog',
    requiredFields: 'requestId manifestHash summary catalog',
    inspect: (v) =>
      combineRetention(
        registration(v),
        retentionResult([retentionEdge(v.manifestHash, 'attachment-manifest', 'manifestHash')]),
      ),
  },
};
export const USER_KNOWLEDGE_RECORD_KINDS = Object.freeze(Object.keys(rules));
export function userKnowledgeRecordRetention(
  kind: string,
  id: string,
  raw: unknown,
): UserRetentionResult | undefined {
  const rule = rules[kind];
  return rule ? applyUserRecordRule(kind, id, raw, rule) : undefined;
}
export function userKnowledgeArtifactRetention(
  format: string,
  raw: unknown,
): UserRetentionResult | undefined {
  if (format === 'knowledge-generation') {
    const value = KnowledgeGenerationSchema.parse(raw);
    return combineRetention(
      retentionResult([
        ...(value.sparseIndex?.segments.map((segment, index) =>
          retentionEdge(segment.hash, 'opaque', `sparseIndex.segments[${index}].hash`),
        ) ?? []),
        ...(value.previousGenerationHash
          ? [
              retentionEdge(
                value.previousGenerationHash,
                'knowledge-generation',
                'previousGenerationHash',
              ),
            ]
          : []),
        value.version === 1
          ? retentionEdge(value.sourceManifestHash, 'project-manifest', 'sourceManifestHash')
          : retentionEdge(value.inputManifestHash, 'pdf-input-manifest', 'inputManifestHash'),
      ]),
      ...value.documents.map((doc, index) =>
        knowledgeDocumentRetention(doc, `documents[${index}]`),
      ),
    );
  }
  if (format === 'attachment-manifest') {
    const value = AttachmentManifestSchema.parse(raw);
    return attachmentItems(value.items, 'items');
  }
  if (format === 'attachment-association') {
    const value = z
      .strictObject({
        version: z.literal(1),
        taskId: z.string(),
        target: AttachmentAssociationSchema.shape.target,
        selections: AttachmentAssociationSchema.shape.selections,
        items: AttachmentAssociationSchema.shape.items,
        createdAt: z.string(),
      })
      .parse(raw);
    return combineRetention(
      attachmentItems(value.items, 'items'),
      retentionResult(
        value.selections.map((item, index) =>
          retentionEdge(
            item.manifestHash,
            'attachment-manifest',
            `selections[${index}].manifestHash`,
          ),
        ),
      ),
    );
  }
  if (format === 'pdf-input-manifest') {
    const value = PdfInputManifestSchema.parse(raw);
    return retentionResult(
      value.files.map((file, index) =>
        retentionEdge(file.originalHash, 'opaque', `files[${index}].originalHash`),
      ),
    );
  }
  if (format === 'pdf-extraction') {
    const value = PdfExtractionManifestSchema.parse(raw);
    return retentionResult(
      referencedArtifacts(value, [
        ['originalHash', 'opaque'],
        ['aggregateHash', 'opaque'],
        ['pages.*.textArtifactHash', 'opaque'],
        ['pages.*.layoutHash', 'pdf-page-layout'],
        ['pages.*.recognition.imageArtifactHash', 'opaque'],
      ]),
    );
  }
  if (format === 'parsed-pdf') {
    const value = ParsedPdfDocumentSchema.parse(raw);
    return retentionResult(
      referencedArtifacts(value, [
        ['originalHash', 'opaque'],
        ['pages.*.recognition.imageArtifactHash', 'opaque'],
      ]),
    );
  }
  if (format === 'pdf-page-layout') {
    PdfPageLayoutSchema.parse(raw);
    return retentionResult();
  }
  if (format === 'knowledge-tool-result') {
    const value = KnowledgeToolResultSchema.parse(raw);
    return retentionResult(
      referencedArtifacts(value, [
        ['generationHash', 'knowledge-generation'],
        ['sourceRefs.*.artifactHash', 'opaque'],
        ['sourceRefs.*.origin.originalHash', 'opaque'],
        ['sourceRefs.*.origin.extractionHash', 'pdf-extraction'],
        ['sourceRefs.*.pdfSpans.*.pageTextHash', 'opaque'],
        ['payload.artifactHash', 'opaque'],
        ['payload.origin.originalHash', 'opaque'],
        ['payload.origin.extractionHash', 'pdf-extraction'],
        ['payload.pdfSpans.*.pageTextHash', 'opaque'],
        ['payload.hits.*.artifactHash', 'opaque'],
        ['payload.hits.*.origin.originalHash', 'opaque'],
        ['payload.hits.*.origin.extractionHash', 'pdf-extraction'],
      ]),
    );
  }
  return undefined;
}
