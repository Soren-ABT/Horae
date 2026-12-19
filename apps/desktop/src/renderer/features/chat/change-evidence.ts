import type { ActivityEntry } from '../../../../../../packages/contracts/src/activity.js';
import {
  CHANGE_REVIEW_LIMITS,
  type ChangeSetView,
  type ListChangeSetsInput,
  type ListChangeSetsView,
} from '../../../../../../packages/contracts/src/review.js';
import type { UserMessageRecord } from '../../../../../../packages/contracts/src/user-task.js';
import type { ActivityGroup } from './activity-format.js';

export type ChangeMessage = Pick<
  UserMessageRecord,
  'id' | 'kind' | 'role' | 'turnId' | 'internal' | 'reasoningWorkUnitId'
>;
type Scope = ActivityEntry['writeScope'];
type WrittenFiles = Map<string, Scope>;

// Match replyEditRevisions in the kernel. A final answer owns the preceding tool
// turns. An unfinished reply belongs to its last public tool message.
export function replyWriteEvidence(
  taskId: string,
  messages: readonly ChangeMessage[],
  activities: ReadonlyMap<string, ActivityGroup>,
) {
  const replies = new Map<string, WrittenFiles>();
  let anchor: string | undefined;
  let files: WrittenFiles = new Map();
  function finish() {
    if (anchor && files.size) replies.set(anchor, files);
    anchor = undefined;
    files = new Map();
  }
  for (const message of messages) {
    if (message.internal || message.reasoningWorkUnitId) continue;
    if (message.role === 'user') {
      finish();
      continue;
    }
    if (!message.turnId) continue;
    if (message.kind === 'tool') {
      anchor = message.id;
      for (const entry of activities.get(anchor)?.entries ?? []) {
        if (
          entry.taskId !== taskId ||
          entry.turnId !== message.turnId ||
          entry.tool !== 'workspace.edit' ||
          entry.status !== 'OK'
        )
          continue;
        for (const { path } of entry.files) {
          const mixed = files.has(path) && files.get(path) !== entry.writeScope;
          files.set(path, mixed ? undefined : entry.writeScope);
        }
      }
    } else if (['answer', 'candidate', 'needs_input'].includes(message.kind)) {
      anchor = message.id;
      finish();
    }
  }
  finish();
  return replies;
}

export type ChangeRead = {
  byMessage: Map<string, ChangeSetView[]>;
  failed: Set<string>;
};

// While more messages are loading on the same workspace head, a finished
// reply keeps its diff. A tool anchor may move to a newly arrived answer.
export function refreshingReplyChanges(
  messages: readonly ChangeMessage[],
  previous: ChangeRead,
  receipts: Map<string, WrittenFiles>,
): ChangeRead {
  const byMessage = new Map<string, ChangeSetView[]>();
  const failed = new Set(receipts.keys());
  for (const message of messages) {
    const sets = previous.byMessage.get(message.id);
    if (sets && ['answer', 'candidate', 'needs_input'].includes(message.kind)) {
      byMessage.set(message.id, sets);
      failed.delete(message.id);
    }
  }
  return { byMessage, failed };
}

export async function readReplyChanges(
  taskId: string,
  anchors: string[],
  read: (input: ListChangeSetsInput) => Promise<ListChangeSetsView>,
  signal: AbortSignal,
): Promise<ChangeRead> {
  const byMessage = new Map<string, ChangeSetView[]>();
  const failed = new Set<string>();
  const limit = CHANGE_REVIEW_LIMITS.sets;
  for (let at = 0; at < anchors.length && !signal.aborted; at += limit) {
    const messageIds = anchors.slice(at, at + limit);
    let beforeSequence: number | null = null;
    try {
      do {
        const page: ListChangeSetsView = await read({ taskId, messageIds, limit, beforeSequence });
        if (signal.aborted) break;
        if (
          page.taskId !== taskId ||
          (beforeSequence !== null &&
            page.nextBeforeSequence !== null &&
            page.nextBeforeSequence >= beforeSequence)
        ) {
          throw new Error('Invalid change page');
        }
        for (const change of page.changeSets) {
          if (
            change.taskId !== taskId ||
            !change.messageId ||
            !messageIds.includes(change.messageId)
          )
            continue;
          const sets = byMessage.get(change.messageId) ?? [];
          sets.unshift(change);
          byMessage.set(change.messageId, sets);
        }
        beforeSequence = page.nextBeforeSequence;
      } while (beforeSequence !== null);
    } catch {
      // A partial page cannot describe all changes in a reply. Other batches
      // are independent and retain their verified diffs and file actions.
      for (const id of messageIds) {
        byMessage.delete(id);
        failed.add(id);
      }
    }
  }
  return { byMessage, failed };
}

export type TranscriptChange = { rowId: string; scope: Scope } & (
  { set: ChangeSetView } | { paths: string[]; retry?: () => void }
);

function sharedScope(scopes: Scope[]) {
  return scopes.every((scope) => scope === scopes[0]) ? scopes[0] : undefined;
}

export function transcriptChanges(
  replies: Map<string, WrittenFiles>,
  read: ChangeRead | undefined,
  retry?: () => void,
) {
  const rows = new Map<string, TranscriptChange[]>();
  for (const [id, sets] of read?.byMessage ?? []) {
    const files = replies.get(id);
    rows.set(
      id,
      sets.map((set) => ({
        rowId: set.revisionHash,
        set,
        scope:
          files && !set.hiddenFiles
            ? sharedScope(set.files.map((file) => files.get(file.path)))
            : undefined,
      })),
    );
  }
  for (const [id, files] of replies) {
    // A successful empty read may be a net-zero diff, not a missing page.
    if (read && !read.failed.has(id)) continue;
    rows.set(id, [
      {
        rowId: 'receipt-' + id,
        paths: [...files.keys()],
        scope: sharedScope([...files.values()]),
        ...(read && retry && { retry }),
      },
    ]);
  }
  return rows;
}
