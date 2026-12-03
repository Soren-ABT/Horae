import { HoraeError } from '../../contracts/src/index.js';
import { AttachmentAssociationSchema } from '../../contracts/src/attachments.js';
import type { SessionBundleAttachment } from '../../contracts/src/session-bundle.js';
import type { UserMessageRecord } from '../../contracts/src/user-task.js';
import { USER_TASK_LIMITS } from '../../contracts/src/user-task-shared.js';
import type { Store } from '../../storage/src/index.js';
import type { importedSessionBundle } from './session-bundle-manifest.js';

export function bundleAttachments(
  store: Pick<Store, 'db'>,
  taskId: string,
  messages: UserMessageRecord[],
  imported: ReturnType<typeof importedSessionBundle>,
) {
  const sequenceById = new Map(messages.map((message) => [message.id, message.sequence]));
  const associations = new Map(
    messages.flatMap((message) =>
      (message.attachments ?? []).map((value) => {
        const entry = AttachmentAssociationSchema.parse(value);
        return [entry.id, entry] as const;
      }),
    ),
  );
  const rows = store.db
    .prepare(
      `SELECT json FROM records WHERE kind='task-attachment' AND json_extract(json,'$.taskId')=?
     AND (json_extract(json,'$.target.kind')='ROOT_GOAL' OR json_extract(json,'$.target.messageId')
       IN (SELECT value FROM json_each(?))) ORDER BY id`,
    )
    .iterate(taskId, JSON.stringify([...sequenceById.keys()])) as Iterable<{ json: string }>;
  let count = 0,
    metadataBytes = 0;
  for (const row of rows) {
    metadataBytes += Buffer.byteLength(row.json);
    if (++count > USER_TASK_LIMITS.messages + 1 || metadataBytes > 8 * 1024 * 1024)
      throw new HoraeError(
        'SESSION_BUNDLE_LIMIT',
        'The attachment metadata exceeds the portable bundle capacity.',
      );
    const entry = AttachmentAssociationSchema.parse(JSON.parse(row.json));
    associations.set(entry.id, entry);
  }
  for (const message of messages) {
    if (!message.attachmentAssociationId) continue;
    const association = associations.get(message.attachmentAssociationId);
    if (
      association?.taskId !== taskId ||
      association.target.kind !== 'MESSAGE' ||
      association.target.messageId !== message.id
    )
      throw new HoraeError('SESSION_BUNDLE_INVALID', 'A message attachment record is unavailable.');
  }
  const attachments = new Map<number | null, SessionBundleAttachment>();
  if (imported) {
    // Old imports kept the source sequence. A compacted import assigns its own local positions.
    const local = imported.receipt.compactedMessages
      ? new Map(imported.manifest.messages.map((message, i) => [message.sequence, i + 1]))
      : null;
    for (const entry of imported.manifest.attachments) {
      const sequence =
        entry.sequence !== null && local ? local.get(entry.sequence)! : entry.sequence;
      attachments.set(sequence, { ...entry, sequence });
    }
  }
  for (const { taskId: owner, target, state, createdAt, items } of associations.values()) {
    if (owner !== taskId) continue;
    const sequence = target.kind === 'ROOT_GOAL' ? null : sequenceById.get(target.messageId);
    if (sequence !== undefined) attachments.set(sequence, { sequence, state, createdAt, items });
  }
  return [...attachments.values()].sort((a, b) => (a.sequence ?? 0) - (b.sequence ?? 0));
}
