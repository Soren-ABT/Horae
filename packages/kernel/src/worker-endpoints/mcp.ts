import type { McpRegistry } from '../mcp-registry.js';
import type { McpTaskGrants } from '../mcp-task-grants.js';
import type { McpAppAuthority } from '../mcp-app-authority.js';

type McpPorts = {
  mcp: Pick<McpRegistry, 'list' | 'read' | 'save' | 'disable' | 'observe' | 'setOAuthCredential'>;
  grants: Pick<McpTaskGrants, 'list' | 'change' | 'lease'>;
  apps: McpAppAuthority;
};

export const McpRequests = {
  'mcp.servers': (ports: McpPorts) => ports.mcp.list(),
  'mcp.server': (ports: McpPorts, raw?: unknown) => ports.mcp.read(raw),
  'mcp.saveServer': (ports: McpPorts, raw?: unknown) => ports.mcp.save(raw),
  'mcp.disableServer': (ports: McpPorts, raw?: unknown) => ports.mcp.disable(raw),
  'mcp.observeServer': (ports: McpPorts, raw?: unknown) => ports.mcp.observe(raw),
  'mcp.setOAuthCredential': (ports: McpPorts, raw?: unknown) => ports.mcp.setOAuthCredential(raw),
  'mcp.taskGrants': (ports: McpPorts, raw?: unknown) => ports.grants.list(raw),
  'mcp.changeGrant': (ports: McpPorts, raw?: unknown) => ports.grants.change(raw),
  'mcp.toolLease': (ports: McpPorts, raw?: unknown) => ports.grants.lease(raw),
  'mcp.appScope': (ports: McpPorts, raw?: unknown) => ports.apps.inspect(raw),
  'mcp.releaseAppTool': (ports: McpPorts, raw?: unknown) => ports.apps.release(raw),
  'mcp.settleAppTool': (ports: McpPorts, raw?: unknown) => ports.apps.settle(raw),
};
