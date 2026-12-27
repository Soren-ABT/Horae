import { createHash } from 'node:crypto';
import type { ArtifactStore } from '../../storage/src/index.js';
import { projectEntry, type ProjectManifest } from '../../contracts/src/project.js';
import type { WorkspaceEdit } from '../../contracts/src/workspace.js';
import { projectPathExclusion } from '../../projects/src/index.js';

export const editDiagnostics: Readonly<Record<string, string>> = {
  WORKSPACE_REVISION_CONFLICT:
    'Nothing was applied. Re-read current files. Skip already applied changes. Use fresh revision and file hashes for remaining work.',
  WORKSPACE_CALL_LIMIT:
    'Nothing was applied. Reduce the UTF-8 request below 64 KiB. For a long document, create a short first section and append more sections using the returned hashes.',
  WORKSPACE_WRITE_LIMIT:
    'Nothing was applied. The resulting files exceed the 1 MiB write limit. Split a multi-file batch or reduce the final file size. Appending does not raise the per-file limit.',
  WORKSPACE_DISK_CONFLICT:
    'The project changed since the snapshot. Re-read the current revision and preserve external edits before trying again.',
};

/** Check every path and version before scanning the first body. A batch can
 * never satisfy a later precondition with output from an earlier edit. */
export function checkEditBase(manifest: ProjectManifest, edits: readonly WorkspaceEdit[]) {
  for (const [index, edit] of edits.entries()) {
    if (
      projectPathExclusion(edit.path) ||
      (edit.op === 'copy' && projectPathExclusion(edit.sourcePath))
    )
      return {
        status: 'INVALID_REQUEST',
        code: 'WORKSPACE_EXCLUDED_PATH',
        message: 'Edit ' + (index + 1) + ' targets an excluded path. Nothing was applied.',
      } as const;
    if (
      edit.op === 'copy' &&
      (edits.length !== 1 ||
        edit.sourcePath.toLowerCase() === edit.path.toLowerCase() ||
        !projectEntry(manifest, edit.sourcePath))
    )
      return {
        status: 'CONFLICT',
        code: 'WORKSPACE_COPY_SOURCE_CONFLICT',
        message:
          'A copy requires one verified source in this revision and a different, new destination. Nothing was applied.',
      } as const;
    const current = projectEntry(manifest, edit.path)?.artifactHash;
    if ((current ?? null) === edit.expectedHash) continue;
    const issue =
      edit.op === 'create' || edit.op === 'copy'
        ? 'already exists. Preserve it and choose a fresh path for a separate file.'
        : current
          ? 'changed. Use workspace.read. Skip applied work and use fresh hashes.'
          : 'is absent. Confirm the path with workspace.list before choosing create.';
    return {
      status: 'CONFLICT',
      code: 'WORKSPACE_FILE_CONFLICT',
      message: 'The target of edit ' + (index + 1) + ' ' + issue + ' Nothing was applied.',
    } as const;
  }
  return undefined;
}

// Resolve by path only. Neither a caller-supplied digest nor an old receipt
// can name arbitrary content. Verify at preview, execution and settlement.
export function copySource(
  artifacts: Pick<ArtifactStore, 'read'>,
  manifest: ProjectManifest,
  edit: WorkspaceEdit,
) {
  if (edit.op !== 'copy') return;
  const entry = projectEntry(manifest, edit.sourcePath);
  if (!entry || projectPathExclusion(entry.path)) throw new Error('WORKSPACE_COPY_SOURCE_CONFLICT');
  const bytes = artifacts.read(entry.artifactHash, entry.size || 1);
  if (
    bytes.length !== entry.size ||
    createHash('sha256').update(bytes).digest('hex') !== entry.artifactHash
  )
    throw new Error('WORKSPACE_COPY_SOURCE_CONFLICT');
  return bytes;
}
