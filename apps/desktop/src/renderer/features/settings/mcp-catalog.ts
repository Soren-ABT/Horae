import { t } from '../../i18n.js';
import { mcp as english } from '../../locales/mcp.js';
import type {
  ExternalMcpConfig,
  ExternalMcpPluginConfig,
} from '../../../../../../packages/contracts/src/external-mcp.js';
import { mcpToolVisible } from '../../../../../../packages/contracts/src/external-mcp.js';
import { mcpPresets } from '../../../../../../packages/contracts/src/mcp-presets.js';
import type {
  McpGrantChange,
  McpServerView,
  McpTaskGrant,
} from '../../../../../../packages/contracts/src/mcp-registry.js';

const states = {
  READY: '已连接',
  AUTH_REQUIRED: '等待授权',
  DISABLED: '已停用',
  STALE: '需要刷新',
  UNREACHABLE: '连接失败',
  UNVERIFIED: '待连接',
};
export const connectionState = (server: Pick<McpServerView, 'status'>) => t(states[server.status]);

// The kernel binds defaults by transport and exact endpoint, not by a familiar ID alone.
export function matchedPreset(config: ExternalMcpConfig) {
  return mcpPresets.find(
    (preset) =>
      preset.config.id === config.id &&
      preset.config.transport === config.transport &&
      (preset.config.transport !== 'streamable-http' ||
        (config.transport === 'streamable-http' && preset.config.endpoint === config.endpoint)),
  );
}
export const serverName = ({ config }: McpServerView) => matchedPreset(config)?.title ?? config.id;
export const revisionOf = ({ config, revision }: McpServerView) => ({
  serverId: config.id,
  expectedRevision: revision,
});

export function pluginSource(config: ExternalMcpPluginConfig) {
  return config.projectId
    ? t('项目插件 · {id}', { id: config.pluginId })
    : t('全局插件 · {id}', { id: config.pluginId });
}

export function connectionSource({ config, catalog, status }: McpServerView) {
  switch (config.transport) {
    case 'builtin':
      return t('内置论文检索与收录');
    case 'streamable-http':
      // Query strings, paths and launch arguments don't belong in the inventory or its search index.
      return new URL(config.endpoint).origin;
    case 'stdio':
      return t('本地进程 · stdio');
    case 'plugin': {
      const source = pluginSource(config);
      const version = status === 'READY' ? catalog?.serverInfo.version : null;
      return version ? source + ' · ' + version : source;
    }
  }
}

export function defaultScope(
  config: ExternalMcpConfig,
  allowed = config.permittedTools,
  connected = true,
) {
  const preset = matchedPreset(config);
  if (!preset || !allowed.some((name) => preset.config.permittedTools.includes(name)))
    return t('按对话授权');
  if (!connected)
    return preset.researchOnlyDefault ? t('连接后默认用于 Metis') : t('连接后默认用于新对话');
  return preset.researchOnlyDefault ? t('Metis 默认') : t('新对话默认');
}

// Keep protocol names searchable and visible alongside concise descriptions of the bundled tools.
const labels: Record<string, Record<string, string>> = {
  arxiv: {
    search_papers: '搜索 arXiv 论文',
    recall_papers: '查找这次对话中的论文检索记录',
    review_papers: '整理文献综述与相关性评分',
    check_paper: '交叉核对论文信息',
    search_library: '搜索已收录的论文',
    read_paper: '阅读已收录的论文片段',
    save_paper: '将论文和 PDF 保存到资料库',
    read_skill: '列出或阅读内置 IEEE 技能',
  },
  github: {
    search_repositories: '搜索 GitHub 仓库',
    search_code: '搜索仓库代码',
    get_file_contents: '读取仓库文件',
    list_commits: '查看提交历史',
    issue_read: '查看议题',
    pull_request_read: '查看拉取请求',
  },
  openalex: {
    search_works: '在 OpenAlex 中查找文献',
    get_work: '查看文献详情',
    list_citations: '查看引用这篇文章的文献',
    resolve_references: '查找参考文献',
  },
};
const fold = (value: string) => value.normalize('NFKC').toLowerCase();

export interface CatalogTool {
  name: string;
  summary: string;
  search: string;
  permitted: boolean;
  listed: boolean;
  appOnly: boolean;
}

export function serverTools(server: Pick<McpServerView, 'config' | 'catalog'>): CatalogTool[] {
  const tools = new Map<string, CatalogTool>();
  const entries = matchedPreset(server.config) && labels[server.config.id];
  const describe = (name: string, description = '') => {
    const label = entries && Object.hasOwn(entries, name) ? entries[name]! : '';
    return {
      name,
      summary: label ? t(label) : description,
      search: fold([name, label, label && english[label], description].join(' ')),
    };
  };
  for (const entry of server.catalog?.tools ?? []) {
    tools.set(entry.name, {
      ...describe(entry.name, entry.description ?? ''),
      permitted: entry.permitted,
      listed: true,
      appOnly: !mcpToolVisible(entry, 'model'),
    });
  }
  // Configured names are useful before the first connection. They are never grantable on their own.
  for (const name of server.config.permittedTools) {
    if (!tools.has(name))
      tools.set(name, {
        ...describe(name),
        permitted: false,
        listed: false,
        appOnly: false,
      });
  }
  return Array.from(tools.values());
}

function keywords(query: string) {
  return fold(query).trim().split(/\s+/u).filter(Boolean);
}
function includesTerms(tool: CatalogTool, terms: string[]) {
  return terms.every((term) => tool.search.includes(term));
}
export function filterTools(tools: CatalogTool[], query: string) {
  const terms = keywords(query);
  return terms.length ? tools.filter((tool) => includesTerms(tool, terms)) : tools;
}

export type ServerFilter = 'all' | 'connected' | 'attention' | 'disabled' | 'granted';
export function indexServer(server: McpServerView) {
  const tools = serverTools(server);
  const eligible = tools.filter((tool) => tool.permitted && server.status === 'READY');
  const scope = defaultScope(
    server.config,
    server.status === 'READY' ? eligible.map((tool) => tool.name) : undefined,
    server.status === 'READY',
  );
  const identity = fold(
    [
      serverName(server),
      server.config.id,
      server.config.transport,
      connectionState(server),
      connectionSource(server),
      scope,
    ].join(' '),
  );
  return { server, tools, eligible, scope, identity };
}

export function matchServer(
  index: ReturnType<typeof indexServer>,
  query: string,
  filter: ServerFilter,
  grant?: McpTaskGrant,
) {
  const { server, tools, eligible, identity } = index;
  // A saved grant can still be revoked while the service is offline or its catalog has changed.
  if (filter === 'granted' && (grant?.status !== 'ACTIVE' || grant.serverId !== server.config.id))
    return null;
  if (filter === 'connected' && server.status !== 'READY') return null;
  if (filter === 'disabled' && server.status !== 'DISABLED') return null;
  if (filter === 'attention' && (eligible.length || server.status === 'DISABLED')) return null;
  const terms = keywords(query).filter((term) => !identity.includes(term));
  const matches = terms.length ? tools.filter((tool) => includesTerms(tool, terms)) : [];
  const pickerQuery = matches.some((tool) => tool.permitted) ? terms.join(' ') : '';
  return terms.length && !matches.length ? null : { ...index, matches, pickerQuery };
}

export type CatalogEntry = NonNullable<ReturnType<typeof matchServer>>;

export function grantDelta(before: readonly string[], after: readonly string[]) {
  const prior = new Set(before);
  const next = new Set(after);
  return {
    added: [...next].filter((name) => !prior.has(name)).sort(),
    removed: [...prior].filter((name) => !next.has(name)).sort(),
  };
}

export function grantStatus(server: McpServerView, grant: McpTaskGrant | undefined) {
  if (!grant || grant.status !== 'ACTIVE') return 'absent';
  if (
    grant.serverId !== server.config.id ||
    server.revision !== grant.serverRevision ||
    grant.catalogHash !== server.catalog?.catalogHash
  )
    return 'changed';
  // A temporary outage may preserve the previous catalog and grant. Keep revocation available.
  return server.status === 'READY' ? 'current' : 'unavailable';
}

export function grantRequest(
  server: McpServerView,
  taskId: string,
  grant: McpTaskGrant | undefined,
  selected: readonly string[],
): McpGrantChange | null {
  if (
    !taskId ||
    server.status !== 'READY' ||
    !server.catalog ||
    (grant && (grant.taskId !== taskId || grant.serverId !== server.config.id))
  )
    return null;
  const permitted = new Set(
    server.catalog.tools.filter((item) => item.permitted).map((item) => item.name),
  );
  const allowedTools = [...new Set(selected)].sort();
  if (
    !allowedTools.length ||
    allowedTools.length > 64 ||
    allowedTools.some((name) => !permitted.has(name))
  )
    return null;
  if (
    grant &&
    grantStatus(server, grant) === 'current' &&
    grant.allowedTools.length === allowedTools.length &&
    grant.allowedTools.every((name) => allowedTools.includes(name))
  )
    return null;
  return {
    action: 'grant',
    taskId,
    serverId: server.config.id,
    serverRevision: server.revision,
    expectedGrantRevision: grant?.grantRevision ?? null,
    catalogHash: server.catalog.catalogHash,
    allowedTools,
  };
}

export function mcpErrorKey(error: unknown) {
  const code = (error as { code?: string } | null)?.code;
  switch (code) {
    case 'MCP_CONFIGURATION_CONFLICT':
    case 'MCP_CATALOG_CHANGED':
    case 'MCP_TOOL_NOT_GRANTED':
    case 'MCP_GRANT_CONFLICT':
      return '服务或授权已变化，请重新加载后核对。';
    case 'MCP_GRANT_TASK_CLOSED':
      return '对话已结束，请选择其他对话。';
    case 'MCP_AUTH_PENDING':
      return '请在浏览器中完成授权。';
    case 'MCP_AUTH_START_FAILED':
    case 'MCP_AUTH_NOT_REQUESTED':
      return '无法发起授权，请检查服务地址与认证方式。';
    default:
      // No raw configuration, endpoint query, or provider exception can reach the UI.
      return '操作未能确认，请重新加载并检查服务状态。';
  }
}

export const mcpError = (error: unknown) => t(mcpErrorKey(error));
