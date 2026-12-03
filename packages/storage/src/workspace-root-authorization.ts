import type { Store } from './store.js';

export const RESTORED_WORKSPACE_ROOTS = 'workspace-publication-root-revalidation';
type DatabasePort = Pick<Store, 'db'>;

export function restoredWorkspaceRoots(store: DatabasePort): Record<string, true> {
  const row = store.db
    .prepare('SELECT json FROM metadata WHERE key=?')
    .get(RESTORED_WORKSPACE_ROOTS) as { json: string } | undefined;
  const value = row ? JSON.parse(row.json) : {};
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.entries(value).some(([id, flag]) => !id || id.length > 128 || flag !== true)
  )
    throw new Error('UNREADABLE_RESTORED_WORKSPACE_ROOTS');
  return value;
}

/** A restored data directory does not inherit permission to mutate external source directories. */
export function fenceRestoredWorkspaceRoots(store: Pick<Store, 'db' | 'listRecords'>): void {
  const values = restoredWorkspaceRoots(store);
  for (const workspace of store.listRecords<{ id: string; rootPath?: string }>('user-workspace'))
    if (workspace.rootPath) values[workspace.id] = true;
  if (!Object.keys(values).length) return;
  store.db
    .prepare(
      'INSERT INTO metadata(key,json) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET json=excluded.json',
    )
    .run(RESTORED_WORKSPACE_ROOTS, JSON.stringify(values));
}

/** Trusted explicit workspace re-enable only; ordinary startup and recovery never clear this fence. */
export function confirmRestoredWorkspaceRoot(store: DatabasePort, workspaceId: string): void {
  const values = restoredWorkspaceRoots(store);
  if (!values[workspaceId]) return;
  delete values[workspaceId];
  store.db
    .prepare('UPDATE metadata SET json=? WHERE key=?')
    .run(JSON.stringify(values), RESTORED_WORKSPACE_ROOTS);
}
