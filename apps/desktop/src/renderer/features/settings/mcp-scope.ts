import type { McpScopeIntent } from '../../integrations/mcp-scope.js';
import type { McpChats, McpDirectory } from './mcp-controller.js';

// A matching grant still may not be usable (a changed catalog or offline
// service). The ordinary settings row owns that status and the review action.
export function mcpScopeDestination(
  intent: McpScopeIntent,
  activeTaskId: string | null,
  chats: Pick<McpChats, 'taskId' | 'loading' | 'failed' | 'grants'> | null,
  directory: Pick<McpDirectory, 'servers' | 'loading' | 'loadFailed'>,
) {
  if (!chats || activeTaskId !== intent.taskId || (chats.taskId && chats.taskId !== intent.taskId))
    return 'changed';
  if (directory.loadFailed || chats.grants === null || (!chats.taskId && chats.failed))
    return 'failed';
  if (directory.loading || (!chats.taskId && chats.loading)) return 'waiting';
  if (!chats.taskId || !directory.servers?.some((server) => server.config.id === intent.serverId))
    return 'changed';
  if (chats.grants === undefined) return 'waiting';
  const records = chats.grants.filter(
    (grant) => grant.taskId === intent.taskId && grant.serverId === intent.serverId,
  );
  return records.length === 1 &&
    records[0]?.status === 'ACTIVE' &&
    records[0].grantRevision === intent.grantRevision
    ? 'verified'
    : 'changed';
}
