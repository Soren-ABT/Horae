import type { McpRegistry } from '../mcp-registry.js';
import type { McpTaskGrants } from '../mcp-task-grants.js';
import type { McpAppAuthority } from '../mcp-app-authority.js';
import type { PaperLibrary } from '../paper-library.js';

type McpPorts = {
  mcp: Pick<McpRegistry, 'list' | 'read' | 'save' | 'disable' | 'observe' | 'setOAuthCredential'>;
  grants: Pick<McpTaskGrants, 'list' | 'change' | 'lease'>;
  apps: McpAppAuthority;
  papers: PaperLibrary;
};

export const McpRequests = {
  'papers.record': (ports: McpPorts, raw?: unknown) => ports.papers.record(raw),
  'papers.cards': (ports: McpPorts, raw?: unknown) => ports.papers.cards(raw),
  'papers.headers': (ports: McpPorts, raw?: unknown) => ports.papers.headers(raw),
  'papers.recent': (ports: McpPorts, raw?: unknown) => ports.papers.recent(raw),
  'papers.review': (ports: McpPorts, raw?: unknown) => ports.papers.review(raw),
  'papers.check': (ports: McpPorts, raw?: unknown) => ports.papers.check(raw),
  'papers.save': (ports: McpPorts, raw?: unknown) => ports.papers.save(raw),
  'papers.pdf': (ports: McpPorts, raw?: unknown) => ports.papers.pdf(raw),
  'papers.download': (ports: McpPorts, raw?: unknown) => ports.papers.download(raw),
  'papers.saved': (ports: McpPorts, raw?: unknown) => ports.papers.saved(raw),
  'papers.read': (ports: McpPorts, raw?: unknown) => ports.papers.read(raw),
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
