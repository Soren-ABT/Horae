import { HoraeError } from '../../contracts/src/index.js';
import {
  WorkspaceLanguageSourceSchema,
  type WorkspaceLanguageSource,
} from '../../contracts/src/workspace-language.js';
import type { KernelClient } from '../../kernel/src/index.js';
import { loadProjectManifest } from '../../projects/src/index.js';
import { loadWorkspaceRevision } from '../../workspaces/src/index.js';

export async function resolveWorkspaceSource(
  kernel: Pick<KernelClient, 'request'>,
  taskId: string,
  revisionHash?: string,
): Promise<WorkspaceLanguageSource> {
  return WorkspaceLanguageSourceSchema.parse(
    await kernel.request('control.workspaceLanguageSource', {
      taskId,
      ...(revisionHash !== undefined && { revisionHash }),
    }),
  );
}

export async function assertWorkspaceSource(
  kernel: Pick<KernelClient, 'request'>,
  taskId: string,
  source: WorkspaceLanguageSource,
): Promise<void> {
  const current = await resolveWorkspaceSource(kernel, taskId, source.revisionHash);
  if (current.authorizationVersion !== source.authorizationVersion || current.kind !== source.kind)
    throw new HoraeError('WORKSPACE_LANGUAGE_CHANGED', 'Workspace authorization changed');
}

export function workspaceSourceManifest(dataDir: string, source: WorkspaceLanguageSource) {
  const summary =
    source.kind === 'PROJECT'
      ? source.project
      : loadWorkspaceRevision(dataDir, source.revisionHash).project;
  return loadProjectManifest(dataDir, summary);
}
