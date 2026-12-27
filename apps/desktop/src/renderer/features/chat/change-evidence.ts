import type { ActivityEntry } from '../../../../../../packages/contracts/src/activity.js';
import {
  CHANGE_REVIEW_LIMITS,
  type ChangeSetView,
  type ListChangeSetsInput,
  type ListChangeSetsView,
} from '../../../../../../packages/contracts/src/review.js';
import type {
  UserMessageRecord,
  UserToolRequestView,
} from '../../../../../../packages/contracts/src/user-task.js';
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

// An answer may cover many edits. Only a single successful tool can share
// its heading with an exact, already-loaded change anchored to that same tool.
export function sameSingleEdit(
  message: ChangeMessage & { taskId: string },
  group: ActivityGroup,
  changes?: readonly TranscriptChange[],
) {
  return matchingEdit(message, group, changes, message.id);
}

type MessageIdentity = ChangeMessage &
  Pick<
    UserMessageRecord,
    'taskId' | 'sequence' | 'operationId' | 'inputVersion' | 'contractVersion'
  >;
type DeliveredEdit = Pick<
  UserToolRequestView,
  | 'id'
  | 'taskId'
  | 'sourceTurnId'
  | 'sourceOperationId'
  | 'state'
  | 'resultStatus'
  | 'inputVersion'
  | 'contractVersion'
  | 'revisionHash'
  | 'receiptArtifactHash'
> & { historical?: boolean };

// A finished reply owns its diff. Move an adjacent tool disclosure into
// that summary only when the actual request and a single revision agree.
// Paged, ambiguous and merged histories keep their individual rows.
export function replyEditAnchor(
  message: MessageIdentity,
  next: MessageIdentity | undefined,
  group: ActivityGroup,
  changes: ReadonlyMap<string, readonly TranscriptChange[]> | undefined,
  requests: readonly DeliveredEdit[],
): string | undefined {
  if (!changes || message.kind !== 'tool') return;
  const own = changes.get(message.id);
  if (own) return sameSingleEdit(message, group, own) ? message.id : undefined;
  if (
    !next ||
    next.kind !== 'answer' ||
    next.role !== 'assistant' ||
    next.internal ||
    next.reasoningWorkUnitId ||
    !next.turnId ||
    !next.operationId ||
    !message.operationId ||
    next.taskId !== message.taskId ||
    next.sequence !== message.sequence + 1 ||
    next.inputVersion !== message.inputVersion ||
    next.contractVersion !== message.contractVersion
  )
    return;
  const rows = changes.get(next.id);
  const change = rows?.[0];
  if (
    !change ||
    !('set' in change) ||
    change.set.revisionCount !== 1 ||
    !change.set.parentRevisionHash ||
    !matchingEdit(message, group, rows, next.id)
  )
    return;
  const request = requests.find((r) => r.id === group.entries[0]?.id);
  if (
    !request ||
    request.historical ||
    request.taskId !== message.taskId ||
    request.sourceTurnId !== message.turnId ||
    request.sourceOperationId !== message.operationId ||
    request.inputVersion !== message.inputVersion ||
    request.contractVersion !== message.contractVersion ||
    request.state !== 'SUCCEEDED' ||
    request.resultStatus !== 'OK' ||
    !request.receiptArtifactHash ||
    request.revisionHash !== change.set.parentRevisionHash
  )
    return;
  return next.id;
}

function matchingEdit(
  message: ChangeMessage & { taskId: string },
  group: ActivityGroup,
  changes: readonly TranscriptChange[] | undefined,
  ownerId: string,
) {
  const change = changes?.[0],
    call = group.entries[0];
  if (
    message.kind !== 'tool' ||
    message.role !== 'assistant' ||
    !message.turnId ||
    message.internal ||
    message.reasoningWorkUnitId ||
    group.turnId !== message.turnId ||
    group.entries.length !== 1 ||
    call?.taskId !== message.taskId ||
    call.turnId !== message.turnId ||
    call.tool !== 'workspace.edit' ||
    call.status !== 'OK' ||
    call.files.length !== 1 ||
    call.waitingForApproval ||
    !call.writeScope ||
    changes?.length !== 1 ||
    !change ||
    !('set' in change) ||
    change.scope !== call.writeScope
  )
    return false;
  const set = change.set;
  const file = set.files[0];
  return (
    set.taskId === message.taskId &&
    set.messageId === ownerId &&
    !set.hiddenFiles &&
    set.files.length === 1 &&
    file?.path === call.files[0]?.path &&
    file?.status === call.files[0]?.status
  );
}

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
