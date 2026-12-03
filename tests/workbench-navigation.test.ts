import { afterEach, expect, it, vi } from 'vitest';
import type { UserWorkspace } from '../packages/contracts/src/user-task.js';
import { diffLines } from '../apps/desktop/src/renderer/document-diff.js';
import { diffContextPieces } from '../apps/desktop/src/renderer/features/workbench/diff-context.js';
import { ProjectDirectory } from '../apps/desktop/src/renderer/features/workbench/project-directory.js';
import { readWorkspaceDiff } from '../apps/desktop/src/renderer/workspace-file-read.js';

afterEach(() => vi.unstubAllGlobals());

it('folds long unchanged runs and keeps the full hunk and its three adjacent lines', () => {
  const context = (prefix: string, count: number) =>
    Array.from({ length: count }, (_, i) => prefix + i + '\n').join('');
  const before =
    context('start', 12) + 'old\n' + context('middle', 10) + 'old again\n' + context('tail', 5);
  const diff = diffLines(before, before.replaceAll('old', 'new'));
  if (diff.status !== 'ready') throw Error('Unexpected diff limit');
  const pieces = diffContextPieces(diff.rows);
  expect(
    pieces.filter((item) => item.kind === 'fold').map((item) => item.end - item.start),
  ).toEqual([9, 4]);
  expect(pieces.flatMap((item) => diff.rows.slice(item.start, item.end))).toEqual(diff.rows);
  for (const fold of pieces.filter((item) => item.kind === 'fold'))
    expect(diff.rows.slice(fold.start, fold.end).every((row) => row.kind === 'context')).toBe(true);
  expect(diffContextPieces([])).toEqual([]);
});

const workspace: UserWorkspace = {
  id: 'workspace',
  taskId: 'task',
  baseSnapshotId: 'base',
  baseManifestHash: 'manifest',
  revisionHash: 'head',
  initialRevisionHash: 'root',
  sequence: 1,
  state: 'ACTIVE',
  authorizationVersion: 1,
  writtenBytesUsed: 0,
  writtenBytesReserved: 0,
  review: null,
};
const manifest = { id: 'base', manifestHash: 'manifest' };
const files = (...paths: string[]) => paths.map((path) => ({ path }));

it('merges base and edited paths progressively, sharing in-flight pages between file tabs', async () => {
  const getProjectSnapshot = vi
    .fn()
    .mockResolvedValueOnce({ summary: manifest, entries: files('a', 'b', 'f'), nextAfterPath: 'f' })
    .mockResolvedValueOnce({ summary: manifest, entries: files('z'), nextAfterPath: null });
  const getUserWorkspace = vi
    .fn()
    .mockResolvedValueOnce({
      workspace,
      changes: [
        { path: 'a', afterHash: null },
        { path: 'aa', afterHash: 'added' },
      ],
      nextAfterPath: 'aa',
    })
    .mockResolvedValueOnce({
      workspace,
      changes: [
        { path: 'f', afterHash: null },
        { path: 'y', afterHash: 'added' },
      ],
      nextAfterPath: null,
    });
  vi.stubGlobal('window', { horae: { getProjectSnapshot, getUserWorkspace } });
  const directory = new ProjectDirectory(workspace);
  await Promise.all([directory.loadMore(), directory.loadMore()]);
  expect(directory.snapshot()).toMatchObject({ files: files('aa'), hasMore: true, error: '' });
  await directory.loadMore();
  await directory.loadMore();
  expect(directory.snapshot()).toMatchObject({ files: files('aa', 'b', 'y', 'z'), hasMore: false });
  expect(getProjectSnapshot).toHaveBeenCalledTimes(2);
  expect(getProjectSnapshot.mock.calls[1]![0].afterPath).toBe('f');
  expect(getUserWorkspace.mock.calls[1]![0].afterPath).toBe('aa');
});

it('keeps both cursors for a retry if the workspace revision changes during a directory read', async () => {
  const getProjectSnapshot = vi
    .fn()
    .mockResolvedValue({ summary: manifest, entries: files('saved'), nextAfterPath: null });
  const getUserWorkspace = vi
    .fn()
    .mockResolvedValueOnce({
      workspace: { ...workspace, revisionHash: 'other' },
      changes: [],
      nextAfterPath: null,
    })
    .mockResolvedValueOnce({ workspace, changes: [], nextAfterPath: null });
  vi.stubGlobal('window', { horae: { getProjectSnapshot, getUserWorkspace } });
  const directory = new ProjectDirectory(workspace);
  await directory.loadMore();
  expect(directory.snapshot()).toMatchObject({ files: [], hasMore: true, pending: false });
  expect(directory.snapshot().error).toContain('版本');
  await directory.loadMore();
  expect(directory.snapshot()).toMatchObject({ files: files('saved'), error: '', hasMore: false });
  expect(getProjectSnapshot.mock.calls[0]).toEqual(getProjectSnapshot.mock.calls[1]);
});

const tab = { path: 'a.ts', revisionHash: 'new', parentRevisionHash: 'old' };
it('compares complete version bytes when a changed line crosses the first preview page', async () => {
  const getRevisionFile = vi.fn(
    async ({ revisionHash, offsetBytes }: { revisionHash: string; offsetBytes: number }) =>
      offsetBytes === 0
        ? { revisionHash, fileBytes: 8, text: '好\n', nextOffsetBytes: 4 }
        : { revisionHash, fileBytes: 8, text: revisionHash + '\n', nextOffsetBytes: null },
  );
  vi.stubGlobal('window', { horae: { getRevisionFile } });
  const diff = await readWorkspaceDiff('task', tab, new AbortController().signal);
  expect(diff).toEqual(diffLines('好\nold\n', '好\nnew\n'));
  expect(getRevisionFile.mock.calls.map(([call]) => call.offsetBytes)).toEqual([0, 0, 4, 4]);
});

it('stops paging after leaving a revision and returns a limit for oversized files', async () => {
  const request = new AbortController();
  const getRevisionFile = vi.fn().mockImplementation(async () => {
    request.abort();
    return { fileBytes: 300000, text: 'a', nextOffsetBytes: 1 };
  });
  vi.stubGlobal('window', { horae: { getRevisionFile } });
  await expect(readWorkspaceDiff('task', tab, request.signal)).rejects.toMatchObject({
    name: 'AbortError',
  });
  await expect(readWorkspaceDiff('task', tab, new AbortController().signal)).resolves.toEqual({
    status: 'limit',
  });
  expect(getRevisionFile).toHaveBeenCalledTimes(4);
});
