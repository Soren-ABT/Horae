import type { ProjectManifest } from '../../contracts/src/project.js';
import type { WorkspaceEdit } from '../../contracts/src/workspace.js';
import { projectPathExclusion } from '../../projects/src/index.js';

export const editDiagnostics: Readonly<Record<string, string>> = {
  WORKSPACE_REVISION_CONFLICT:
    'Nothing was applied. Re-read the affected files at the current revision, then use that revision hash and the corresponding file hashes.',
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
  const entries = new Map(manifest.entries.map((entry) => [entry.path, entry.artifactHash]));
  for (const [index, edit] of edits.entries()) {
    if (projectPathExclusion(edit.path))
      return {
        status: 'INVALID_REQUEST',
        code: 'WORKSPACE_EXCLUDED_PATH',
        message: 'Edit ' + (index + 1) + ' targets an excluded path. Nothing was applied.',
      } as const;
    const current = entries.get(edit.path);
    if ((current ?? null) === edit.expectedHash) continue;
    const issue =
      edit.op === 'create'
        ? 'already exists. Preserve it and choose a fresh path for a separate file.'
        : current
          ? 'has changed. Re-read it with workspace.read and use the current file hash.'
          : 'is absent. Confirm the path with workspace.list before choosing create.';
    return {
      status: 'CONFLICT',
      code: 'WORKSPACE_FILE_CONFLICT',
      message: 'The target of edit ' + (index + 1) + ' ' + issue + ' Nothing was applied.',
    } as const;
  }
  return undefined;
}
