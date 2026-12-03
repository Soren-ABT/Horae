import { createHash } from 'node:crypto';
import { canonicalJson, HoraeError, type TaskStatus } from '../../contracts/src/index.js';
import type { ConversationRecord } from '../../contracts/src/navigation.js';
import type {
  DesktopReadInputSchema,
  DesktopReadCursor,
} from '../../contracts/src/desktop-read.js';
import type { z } from 'zod';
import type { Store } from '../../storage/src/index.js';
import { conversationForTask } from './session-records.js';

export interface DesktopConversationRow {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  status: TaskStatus;
  conversation: string | null;
  pinned: number;
  sort_at: string;
}
export function conversationRecord(
  row: Omit<DesktopConversationRow, 'status' | 'pinned' | 'sort_at'>,
): ConversationRecord {
  const saved = row.conversation ? (JSON.parse(row.conversation) as ConversationRecord) : null;
  return conversationForTask(row, saved);
}
const select = `SELECT t.id, json_extract(t.json,'$.title') AS title,
  json_extract(t.json,'$.createdAt') AS createdAt, json_extract(t.json,'$.updatedAt') AS updatedAt,
  json_extract(t.json,'$.status') AS status, c.organization_json AS conversation, c.pinned, c.sort_at
  FROM desktop_conversations c INDEXED BY desktop_conversation_page
  CROSS JOIN records t
  WHERE c.archived=? AND t.kind='task' AND t.id=c.task_id`;
const order = 'ORDER BY c.pinned DESC, c.sort_at DESC, c.task_id ASC LIMIT ?';

export function desktopConversations(store: Store, input: z.output<typeof DesktopReadInputSchema>) {
  const revision =
    (
      store.db
        .prepare("SELECT json FROM metadata WHERE key='desktop-navigation-revision'")
        .get() as { json: string } | undefined
    )?.json ?? '0';
  const catalogHash = createHash('sha256')
    .update(canonicalJson({ version: 2, revision, archived: input.archived }))
    .digest('hex');
  if (input.cursor && input.cursor.catalogHash !== catalogHash)
    throw new HoraeError(
      'DESKTOP_NAVIGATION_CHANGED',
      'Navigation changed; reload the first page.',
    );
  const archived = Number(input.archived),
    offset = input.cursor?.offset ?? 0;
  const count = store.db
    .prepare('SELECT total FROM desktop_conversation_totals WHERE archived=?')
    .get(archived) as { total: number } | undefined;
  if (!count)
    throw new HoraeError('DESKTOP_READ_MODEL_MISSING', 'The navigation read index is unavailable.');
  if (offset > count.total)
    throw new HoraeError('INVALID_NAVIGATION_CURSOR', 'Cursor is outside the navigation results.');
  const anchor = input.cursor?.anchor;
  let rows: DesktopConversationRow[];
  if (anchor) {
    const original = store.db
      .prepare('SELECT pinned, sort_at FROM desktop_conversations WHERE task_id=? AND archived=?')
      .get(anchor.taskId, archived) as { pinned: number; sort_at: string } | undefined;
    if (
      !offset ||
      !original ||
      original.pinned !== anchor.pinned ||
      original.sort_at !== anchor.sortAt
    )
      throw new HoraeError(
        'INVALID_NAVIGATION_CURSOR',
        'Cursor anchor is outside the navigation results.',
      );
    rows = [];
    // Three contiguous ranges give SQLite a direct index seek for each mixed-direction key.
    const append = (predicate: string, parameters: unknown[]) => {
      if (rows.length > input.limit) return;
      rows.push(
        ...(store.db
          .prepare(`${select} AND ${predicate} ${order}`)
          .all(archived, ...parameters, input.limit + 1 - rows.length) as DesktopConversationRow[]),
      );
    };
    append('c.pinned=? AND c.sort_at=? AND c.task_id>?', [
      anchor.pinned,
      anchor.sortAt,
      anchor.taskId,
    ]);
    append('c.pinned=? AND c.sort_at<?', [anchor.pinned, anchor.sortAt]);
    if (anchor.pinned) append('c.pinned<?', [anchor.pinned]);
  } else {
    // Compatibility for existing offset cursors; newly issued cursors always carry an anchor.
    rows = store.db
      .prepare(`${select} ${order} OFFSET ?`)
      .all(archived, input.limit + 1, offset) as DesktopConversationRow[];
  }
  const page = rows.slice(0, input.limit),
    last = page.at(-1);
  const nextCursor: DesktopReadCursor | null =
    rows.length > input.limit && last
      ? {
          catalogHash,
          offset: offset + page.length,
          anchor: { pinned: last.pinned, sortAt: last.sort_at, taskId: last.id },
        }
      : null;
  return { rows: page, total: count.total, nextCursor };
}
