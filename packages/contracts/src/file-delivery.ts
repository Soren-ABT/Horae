import { z } from 'zod';
import { ProjectPathSchema } from './project.js';

// A point-in-time checklist. Deliberately excludes file contents, hashes,
// tool arguments, root directories and permissions.
export const FileTargetsSchema = z
  .array(
    z.strictObject({
      path: ProjectPathSchema.nullable(),
      // An exact prefix created by this request at the current head.
      appendOnly: z.literal(true).optional(),
      state: z.enum([
        'confirmed',
        'unverified',
        'changed',
        'content_mismatch',
        'present_without_receipt',
      ]),
    }),
  )
  .min(1)
  .max(12);
export const FileDeliveryStatusSchema = z.strictObject({
  phase: z.enum(['RECHECK', 'UNVERIFIED', 'ACCESS']),
  targets: FileTargetsSchema.optional(),
  explanation: z.literal(true).optional(),
  /** Eligibility for a reminder, never authority to execute or restart. */
  resumeAtAuthorization: z.number().int().nonnegative().optional(),
});
export type FileDeliveryStatus = z.infer<typeof FileDeliveryStatusSchema>;
