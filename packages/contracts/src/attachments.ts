import { z } from 'zod';
import { ArtifactHashSchema as Hash, IdentifierSchema as Id } from './index.js';
import {
  KnowledgeBindingSchema,
  KnowledgeDocumentSchema,
  KnowledgeSummarySchema,
} from './knowledge.js';

const Count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const Revision = Count.min(1);
export const ATTACHMENT_LIMITS = Object.freeze({
  filesPerSelection: 16,
  filesPerMessage: 16,
  originalFileBytes: 16 * 1024 * 1024,
  originalBatchBytes: 64 * 1024 * 1024,
  textFileBytes: 1024 * 1024,
  derivedBatchBytes: 32 * 1024 * 1024,
  taskBindings: 512,
  taskDocuments: 4096,
  taskOriginalBytes: 1024 * 1024 * 1024,
  taskDerivedBytes: 512 * 1024 * 1024,
  attempts: 3,
  catalogPageSize: 16,
});
export const KnowledgeTargetSchema = z.strictObject({ collectionId: Id, generationHash: Hash });
export type KnowledgeTarget = z.infer<typeof KnowledgeTargetSchema>;
const FileName = z
  .string()
  .min(1)
  .max(256)
  .refine((v) => !/[\\/\x00-\x1f\x7f]/.test(v), 'A filename is not a host path');
const Diagnostics = z.array(z.string().min(1).max(512)).max(16);
export const PreparedAttachmentItemSchema = z
  .strictObject({
    id: Id,
    fileName: FileName,
    originalHash: Hash,
    originalSize: Count.max(ATTACHMENT_LIMITS.originalFileBytes),
    binding: KnowledgeBindingSchema,
    document: KnowledgeDocumentSchema,
  })
  .superRefine((item, context) => {
    if (
      item.document.mediaType === 'application/pdf'
        ? item.originalHash !== item.document.origin.originalHash ||
          item.originalSize !== item.document.origin.originalSize
        : item.originalHash !== item.document.artifactHash ||
          item.originalSize !== item.document.size
    )
      context.addIssue({
        code: 'custom',
        message: 'Attachment original differs from its document provenance',
      });
  });
export type PreparedAttachmentItem = z.infer<typeof PreparedAttachmentItemSchema>;
export const AttachmentManifestSchema = z
  .strictObject({
    version: z.literal(1),
    kind: z.literal('message-attachment-manifest'),
    requestId: Id,
    createdAt: z.iso.datetime(),
    items: z.array(PreparedAttachmentItemSchema).min(1).max(ATTACHMENT_LIMITS.filesPerSelection),
    failedItems: z
      .array(z.strictObject({ id: Id, fileName: FileName, diagnostics: Diagnostics }))
      .max(ATTACHMENT_LIMITS.filesPerSelection),
  })
  .superRefine((manifest, context) => {
    const ids = [...manifest.items, ...manifest.failedItems].map((item) => item.id);
    if (ids.length > ATTACHMENT_LIMITS.filesPerSelection || new Set(ids).size !== ids.length)
      context.addIssue({
        code: 'custom',
        message: 'An attachment manifest must account for unique selected files',
      });
    if (
      manifest.items.reduce((n, i) => n + i.originalSize, 0) >
        ATTACHMENT_LIMITS.originalBatchBytes ||
      manifest.items.reduce((n, i) => n + i.document.size, 0) > ATTACHMENT_LIMITS.derivedBatchBytes
    )
      context.addIssue({ code: 'custom', message: 'Attachment manifest byte allowance exceeded' });
  });
export type AttachmentManifest = z.infer<typeof AttachmentManifestSchema>;
export const AttachmentSelectionSchema = z.strictObject({
  requestId: Id,
  manifestHash: Hash,
  selectedItemIds: z
    .array(Id)
    .min(1)
    .max(ATTACHMENT_LIMITS.filesPerSelection)
    .refine(
      (ids) => ids.every((id, i) => i === 0 || ids[i - 1]! < id),
      'Attachment items must be sorted and unique',
    ),
});
export type AttachmentSelection = z.infer<typeof AttachmentSelectionSchema>;
export const AttachmentSelectionsSchema = z
  .array(AttachmentSelectionSchema)
  .min(1)
  .max(ATTACHMENT_LIMITS.filesPerMessage)
  .superRefine((refs, context) => {
    if (
      new Set(refs.map((ref) => ref.requestId)).size !== refs.length ||
      refs.reduce((n, ref) => n + ref.selectedItemIds.length, 0) > ATTACHMENT_LIMITS.filesPerMessage
    )
      context.addIssue({
        code: 'custom',
        message: 'Message attachment selection is duplicated or over the file allowance',
      });
  });
export const AttachmentItemStatusSchema = z.strictObject({
  id: Id,
  fileName: FileName,
  kind: z.enum(['PDF', 'TEXT', 'REGISTERED', 'UNSUPPORTED']),
  state: z.enum(['PENDING', 'CAPTURED', 'READY', 'FAILED']),
  diagnostics: Diagnostics,
  originalHash: Hash.optional(),
  originalSize: Count.max(ATTACHMENT_LIMITS.originalFileBytes).optional(),
});
export const AttachmentPreparationSchema = z.strictObject({
  requestId: Id,
  revision: Revision,
  state: z.enum([
    'CAPTURING',
    'PREPARING',
    'CANCELLING',
    'RECOVERY_REQUIRED',
    'READY',
    'PARTIAL',
    'FAILED',
    'CANCELLED',
  ]),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  items: z.array(AttachmentItemStatusSchema).min(1).max(ATTACHMENT_LIMITS.filesPerSelection),
  attempts: Count.max(ATTACHMENT_LIMITS.attempts),
  manifestHash: Hash.nullable(),
  manifest: AttachmentManifestSchema.nullable(),
  diagnostics: Diagnostics,
  allowedActions: z.strictObject({ cancel: z.boolean(), resume: z.boolean() }),
});
export type AttachmentPreparation = z.infer<typeof AttachmentPreparationSchema>;
export const GetAttachmentPreparationInputSchema = z.strictObject({ requestId: Id });
export const PrepareAttachmentsInputSchema = GetAttachmentPreparationInputSchema;
export const ControlAttachmentPreparationInputSchema = z.strictObject({
  requestId: Id,
  expectedRevision: Revision,
});
export const PrepareRegisteredAttachmentsInputSchema = z.strictObject({
  requestId: Id,
  documents: z
    .array(z.strictObject({ ...KnowledgeTargetSchema.shape, documentId: Hash }))
    .min(1)
    .max(ATTACHMENT_LIMITS.filesPerSelection)
    .refine(
      (docs) =>
        new Set(docs.map((doc) => `${doc.collectionId}:${doc.generationHash}:${doc.documentId}`))
          .size === docs.length,
      'Duplicate registered attachment',
    ),
});
export const AttachmentAssociationSchema = z.strictObject({
  id: Hash,
  taskId: Id,
  target: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('ROOT_GOAL') }),
    z.strictObject({ kind: z.literal('MESSAGE'), messageId: Id }),
  ]),
  selections: AttachmentSelectionsSchema,
  items: z.array(PreparedAttachmentItemSchema).min(1).max(ATTACHMENT_LIMITS.filesPerMessage),
  artifactHash: Hash,
  createdAt: z.iso.datetime(),
  state: z.enum(['ACTIVE', 'REVOKED']),
  authorizationVersion: Revision,
});
export type AttachmentAssociation = z.infer<typeof AttachmentAssociationSchema>;
export const RevokeUserAttachmentInputSchema = z.strictObject({
  taskId: Id,
  associationId: Hash,
  expectedRevision: Revision,
  expectedAuthorizationVersion: Revision,
});
export const GetUserAttachmentsInputSchema = z.strictObject({
  taskId: Id,
  offset: Count.default(0),
  limit: Count.min(1).max(20).default(20),
});
export interface UserAttachmentsPage {
  items: AttachmentAssociation[];
  total: number;
  nextOffset: number | null;
}
export const RecallKnowledgeInputSchema = z.strictObject({
  query: z.string().trim().max(256).default(''),
  offset: Count.max(ATTACHMENT_LIMITS.taskDocuments + 1).default(0),
  limit: Count.min(1)
    .max(ATTACHMENT_LIMITS.catalogPageSize)
    .default(ATTACHMENT_LIMITS.catalogPageSize),
  expectedCatalogHash: Hash.optional(),
});
export type RecallKnowledgeInput = z.infer<typeof RecallKnowledgeInputSchema>;
export const KnowledgeMaterialRowSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('LIBRARY'),
    target: KnowledgeTargetSchema,
    summary: KnowledgeSummarySchema,
  }),
  z.strictObject({
    kind: z.literal('ATTACHMENT'),
    target: KnowledgeTargetSchema,
    associationId: Hash,
    itemId: Id,
    fileName: FileName,
    documentId: Hash,
    path: z.string().min(1).max(1024),
    title: z.string().max(256),
    mediaType: z.enum(['application/pdf', 'text/plain', 'text/markdown']),
    size: Count.max(4 * 1024 * 1024),
  }),
]);
export const KnowledgeMaterialsPageSchema = z.strictObject({
  version: z.literal(1),
  taskId: Id,
  authorizationVersion: Revision,
  catalogHash: Hash,
  query: z.string().max(256),
  total: Count.max(ATTACHMENT_LIMITS.taskDocuments + 1),
  offset: Count,
  items: z.array(KnowledgeMaterialRowSchema).max(ATTACHMENT_LIMITS.catalogPageSize),
  nextOffset: Count.nullable(),
  assurance: z.literal('authorized-metadata-not-read-evidence'),
});
export type KnowledgeMaterialsPage = z.infer<typeof KnowledgeMaterialsPageSchema>;
