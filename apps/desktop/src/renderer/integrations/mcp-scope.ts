import type { McpTaskGrant } from '../../../../../packages/contracts/src/mcp-registry.js';
export type McpScopeIntent = Readonly<{
  taskId: string;
  serverId: string;
  grantRevision: number;
}>;

export type McpScopeRow = {
  serverId: string;
  grantRevision: number;
  toolCount: number;
  tools: string[];
};

const normalize = (text: string) => text.normalize('NFKC').toLowerCase();

// These are saved grants, including grants that may need review. Current
// connection, catalog and plugin status cannot be inferred from this read.
export function mcpScopeDirectory(taskId: string, grants: readonly McpTaskGrant[]) {
  const latest = new Map<string, McpTaskGrant>();
  for (const grant of grants) {
    if (!taskId || grant.taskId !== taskId) continue;
    const current = latest.get(grant.serverId);
    if (
      !current ||
      current.grantRevision < grant.grantRevision ||
      (current.grantRevision === grant.grantRevision && grant.status === 'REVOKED')
    )
      latest.set(grant.serverId, grant);
  }
  const rows = [...latest.values()]
    .filter((grant) => grant.status === 'ACTIVE' && grant.allowedTools.length)
    .map(({ serverId, grantRevision, allowedTools }) => {
      const tools = allowedTools.map((name) => ({ name, key: normalize(name) }));
      const id = normalize(serverId);
      return {
        serverId,
        grantRevision,
        tools,
        id,
        search: [id, ...tools.map((tool) => tool.key)].join(' '),
      };
    })
    .sort((a, b) => a.serverId.localeCompare(b.serverId));
  return {
    serverCount: rows.length,
    toolCount: rows.reduce((sum, row) => sum + row.tools.length, 0),
    filter(query: string, limit = 8): McpScopeRow[] {
      const key = normalize(query).trim();
      const words = key.split(/\s+/u).filter(Boolean);
      const matches = key
        ? rows.filter((row) => words.every((word) => row.search.includes(word)))
        : rows;
      const rank = (id: string) => (id === key ? 0 : id.startsWith(key) ? 1 : 2);
      if (key) matches.sort((a, b) => rank(a.id) - rank(b.id));
      return matches.slice(0, Math.max(0, limit)).map(({ serverId, grantRevision, id, tools }) => {
        const terms = words.filter((word) => !id.includes(word));
        const score = (name: string) =>
          terms.reduce((n, term) => n + Number(name.includes(term)), 0);
        const ordered = terms.length
          ? [...tools].sort((a, b) => score(b.key) - score(a.key) || rank(a.key) - rank(b.key))
          : tools;
        return {
          serverId,
          grantRevision,
          toolCount: tools.length,
          tools: ordered.map(({ name }) => name),
        };
      });
    },
  };
}
