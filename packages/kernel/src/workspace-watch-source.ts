import { HoraeError, type Task } from '../../contracts/src/index.js';
import type { UserWorkspace } from '../../contracts/src/user-task-commands.js';
import {
  MAX_WORKSPACE_WATCH_CHANGES,
  WorkspaceWatchInputSchema,
  type WorkspaceFileChange,
  type WorkspaceWatchSource,
} from '../../contracts/src/workspace-watch.js';
import { loadProjectManifest, projectPathExclusion } from '../../projects/src/index.js';
import type { Store } from '../../storage/src/index.js';
import { restoredWorkspaceRoots } from '../../storage/src/workspace-root-authorization.js';
import { loadWorkspaceRevision } from '../../workspaces/src/index.js';
import { diff } from '../../workspaces/src/manifest.js';

export function workspaceWatchSource(store: Store, raw: unknown): WorkspaceWatchSource {
  const { taskId, path, afterRevision } = WorkspaceWatchInputSchema.parse(raw);
  const task = store.getRecord<Task>('task', taskId);
  const workspace = store.getRecord<UserWorkspace>('user-workspace', taskId);
  if (!task || !store.getRecord('user-root', taskId))
    throw new HoraeError('SESSION_NOT_FOUND', 'The session is unavailable.');
  if (
    task.status === 'CANCELLED' ||
    workspace?.state !== 'ACTIVE' ||
    workspace.authorizationVersion !== task.authorizationVersion ||
    restoredWorkspaceRoots(store)[workspace.id]
  )
    throw new HoraeError('WORKSPACE_WATCH_DENIED', 'An authorized workspace is required.');
  if (path && projectPathExclusion(path))
    throw new HoraeError('WORKSPACE_WATCH_DENIED', 'The selected path is excluded.');

  const roots = workspace.rootPath
    ? [
        { prefix: '', directory: workspace.rootPath },
        ...(workspace.roots ?? []).map(({ alias, path }) => ({ prefix: alias, directory: path })),
      ]
    : [];
  let changes: WorkspaceFileChange[] | null = [];
  if (!roots.length && afterRevision && afterRevision !== workspace.revisionHash) {
    const current = loadWorkspaceRevision(store.dataDir, workspace.revisionHash);
    const prior = loadWorkspaceRevision(store.dataDir, afterRevision);
    if (current.workspaceId !== workspace.id || prior.workspaceId !== workspace.id)
      throw new HoraeError('WORKSPACE_WATCH_CHANGED', 'The workspace binding changed.');
    const before = loadProjectManifest(store.dataDir, prior.project);
    const after = loadProjectManifest(store.dataDir, current.project);
    for (const { path: name, beforeHash, afterHash } of diff(before, after)) {
      if (projectPathExclusion(name) || (path && name !== path && !name.startsWith(path + '/')))
        continue;
      changes.push({
        path: name,
        kind: beforeHash === null ? 'added' : afterHash === null ? 'removed' : 'modified',
      });
      if (changes.length > MAX_WORKSPACE_WATCH_CHANGES) {
        changes = null;
        break;
      }
    }
  }
  return {
    workspaceId: workspace.id,
    authorizationVersion: task.authorizationVersion,
    revisionHash: workspace.revisionHash,
    roots,
    changes,
  };
}
