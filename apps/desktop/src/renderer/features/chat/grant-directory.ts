import { t } from '../../i18n.js';
import { mcpScopeDirectory, type McpScopeIntent } from '../../integrations/mcp-scope.js';
import type { EditorOption } from './reference-options.js';

/** Frozen grants are not a current health check. No MCP session is opened. */
export async function readGrantDirectory(taskId: string) {
  const directory = mcpScopeDirectory(taskId, await window.horae.mcpTaskGrants(taskId));
  return {
    filter(query: string, open: (intent: McpScopeIntent) => void): EditorOption[] {
      return directory.filter(query).map(({ serverId, grantRevision, toolCount, tools }) => ({
        command: JSON.stringify([taskId, serverId, grantRevision]),
        label: serverId,
        description: tools.join(' · '),
        badge: t('已授权 {count} 个工具', { count: toolCount }),
        icon: 'mcp',
        action: () => open({ taskId, serverId, grantRevision }),
      }));
    },
  };
}
