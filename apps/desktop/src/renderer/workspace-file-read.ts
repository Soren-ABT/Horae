import type { WorkspaceFileTab } from './workspace-presentation.js';
import { CHANGE_REVIEW_LIMITS } from '../../../../packages/contracts/src/review.js';
import type { WorkspaceFilePage } from '../../../../packages/contracts/src/workspace.js';
import { diffLines, type LineDiff } from './document-diff.js';

export const WORKSPACE_FILE_PREVIEW_BYTES = 16_384;

export function readWorkspaceFilePair(taskId: string, file: WorkspaceFileTab) {
  const read = (revisionHash: string) =>
    window.horae.getRevisionFile({
      taskId,
      revisionHash,
      path: file.path,
      offsetBytes: 0,
      maxBytes: WORKSPACE_FILE_PREVIEW_BYTES,
    });
  return Promise.all([
    read(file.revisionHash),
    file.parentRevisionHash ? read(file.parentRevisionHash) : null,
  ]);
}

/** Complete both immutable sides before computing a diff across page boundaries. */
export async function readWorkspaceDiff(
  taskId: string,
  file: WorkspaceFileTab,
  signal: AbortSignal,
  initial?: Awaited<ReturnType<typeof readWorkspaceFilePair>>,
): Promise<LineDiff> {
  const pages = initial ?? (await readWorkspaceFilePair(taskId, file));
  signal.throwIfAborted();
  if (pages.some((page) => page && page.fileBytes > CHANGE_REVIEW_LIMITS.diffBytes))
    return { status: 'limit' };
  async function complete(first: WorkspaceFilePage | null) {
    if (!first || first.missing) return '';
    let page = first;
    const parts = [page.text];
    while (page.nextOffsetBytes !== null) {
      signal.throwIfAborted();
      page = await window.horae.getRevisionFile({
        taskId,
        path: file.path,
        revisionHash: first.revisionHash,
        offsetBytes: page.nextOffsetBytes,
        maxBytes: WORKSPACE_FILE_PREVIEW_BYTES,
      });
      parts.push(page.text);
    }
    return parts.join('');
  }
  const [after, before] = await Promise.all([complete(pages[0]), complete(pages[1])]);
  signal.throwIfAborted();
  return diffLines(before, after);
}
