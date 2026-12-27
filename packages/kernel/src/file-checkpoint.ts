import { z } from 'zod';
import { FileTargetsSchema } from '../../contracts/src/file-delivery.js';
import { ProjectManifestSchema } from '../../contracts/src/project.js';
import { WorkspaceRevisionSchema, type WorkspaceRevision } from '../../contracts/src/workspace.js';
import { type UserToolRequest, type UserWorkspace } from '../../contracts/src/user-task.js';
import type { ArtifactStore } from '../../storage/src/index.js';
import type { FileRequirements } from './file-requirements.js';
import { confirmedEdit, recordedEditResult } from './edit-replay.js';

export const FileCheckpointSchema = z.strictObject({
  targets: FileTargetsSchema,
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
  const writes: UserToolRequest[] = [];
  const refused = new Set<string>();
  const created = new Set<string>();
  const recorded = new Map<string, string | null>();
  let unexpected = false;
  const read = (hash: string): unknown => JSON.parse(artifacts.read(hash).toString('utf8'));
  for (const r of tools) {
    if (r.call.name !== 'workspace.edit') continue;
    if (
      r.workspaceId === workspace.id &&
      (refusedBeforeDispatch(r, requirements) || rejectedEditBase(artifacts, r, workspace.id))
    ) {
      refused.add(r.id);
      continue;
    }
    const proof = confirmedEdit(artifacts, r, workspace.id);
    if (!proof) {
      unexpected = true;
      continue;
    }
    writes.push(r);
    for (const change of proof.changes) {
      if (wanted.size && !wanted.has(change.path)) unexpected = true;
      if (
        !recorded.has(change.path) &&
        change.beforeHash === null &&
        change.afterHash &&
        r.call.arguments.edits.some(
          (e) => e.path === change.path && (e.op === 'create' || e.op === 'copy'),
        )
      ) {
        created.add(change.path);
      } else if (!change.afterHash || recorded.get(change.path) !== change.beforeHash) {
        created.delete(change.path);
      }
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
    if (requirements.createPaths?.includes(path) && !created.has(path)) return 'changed';
    return requirements.expected && requirements.expected !== digest
      ? 'content_mismatch'
      : 'confirmed';
  };
  function target(path: string): FileCheckpoint['targets'][number] {
    const status = state(path);
    if (
      !unexpected &&
      status === 'content_mismatch' &&
      created.has(path) &&
      requirements.exactText
    ) {
      const actual = artifacts.read(entries.get(path)!);
      const literal = Buffer.from(requirements.exactText);
      if (actual.length < literal.length && literal.subarray(0, actual.length).equals(actual))
        return { path, state: status, appendOnly: true };
    }
    return { path, state: status };
  }
  const paths =
    requirements.standalone &&
    !requirements.paths.length &&
    requirements.exclusivePaths &&
    recorded.size === 1 &&
    created.size === 1
      ? [...created]
      : requirements.paths;
  const targets: FileCheckpoint['targets'] = paths.length
    ? paths.map(target)
    : [
        {
          path: null,
          state: [...recorded.keys()].some(
            (path) =>
              (!requirements.standalone || created.has(path)) && state(path) === 'confirmed',
          )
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
  return { checkpoint, unexpected, writes, refused };
}

function rejectedEditBase(
  artifacts: Pick<ArtifactStore, 'read'>,
  r: UserToolRequest,
  workspaceId: string,
) {
  if (
    r.call.name !== 'workspace.edit' ||
    r.state !== 'FAILED' ||
    r.reason !== 'WORKSPACE_REVISION_CONFLICT' ||
    r.resultStatus !== 'CONFLICT' ||
    !r.revisionHash ||
    r.call.arguments.expectedRevisionHash === r.revisionHash
  )
    return false;
  const result =
    r.workspaceId === workspaceId ? recordedEditResult(artifacts, r, false) : undefined;
  return (
    result?.payload.kind === 'error' &&
    result.payload.code === r.reason &&
    result.scannedBytes === 0
  );
}

function refusedBeforeDispatch(r: UserToolRequest, requirements: FileRequirements) {
  if (
    r.state !== 'FAILED' ||
    r.attempt !== 0 ||
    r.attemptId ||
    r.resultArtifactHash ||
    r.receiptArtifactHash ||
    r.resultStatus
  )
    return false;
  if (r.reason === 'FILE_EXACT_CONTENT_MISMATCH') return !!requirements.expected;
  if (r.reason === 'FILE_READ_REQUIRED') return true;
  if (r.reason === 'FILE_CREATE_CONFLICT')
    return !!(requirements.createPaths?.length || requirements.standalone);
  return (
    r.reason === 'FILE_OUTSIDE_REQUESTED_TARGETS' &&
    !!(requirements.exclusivePaths || requirements.expected)
  );
}
