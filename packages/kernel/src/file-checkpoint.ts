import { z } from 'zod';
import { ProjectPathSchema, ProjectManifestSchema } from '../../contracts/src/project.js';
import {
  WorkspaceRevisionSchema,
  WorkspaceToolResultSchema,
  type WorkspaceRevision,
} from '../../contracts/src/workspace.js';
import {
  UserToolReceiptSchema,
  type UserToolRequest,
  type UserWorkspace,
} from '../../contracts/src/user-task.js';
import type { ArtifactStore } from '../../storage/src/index.js';
import type { FileRequirements } from './file-requirements.js';

export const FileCheckpointSchema = z.strictObject({
  targets: z
    .array(
      z.strictObject({
        path: ProjectPathSchema.nullable(),
        state: z.enum([
          'confirmed',
          'unverified',
          'changed',
          'content_mismatch',
          'present_without_receipt',
        ]),
      }),
    )
    .min(1)
    .max(12),
  exactContentRequired: z.boolean(),
  exclusivePaths: z.literal(true).optional(),
});
export type FileCheckpoint = z.infer<typeof FileCheckpointSchema>;

// Reconstruct from immutable receipts and the current workspace head, independent
// of transcript pagination, compaction and the model's completion claims.
export function fileCheckpoint(
  artifacts: Pick<ArtifactStore, 'read'>,
  workspace: UserWorkspace,
  requirements: FileRequirements,
  tools: UserToolRequest[],
  current?: WorkspaceRevision,
) {
  const wanted = new Set(requirements.paths);
  const writes = tools.filter((r) => r.call.name === 'workspace.edit');
  const recorded = new Map<string, string | null>();
  let unexpected = false;
  const read = (hash: string): unknown => JSON.parse(artifacts.read(hash).toString('utf8'));
  for (const r of writes) {
    if (
      r.state !== 'SUCCEEDED' ||
      r.resultStatus !== 'OK' ||
      r.workspaceId !== workspace.id ||
      !r.receiptArtifactHash ||
      !r.resultArtifactHash
    ) {
      unexpected = true;
      continue;
    }
    const receipt = UserToolReceiptSchema.parse(read(r.receiptArtifactHash));
    if (
      !('snapshotId' in receipt) ||
      receipt.executorVersion !== 'workspace-v1' ||
      receipt.requestId !== r.id ||
      receipt.attemptId !== r.attemptId ||
      receipt.argsHash !== r.argsHash ||
      receipt.workspaceId !== workspace.id ||
      receipt.revisionHash !== r.revisionHash ||
      receipt.manifestHash !== r.manifestHash ||
      receipt.snapshotId !== r.snapshotId ||
      receipt.resultArtifactHash !== r.resultArtifactHash
    ) {
      unexpected = true;
      continue;
    }
    const result = WorkspaceToolResultSchema.parse(read(receipt.resultArtifactHash));
    if (
      result.status !== 'OK' ||
      result.workspaceId !== workspace.id ||
      result.revisionHash !== r.revisionHash ||
      result.payload.kind !== 'edit'
    ) {
      unexpected = true;
      continue;
    }
    for (const change of result.payload.changes) {
      if (wanted.size && !wanted.has(change.path)) unexpected = true;
      recorded.set(change.path, change.afterHash);
    }
  }
  const head = current ?? WorkspaceRevisionSchema.parse(read(workspace.revisionHash));
  const entries = new Map<string, string>();
  if (head.workspaceId === workspace.id && head.sequence === workspace.sequence) {
    const manifest = ProjectManifestSchema.parse(read(head.project.manifestHash));
    for (const item of manifest.entries)
      if (wanted.has(item.path) || recorded.has(item.path))
        entries.set(item.path, item.artifactHash);
  } else unexpected = true;
  const state = (path: string): FileCheckpoint['targets'][number]['state'] => {
    if (!recorded.has(path)) return entries.has(path) ? 'present_without_receipt' : 'unverified';
    const digest = recorded.get(path);
    if (!digest || digest !== entries.get(path)) return 'changed';
    return requirements.expected && requirements.expected !== digest
      ? 'content_mismatch'
      : 'confirmed';
  };
  const targets: FileCheckpoint['targets'] = requirements.paths.length
    ? requirements.paths.map((path) => ({ path, state: state(path) }))
    : [
        {
          path: null,
          state: [...recorded.keys()].some((path) => state(path) === 'confirmed')
            ? 'confirmed'
            : recorded.size
              ? 'changed'
              : 'unverified',
        },
      ];
  const checkpoint: FileCheckpoint = {
    targets,
    exactContentRequired: !!requirements.expected,
    ...(requirements.exclusivePaths && { exclusivePaths: true as const }),
  };
  return { checkpoint, unexpected, writes };
}
