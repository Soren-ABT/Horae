import { z } from 'zod';
import { ArtifactHashSchema as Hash, IdentifierSchema as Id } from './index.js';
import { ATTACHMENT_LIMITS, PrepareRegisteredAttachmentsInputSchema } from './attachments.js';
import {
  KnowledgeDocumentSchema,
  KnowledgeSummarySchema,
  type KnowledgeCatalog,
} from './knowledge.js';
import {
  PdfImportProcessIdentitySchema,
  type PdfImportProcessIdentity,
} from './pdf-import-internal.js';

const Count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const Revision = Count.min(1);
const Index = Count.max(ATTACHMENT_LIMITS.filesPerSelection - 1);
const Diagnostics = z.array(z.string().min(1).max(512)).max(16);
/** Private trusted host/actor protocol. Paths and process identities never cross renderer IPC. */
export const BeginAttachmentIntakeInputSchema = z.strictObject({
  requestId: Id,
  filePaths: z.array(z.string().min(1).max(4095)).min(1).max(ATTACHMENT_LIMITS.filesPerSelection),
  profileHash: Hash,
  resourceHash: Hash,
});
export const FromRegisteredAttachmentIntakeInputSchema = PrepareRegisteredAttachmentsInputSchema;
export const ListAttachmentIntakesInputSchema = z.strictObject({
  offset: Count.default(0),
  limit: Count.min(1).max(20).default(20),
});
export const ClaimAttachmentIntakeInputSchema = z.strictObject({
  requestId: Id,
  expectedRevision: Revision,
  profileHash: Hash,
  resourceHash: Hash,
});
const Fence = { requestId: Id, attemptId: Id, ownerEpoch: Revision };
export const CaptureAttachmentIntakeInputSchema = z.strictObject({
  ...Fence,
  index: Index,
  originalHash: Hash,
  originalSize: Count.max(ATTACHMENT_LIMITS.originalFileBytes),
  volume: Count.max(0xffffffff),
  fileId: z.string().regex(/^[a-fA-F0-9]{16}$/),
});
export const StartAttachmentParserInputSchema = z.strictObject({
  ...Fence,
  index: Index,
  identity: PdfImportProcessIdentitySchema,
  previousExitedIdentity: PdfImportProcessIdentitySchema.optional(),
});
export const ParsedAttachmentIntakeInputSchema = z.strictObject({
  ...Fence,
  index: Index,
  parsedArtifactHash: Hash,
  exitObserved: z.literal(true),
});
export const FailAttachmentIntakeSourceInputSchema = z.strictObject({
  ...Fence,
  index: Index,
  diagnostics: Diagnostics.min(1),
  exitObserved: z.literal(true),
  identity: PdfImportProcessIdentitySchema.optional(),
});
export const AttachmentRegistrationSchema = z.strictObject({
  summary: KnowledgeSummarySchema,
  catalog: z.unknown(),
});
export const CompleteAttachmentIntakeInputSchema = z.strictObject({
  ...Fence,
  registrations: z.array(AttachmentRegistrationSchema).max(ATTACHMENT_LIMITS.filesPerSelection),
});
export const SettleAttachmentIntakeInputSchema = z.strictObject({
  ...Fence,
  exitObserved: z.boolean(),
  outcome: z.enum(['FAILED', 'CANCELLED', 'RECOVERY_REQUIRED']),
  diagnostics: Diagnostics,
  index: Index.optional(),
  identity: PdfImportProcessIdentitySchema.optional(),
});
export const ResumeAttachmentIntakeInputSchema = ClaimAttachmentIntakeInputSchema.extend({
  observation: z
    .strictObject({
      state: z.enum(['RUNNING', 'EXITED', 'REPLACED', 'UNKNOWN']),
      identity: PdfImportProcessIdentitySchema,
    })
    .optional(),
});
export const AttachmentRegisteredDocumentSchema = z.strictObject({
  summary: KnowledgeSummarySchema,
  catalog: z.unknown(),
  document: KnowledgeDocumentSchema,
});
export interface AttachmentIntakeAttemptSource {
  index: number;
  id: string;
  fileName: string;
  documentPath: string;
  kind: 'PDF' | 'TEXT' | 'REGISTERED' | 'UNSUPPORTED';
  failed: boolean;
  sourcePath?: string;
  originalHash?: string;
  originalSize?: number;
  parsedArtifactHash?: string;
}
export interface AttachmentIntakeAttempt {
  requestId: string;
  attemptId: string | null;
  ownerEpoch: number;
  revision: number;
  profileHash: string;
  resourceHash: string;
  sources: AttachmentIntakeAttemptSource[];
  activeProcess: { index: number; identity: PdfImportProcessIdentity } | null;
  exitUnconfirmed: boolean;
}
export interface AttachmentRegistration {
  summary: z.infer<typeof KnowledgeSummarySchema>;
  catalog: KnowledgeCatalog;
}
export const attachmentCollectionKey = (
  requestId: string,
  collectionId: string,
  generationHash: string,
) => `${requestId}:${collectionId}:${generationHash}`;
