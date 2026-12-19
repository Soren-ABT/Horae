import { IdentifierSchema, Sha256HexSchema as Hash } from './protocol-primitives.js';
import { z } from 'zod';
import { PROJECT_LIMITS, ProjectPathSchema } from './project.js';

/**
 * Change sets over the content-addressed working copy.
 *
 * A `workspace-revision` already records what changed (`changes[]` of
 * before/after artifact hashes). What was missing is the *view* a person needs —
 * per-file line counts and the totals the change card shows — plus a real undo.
 *
 * Undo does not rewrite history. It materialises the target revision's project
 * manifest as a **new** revision on top of the current head, exactly like
 * `git revert`: the old revision stays readable, an undo can itself be undone,
 * and no extra file-system authority is involved.
 */

const Count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

export const CHANGE_REVIEW_POLICY_VERSION = 'change-review-v1' as const;
export const CHANGE_REVIEW_LIMITS = Object.freeze({
  /** Change sets per page. */
  sets: 50,
  /** Files listed per change set; the rest is reported as a count. */
  files: 500,
  /** Bytes of either side we are willing to diff exactly. */
  diffBytes: 262_144,
  reason: 2_000,
});

export const ChangeFileSchema = z.strictObject({
  path: ProjectPathSchema,
  status: z.enum(['added', 'modified', 'deleted']),
  beforeHash: Hash.nullable(),
  afterHash: Hash.nullable(),
  /**
   * Line counts, or `limit` when either side is too large to diff exactly.
   * A guessed count would be worse than no count: the card is a summary of work,
   * and a wrong `+N` invites the reader to trust the wrong thing.
   */
  added: Count.nullable(),
  removed: Count.nullable(),
  lines: z.enum(['exact', 'limit']),
});
export type ChangeFile = z.infer<typeof ChangeFileSchema>;

export const ChangeSetViewSchema = z.strictObject({
  taskId: IdentifierSchema,
  /** Present when the range was projected from a public reply's edit receipts. */
  messageId: IdentifierSchema.optional(),
  revisionCount: Count.optional(),
  revisionHash: Hash,
  parentRevisionHash: Hash.nullable(),
  sequence: Count,
  files: z.array(ChangeFileSchema).max(CHANGE_REVIEW_LIMITS.files),
  /** Files beyond `files`, when the set is larger than one page. */
  hiddenFiles: Count,
  totalAdded: Count,
  totalRemoved: Count,
  /** Set when any file in the set exceeded the exact-diff budget. */
  partial: z.boolean(),
});
export type ChangeSetView = z.infer<typeof ChangeSetViewSchema>;

export const ListChangeSetsInputSchema = z
  .strictObject({
    taskId: IdentifierSchema,
    messageIds: z.array(IdentifierSchema).min(1).max(CHANGE_REVIEW_LIMITS.sets).optional(),
    /** Reopen a previously displayed comparison after its conversation has advanced. */
    range: z.strictObject({ base: Hash, end: Hash }).optional(),
    limit: z.number().int().min(1).max(CHANGE_REVIEW_LIMITS.sets).default(10),
    /** Cursor: return change sets with a strictly smaller sequence. */
    beforeSequence: Count.nullable().default(null),
  })
  .refine((input) => !(input.range && input.messageIds), 'Choose a range or message ids');
export type ListChangeSetsInput = z.infer<typeof ListChangeSetsInputSchema>;

export const ListChangeSetsViewSchema = z.strictObject({
  taskId: IdentifierSchema,
  head: Hash.nullable(),
  changeSets: z.array(ChangeSetViewSchema),
  total: Count,
  hasMore: z.boolean(),
  nextBeforeSequence: Count.nullable(),
});
export type ListChangeSetsView = z.infer<typeof ListChangeSetsViewSchema>;

export const RevertChangeSetInputSchema = z.strictObject({
  taskId: IdentifierSchema,
  /** Task revision the caller saw; the same fence every other user mutation uses. */
  expectedRevision: Count,
  /** The head the caller saw. A mismatch is a conflict, never a silent force. */
  expectedHead: Hash,
  /** The revision whose content to restore. */
  revisionHash: Hash,
  reason: z.string().trim().max(CHANGE_REVIEW_LIMITS.reason).default(''),
});
export type RevertChangeSetInput = z.infer<typeof RevertChangeSetInputSchema>;

export const RevertChangeSetViewSchema = z.strictObject({
  taskId: IdentifierSchema,
  /** The revision created by the undo. */
  revisionHash: Hash,
  /** The revision it restored. */
  revertedRevisionHash: Hash,
  changeSet: ChangeSetViewSchema,
});
export type RevertChangeSetView = z.infer<typeof RevertChangeSetViewSchema>;

/**
 * Read one file as it existed at one revision.
 *
 * The working-copy file reader only serves the *current* head, which is right for
 * review but useless for looking at an older change set: the author of that set
 * used a state that no longer exists. This narrower call is bounded to revisions
 * that are the head or an ancestor of it.
 */
export const RevisionFileInputSchema = z.strictObject({
  taskId: IdentifierSchema,
  revisionHash: Hash,
  path: ProjectPathSchema,
  offsetBytes: Count.default(0),
  maxBytes: z.number().int().min(1).max(PROJECT_LIMITS.readBytes).default(PROJECT_LIMITS.readBytes),
});
export type RevisionFileInput = z.infer<typeof RevisionFileInputSchema>;

/** Derive the display status of one change from its two hashes. */
export function changeStatus(
  beforeHash: string | null,
  afterHash: string | null,
): ChangeFile['status'] {
  if (beforeHash === null) return 'added';
  if (afterHash === null) return 'deleted';
  return 'modified';
}
