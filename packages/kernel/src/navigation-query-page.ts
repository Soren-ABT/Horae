import type Database from 'better-sqlite3';
import { conversationLabelsSql } from './navigation-query-source.js';

// The shared v1 export includes WITH; reuse its exact CTE body without changing that SQL.
const conversationLabelsCte = conversationLabelsSql.slice('WITH '.length);

export interface NavigationSqlSelection {
  sql: string;
  where: string;
  bindings: (string | number | null)[];
  orderKeys: readonly [string, string];
  /** One precomputed text column; the entire matching set chooses the same key type. */
  asciiSortTitle?: string;
}
interface Row {
  total: number;
  page_present: number | null;
  authorityUpdatedAt?: unknown;
  [key: string]: unknown;
}

/** Filter once, count the same complete metadata set, retain only one response page. */
export function navigationSqlPage(
  db: Database.Database,
  selection: NavigationSqlSelection,
  page: { limit: number; offset: number; conversations: boolean },
): { total: number; rows: unknown[] } {
  const asciiTitle = selection.asciiSortTitle;
  const primaryKey = asciiTitle
    ? `CASE WHEN totals.ascii_sort=1 THEN lower(${asciiTitle})
      ELSE ${selection.orderKeys[0]} END COLLATE BINARY`
    : selection.orderKeys[0];
  const rows = db
    .prepare(
      `WITH ${page.conversations ? `${conversationLabelsCte},` : ''}
  ${asciiTitle ? `metadata AS MATERIALIZED (${selection.sql}),` : ''}
  matching AS MATERIALIZED (
    SELECT * FROM ${asciiTitle ? 'metadata' : `(${selection.sql})`} WHERE ${selection.where}
  ), totals AS ${asciiTitle ? 'MATERIALIZED' : ''} (
    SELECT COUNT(*) AS total${
      asciiTitle
        ? `,
      COALESCE(MIN(CASE WHEN typeof(${asciiTitle})='text'
        AND instr(${asciiTitle},char(0))=0
        AND length(CAST(${asciiTitle} AS BLOB))=length(${asciiTitle})
        THEN 1 ELSE 0 END),1) AS ascii_sort`
        : ''
    } FROM matching
  ), page AS MATERIALIZED (
    SELECT 1 AS page_present,${primaryKey} AS page_sort_primary,
      ${selection.orderKeys[1]} AS page_sort_secondary,matching.* FROM matching
    ${asciiTitle ? 'CROSS JOIN totals' : ''}
    ORDER BY page_sort_primary,page_sort_secondary LIMIT ? OFFSET ?
  )
  SELECT ${
    page.conversations
      ? `p.page_present,p.page_sort_primary,p.page_sort_secondary,p.taskId,
    c.organization_json AS organization,c.task_title AS title,c.sort_at AS updatedAt,
    l.name AS projectLabel,json_extract(t.json,'$.updatedAt') AS authorityUpdatedAt`
      : 'p.*'
  },totals.total
  FROM totals LEFT JOIN page p ON 1
  ${
    page.conversations
      ? `LEFT JOIN desktop_conversations c ON c.task_id=p.taskId
    LEFT JOIN labels l ON l.id=json_extract(c.organization_json,'$.projectId') AND l.position=1
    LEFT JOIN records t ON t.kind='task' AND t.id=p.taskId`
      : ''
  }
  ORDER BY p.page_sort_primary,p.page_sort_secondary`,
    )
    .all(...selection.bindings, page.limit, page.offset) as Row[];
  return {
    total: rows[0]?.total ?? 0,
    rows: rows
      .filter((row) => row.page_present === 1)
      .map((row) => {
        const {
          total: _total,
          page_present: _present,
          authorityUpdatedAt,
          page_sort_primary: _primary,
          page_sort_secondary: _secondary,
          navigation_sort_title: _sortTitle,
          ...fields
        } = row;
        return page.conversations ? { ...fields, updatedAt: authorityUpdatedAt } : fields;
      }),
  };
}
