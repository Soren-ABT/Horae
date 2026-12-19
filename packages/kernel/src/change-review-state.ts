import { HoraeError } from '../../contracts/src/index.js';
import {
  CHANGE_REVIEW_LIMITS,
  ChangeSetViewSchema,
  ListChangeSetsInputSchema,
  ListChangeSetsViewSchema,
  RevertChangeSetInputSchema,
  RevertChangeSetViewSchema,
  changeStatus,
  type ChangeFile,
  type ChangeSetView,
  type ListChangeSetsView,
  type RevertChangeSetView,
} from '../../contracts/src/review.js';
import {
  WORKSPACE_LIMITS,
  WorkspaceRevisionSchema,
  type WorkspaceChange,
  type WorkspaceRevision,
} from '../../contracts/src/workspace.js';
import { countLineChanges, revertWorkspaceRevision } from '../../workspaces/src/index.js';

/** The one dependency both readers need: read an artifact exactly, or throw. */
export interface ArtifactReader {
  read(hash: string): Buffer;
}

/**
 * One change's line counts, or `lines: 'limit'` when the pair is too large.
 *
 * Shared by the change card and the activity stream so the same edit cannot be
 * reported with two different `+N`.
 */
export function describeChange(
  read: (hash: string) => Buffer,
  change: WorkspaceChange,
): ChangeFile {
  const text = (hash: string): string => {
    try {
      return read(hash).toString('utf8');
    } catch {
      return fail('CHANGE_REVIEW_ARTIFACT_MISSING', '变更内容已缺失，无法统计行数');
    }
  };
  const counts = countLineChanges(
    change.beforeHash ? text(change.beforeHash) : '',
    change.afterHash ? text(change.afterHash) : '',
  );
  return {
    path: change.path,
    status: changeStatus(change.beforeHash, change.afterHash),
    beforeHash: change.beforeHash,
    afterHash: change.afterHash,
    added: counts.exact ? counts.added : null,
    removed: counts.exact ? counts.removed : null,
    lines: counts.exact ? 'exact' : 'limit',
  };
}

/**
 * Every file a revision touched, without validating the branch behind it.
 *
 * The caller already holds a hash that came from a receipt; re-walking 1000
 * revisions to prove ancestry here would make the activity panel slow for no
 * additional guarantee.
 */
export function describeRevisionFiles(
  read: (hash: string) => Buffer,
  revisionHash: string,
): ChangeFile[] {
  let revision: WorkspaceRevision;
  try {
    const parsed = WorkspaceRevisionSchema.safeParse(
      JSON.parse(read(revisionHash).toString('utf8')),
    );
    if (!parsed.success) fail('CHANGE_REVIEW_INVALID', '工作副本修订无法解析');
    revision = parsed.data;
  } catch (error) {
    if (error instanceof HoraeError) throw error;
    return fail('CHANGE_REVIEW_INVALID', '工作副本修订缺失或损坏');
  }
  return revision.changes.map((change) => describeChange(read, change));
}

/**
 * Read and undo change sets over one task's content-addressed working copy.
 *
 * A `workspace-revision` already records exactly which files it touched, so a
 * change set is not a second diff: it is the revision's own `changes[]` plus the
 * two line counts a person scans for. Undo follows the `git revert` shape — the
 * target manifest becomes a *new* head — so history stays readable, an undo can be
 * undone, and nothing here needs file-system authority.
 *
 * This module performs no writes. It computes the result and hands it back; the
 * engine owns persistence, the task revision fence and the event record. That
 * split is what lets the same code be tested without an engine.
 */

export interface ChangeReviewWorkspace {
  /** Stable working-copy id; used to refuse a revision from another workspace. */
  id: string;
  revisionHash: string;
  state: string;
}

export interface ChangeReviewHost {
  replyEdits?(taskId: string, messageIds: readonly string[]): ReadonlyMap<string, string>;
  /** Current working-copy pointer, or `null` when the task has no working copy. */
  workspace(taskId: string): ChangeReviewWorkspace | null;
  /** Absolute directory holding the content-addressed artifacts. */
  dataDir: string;
  /** Read one artifact exactly, or throw. Absence must not be papered over. */
  read(hash: string): Buffer;
}

interface ChainEntry {
  hash: string;
  revision: WorkspaceRevision;
  messageId?: string;
  revisionCount?: number;
}

function mergeChanges(entries: ChainEntry[]): ChainEntry {
  const paths = new Map<string, WorkspaceChange>();
  for (const entry of entries) {
    for (const change of entry.revision.changes) {
      const prior = paths.get(change.path);
      paths.set(change.path, prior ? { ...change, beforeHash: prior.beforeHash } : change);
    }
  }
  const last = entries[entries.length - 1]!;
  const changes = [...paths.values()].filter((file) => file.beforeHash !== file.afterHash);
  return {
    hash: last.hash,
    revisionCount: entries.length,
    revision: {
      ...last.revision,
      parentRevisionHash: entries[0]!.revision.parentRevisionHash,
      changes,
    },
  };
}

/** Unattributed revisions split a range so reviewing or undoing it never includes other writes. */
function replyRanges(chain: ChainEntry[], owners: ReadonlyMap<string, string>): ChainEntry[] {
  const ranges: ChainEntry[] = [];
  let start = 0;
  while (start < chain.length) {
    const messageId = owners.get(chain[start]!.hash);
    let end = start + 1;
    while (end < chain.length && owners.get(chain[end]!.hash) === messageId) end++;
    if (messageId) {
      const range = mergeChanges(chain.slice(start, end));
      if (range.revision.changes.length) ranges.push({ ...range, messageId });
    }
    start = end;
  }
  return ranges;
}

function fixedRange(chain: ChainEntry[], base: string, end: string): ChainEntry[] {
  const start = chain.findIndex((entry) => entry.hash === base);
  const stop = chain.findIndex((entry) => entry.hash === end);
  if (start < 0 || stop <= start) return [];
  const entries = chain.slice(start + 1, stop + 1);
  return [mergeChanges(entries)].filter((entry) => entry.revision.changes.length > 0);
}

function fail(code: string, message: string): never {
  throw new HoraeError(code, message);
}

export class ChangeReviewAuthority {
  constructor(private readonly host: ChangeReviewHost) {}

  /**
   * Change sets newest first, page by sequence.
   *
   * `total` counts every change set in the chain, not the page: the card shows
   * "N 处变更" and a cursor never makes that number lie. The walk is bounded by
   * `WORKSPACE_LIMITS.revisions`, the same ceiling the revision schema enforces,
   * so a corrupt loop cannot turn this into an unbounded read.
   */
  list(raw: unknown): ListChangeSetsView {
    const input = ListChangeSetsInputSchema.parse(raw);
    const workspace = this.host.workspace(input.taskId);
    if (!workspace)
      return ListChangeSetsViewSchema.parse({
        taskId: input.taskId,
        head: null,
        changeSets: [],
        total: 0,
        hasMore: false,
        nextBeforeSequence: null,
      });
    // Only revisions that actually changed something are change sets; the branch
    // root (sequence 0) is a manifest, and listing it would add an empty card.
    const chain = this.chain(workspace);
    const sets = input.range
      ? fixedRange(chain, input.range.base, input.range.end)
      : input.messageIds
        ? replyRanges(chain, this.host.replyEdits?.(input.taskId, input.messageIds) ?? new Map())
        : chain.filter((entry) => entry.revision.changes.length > 0);
    const before = input.beforeSequence ?? Number.MAX_SAFE_INTEGER;
    const remaining = sets
      .filter((entry) => entry.revision.sequence < before)
      .sort((left, right) => right.revision.sequence - left.revision.sequence);
    const page = remaining.slice(0, input.limit);
    return ListChangeSetsViewSchema.parse({
      taskId: input.taskId,
      head: workspace.revisionHash,
      changeSets: page.map((entry) => this.view(input.taskId, entry)),
      total: sets.length,
      hasMore: remaining.length > page.length,
      nextBeforeSequence: remaining.length > page.length ? page.at(-1)!.revision.sequence : null,
    });
  }

  /**
   * Restore one earlier revision's content as a new head.
   *
   * Both fences are checked before any artifact is written: the head the caller
   * saw (so two tabs cannot silently clobber each other) and the target being a
   * real ancestor of that head (so an undo cannot install content from a
   * different working copy).
   */
  revert(raw: unknown): RevertChangeSetView {
    const input = RevertChangeSetInputSchema.parse(raw);
    const workspace = this.host.workspace(input.taskId);
    if (!workspace) fail('WORKSPACE_NOT_ACTIVE', '没有可撤销的工作副本');
    if (workspace.state !== 'ACTIVE') fail('WORKSPACE_NOT_ACTIVE', '工作副本已撤销，不能撤销变更');
    if (workspace.revisionHash !== input.expectedHead)
      fail('VERSION_CONFLICT', '工作副本已变化，请刷新后再撤销');
    let result: { revisionHash: string; revision: WorkspaceRevision };
    try {
      result = revertWorkspaceRevision(this.host.dataDir, input.expectedHead, input.revisionHash);
    } catch (error) {
      throw this.translate(error);
    }
    return RevertChangeSetViewSchema.parse({
      taskId: input.taskId,
      revisionHash: result.revisionHash,
      revertedRevisionHash: input.revisionHash,
      changeSet: this.view(input.taskId, { hash: result.revisionHash, revision: result.revision }),
    });
  }

  /**
   * True when `revisionHash` is the head or one of its ancestors.
   *
   * This is what bounds a revision-scoped file read: naming an arbitrary hash
   * must not become a way to read content from another working copy.
   */
  contains(taskId: string, revisionHash: string): boolean {
    const workspace = this.host.workspace(taskId);
    if (!workspace) return false;
    return this.chain(workspace).some((entry) => entry.hash === revisionHash);
  }

  /** Map the workspaces package's codes onto stable contract-level refusals. */
  private translate(error: unknown): Error {
    if (error instanceof HoraeError) return error;
    const code = error instanceof Error ? error.message : '';
    if (code === 'WORKSPACE_REVERT_MISMATCH')
      return new HoraeError('VERSION_CONFLICT', '该修订属于另一个工作副本，不能撤销');
    if (code === 'WORKSPACE_REVERT_NOT_ANCESTOR')
      return new HoraeError('VERSION_CONFLICT', '只能撤销当前工作副本的早期修订');
    if (code === 'WORKSPACE_REVERT_NO_CHANGE')
      return new HoraeError('NO_CHANGE', '当前内容与该修订一致，无需撤销');
    if (code === 'WORKSPACE_REVISION_LIMIT')
      return new HoraeError('REVISION_LIMIT', '工作副本修订数已达上限，请先归档或重建');
    return new HoraeError('CHANGE_REVIEW_FAILED', '撤销失败：' + (code || '未知原因'));
  }

  /**
   * Walk head→root once, ascending on return.
   *
   * The revisions are parsed with the schema but *not* re-validated against their
   * parent manifest the way `loadWorkspaceRevision` does: that check loads every
   * manifest and would make listing cost O(n²) reads. The chain was validated when
   * it was written, and `revert` still goes through `revertWorkspaceRevision`,
   * which performs the full check on the one revision a write depends on.
   */
  private chain(workspace: ChangeReviewWorkspace): ChainEntry[] {
    const entries: ChainEntry[] = [];
    const seen = new Set<string>();
    let hash: string | null = workspace.revisionHash;
    while (hash) {
      if (seen.has(hash)) fail('CHANGE_REVIEW_CYCLE', '工作副本修订链出现环，已停止读取');
      if (entries.length > WORKSPACE_LIMITS.revisions)
        fail('CHANGE_REVIEW_TOO_LONG', '工作副本修订链超出上限');
      seen.add(hash);
      const revision = this.readRevision(hash);
      if (revision.workspaceId !== workspace.id)
        fail('CHANGE_REVIEW_MISMATCH', '修订不属于该工作副本');
      entries.push({ hash, revision });
      hash = revision.parentRevisionHash;
    }
    return entries.sort((left, right) => left.revision.sequence - right.revision.sequence);
  }

  private readRevision(hash: string): WorkspaceRevision {
    try {
      const parsed = WorkspaceRevisionSchema.safeParse(
        JSON.parse(this.host.read(hash).toString('utf8')),
      );
      if (!parsed.success) fail('CHANGE_REVIEW_INVALID', '工作副本修订无法解析');
      return parsed.data;
    } catch (error) {
      if (error instanceof HoraeError) throw error;
      return fail('CHANGE_REVIEW_INVALID', '工作副本修订缺失或损坏');
    }
  }

  private view(taskId: string, entry: ChainEntry): ChangeSetView {
    // A revision carries at most `WORKSPACE_LIMITS.edits` changes today, so the
    // page limit is future-proofing rather than a live truncation.
    const files = entry.revision.changes
      .slice(0, CHANGE_REVIEW_LIMITS.files)
      .map((change) => this.file(change));
    let totalAdded = 0;
    let totalRemoved = 0;
    let partial = false;
    for (const file of files) {
      // A file whose counts are unknown contributes nothing; `partial` is what
      // tells the reader the totals are a lower bound instead of a total.
      totalAdded += file.added ?? 0;
      totalRemoved += file.removed ?? 0;
      if (file.lines === 'limit') partial = true;
    }
    return ChangeSetViewSchema.parse({
      taskId,
      ...(entry.messageId ? { messageId: entry.messageId } : {}),
      ...(entry.revisionCount ? { revisionCount: entry.revisionCount } : {}),
      revisionHash: entry.hash,
      parentRevisionHash: entry.revision.parentRevisionHash,
      sequence: entry.revision.sequence,
      files,
      hiddenFiles: entry.revision.changes.length - files.length,
      totalAdded,
      totalRemoved,
      partial: partial || entry.revision.changes.length > files.length,
    });
  }

  private file(change: WorkspaceChange): ChangeFile {
    return describeChange((hash) => this.host.read(hash), change);
  }
}
