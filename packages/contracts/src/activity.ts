import { IdentifierSchema } from './protocol-primitives.js';
import { z } from 'zod';
import { ProjectPathSchema } from './project.js';

/**
 * What actually ran, as opposed to what the model proposed.
 *
 * The transcript already shows proposals (`WorkProposal`); this is the other half
 * of the story the reference product puts inline: one row per executed tool call,
 * with how long it took and what it changed.
 *
 * Everything here is **derived** from records the kernel already writes
 * (`user-tool-request`, plus the working-copy revision a successful edit points
 * at). There is no second write path for activity, so the stream cannot disagree
 * with the receipts it summarises.
 */

export const ACTIVITY_POLICY_VERSION = 'activity-v1' as const;
export const ACTIVITY_LIMITS = Object.freeze({
  limit: 100,
  turns: 20,
  files: 50,
  target: 2_048,
  reason: 512,
  tool: 96,
});

const Count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const Stamp = z.string().min(20).max(40);

export const ACTIVITY_KINDS = [
  'command',
  'file-edit',
  'file-create',
  'file-delete',
  'search',
  'tool',
] as const;
export const ActivityKindSchema = z.enum(ACTIVITY_KINDS);
export type ActivityKind = z.infer<typeof ActivityKindSchema>;

/**
 * `RUNNING` is the only non-terminal state; the four terminal ones never go back.
 * `DENIED` is separate from `FAILED` on purpose: a refusal is a decision, not a
 * defect, and conflating them is what makes a policy look like a bug.
 */
export const ACTIVITY_STATUSES = [
  'RUNNING',
  'OK',
  'FAILED',
  'DENIED',
  'CANCELLED',
  'STALE',
  'UNCONFIRMED',
] as const;
export const ActivityStatusSchema = z.enum(ACTIVITY_STATUSES);
export type ActivityStatus = z.infer<typeof ActivityStatusSchema>;
export const ActivityPendingStateSchema = z.enum(['QUEUED', 'DISPATCHED', 'RECOVERY_REQUIRED']);
export type ActivityPendingState = z.infer<typeof ActivityPendingStateSchema>;

export const ActivityFileSchema = z.strictObject({
  path: ProjectPathSchema,
  status: z.enum(['added', 'modified', 'deleted']),
  /** `null` when the two sides exceeded the exact-diff budget. */
  added: Count.nullable(),
  removed: Count.nullable(),
  lines: z.enum(['exact', 'limit']),
});
export type ActivityFile = z.infer<typeof ActivityFileSchema>;

export const ActivityEntrySchema = z
  .strictObject({
    /** The tool request id; stable across re-reads. */
    id: IdentifierSchema,
    taskId: IdentifierSchema,
    /** The turn that proposed this call, when the record still knows it. */
    turnId: IdentifierSchema.nullable(),
    /** Capability name, e.g. `workspace.edit`. The renderer owns the wording. */
    tool: z.string().trim().min(1).max(ACTIVITY_LIMITS.tool),
    kind: ActivityKindSchema,
    /** Command line, file path or search query; never a synthesized summary. */
    target: z.string().max(ACTIVITY_LIMITS.target).nullable(),
    status: ActivityStatusSchema,
    /** Destination of a settled edit, determined by its immutable revision. */
    writeScope: z.enum(['PROJECT_DIRECTORY', 'WORKING_COPY']).optional(),
    /** The status of the unsettled request. Earlier projections only carried RUNNING. */
    pendingState: ActivityPendingStateSchema.optional(),
    startedAt: Stamp.nullable(),
    endedAt: Stamp.nullable(),
    /** `null` when the record predates timing or is still running. */
    durationMs: Count.nullable(),
    files: z.array(ActivityFileSchema).max(ACTIVITY_LIMITS.files),
    /** Machine code (`TOOL_DENIED_BY_POLICY`, `HOST_EXEC_FAILED`); not user copy. */
    reason: z.string().max(ACTIVITY_LIMITS.reason).nullable(),
  })
  .refine((entry) => !entry.pendingState || entry.status === 'RUNNING');
export type ActivityEntry = z.infer<typeof ActivityEntrySchema>;

export const ListActivityInputSchema = z.strictObject({
  taskId: IdentifierSchema,
  turnIds: z.array(IdentifierSchema).min(1).max(ACTIVITY_LIMITS.turns).optional(),
  limit: z.number().int().min(1).max(ACTIVITY_LIMITS.limit).default(50),
});
export type ListActivityInput = z.infer<typeof ListActivityInputSchema>;

export const ListActivityViewSchema = z
  .strictObject({
    taskId: IdentifierSchema,
    /** Newest first. */
    entries: z.array(ActivityEntrySchema).max(ACTIVITY_LIMITS.limit),
    /** All requests in the selected task and turns, including those beyond `limit`. */
    total: Count,
    /** Unsettled requests in this query, including those waiting for dispatch or recovery. */
    running: Count,
    pendingCounts: z
      .strictObject({ QUEUED: Count, DISPATCHED: Count, RECOVERY_REQUIRED: Count })
      .optional(),
  })
  .refine(
    ({ pendingCounts, running }) =>
      !pendingCounts ||
      pendingCounts.QUEUED + pendingCounts.DISPATCHED + pendingCounts.RECOVERY_REQUIRED === running,
  );
export type ListActivityView = z.infer<typeof ListActivityViewSchema>;
