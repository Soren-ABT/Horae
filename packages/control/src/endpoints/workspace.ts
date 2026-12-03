import { z } from 'zod';
import { KernelClient, type TaskView } from '../../../kernel/src/index.js';
import {
  BindUserProjectInputSchema,
  RevokeUserProjectInputSchema,
  GetProjectSnapshotInputSchema,
  AddUserWorkspaceRootInputSchema,
  EnableUserWorkspaceInputSchema,
  RevokeUserWorkspaceInputSchema,
  ReviewUserWorkspaceInputSchema,
  GetUserWorkspaceInputSchema,
  GetUserWorkspaceFileInputSchema,
} from '../../../contracts/src/user-task.js';
import {
  ProjectSnapshotSummarySchema,
  type ProjectSnapshotSummary,
} from '../../../contracts/src/project.js';
import { importProjectSnapshot } from '../../../projects/src/index.js';
import {
  ListChangeSetsInputSchema,
  RevertChangeSetInputSchema,
  RevisionFileInputSchema,
  type RevertChangeSetView,
} from '../../../contracts/src/review.js';
import { StorageBreakdownInputSchema } from '../../../contracts/src/storage-breakdown.js';
import { ListActivityInputSchema } from '../../../contracts/src/activity.js';
import { RewindSessionTargetSchema } from '../../../contracts/src/session-rewind.js';
import type { SessionRewindResult } from '../../../contracts/src/session-api.js';
import type { Identity, Applied, Receipt } from '../endpoint-types.js';
export interface WorkspacePorts {
  client: Pick<KernelClient, 'request'>;
  receipt: (identity: Identity) => Promise<Receipt>;
  changed: () => void;
  projectImports: Map<string, { hash: string; work: Promise<ProjectSnapshotSummary> }>;
  dataDir: string;
  running: () => void;
  abortCommitted: (method: 'desktop.cancelTask' | 'desktop.reviseTask', view: TaskView) => void;
}
async function handleListChangeSets(ports: WorkspacePorts, raw: unknown): Promise<unknown> {
  return ports.client.request('control.changeSets', ListChangeSetsInputSchema.parse(raw));
}
async function handleGetRevisionFile(ports: WorkspacePorts, raw: unknown): Promise<unknown> {
  return ports.client.request('control.revisionFile', RevisionFileInputSchema.parse(raw));
}
async function handleListActivity(ports: WorkspacePorts, raw: unknown): Promise<unknown> {
  return ports.client.request('control.activity', ListActivityInputSchema.parse(raw));
}
async function handleGetStorageBreakdown(ports: WorkspacePorts, raw: unknown): Promise<unknown> {
  return ports.client.request('control.storageBreakdown', StorageBreakdownInputSchema.parse(raw));
}
async function handleRevertChangeSet(
  ports: WorkspacePorts,
  raw: unknown,
  identity: Identity | undefined,
): Promise<unknown> {
  const input = RevertChangeSetInputSchema.parse(raw);
  let view: RevertChangeSetView;
  try {
    const result = await ports.client.request<Applied<RevertChangeSetView>>(
      'control.changeSetRevert',
      { ...identity!, input },
    );
    view = result.result;
  } catch (error) {
    // A lost response is not proof the write failed: the receipt returns the
    // first result instead of undoing twice.
    const prior = await ports.receipt(identity!).catch(() => ({
      found: false as const,
    }));
    if (!prior.found) throw error;
    view = prior.result as RevertChangeSetView;
  }
  ports.changed();
  return view;
}
async function handleImportProjectSnapshot(
  ports: WorkspacePorts,
  raw: unknown,
  identity: Identity | undefined,
): Promise<unknown> {
  const input = z.strictObject({ rootPath: z.string().min(3).max(32768) }).parse(raw);
  const existing = ports.projectImports.get(identity!.id);
  if (existing) {
    if (existing.hash !== identity!.hash) throw new Error('CONTROL_ID_CONFLICT');
    return existing.work;
  }
  const work = (async () => {
    const imported = await importProjectSnapshot(ports.dataDir, input.rootPath);
    ports.running();
    const result = await ports.client.request<Applied<ProjectSnapshotSummary>>(
      'control.projectRegister',
      {
        ...identity!,
        input: imported,
      },
    );
    ports.changed();
    return ProjectSnapshotSummarySchema.parse(result.result);
  })().finally(() => ports.projectImports.delete(identity!.id));
  ports.projectImports.set(identity!.id, { hash: identity!.hash, work });
  return work;
}
async function handleProjectSnapshot(ports: WorkspacePorts, raw: unknown): Promise<unknown> {
  return ports.client.request('control.projectGet', GetProjectSnapshotInputSchema.parse(raw));
}
async function handleUserWorkspace(ports: WorkspacePorts, raw: unknown): Promise<unknown> {
  return ports.client.request('control.userWorkspaceGet', GetUserWorkspaceInputSchema.parse(raw));
}
async function handleUserWorkspaceFile(ports: WorkspacePorts, raw: unknown): Promise<unknown> {
  return ports.client.request(
    'control.userWorkspaceFile',
    GetUserWorkspaceFileInputSchema.parse(raw),
  );
}
async function handleEnableUserWorkspace(
  ports: WorkspacePorts,
  method:
    | 'desktop.enableUserWorkspace'
    | 'desktop.addUserWorkspaceRoot'
    | 'desktop.revokeUserWorkspace'
    | 'desktop.reviewUserWorkspace',
  raw: unknown,
  identity: Identity | undefined,
): Promise<unknown> {
  const input =
    method === 'desktop.enableUserWorkspace'
      ? EnableUserWorkspaceInputSchema.parse(raw)
      : method === 'desktop.addUserWorkspaceRoot'
        ? AddUserWorkspaceRootInputSchema.parse(raw)
        : method === 'desktop.revokeUserWorkspace'
          ? RevokeUserWorkspaceInputSchema.parse(raw)
          : ReviewUserWorkspaceInputSchema.parse(raw);
  const target =
    method === 'desktop.enableUserWorkspace'
      ? 'control.userEnableWorkspace'
      : method === 'desktop.addUserWorkspaceRoot'
        ? 'control.userAddWorkspaceRoot'
        : method === 'desktop.revokeUserWorkspace'
          ? 'control.userRevokeWorkspace'
          : 'control.userReviewWorkspace';
  try {
    const result = await ports.client.request<Applied<TaskView>>(target, {
      ...identity!,
      input,
    });
    ports.abortCommitted('desktop.reviseTask', result.result);
    ports.changed();
    return result.result;
  } catch (error) {
    const prior = await ports.receipt(identity!).catch(() => ({
      found: false as const,
    }));
    if (prior.found) {
      ports.abortCommitted('desktop.reviseTask', prior.result as TaskView);
      ports.changed();
      return prior.result;
    }
    throw error;
  }
}
async function handleBindUserProject(
  ports: WorkspacePorts,
  method: 'desktop.bindUserProject' | 'desktop.revokeUserProject',
  raw: unknown,
  identity: Identity | undefined,
): Promise<unknown> {
  const input =
    method === 'desktop.bindUserProject'
      ? BindUserProjectInputSchema.parse(raw)
      : RevokeUserProjectInputSchema.parse(raw);
  try {
    const result = await ports.client.request<Applied<TaskView>>(
      method === 'desktop.bindUserProject'
        ? 'control.userBindProject'
        : 'control.userRevokeProject',
      { ...identity!, input },
    );
    ports.abortCommitted('desktop.reviseTask', result.result);
    ports.changed();
    return result.result;
  } catch (error) {
    const prior = await ports.receipt(identity!).catch(() => ({
      found: false as const,
    }));
    if (prior.found) {
      ports.abortCommitted('desktop.reviseTask', prior.result as TaskView);
      ports.changed();
      return prior.result;
    }
    throw error;
  }
}
export const WorkspaceEndpoints = {
  'desktop.rewindSession': async (
    ports: WorkspacePorts,
    raw: unknown,
    identity: Identity | undefined,
  ) => {
    const input = RewindSessionTargetSchema.parse(raw);
    const result = await ports.client.request<Applied<SessionRewindResult>>(
      'control.rewindSession',
      { ...identity!, input, taskId: input.taskId },
    );
    ports.changed();
    return result.result;
  },
  'desktop.listChangeSets': handleListChangeSets,
  'desktop.getRevisionFile': handleGetRevisionFile,
  'desktop.listActivity': handleListActivity,
  'desktop.getStorageBreakdown': handleGetStorageBreakdown,
  'desktop.revertChangeSet': handleRevertChangeSet,
  'desktop.importProjectSnapshot': handleImportProjectSnapshot,
  'desktop.projectSnapshot': handleProjectSnapshot,
  'desktop.userWorkspace': handleUserWorkspace,
  'desktop.userWorkspaceFile': handleUserWorkspaceFile,
  'desktop.enableUserWorkspace': (
    ports: WorkspacePorts,
    raw: unknown,
    identity: Identity | undefined,
  ) => handleEnableUserWorkspace(ports, 'desktop.enableUserWorkspace', raw, identity),
  'desktop.addUserWorkspaceRoot': (
    ports: WorkspacePorts,
    raw: unknown,
    identity: Identity | undefined,
  ) => handleEnableUserWorkspace(ports, 'desktop.addUserWorkspaceRoot', raw, identity),
  'desktop.revokeUserWorkspace': (
    ports: WorkspacePorts,
    raw: unknown,
    identity: Identity | undefined,
  ) => handleEnableUserWorkspace(ports, 'desktop.revokeUserWorkspace', raw, identity),
  'desktop.reviewUserWorkspace': (
    ports: WorkspacePorts,
    raw: unknown,
    identity: Identity | undefined,
  ) => handleEnableUserWorkspace(ports, 'desktop.reviewUserWorkspace', raw, identity),
  'desktop.bindUserProject': (
    ports: WorkspacePorts,
    raw: unknown,
    identity: Identity | undefined,
  ) => handleBindUserProject(ports, 'desktop.bindUserProject', raw, identity),
  'desktop.revokeUserProject': (
    ports: WorkspacePorts,
    raw: unknown,
    identity: Identity | undefined,
  ) => handleBindUserProject(ports, 'desktop.revokeUserProject', raw, identity),
};
