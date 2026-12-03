import { createHash } from 'node:crypto';
import { canonicalJson, HoraeError } from '../../contracts/src/index.js';
import {
  NAVIGATION_QUERY_LIMITS,
  QueryNavigationIndexInputSchema,
  type NavigationIndexPage,
  type NavigationConversationItem,
  type NavigationProjectItem,
} from '../../contracts/src/navigation-query.js';
import type { NavigationQuerySource } from './navigation-query.js';
import { navigationSqlPage, type NavigationSqlSelection } from './navigation-query-page.js';
import {
  projectRowsSql,
  conversationItem,
  type ConversationRow,
  type ProjectRow,
} from './navigation-query-source.js';

type Input = ReturnType<typeof QueryNavigationIndexInputSchema.parse>;
const effectiveTitle =
  "CASE WHEN c.organization_json IS NULL THEN c.task_title ELSE json_extract(c.organization_json,'$.title') END";
const title = 'navigation_sort_title';
// CASE keeps uncommon Unicode/legacy identifiers on the exact JS validator.
const validTaskId = `CASE WHEN length(taskId) BETWEEN 1 AND 128
  AND instr(taskId,char(0))=0 AND taskId GLOB '[A-Za-z0-9]*'
  AND taskId NOT GLOB '*[^A-Za-z0-9._:@-]*'
  THEN 1 ELSE navigation_query_valid_id(taskId) END`;

function conversationSelection(input: Input): NavigationSqlSelection {
  const archive = input.archived ?? (input.includeArchived === true ? 'include' : 'exclude');
  const fields = ['c.task_id AS taskId', `${effectiveTitle} AS ${title}`];
  const clauses = [
    validTaskId,
    `CASE
    WHEN length(CAST(${title} AS BLOB))=length(${title})
    THEN instr(lower(${title}),?)>0 ELSE navigation_query_contains(${title},?) END`,
  ];
  const bindings: (string | number | null)[] = [
    input.query.toLowerCase(),
    input.query.toLowerCase(),
  ];
  if (archive !== 'include') {
    fields.push(
      "CASE WHEN COALESCE(json_extract(c.organization_json,'$.archived'),0) IN (0,'') THEN 0 ELSE 1 END AS navigation_archived",
    );
    clauses.push('navigation_archived=?');
    bindings.push(Number(archive === 'only'));
  }
  if (input.projectId !== undefined) {
    if (input.projectId === null) {
      fields.push(
        "(c.organization_json IS NULL OR json_type(c.organization_json,'$.projectId')='null') AS navigation_unfiled",
      );
      clauses.push('navigation_unfiled');
    } else {
      fields.push("json_extract(c.organization_json,'$.projectId') AS navigation_project_id");
      clauses.push('navigation_project_id=?');
      bindings.push(input.projectId);
    }
  }
  return {
    sql: `SELECT ${fields.join(',')} FROM desktop_conversations c
      WHERE EXISTS(SELECT 1 FROM records t INDEXED BY records_task_json_identity
        WHERE t.kind='task' AND t.id=c.task_id AND json_extract(t.json,'$.id')=c.task_id)`,
    where: clauses.join(' AND '),
    bindings,
    // Valid IDs are ASCII plus the regex's optional final BMP line terminator;
    // SQLite binary text order and the historical UTF-16 order are identical.
    orderKeys: [`navigation_query_sort(${title},1)`, 'taskId COLLATE BINARY'],
    asciiSortTitle: title,
  };
}
function projectSelection(input: Input): NavigationSqlSelection {
  return {
    sql: projectRowsSql,
    where:
      "navigation_query_contains(name || char(10) || COALESCE(primaryRootLabel,'') || char(10) || COALESCE(primaryPath,''),?)",
    bindings: [input.query.toLowerCase()],
    orderKeys: ['navigation_query_sort(name,1)', 'navigation_query_sort(id,0)'],
  };
}

/** Revision cursor avoids canonicalizing every catalog entry. Exact filtering/counting stays in SQLite. */
export function queryNavigationRevision(
  source: NavigationQuerySource,
  input: Input,
): NavigationIndexPage {
  const revision = source.db
    .prepare("SELECT json FROM metadata WHERE key='navigation-query-revision-v2'")
    .get() as { json: string } | undefined;
  if (!revision)
    throw new HoraeError(
      'NAVIGATION_INDEX_MISSING',
      'Reopen storage to rebuild navigation metadata.',
    );
  const archive = input.archived ?? (input.includeArchived === true ? 'include' : 'exclude');
  const catalogHash = createHash('sha256')
    .update(
      canonicalJson({
        version: 2,
        revision: revision.json,
        realm: input.realm,
        query: input.query,
        filters:
          input.realm === 'conversations'
            ? {
                archived: archive,
                projectId:
                  input.projectId === undefined
                    ? { kind: 'all' }
                    : { kind: 'exact', id: input.projectId },
              }
            : null,
        sort: 'lowercase-name-then-id-v1',
      }),
    )
    .digest('hex');
  if (input.cursor && input.cursor.catalogHash !== catalogHash)
    throw new HoraeError(
      'NAVIGATION_INDEX_CHANGED',
      'Navigation or search changed. Reload the first page.',
    );
  const selection =
    input.realm === 'conversations' ? conversationSelection(input) : projectSelection(input);
  const offset = input.cursor?.offset ?? 0;
  const { total, rows } = navigationSqlPage(source.db, selection, {
    limit: input.limit,
    offset,
    conversations: input.realm === 'conversations',
  });
  if (offset > total)
    throw new HoraeError('INVALID_NAVIGATION_CURSOR', 'Cursor is outside the navigation results.');
  const items: (NavigationConversationItem | NavigationProjectItem)[] =
    input.realm === 'conversations'
      ? (rows as ConversationRow[]).map(conversationItem)
      : (rows as ProjectRow[]).map(
          ({ primaryRootId: _id, primaryPath: _path, hasSnapshot, ...fields }) => ({
            kind: 'project',
            ...fields,
            hasSnapshot: !!hasSnapshot,
          }),
        );
  const page = () => ({
    realm: input.realm,
    items,
    total,
    catalogHash,
    nextCursor:
      offset + items.length < total
        ? { version: 2 as const, catalogHash, offset: offset + items.length }
        : null,
    searchScope:
      input.realm === 'conversations'
        ? 'registered-user-conversation-titles'
        : 'registered-project-names-and-primary-sources',
  });
  while (Buffer.byteLength(canonicalJson(page())) > NAVIGATION_QUERY_LIMITS.responseBytes) {
    if (items.length <= 1)
      throw new HoraeError(
        'NAVIGATION_QUERY_ITEM_TOO_LARGE',
        'A complete navigation result exceeds the response byte limit.',
      );
    items.pop();
  }
  return page() as NavigationIndexPage;
}
