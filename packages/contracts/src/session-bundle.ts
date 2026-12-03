import { z } from 'zod';
import {
  ArtifactHashSchema as Hash,
  IdentifierSchema as Id,
  ModeSchema,
  RevisionSchema,
} from './index.js';
import { ATTACHMENT_LIMITS, PreparedAttachmentItemSchema } from './attachments.js';
import { HistoryImportReportSchema } from './history-import.js';
import { ProjectPathSchema } from './project.js';
import { USER_TASK_LIMITS } from './user-task-shared.js';

export { SESSION_BUNDLE_MAGIC, SESSION_BUNDLE_MEDIA_TYPE } from './session-bundle-format.js';
export const SESSION_BUNDLE_MANIFEST_BYTES = 16 * 1024 * 1024;
export const SESSION_BUNDLE_PAYLOAD_BYTES = 8 * 1024 * 1024 * 1024;

const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const sequence = count.min(1);
const timestamp = z.iso.datetime().nullable();
const state = z.string().regex(/^[A-Z_]{1,48}$/);
const artifact = z.strictObject({ hash: Hash, size: count.max(64 * 1024 * 1024) });
const namedArtifact = artifact.extend({ path: ProjectPathSchema });
const contextRef = z.strictObject({
  id: Id,
  runId: Id,
  operationId: Id,
  ordinal: count,
  status: state,
  startedAt: timestamp,
  settledAt: timestamp,
  requestHash: Hash,
  responseHash: Hash.nullable(),
});

/** Historical IDs and hashes describe the source. They carry no execution authority after import. */
export const SessionExecutionSourceSchema = z.strictObject({
  sessionId: Id,
  revision: RevisionSchema,
  messages: z
    .array(z.strictObject({ sequence, id: Id, turnId: Id.nullable(), operationId: Id.nullable() }))
    .max(USER_TASK_LIMITS.messages),
  runs: z
    .array(z.strictObject({ id: Id, previousRunId: Id.nullable(), state, stepsAllocated: count }))
    .max(50_000),
  turns: z.array(contextRef).max(50_000),
  tools: z
    .array(
      z.strictObject({
        id: Id,
        turnId: Id,
        operationId: Id,
        tool: z.string().min(1).max(256),
        state,
        argsHash: Hash,
        resultHash: Hash.nullable(),
        receiptHash: Hash.nullable(),
      }),
    )
    .max(50_000),
  jobs: z
    .array(
      z.strictObject({
        id: Id,
        toolRequestId: Id,
        state,
        outcome: state.nullable(),
        environmentId: Id,
        environmentRevision: RevisionSchema,
        workspaceRevisionHash: Hash,
        requestHash: Hash,
        resultHash: Hash.nullable(),
        createdAt: z.iso.datetime(),
        updatedAt: z.iso.datetime(),
        exitCode: z.number().int().nullable(),
        stdout: artifact.nullable(),
        stderr: artifact.nullable(),
        outputManifest: artifact.nullable(),
        files: z.array(namedArtifact).max(5000),
      }),
    )
    .max(50_000),
});
export type SessionExecutionSource = z.infer<typeof SessionExecutionSourceSchema>;

const message = z.strictObject({
  sequence,
  role: z.enum(['user', 'assistant']),
  artifactHash: Hash,
});
const attachment = z.strictObject({
  sequence: sequence.nullable(),
  state: z.enum(['ACTIVE', 'REVOKED']),
  createdAt: z.iso.datetime(),
  items: z.array(PreparedAttachmentItemSchema).min(1).max(ATTACHMENT_LIMITS.filesPerMessage),
});

export const SessionBundleManifestSchema = z
  .strictObject({
    format: z.literal('horae-session-bundle-v1'),
    sourceSessionId: Id,
    sourceRevision: RevisionSchema,
    mode: ModeSchema,
    goal: z
      .string()
      .min(1)
      .max(32_768)
      .refine((value) => !!value.trim()),
    messages: z.array(message).max(USER_TASK_LIMITS.messages),
    attachments: z.array(attachment).max(USER_TASK_LIMITS.messages + 1),
    history: HistoryImportReportSchema.nullable(),
    executionSources: z.array(SessionExecutionSourceSchema).min(1).max(1000),
    artifacts: z.array(artifact).max(200_000),
  })
  .superRefine((value, ctx) => {
    const userMessages = new Set(
      value.messages.filter(({ role }) => role === 'user').map(({ sequence }) => sequence),
    );
    if (
      !value.messages.every(
        (item, index) => !index || item.sequence > value.messages[index - 1]!.sequence,
      )
    )
      ctx.addIssue({
        code: 'custom',
        path: ['messages'],
        message: 'Messages must be ordered and unique.',
      });
    if (
      new Set(value.attachments.map(({ sequence }) => sequence)).size !==
        value.attachments.length ||
      value.attachments.some(({ sequence }) => sequence !== null && !userMessages.has(sequence))
    )
      ctx.addIssue({
        code: 'custom',
        path: ['attachments'],
        message: 'Attachments require a unique public user message or root goal.',
      });
    if (
      !value.artifacts.every(
        (entry, index) => !index || entry.hash > value.artifacts[index - 1]!.hash,
      ) ||
      value.artifacts.reduce((size, artifact) => size + artifact.size, 0) >
        SESSION_BUNDLE_PAYLOAD_BYTES
    )
      ctx.addIssue({
        code: 'custom',
        path: ['artifacts'],
        message: 'Artifacts must be ordered, unique and within the bundle size limit.',
      });
  });
export type SessionBundleManifest = z.infer<typeof SessionBundleManifestSchema>;
export type SessionBundleArtifact = z.infer<typeof artifact>;
export type SessionBundleAttachment = z.infer<typeof attachment>;

export const SessionBundleImportOptionsSchema = z.strictObject({
  requestId: Id,
  sessionId: Id.optional(),
  modelEntryId: Id.optional(),
});
export type SessionBundleImportOptions = z.infer<typeof SessionBundleImportOptionsSchema>;
export const SessionBundleImportSourceSchema = SessionBundleImportOptionsSchema.extend({
  bundleManifestHash: Hash,
});
