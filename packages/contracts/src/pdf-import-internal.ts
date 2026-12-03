import { z } from 'zod';
import { canonicalJson, IdentifierSchema as Id, ArtifactHashSchema as Hash } from './index.js';
import { KnowledgeSummarySchema } from './knowledge.js';
import { PDF_LIMITS } from './pdf.js';

const Count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const Epoch = Count.min(1);
const Index = z
  .number()
  .int()
  .min(0)
  .max(PDF_LIMITS.files - 1);
const Diagnostics = z.array(z.string().min(1).max(512)).max(16);
/** Trusted service/actor only. Never expose these schemas through renderer IPC. */
export const PdfImportProcessIdentitySchema = z
  .strictObject({
    childPid: z.number().int().min(1).max(0xffffffff),
    parentPid: z.number().int().min(1).max(0xffffffff),
    executablePath: z
      .string()
      .min(4)
      .max(4095)
      .regex(/^[A-Za-z]:\\/)
      .refine((v) => !v.includes('\0')),
    sessionId: z.number().int().min(0).max(0xffffffff),
    creationTime: z.string().regex(/^[a-f0-9]{16}$/),
    parentCreationTime: z.string().regex(/^[a-f0-9]{16}$/),
  })
  .refine((v) => v.childPid !== v.parentPid, 'A parser cannot be its own parent');
export type PdfImportProcessIdentity = z.infer<typeof PdfImportProcessIdentitySchema>;
export function canStartPdfParser(
  active: { index: number; identity: PdfImportProcessIdentity } | null,
  next: {
    index: number;
    identity: PdfImportProcessIdentity;
    previousExitedIdentity?: PdfImportProcessIdentity | undefined;
  },
): boolean {
  if (!active) return next.previousExitedIdentity === undefined;
  const previous = canonicalJson(active.identity);
  return (
    active.index === next.index &&
    !!next.previousExitedIdentity &&
    previous === canonicalJson(next.previousExitedIdentity) &&
    previous !== canonicalJson(next.identity)
  );
}
export const BeginPdfImportInputSchema = z.strictObject({
  requestId: Id,
  filePaths: z.array(z.string().min(1).max(4095)).min(1).max(PDF_LIMITS.files),
  label: z.string().trim().min(1).max(256),
  profileHash: Hash,
  resourceHash: Hash,
});
export const ClaimPdfImportInputSchema = z.strictObject({
  requestId: Id,
  expectedRevision: Epoch,
  profileHash: Hash,
  resourceHash: Hash,
});
const Fence = { requestId: Id, attemptId: Id, ownerEpoch: Epoch };
export const CapturePdfImportInputSchema = z.strictObject({
  ...Fence,
  index: Index,
  originalHash: Hash,
  originalSize: Count.min(1).max(PDF_LIMITS.originalBytes),
  volume: z.number().int().nonnegative().max(0xffffffff),
  fileId: z.string().regex(/^[a-fA-F0-9]{16}$/),
});
export const StartPdfImportParserInputSchema = z.strictObject({
  ...Fence,
  index: Index,
  identity: PdfImportProcessIdentitySchema,
  /** The broker confirmed exit of this exact process before starting the next stage. */
  previousExitedIdentity: PdfImportProcessIdentitySchema.optional(),
});
export const ParsedPdfImportInputSchema = z.strictObject({
  ...Fence,
  index: Index,
  parsedArtifactHash: Hash,
  exitObserved: z.literal(true),
});
export const CompletePdfImportInputSchema = z.strictObject({
  ...Fence,
  registration: z.strictObject({ summary: KnowledgeSummarySchema, catalog: z.unknown() }),
});
export const SettlePdfImportInputSchema = z.strictObject({
  ...Fence,
  exitObserved: z.boolean(),
  outcome: z.enum(['FAILED', 'CANCELLED', 'RECOVERY_REQUIRED']),
  diagnostics: Diagnostics,
  index: Index.optional(),
  identity: PdfImportProcessIdentitySchema.optional(),
});
export const ResumePdfImportInputSchema = ClaimPdfImportInputSchema.extend({
  observation: z
    .strictObject({
      state: z.enum(['RUNNING', 'EXITED', 'REPLACED', 'UNKNOWN']),
      identity: PdfImportProcessIdentitySchema,
    })
    .optional(),
});

export interface PdfImportAttemptSource {
  index: number;
  fileName: string;
  documentPath: string;
  /** Absent after capture. A retry must read the registered immutable original. */
  sourcePath?: string;
  originalHash?: string;
  originalSize?: number;
  parsedArtifactHash?: string;
}
export interface PdfImportAttempt {
  requestId: string;
  attemptId: string | null;
  ownerEpoch: number;
  revision: number;
  collection: { id: string; label: string };
  profileHash: string;
  resourceHash: string;
  sources: PdfImportAttemptSource[];
  activeProcess: { index: number; identity: PdfImportProcessIdentity } | null;
  /** Trusted coordinator only: a missing parser reference does not prove a helper exited. */
  exitUnconfirmed: boolean;
}
