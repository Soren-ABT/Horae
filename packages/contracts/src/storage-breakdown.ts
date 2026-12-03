import { z } from 'zod';

/**
 * Where the stored bytes actually are.
 *
 * The reference product shows five slices (chat / subagent / archive / worktree /
 * other) because that is the vocabulary a person uses to decide what to delete.
 * Horae stores everything in one SQLite file plus a content-addressed artifact
 * directory, so the honest primitive is **record bytes per slice** — an exact
 * number that can be attributed to a kind and, when the record carries one, to a
 * task.
 *
 * Two consequences shape this contract:
 *
 * 1. `totalBytes` is defined as the sum of the segments, so the bar and the total
 *    can never disagree. The size of the directory on disk is reported separately
 *    as `diskBytes`; it is larger because of SQLite pages, indexes and the WAL,
 *    and pretending those belong to a product slice would be an invented number.
 * 2. Artifacts are reported as one number, not per slice. A content-addressed
 *    object can be referenced by several slices at once (the same file blob is in
 *    a working copy *and* in the message that quoted it), so any per-slice split
 *    would be a guess dressed as a measurement.
 */

export const STORAGE_POLICY_VERSION = 'storage-v1' as const;

export const STORAGE_SEGMENT_KEYS = ['chat', 'subagent', 'archive', 'worktree', 'other'] as const;
export type StorageSegmentKey = (typeof STORAGE_SEGMENT_KEYS)[number];

export const STORAGE_LIMITS = Object.freeze({
  /** Kinds with the most bytes that are named in the "why" list. */
  kinds: 8,
  label: 32,
});

const Count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

export const StorageSegmentSchema = z.strictObject({
  key: z.enum(STORAGE_SEGMENT_KEYS),
  /** Display name; the renderer may translate, the server never sends Chinese. */
  label: z.string().trim().min(1).max(STORAGE_LIMITS.label),
  bytes: Count,
  /** Records, not files: this slice counts rows. */
  items: Count,
  /** The kinds that account for most of this slice, largest first. */
  topKinds: z.array(z.string().trim().min(1).max(96)).max(STORAGE_LIMITS.kinds),
});
export type StorageSegment = z.infer<typeof StorageSegmentSchema>;

export const StorageBreakdownSchema = z
  .strictObject({
    computedAt: z.string().min(20).max(40),
    /** Sum of the segments, by construction. */
    totalBytes: Count,
    /** Whole data directory as measured on disk; larger than `totalBytes` on purpose. */
    diskBytes: Count,
    /** Bytes held by the content-addressed artifact store. */
    artifactBytes: Count,
    segments: z.array(StorageSegmentSchema).length(STORAGE_SEGMENT_KEYS.length),
    counts: z.strictObject({
      records: Count,
      artifacts: Count,
      tasks: Count,
      archivedTasks: Count,
    }),
    paths: z.strictObject({
      dataDir: z.string().min(1).max(4_096),
      artifacts: z.string().min(1).max(4_096),
    }),
  })
  .superRefine((value, context) => {
    if (value.segments.reduce((sum, segment) => sum + segment.bytes, 0) !== value.totalBytes)
      context.addIssue({ code: 'custom', message: 'Segments must sum to the total' });
    // The bar's order is a product decision (chat, subagent, archive, worktree,
    // other), not alphabetical, so the order is pinned to the constant instead of
    // being compared key to key.
    if (value.segments.some((segment, index) => segment.key !== STORAGE_SEGMENT_KEYS[index]))
      context.addIssue({ code: 'custom', message: 'Segments must follow the declared order' });
  });
export type StorageBreakdown = z.infer<typeof StorageBreakdownSchema>;

/**
 * No arguments, and no cached shape: the measurement is a synchronous aggregate
 * plus one directory walk, and a "read" that writes a snapshot would make this
 * IPC method a mutation in everything but name.
 */
export const StorageBreakdownInputSchema = z.strictObject({});
export type StorageBreakdownInput = z.infer<typeof StorageBreakdownInputSchema>;

/** Human-facing order of the stacked bar; also the schema order. */
export const STORAGE_SEGMENT_LABELS: Readonly<Record<StorageSegmentKey, string>> = Object.freeze({
  chat: 'chat',
  subagent: 'subagent',
  archive: 'archive',
  worktree: 'worktree',
  other: 'other',
});

/**
 * Kinds are classified by name first, then by the task they belong to.
 *
 * Name first matters: a `cluster-turn` still carries a `taskId`, so classifying by
 * task alone would file every subagent record under the chat slice and the
 * subagent slice would always read zero.
 */
export function segmentOfKind(kind: string): StorageSegmentKey {
  if (kind.startsWith('workspace-')) return 'worktree';
  if (kind.startsWith('cluster-') || kind.startsWith('reasoning-')) return 'subagent';
  return 'chat';
}
