import { z } from 'zod';
import { IdentifierSchema, RevisionSchema } from './index.js';

const session = { sessionId: IdentifierSchema };
const ref = { ...session, terminalId: z.string().regex(/^pty-[a-f0-9]{32}$/) };
const size = {
  columns: z.number().int().min(1).max(500),
  rows: z.number().int().min(1).max(300),
};
const counter = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const lease = { lease: z.uuid(), ownerRevision: RevisionSchema };

export const PtyCommandSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('grant'), ...session }),
  z.strictObject({
    action: z.literal('open'),
    ...session,
    ...size,
    requestId: IdentifierSchema,
    grantVersion: RevisionSchema,
  }),
  z.strictObject({ action: z.literal('read'), ...ref, after: counter }),
  z.strictObject({ action: z.literal('attach'), ...ref, expectedOwnerRevision: counter }),
  z.strictObject({
    action: z.literal('write'),
    ...ref,
    ...lease,
    sequence: RevisionSchema,
    text: z
      .string()
      .min(1)
      .max(8192)
      .refine((text) => new TextEncoder().encode(text).length <= 8192),
  }),
  z.strictObject({ action: z.literal('resize'), ...ref, ...lease, ...size }),
  z.strictObject({ action: z.literal('close'), ...ref, ...lease }),
]);
export type PtyCommand = z.infer<typeof PtyCommandSchema>;

export const PtyViewSchema = z.strictObject({
  ...ref,
  ...size,
  backend: z.enum(['conpty', 'unix']),
  state: z.enum(['STARTING', 'RUNNING', 'STOPPING', 'EXITED', 'FAILED', 'LOST']),
  processId: RevisionSchema.nullable(),
  exitCode: z.number().int().nullable(),
  signal: z.number().int().nullable(),
  reason: z
    .enum(['user', 'grant-changed', 'daemon-shutdown', 'launch-failed', 'owner-lost'])
    .nullable(),
  ownerRevision: counter,
  outputEnd: counter,
});
