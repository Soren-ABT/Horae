import { randomUUID } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import type { Task } from '../../contracts/src/index.js';
import type { TaskView } from '../../contracts/src/task-view.js';
import {
  EnableUserWorkspaceInputSchema,
  type UserWorkspace,
  type UserProjectGrant,
  type UserTaskRoot,
} from '../../contracts/src/user-task.js';
import type { ProjectSnapshotSummary } from '../../contracts/src/project.js';
import type { WorkspaceRevision } from '../../contracts/src/workspace.js';
import { createWorkspaceRevision } from '../../workspaces/src/index.js';
interface WorkspaceEnableRecords {
  getRecord<T>(kind: 'project-source', id: string): T | undefined;
  putRecord(kind: 'user-workspace' | 'workspace-revision', id: string, value: unknown): void;
}
export interface WorkspaceEnablePort {
  task(id: string): Task;
  projectGrant(id: string): UserProjectGrant | null;
  userRoot(id: string): UserTaskRoot;
  fence(task: Task, input: { ownerEpoch: number; expectedRevision?: number }): void;
  fail(code: string, message: string): never;
  workspace(id: string): UserWorkspace | null;
  projectSummary(id: string): ProjectSnapshotSummary;
  workspaceRevision(hash: string): WorkspaceRevision;
  workspaceAuthorizationChanged(task: Task, reason: string): void;
  workspaceBudget(id: string): Pick<UserWorkspace, 'writtenBytesUsed' | 'writtenBytesReserved'>;
  reauthorize(workspaceId: string): void;
  save(task: Task, type: string, detail: unknown): void;
  view(id: string): TaskView;
}
/** Owns creation/re-enablement of the exact immutable workspace and its explicit root bindings.
 * The caller retains parse, owner transaction and publication recovery boundaries. */
export class UserWorkspaceEnableAuthority {
  constructor(
    private records: WorkspaceEnableRecords,
    private dataDir: string,
    private port: WorkspaceEnablePort,
  ) {}
  enable(
    input: ReturnType<typeof EnableUserWorkspaceInputSchema.parse>,
    directIfMissing = false,
  ): TaskView {
    const task = this.port.task(input.taskId),
      grant = this.port.projectGrant(task.id);
    this.port.userRoot(task.id);
    this.port.fence(task, {
      ownerEpoch: task.ownerEpoch,
      expectedRevision: input.expectedRevision,
    });
    const previous = this.port.workspace(task.id);
    if (directIfMissing && (previous || grant?.state !== 'ACTIVE')) return this.port.view(task.id);
    if (['CANCELLED', 'ACCEPTED'].includes(task.status))
      this.port.fail('TASK_STOPPED', 'Closed task cannot enable edits');
    if (!grant || grant.state !== 'ACTIVE')
      this.port.fail('PROJECT_NOT_BOUND', 'Bind a project before creating its working copy');
    if (previous?.state === 'ACTIVE')
      this.port.fail('WORKSPACE_EXISTS', 'A working copy is already active');
    const summary = this.port.projectSummary(grant.snapshotId);
    const id =
      previous?.baseManifestHash === summary.manifestHash && previous.baseSnapshotId === summary.id
        ? previous.id
        : randomUUID();
    const sourceCandidate = this.records.getRecord<{ sourceRoot: string }>(
      'project-source',
      summary.id,
    )?.sourceRoot;
    const sourceRoot =
      sourceCandidate && existsSync(sourceCandidate) && statSync(sourceCandidate).isDirectory()
        ? sourceCandidate
        : undefined;
    if (directIfMissing && !sourceRoot) return this.port.view(task.id);
    const initial =
      previous?.id === id
        ? {
            revisionHash: previous.revisionHash,
            revision: this.port.workspaceRevision(previous.revisionHash),
          }
        : createWorkspaceRevision(this.dataDir, id, summary, sourceRoot, summary.roots);
    this.port.workspaceAuthorizationChanged(task, 'WORKSPACE_ENABLED');
    task.allowedCapabilities = [
      ...new Set([
        ...task.allowedCapabilities,
        'workspace.list',
        'workspace.read',
        'workspace.search',
        'workspace.edit',
      ]),
    ];
    const workspace: UserWorkspace = {
      id,
      taskId: task.id,
      baseSnapshotId: summary.id,
      baseManifestHash: summary.manifestHash,
      ...(sourceRoot ? { rootPath: sourceRoot } : {}),
      ...(initial.revision.roots ? { roots: initial.revision.roots } : {}),
      revisionHash: initial.revisionHash,
      initialRevisionHash:
        previous?.id === id ? previous.initialRevisionHash : initial.revisionHash,
      sequence: initial.revision.sequence,
      state: 'ACTIVE',
      authorizationVersion: task.authorizationVersion,
      ...this.port.workspaceBudget(task.id),
      review: null,
    };
    this.records.putRecord('user-workspace', task.id, workspace);
    this.records.putRecord('workspace-revision', initial.revisionHash, {
      taskId: task.id,
      workspaceId: id,
      revisionHash: initial.revisionHash,
    });
    this.port.reauthorize(workspace.id);
    this.port.save(task, 'UserWorkspaceEnabled', {
      workspaceId: id,
      revisionHash: initial.revisionHash,
    });
    return this.port.view(task.id);
  }
}
