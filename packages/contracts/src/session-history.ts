import { z } from 'zod';
import { IdentifierSchema } from './protocol-primitives.js';
import type { SessionMessage } from './session-stream.js';

export const ReadSessionMessagesSchema = z
  .strictObject({
    taskId: IdentifierSchema,
    afterSequence: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
    cursor: z.string().min(1).max(1024).optional(),
    limit: z.number().int().min(1).max(50).default(20),
  })
  .refine((value) => value.afterSequence === undefined || value.cursor === undefined, {
    message: 'Choose an after sequence or a continuation cursor.',
  });

export type SessionMessageOptions = Omit<z.input<typeof ReadSessionMessagesSchema>, 'taskId'>;
export interface SessionMessagePage {
  sessionId: string;
  /** Sequence zero is the initial goal. A long original can span consecutive pages. */
  messages: Array<SessionMessage & { byteOffset: number; byteLength: number }>;
  nextCursor: string | null;
}
