import { HoraeError, type Task } from '../../contracts/src/index.js';
import { ProjectSnapshotSummarySchema } from '../../contracts/src/project.js';
import type { UserProjectGrant, UserWorkspace } from '../../contracts/src/user-task-commands.js';
import {
  WorkspaceLanguageSourceInputSchema,
  type WorkspaceLanguageSource,
} from '../../contracts/src/workspace-language.js';
import type { Store } from '../../storage/src/index.js';

export function workspaceLanguageSource(
  store: Pick<Store, 'getRecord'>,
  raw: unknown,
): WorkspaceLanguageSource {
  const { taskId, revisionHash } = WorkspaceLanguageSourceInputSchema.parse(raw);
  const task = store.getRecord<Task>('task', taskId);
  if (!task || !store.getRecord('user-root', taskId))
    throw new HoraeError('SESSION_NOT_FOUND', 'The session is unavailable');
  const workspace = store.getRecord<UserWorkspace>('user-workspace', taskId);
  const grant = store.getRecord<UserProjectGrant>('user-project-grant', taskId);
  let source: WorkspaceLanguageSource | null = null;
  if (
    workspace?.state === 'ACTIVE' &&
    workspace.authorizationVersion === task.authorizationVersion
  ) {
    source = {
      kind: 'WORKSPACE',
      revisionHash: workspace.revisionHash,
      authorizationVersion: task.authorizationVersion,
    };
  } else if (
    grant?.state === 'ACTIVE' &&
    grant.authorizationVersion === task.authorizationVersion
  ) {
    const registered = store.getRecord('project-snapshot', grant.snapshotId);
    const project = ProjectSnapshotSummarySchema.safeParse(registered);
    if (project.success && project.data.manifestHash === grant.manifestHash)
      source = {
        kind: 'PROJECT',
        project: project.data,
        revisionHash: grant.manifestHash,
        authorizationVersion: task.authorizationVersion,
      };
  }
  if (!source)
    throw new HoraeError('WORKSPACE_LANGUAGE_NOT_FOUND', 'No authorized source snapshot exists');
  if (revisionHash !== undefined && revisionHash !== source.revisionHash)
    throw new HoraeError(
      'WORKSPACE_LANGUAGE_CHANGED',
      'The workspace revision changed before analysis',
    );
  return source;
}
