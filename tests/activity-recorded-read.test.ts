import { describe, expect, it, vi } from 'vitest';
import type { ActivityEntry } from '../packages/contracts/src/activity.js';
import type { UserTaskView } from '../packages/contracts/src/user-task.js';
import {
  readRecordedFile,
  recordedReadContent,
  recordedReadRequest,
} from '../apps/desktop/src/renderer/features/chat/recorded-file-read.js';

const file = 'observation.md';
const manifest = 'a'.repeat(64);
const revision = 'b'.repeat(64);
const entry = {
  id: 'request-2',
  taskId: 'task',
  turnId: 'turn-2',
  status: 'OK',
  tool: 'workspace.read',
  target: file,
} as ActivityEntry;
const request = {
  id: entry.id,
  taskId: entry.taskId,
  sourceTurnId: entry.turnId,
  call: { name: entry.tool, arguments: { path: file, offsetBytes: 3, maxBytes: 16 } },
  state: 'SUCCEEDED',
  resultStatus: 'OK',
  resultArtifactHash: 'd'.repeat(64),
  authorizationVersion: 2,
  workspaceId: 'work',
  snapshotId: 'work',
  revisionHash: revision,
  manifestHash: manifest,
} as UserTaskView['toolRequests'][number];
const task = {
  view: { task: { id: entry.taskId, authorizationVersion: 2, allowedCapabilities: [entry.tool] } },
  // The current workspace already has a later revision.
  workspace: {
    id: 'work',
    taskId: entry.taskId,
    state: 'ACTIVE',
    authorizationVersion: 2,
    revisionHash: 'c'.repeat(64),
  },
  toolRequests: [request],
} as UserTaskView;
const result = {
  status: 'OK',
  snapshotId: 'work',
  manifestHash: manifest,
  workspaceId: 'work',
  revisionHash: revision,
  truncated: true,
  nextOffsetBytes: 6,
  nextCursor: null,
  scannedBytes: 9,
  payload: { kind: 'read', path: file, offsetBytes: 3, bytesRead: 3, text: 'old' },
  sourceRefs: [{ path: file, offsetBytes: 3, lengthBytes: 3, artifactHash: 'e'.repeat(64) }],
};

describe('frozen read ranges in conversation activity', () => {
  it('opens the matched request and its original workspace revision', () => {
    expect(recordedReadRequest(task, entry)).toBe(request);
    expect(recordedReadContent(request, JSON.stringify(result))).toEqual({
      text: 'old',
      offsetBytes: 3,
      bytesRead: 3,
      truncated: true,
    });
    expect(
      recordedReadContent(
        request,
        JSON.stringify({ ...result, revisionHash: task.workspace!.revisionHash }),
      ),
    ).toBeUndefined();
    expect(
      recordedReadContent(
        request,
        JSON.stringify({ ...result, payload: { ...result.payload, path: 'other.md' } }),
      ),
    ).toBeUndefined();
    expect(
      recordedReadContent(request, JSON.stringify({ ...result, sourceRefs: [] })),
    ).toBeUndefined();
  });

  it('ignores another request or turn, failures, unavailable metadata and revoked access', () => {
    for (const change of [
      { id: 'other-request' },
      { turnId: 'turn-1' },
      { taskId: 'other' },
      { status: 'FAILED' },
    ])
      expect(recordedReadRequest(task, { ...entry, ...change } as ActivityEntry)).toBeUndefined();
    expect(recordedReadRequest({ ...task, toolRequests: [] }, entry)).toBeUndefined();
    expect(
      recordedReadRequest({ ...task, toolRequests: [{ ...request, state: 'FAILED' }] }, entry),
    ).toBeUndefined();
    expect(
      recordedReadRequest({ ...task, workspace: { ...task.workspace!, state: 'REVOKED' } }, entry),
    ).toBeUndefined();
    expect(
      recordedReadRequest(
        { ...task, toolRequests: [{ ...request, authorizationVersion: 1 }] },
        entry,
      ),
    ).toBeUndefined();
  });

  it('uses a complete projected excerpt without fetching an artifact', async () => {
    const getUserTask = vi.fn().mockResolvedValue({
      ...task,
      toolRequests: [{ ...request, excerpt: JSON.stringify(result), truncated: false }],
    });
    const getArtifact = vi.fn();
    const value = await readRecordedFile(
      { getUserTask, getArtifact },
      entry,
      request.resultArtifactHash!,
      new AbortController().signal,
    );
    expect(value?.text).toBe('old');
    expect(getArtifact).not.toHaveBeenCalled();
  });

  it('checks the stored result hash and current grant again after an artifact read', async () => {
    const getUserTask = vi.fn().mockResolvedValue(task);
    const hash = request.resultArtifactHash!;
    const artifact = { hash, content: JSON.stringify(result), size: 500 };
    const getArtifact = vi.fn().mockResolvedValue(artifact);
    const open = () =>
      readRecordedFile({ getUserTask, getArtifact }, entry, hash, new AbortController().signal);
    await expect(open()).resolves.toMatchObject({ text: 'old' });
    expect(getArtifact).toHaveBeenCalledWith(hash);
    getArtifact.mockResolvedValueOnce({ ...artifact, hash: 'f'.repeat(64) });
    await expect(open()).resolves.toBeUndefined();
    getUserTask.mockResolvedValueOnce(task).mockResolvedValueOnce({
      ...task,
      workspace: { ...task.workspace!, state: 'REVOKED' },
    });
    await expect(open()).resolves.toBeUndefined();
  });
});
