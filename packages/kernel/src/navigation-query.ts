import {
  configure,
  conversationItem,
  projectSql,
  type ConversationRow,
  type ProjectRow,
} from './navigation-query-source.js';
import {
  legacyConversationCatalogSql,
  hydrateLegacyConversationPage,
} from './navigation-legacy-projection.js';
import { queryNavigationRevision } from './navigation-query-revision.js';
import { createHash, type Hash } from 'node:crypto';
import type Database from 'better-sqlite3';
import { canonicalJson, HoraeError, IdentifierSchema } from '../../contracts/src/index.js';
import {
  NAVIGATION_QUERY_LIMITS,
  QueryNavigationIndexInputSchema,
  type NavigationConversationItem,
  type NavigationProjectItem,
  type NavigationIndexPage,
} from '../../contracts/src/navigation-query.js';

/** The implementation only queries metadata; it owns no records, receipts or execution authority. */
export interface NavigationQuerySource {
  readonly db: Database.Database;
}

/** Stream the exact v1 catalog envelope, keeping already-issued cursors usable. */
function catalogHasher(): { hash: Hash; append(value: unknown): void } {
  const hash = createHash('sha256').update('{"catalog":[');
  let first = true;
  return {
    hash,
    append(value) {
      if (!first) hash.update(',');
      hash.update(canonicalJson(value));
      first = false;
    },
  };
}

/** Exact catalog fingerprint/count scan, with at most one response page retained in JS. */
export function queryNavigation(source: NavigationQuerySource, raw: unknown): NavigationIndexPage {
  const input = QueryNavigationIndexInputSchema.parse(raw);
  configure(source.db);
  return source.db.transaction(() => readNavigationPage(source, input)).deferred();
}

function readNavigationPage(
  source: NavigationQuerySource,
  input: ReturnType<typeof QueryNavigationIndexInputSchema.parse>,
): NavigationIndexPage {
  const needle = input.query.toLowerCase(),
    offset = input.cursor?.offset ?? 0,
    archiveScope = input.archived ?? (input.includeArchived === true ? 'include' : 'exclude');
  // SQLite converts parameters to UTF-8. Keep the historical JS includes rule
  // for NUL and unpaired surrogates; valid supplementary code points stay v2.
  const legacyComparison = input.query.includes('\0') || /[\uD800-\uDFFF]/u.test(input.query);
  if (
    !legacyComparison &&
    (input.cursor?.version === 2 || (!input.cursor && input.cursorVersion === 2))
  )
    return queryNavigationRevision(source, input);
  const catalog = catalogHasher();
  const selected: Array<NavigationConversationItem | NavigationProjectItem> = [];
  const selectedConversations: ConversationRow[] = [];
  let total = 0;
  const collect = (item: NavigationConversationItem | NavigationProjectItem, matches: boolean) => {
    if (!matches) return false;
    const retain = total >= offset && selected.length < input.limit;
    if (retain) selected.push(item);
    total++;
    return retain;
  };
  if (input.realm === 'conversations') {
    for (const row of source.db
      .prepare(legacyConversationCatalogSql)
      .iterate() as Iterable<ConversationRow>) {
      if (!IdentifierSchema.safeParse(row.taskId).success) continue;
      const item = conversationItem(row),
        { updatedAt: _updatedAt, ...stable } = item;
      catalog.append(stable);
      const retain = collect(
        item,
        (archiveScope === 'include' ||
          (archiveScope === 'only' ? Boolean(item.archived) : !item.archived)) &&
          (input.projectId === undefined || item.projectId === input.projectId) &&
          item.title.toLowerCase().includes(needle),
      );
      if (retain) selectedConversations.push(row);
    }
  } else {
    for (const row of source.db.prepare(projectSql).iterate() as Iterable<ProjectRow>) {
      const { primaryRootId, primaryPath, hasSnapshot, ...fields } = row;
      const item: NavigationProjectItem = {
        kind: 'project',
        ...fields,
        hasSnapshot: !!hasSnapshot,
      };
      catalog.append({ item, primaryRootId, primaryPath });
      collect(
        item,
        `${item.name}\n${item.primaryRootLabel ?? ''}\n${primaryPath ?? ''}`
          .toLowerCase()
          .includes(needle),
      );
    }
  }
  const envelope = canonicalJson({
    version: 1,
    realm: input.realm,
    query: input.query,
    filters:
      input.realm === 'conversations'
        ? {
            archived: archiveScope,
            projectId:
              input.projectId === undefined
                ? { kind: 'all' }
                : { kind: 'exact', id: input.projectId },
          }
        : null,
    sort: 'lowercase-name-then-id-v1',
  });
  const catalogHash = catalog.hash.update(`],${envelope.slice(1)}`).digest('hex');
  if (input.cursor && input.cursor.catalogHash !== catalogHash)
    throw new HoraeError(
      'NAVIGATION_INDEX_CHANGED',
      'Navigation or search changed. Reload the first page.',
    );
  if (offset > total)
    throw new HoraeError('INVALID_NAVIGATION_CURSOR', 'Cursor is outside the navigation results.');
  if (input.realm === 'conversations')
    selected.splice(
      0,
      selected.length,
      ...hydrateLegacyConversationPage(source.db, selectedConversations),
    );
  const page = () => ({
    realm: input.realm,
    items: selected,
    total,
    catalogHash,
    nextCursor:
      offset + selected.length < total ? { catalogHash, offset: offset + selected.length } : null,
    searchScope:
      input.realm === 'conversations'
        ? 'registered-user-conversation-titles'
        : 'registered-project-names-and-primary-sources',
  });
  while (Buffer.byteLength(canonicalJson(page()), 'utf8') > NAVIGATION_QUERY_LIMITS.responseBytes) {
    if (selected.length <= 1)
      throw new HoraeError(
        'NAVIGATION_QUERY_ITEM_TOO_LARGE',
        'A complete navigation result exceeds the response byte limit.',
      );
    selected.pop();
  }
  return page() as NavigationIndexPage;
}
