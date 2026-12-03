import type Database from 'better-sqlite3';
import type { NavigationConversationItem } from '../../contracts/src/navigation-query.js';
import {
  conversationMetadataSql,
  conversationItem,
  type ConversationRow,
} from './navigation-query-source.js';

/** The v1 fingerprint excludes updatedAt, so the catalog needs only stable metadata. */
export const legacyConversationCatalogSql = `${conversationMetadataSql}
ORDER BY navigation_query_sort(CASE WHEN organization IS NULL
  THEN title ELSE json_extract(organization,'$.title') END,1),
  navigation_query_sort(taskId,0)`;

/** Only the selected response page reads the latest Task timestamp from authority JSON. */
export function hydrateLegacyConversationPage(
  db: Database.Database,
  selected: readonly ConversationRow[],
): NavigationConversationItem[] {
  if (!selected.length) return [];
  const timestamps = db
    .prepare(
      `SELECT id,json_extract(json,'$.updatedAt') AS updatedAt FROM records
      WHERE kind='task' AND id IN (${selected.map(() => '?').join(',')})`,
    )
    .all(...selected.map((row) => row.taskId)) as Array<{ id: string; updatedAt: string }>;
  const byId = new Map(timestamps.map((row) => [row.id, row.updatedAt]));
  return selected.map((row) => conversationItem({ ...row, updatedAt: byId.get(row.taskId)! }));
}
