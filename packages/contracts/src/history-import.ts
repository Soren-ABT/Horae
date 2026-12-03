import { z } from 'zod';
import { Hash, Id } from './user-task-shared.js';

export const HISTORY_UPLOAD_BYTES = 16 * 1024 * 1024;
export const HISTORY_UPLOAD_CHARS = Math.ceil(HISTORY_UPLOAD_BYTES / 3) * 4;
export const HISTORY_UNPACKED_BYTES = 48 * 1024 * 1024;
export const HISTORY_ATTACHMENT_BYTES = 4 * 1024 * 1024;
export const HISTORY_CHUNK_CHARS = 512 * 1024;
const count = z.number().int().nonnegative();
const origin = z.enum(['codex', 'claude-code']);
export const HistoryFormatSchema = origin.or(z.literal('auto'));
const fields = {
  requestId: Id,
  sessionId: Id.optional(),
  modelEntryId: Id.optional(),
  format: HistoryFormatSchema.default('auto'),
};
export const HistoryImportSchema = z.strictObject({
  ...fields,
  data: z.string().min(4).max(HISTORY_UPLOAD_CHARS),
});
export type HistoryImport = z.input<typeof HistoryImportSchema>;
export const HistoryUploadReferenceSchema = z.strictObject({ ...fields, uploadId: Id });
export const HistorySourceInputSchema = z.strictObject({
  ...fields,
  originalHash: Hash,
  bytes: count.min(1).max(HISTORY_UPLOAD_BYTES),
});
export const HistoryChunkSchema = z.strictObject({
  uploadId: Id,
  offset: count,
  data: z.string().min(1).max(HISTORY_CHUNK_CHARS),
});

export const HistoryAttachmentSchema = z.strictObject({
  id: Id,
  line: count.min(1),
  sourceMessageId: z.string().max(200).nullable(),
  sequence: count.nullable(),
  mimeType: z.string().max(128).nullable(),
  reference: z.string().max(1024).nullable(),
  bytes: count.max(HISTORY_ATTACHMENT_BYTES).nullable(),
  artifactHash: Hash.nullable(),
  state: z.enum(['RETAINED', 'MISSING', 'LIMIT', 'MALFORMED']),
});
export const HistoryImportReportSchema = z.strictObject({
  sessionId: Id,
  sourceFormat: origin,
  compression: z.enum(['none', 'gzip', 'zstd']),
  sourceId: z.string().max(200).nullable(),
  originalHash: Hash,
  originalBytes: count,
  fingerprint: Hash,
  createdAt: z.iso.datetime(),
  state: z.enum(['COMPLETE', 'PARTIAL']),
  lines: count,
  importedMessages: count,
  invalidLines: z.array(count).max(100),
  invalidCount: count,
  offBranch: count,
  omittedMessages: count,
  omittedToolBlocks: count,
  omittedPrivateBlocks: count,
  missingParents: count,
  omittedAttachments: count,
  attachments: z.array(HistoryAttachmentSchema).max(64),
});
export type HistoryImportReport = z.infer<typeof HistoryImportReportSchema>;
export type HistoryAttachment = z.infer<typeof HistoryAttachmentSchema>;
export type HistoryAttachmentData = { attachment: HistoryAttachment; dataBase64: string | null };
export type HistoryAttachmentPage = HistoryAttachmentData & { nextOffset: number | null };
