import type Database from 'better-sqlite3';
import { IdentifierSchema } from '../../contracts/src/index.js';
import type { ConversationRecord } from '../../contracts/src/navigation.js';
import type {
  NavigationConversationItem,
  NavigationProjectItem,
} from '../../contracts/src/navigation-query.js';

const configured = new WeakSet<Database.Database>();
export function configure(db: Database.Database): void {
  if (configured.has(db)) return;
  // SQLite lower() only folds ASCII, and UTF-8 binary order differs from the
  // historical JS UTF-16 comparator for supplementary characters. These keys
  // preserve both rules without loading the directory into a JS sort array.
  db.function('navigation_query_sort', { deterministic: true }, (value: string, lower: number) =>
    Buffer.from(lower ? value.toLowerCase() : value, 'utf16le').swap16(),
  );
  db.function('navigation_query_truthy', { deterministic: true }, (value: unknown) =>
    Number(Boolean(value)),
  );
  db.function(
    'navigation_query_contains',
    { deterministic: true },
    (value: string, needle: string) => Number(value.toLowerCase().includes(needle)),
  );
  db.function('navigation_query_valid_id', { deterministic: true }, (value: unknown) =>
    Number(IdentifierSchema.safeParse(value).success),
  );
  configured.add(db);
}

// Match the original last-id-wins label map even for an imported project whose
// JSON id differs from its record key. Only labels enter the conversation read.
export const conversationLabelsSql = `WITH labels AS MATERIALIZED (
  SELECT json_extract(json,'$.id') AS id, json_extract(json,'$.name') AS name,
    row_number() OVER (PARTITION BY json_extract(json,'$.id') ORDER BY id DESC) AS position
  FROM records WHERE kind='navigation-project'
    AND navigation_query_truthy(json_extract(json,'$.deletedAt'))=0
)`;
/** Search metadata first; the selected page alone reads Task.updatedAt from authority JSON. */
export const conversationMetadataSql = `${conversationLabelsSql}
SELECT c.task_id AS taskId,c.organization_json AS organization,
  c.task_title AS title,c.sort_at AS updatedAt,l.name AS projectLabel
FROM desktop_conversations c LEFT JOIN labels l
  ON l.id=json_extract(c.organization_json,'$.projectId') AND l.position=1
WHERE EXISTS(SELECT 1 FROM records t INDEXED BY records_task_json_identity
  WHERE t.kind='task' AND t.id=c.task_id AND json_extract(t.json,'$.id')=c.task_id)`;
export const projectRowsSql = `WITH projects AS (
  SELECT json,
    (SELECT value FROM json_each(p.json,'$.roots')
      WHERE json_extract(value,'$.id')=json_extract(p.json,'$.primaryRootId') LIMIT 1) AS root
  FROM records p WHERE kind='navigation-project'
    AND navigation_query_truthy(json_extract(json,'$.deletedAt'))=0
)
SELECT json_extract(json,'$.id') AS id, json_extract(json,'$.revision') AS revision,
  json_extract(json,'$.name') AS name, json_extract(json,'$.primaryRootId') AS primaryRootId,
  json_extract(root,'$.label') AS primaryRootLabel, json_extract(root,'$.path') AS primaryPath,
  json_type(root,'$.snapshotId') IS NOT NULL AS hasSnapshot
FROM projects`;
export const projectSql = `${projectRowsSql}
ORDER BY navigation_query_sort(name,1),navigation_query_sort(id,0)`;

export interface ConversationRow {
  taskId: string;
  organization: string | null;
  title: string;
  updatedAt: string;
  projectLabel: string | null;
}
export function conversationItem(row: ConversationRow): NavigationConversationItem {
  const saved = row.organization ? (JSON.parse(row.organization) as ConversationRecord) : null;
  return {
    kind: 'conversation',
    taskId: row.taskId,
    revision: saved?.revision ?? 1,
    title: saved ? saved.title : row.title,
    projectId: saved ? saved.projectId : null,
    projectLabel: row.projectLabel,
    archived: saved ? saved.archived : false,
    pinned: saved ? saved.pinned : false,
    updatedAt: saved && saved.updatedAt > row.updatedAt ? saved.updatedAt : row.updatedAt,
  };
}
export interface ProjectRow extends Omit<NavigationProjectItem, 'kind' | 'hasSnapshot'> {
  primaryRootId: string | null;
  primaryPath: string | null;
  hasSnapshot: number;
}
