import { Sha256HexSchema as Hash, RevisionSchema as Revision } from './protocol-primitives.js';
export { Hash, Revision };
import { z } from 'zod';
import { ModelGetSchema } from './model-execution.js';

export const Id = ModelGetSchema.shape.taskId;

export const Text = z.string().trim().min(1).max(8192);

export const USER_TASK_LIMITS = Object.freeze({
  messages: 2000,
  turns: 1000,
  pageSize: 20,
  excerptBytes: 8192,
  messageBytes: 65536,
  toolCalls: 1000,
  toolResultBytes: 32 * 1024 * 1024,
  toolScannedBytes: 512 * 1024 * 1024,
});

export const NamedText = z.strictObject({ id: Id, text: Text });

export const NamedTexts = z
  .array(NamedText)
  .max(32)
  .refine(
    (items) => new Set(items.map((item) => item.id)).size === items.length,
    'Duplicate item ID',
  );
