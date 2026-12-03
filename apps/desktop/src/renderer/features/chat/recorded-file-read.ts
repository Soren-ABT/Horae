import type { ActivityEntry } from '../../../../../../packages/contracts/src/activity.js';
import { ProjectToolResultSchema } from '../../../../../../packages/contracts/src/project.js';
import { WorkspaceToolResultSchema } from '../../../../../../packages/contracts/src/workspace.js';
import type { UserTaskView } from '../../../../../../packages/contracts/src/user-task.js';
import type { DesktopApi } from '../../../shared/types.js';

export function recordedReadRequest(task: UserTaskView, entry: ActivityEntry) {
  if (entry.taskId !== task.view.task.id || entry.status !== 'OK' || !entry.turnId) return;
  const request = task.toolRequests.find((item) => item.id === entry.id);
  if (
    !request ||
    request.taskId !== entry.taskId ||
    request.sourceTurnId !== entry.turnId ||
    request.call.name !== entry.tool ||
    (request.call.name !== 'project.read' && request.call.name !== 'workspace.read') ||
    request.call.arguments.path !== entry.target ||
    request.state !== 'SUCCEEDED' ||
    request.resultStatus !== 'OK' ||
    !request.resultArtifactHash ||
    !task.view.task.allowedCapabilities.includes(request.call.name) ||
    request.authorizationVersion !== task.view.task.authorizationVersion
  )
    return;
  const grant = request.call.name === 'workspace.read' ? task.workspace : task.projectGrant;
  if (
    grant?.state !== 'ACTIVE' ||
    grant.taskId !== entry.taskId ||
    grant.authorizationVersion !== request.authorizationVersion
  )
    return;
  if ('revisionHash' in grant) {
    if (grant.id !== request.workspaceId || !request.revisionHash) return;
  } else if (grant.snapshotId !== request.snapshotId || grant.manifestHash !== request.manifestHash)
    return;
  return request;
}

export function recordedReadContent(
  request: NonNullable<ReturnType<typeof recordedReadRequest>>,
  content: string,
) {
  const { call } = request;
  if (call.name !== 'project.read' && call.name !== 'workspace.read') return;
  const value: unknown = JSON.parse(content);
  const result =
    call.name === 'workspace.read'
      ? WorkspaceToolResultSchema.parse(value)
      : ProjectToolResultSchema.parse(value);
  const data = result.payload;
  if (
    result.status !== 'OK' ||
    result.snapshotId !== request.snapshotId ||
    result.manifestHash !== request.manifestHash ||
    ('workspaceId' in result &&
      (result.workspaceId !== request.workspaceId ||
        result.revisionHash !== request.revisionHash)) ||
    data.kind !== 'read' ||
    data.path !== call.arguments.path ||
    data.offsetBytes !== call.arguments.offsetBytes ||
    data.bytesRead > call.arguments.maxBytes ||
    new TextEncoder().encode(data.text).length !== data.bytesRead ||
    !result.sourceRefs.some(
      (ref) =>
        ref.path === data.path &&
        ref.offsetBytes === data.offsetBytes &&
        ref.lengthBytes === data.bytesRead,
    )
  )
    return;
  return {
    text: data.text,
    offsetBytes: data.offsetBytes,
    bytesRead: data.bytesRead,
    truncated: result.truncated,
  };
}

export async function readRecordedFile(
  api: Pick<DesktopApi, 'getUserTask' | 'getArtifact'>,
  entry: ActivityEntry,
  hash: string,
  signal: AbortSignal,
) {
  async function current() {
    const task = await api.getUserTask({ taskId: entry.taskId, limit: 1 });
    signal.throwIfAborted();
    const request = task && recordedReadRequest(task, entry);
    return request?.resultArtifactHash === hash ? request : undefined;
  }
  const request = await current();
  if (!request) return;
  if (request.excerpt != null && !request.truncated)
    return recordedReadContent(request, request.excerpt);
  const result = await api.getArtifact(hash);
  signal.throwIfAborted();
  if (result.hash === hash && (await current()))
    return recordedReadContent(request, result.content);
}
