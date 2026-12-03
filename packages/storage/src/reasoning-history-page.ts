import type { Store } from './store.js';
import type { ReasoningWorkUnit } from '../../contracts/src/reasoning-assist.js';
import {
  REASONING_NAVIGATION_FIELDS,
  type StoredReasoningNavigation,
} from './reasoning-navigation-fields.js';

export const RETURNED_REASONING_REPORT =
  "kind='reasoning-work-unit' AND json_extract(json,'$.state')='RETURNED' AND json_extract(json,'$.dialogue.reportArtifactHash') IS NOT NULL";
export const ISSUED_DIRECTED_REPORT =
  "kind='reasoning-work-unit' AND json_extract(json,'$.state')='RETURNED' AND json_extract(json,'$.dialogue.directed.issuedTurnId') IS NOT NULL AND COALESCE(json_extract(json,'$.dialogue.deliveredTurnId'),'')=''";

export function returnedReasoningReportIds(
  store: Pick<Store, 'db'>,
  taskId: string,
  runId: string,
  scopeId: string,
) {
  return store.db
    .prepare(
      `SELECT id FROM records WHERE ${RETURNED_REASONING_REPORT}
    AND json_extract(json,'$.taskId')=? AND json_extract(json,'$.sourceRunId')=?
    AND COALESCE(json_extract(json,'$.consumer.scopeId'),'root')=?
    ORDER BY json_extract(json,'$.createdSequence'),id`,
    )
    .all(taskId, runId, scopeId) as Array<{ id: string }>;
}

export function issuedDirectedReport(
  store: Pick<Store, 'db' | 'getRecord'>,
  taskId: string,
  turnId: string,
) {
  const row = store.db
    .prepare(
      `SELECT id FROM records WHERE ${ISSUED_DIRECTED_REPORT}
    AND json_extract(json,'$.taskId')=? AND json_extract(json,'$.dialogue.directed.issuedTurnId')=?
    ORDER BY id LIMIT 1`,
    )
    .get(taskId, turnId) as { id: string } | undefined;
  return row && store.getRecord<ReasoningWorkUnit>('reasoning-work-unit', row.id);
}

export function hasReasoningTriggers(store: Pick<Store, 'db'>, taskId: string) {
  return !!store.db
    .prepare(
      "SELECT 1 FROM records WHERE kind='reasoning-auto-trigger' AND json_extract(json,'$.taskId')=? LIMIT 1",
    )
    .get(taskId);
}

export function reasoningCurrentKey(taskId: string, scopeId = 'root') {
  return scopeId === 'root' ? taskId : JSON.stringify([taskId, scopeId]);
}

/** Existing root pointers use the plain task id; scoped pointers use a JSON tuple of two strings. */
export function selectedReasoningPointers(store: Pick<Store, 'db'>, taskId: string) {
  const tuple = JSON.stringify([taskId]).slice(0, -1);
  // Comma and hyphen are adjacent under the records key's binary collation.
  const rows = store.db
    .prepare(
      `
    SELECT id, json_extract(json,'$.workUnitId') AS workUnitId FROM records
      WHERE kind='reasoning-current' AND id=?
    UNION ALL
    SELECT id, json_extract(json,'$.workUnitId') AS workUnitId FROM records
      WHERE kind='reasoning-current' AND id>=? AND id<?
    ORDER BY workUnitId
  `,
    )
    .all(taskId, tuple + ',', tuple + '-') as Array<{ id: string; workUnitId: string | null }>;
  return rows.filter((row): row is { id: string; workUnitId: string } => !!row.workUnitId);
}

/** Retrieve one task's page in the order used by both the public list and the desktop index. */
export function reasoningHistoryPage(
  store: Pick<Store, 'db'>,
  taskId: string,
  offset: number,
  limit: number,
  latestPage = false,
) {
  return readReasoningPage<ReasoningWorkUnit>(store, taskId, offset, limit, latestPage, 'json');
}

const navigationSnapshots = new WeakMap<
  Store['db'],
  {
    key: string;
    local: number;
    external: number;
    page: ReturnType<typeof readReasoningPage<StoredReasoningNavigation>>;
  }
>();

export function reasoningNavigationPage(
  store: Pick<Store, 'db'>,
  taskId: string,
  offset: number,
  limit: number,
  latestPage = false,
) {
  const read = () =>
    readReasoningPage<StoredReasoningNavigation>(
      store,
      taskId,
      offset,
      limit,
      latestPage,
      REASONING_NAVIGATION_FIELDS,
    );
  // Uncommitted reads (including savepoints) must never populate or reuse a committed view.
  if (store.db.inTransaction) return read();
  const key = JSON.stringify([taskId, offset, limit, latestPage]);
  const { local, external } = store.db
    .prepare('SELECT total_changes() AS local, data_version AS external FROM pragma_data_version')
    .get() as { local: number; external: number };
  const old = navigationSnapshots.get(store.db);
  if (old?.key === key && old.local === local && old.external === external) return old.page;
  const page = read();
  navigationSnapshots.set(store.db, { key, local, external, page });
  return page;
}

function readReasoningPage<T>(
  store: Pick<Store, 'db'>,
  taskId: string,
  offset: number,
  limit: number,
  latestPage: boolean,
  fields: string,
) {
  const where = "FROM records WHERE kind='reasoning-work-unit' AND json_extract(json,'$.taskId')=?";
  const sequence = "json_extract(json,'$.createdSequence')";
  return store.db.transaction(() => {
    const { total } = store.db.prepare('SELECT COUNT(*) AS total ' + where).get(taskId) as {
      total: number;
    };
    if (latestPage) offset = Math.floor(Math.max(0, total - 1) / limit) * limit;
    const rows = store.db
      .prepare(
        'SELECT id,' +
          fields +
          ' AS pageItem ' +
          where +
          ' ORDER BY ' +
          sequence +
          ',id LIMIT ? OFFSET ?',
      )
      .all(taskId, limit, offset) as Array<{ id: string; pageItem: string }>;
    const nextOffset = offset + rows.length < total ? offset + limit : null;
    const latestId = !total
      ? null
      : !nextOffset && rows.length
        ? rows.at(-1)!.id
        : (
            store.db
              .prepare('SELECT id ' + where + ' ORDER BY ' + sequence + ' DESC,id DESC LIMIT 1')
              .get(taskId) as { id: string }
          ).id;
    return {
      units: rows.map(({ pageItem }) => JSON.parse(pageItem) as T),
      total,
      offset,
      nextOffset,
      latestId,
    };
  })();
}
