import { z } from 'zod';
import { ArtifactHashSchema, IdentifierSchema, ModeSchema, RevisionSchema } from './index.js';
import { USER_TASK_LIMITS } from './user-task-shared.js';

export const MAX_SESSION_ARCHIVE_BYTES = 1024 * 1024;

const transcript = z.strictObject({
  format: z.literal('horae-transcript-v1'),
  sourceSessionId: IdentifierSchema,
  sourceRevision: RevisionSchema,
  mode: ModeSchema,
  goal: z
    .string()
    .min(1)
    .max(32768)
    .refine((value) => !!value.trim()),
  messages: z
    .array(
      z.strictObject({
        sequence: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
        role: z.enum(['user', 'assistant']),
        text: z.string().max(MAX_SESSION_ARCHIVE_BYTES),
      }),
    )
    .max(USER_TASK_LIMITS.messages)
    .refine(
      (messages) =>
        messages.every((message, i) => i === 0 || messages[i - 1]!.sequence < message.sequence),
      'Messages must be ordered and unique',
    ),
});

export const ImportSessionArchiveSchema = z.strictObject({
  requestId: IdentifierSchema,
  sessionId: IdentifierSchema.optional(),
  modelEntryId: IdentifierSchema.optional(),
  archive: z.strictObject({ transcript, sha256: ArtifactHashSchema }),
});
