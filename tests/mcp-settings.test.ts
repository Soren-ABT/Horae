import { afterEach, describe, expect, it } from 'vitest';
import {
  connectionSource,
  defaultScope,
  filterTools,
  grantDelta,
  grantRequest,
  grantStatus,
  indexServer,
  matchServer as matchIndex,
  type ServerFilter,
  matchedPreset,
  mcpError,
  serverName,
  serverTools,
} from '../apps/desktop/src/renderer/features/settings/mcp-catalog.js';
import {
  bearerEndpoint,
  canKeepToken,
  connectionProtocol,
  newConnection,
  parseDraft,
  serverChange,
  toolPreview,
} from '../apps/desktop/src/renderer/features/settings/mcp-editor-state.js';
import { setInterfaceLanguage } from '../apps/desktop/src/renderer/i18n.js';
import {
  McpGrantChangeSchema,
  type McpServerView,
  type McpTaskGrant,
} from '../packages/contracts/src/mcp-registry.js';
import { ExternalMcpConfigSchema } from '../packages/contracts/src/external-mcp.js';
import { defaultMcpServers } from '../packages/knowledge/src/scholarly-catalog.js';

function matchServer(server: McpServerView, query: string, filter: ServerFilter) {
  return matchIndex(indexServer(server), query, filter);
}

function preset(id: string): McpServerView {
  const { credentialRef, ...server } = defaultMcpServers().find((s) => s.config.id === id)!;
  // Renderer views are detached from the kernel's process-wide preset definitions.
  return structuredClone({ ...server, credentialConfigured: !!credentialRef });
}
function granted(server: McpServerView): McpTaskGrant {
  return {
    taskId: 'chat-1',
    grantRevision: 7,
    serverId: server.config.id,
    serverRevision: server.revision,
    catalogHash: server.catalog!.catalogHash,
    allowedTools: ['search_papers', 'read_skill'],
    status: 'ACTIVE',
  };
}
afterEach(() => setInterfaceLanguage('zh-CN'));

describe('MCP settings inventory', () => {
  it('finds the actual IEEE skill reader by Chinese, English, protocol names and mixed terms', () => {
    const server = preset('arxiv');
    for (const query of [
      'IEEE 技能',
      'arxiv read_skill',
      'Metis 阅读 内置 IEEE',
      'ＢＵＮＤＬＥＤ skills',
    ]) {
      const entry = matchServer(server, query, 'all')!;
      expect(entry.matches.map((tool) => tool.name)).toEqual(['read_skill']);
      expect(filterTools(entry.eligible, entry.pickerQuery).map((tool) => tool.name)).toEqual([
        'read_skill',
      ]);
      expect(entry.eligible).toHaveLength(server.catalog!.tools.length);
    }
    expect(matchServer(server, 'Metis', 'connected')?.matches).toEqual([]);
    expect(matchServer(server, 'does not exist', 'all')).toBeNull();
    expect(matchServer(server, 'ieee', 'attention')).toBeNull();
    setInterfaceLanguage('en-US');
    expect(filterTools(serverTools(server), 'bundled IEEE')).toMatchObject([
      { name: 'read_skill', summary: 'List or read bundled IEEE skills' },
    ]);
    expect(defaultScope(server.config)).toBe('Default in Metis');
  });
  it('separates preset hints, connection health and permitted tools', () => {
    const github = preset('github');
    expect(indexServer(github).scope).toBe('连接后默认用于新对话');
    expect(indexServer(preset('openalex')).scope).toBe('连接后默认用于 Metis');
    const entry = matchServer(github, '搜索 仓库代码', 'attention')!;
    expect(entry.matches).toMatchObject([{ name: 'search_code', listed: false, permitted: false }]);
    expect(entry.eligible).toEqual([]);
    expect(matchServer(github, 'github', 'connected')).toBeNull();
    expect(matchServer({ ...github, status: 'DISABLED' }, '', 'disabled')?.server.config.id).toBe(
      'github',
    );
    const arxiv = preset('arxiv');
    arxiv.catalog!.tools[0]!.permitted = false;
    arxiv.catalog!.tools[1]!.ui = { visibility: ['app'] };
    const metadata = serverTools(arxiv);
    expect(metadata[0]?.permitted).toBe(false);
    expect(metadata[1]?.appOnly).toBe(true);
    expect(matchServer({ ...arxiv, status: 'STALE' }, '', 'attention')?.eligible).toEqual([]);
    for (const tool of arxiv.catalog!.tools) tool.permitted = false;
    expect(matchServer(arxiv, '', 'attention')?.eligible).toEqual([]);
    expect(indexServer(arxiv).scope).toBe('按对话授权');
    expect(matchServer(arxiv, 'ieee', 'attention')?.pickerQuery).toBe('');
  });
  it('does not advertise preset branding, default access or private URL parts for a changed endpoint', () => {
    const server = preset('github');
    if (server.config.transport !== 'streamable-http') throw Error('Expected HTTP preset');
    server.config.endpoint = 'https://example.test/private-folder?secret=private-value';
    expect(matchedPreset(server.config)).toBeUndefined();
    expect(serverName(server)).toBe('github');
    expect(connectionSource(server)).toBe('https://example.test');
    expect(defaultScope(server.config)).toBe('按对话授权');
    expect(matchServer(server, 'private', 'all')).toBeNull();
    expect(matchServer(server, '搜索仓库代码', 'all')).toBeNull();
    expect(mcpError(new Error('secret-private-value'))).not.toContain('private');
  });
  it('distinguishes the plug-in identifier and scope from the server alias, without indexing project identifiers', () => {
    const server = preset('arxiv');
    server.config = ExternalMcpConfigSchema.parse({
      version: 1,
      id: 'review-server',
      transport: 'plugin',
      pluginId: 'proof-tools',
      projectId: 'private-project-id',
      permittedTools: ['review'],
    });
    if (server.config.transport !== 'plugin') throw Error('Expected plugin fixture');
    server.catalog!.serverInfo = { name: 'Proof Tools', version: '2.3.4' };
    server.catalog!.serverId = server.config.id;
    server.catalog!.tools = [
      { name: 'review', description: 'Review notes', inputSchema: {}, permitted: true },
    ];
    expect(serverName(server)).toBe('review-server');
    expect(connectionSource(server)).toBe('项目插件 · proof-tools · 2.3.4');
    expect(matchServer(server, 'proof-tools 2.3.4 review', 'connected')).not.toBeNull();
    expect(matchServer(server, 'private-project-id', 'all')).toBeNull();
    expect(matchServer({ ...server, status: 'STALE' }, '2.3.4', 'all')).toBeNull();
    setInterfaceLanguage('en-US');
    server.config.projectId = null;
    expect(connectionSource(server)).toBe('Global plugin · proof-tools · 2.3.4');
  });
});

describe('MCP chat grants', () => {
  it('keeps stale and unavailable grants discoverable for revocation, excluding other and revoked records', () => {
    const server = preset('arxiv');
    const index = indexServer(server);
    const prior = granted(server);
    expect(matchIndex(index, '', 'granted', prior)?.server).toBe(server);
    expect(matchIndex(index, '', 'granted', { ...prior, serverRevision: 999 })).not.toBeNull();
    expect(
      matchIndex(indexServer({ ...server, status: 'UNREACHABLE' }), '', 'granted', prior),
    ).not.toBeNull();
    expect(matchIndex(index, '', 'granted', { ...prior, status: 'REVOKED' })).toBeNull();
    expect(matchIndex(index, '', 'granted', { ...prior, serverId: 'github' })).toBeNull();
    expect(matchIndex(index, '', 'granted')).toBeNull();
  });
  it('describes the complete saved selection even when the picker shows only one match', () => {
    const prior = ['search_papers', 'read_skill', 'read_paper'];
    expect(grantDelta(prior, ['search_papers', 'search_library'])).toEqual({
      added: ['search_library'],
      removed: ['read_paper', 'read_skill'],
    });
    expect(grantDelta(prior, [])).toEqual({ added: [], removed: prior.toSorted() });
    expect(grantDelta(prior, prior.toReversed())).toEqual({ added: [], removed: [] });
  });
  it('binds the exact selection to one task, revision and catalog without selecting hidden tools', () => {
    const server = preset('arxiv');
    const prior = granted(server);
    const change = grantRequest(server, prior.taskId, prior, ['read_skill']);
    expect(McpGrantChangeSchema.parse(change)).toEqual({
      action: 'grant',
      taskId: prior.taskId,
      serverId: 'arxiv',
      serverRevision: server.revision,
      catalogHash: prior.catalogHash,
      expectedGrantRevision: prior.grantRevision,
      allowedTools: ['read_skill'],
    });
    expect(grantRequest(server, prior.taskId, prior, ['read_skill', 'search_papers'])).toBeNull();
    expect(grantRequest(server, prior.taskId, undefined, [])).toBeNull();
    expect(grantRequest(server, prior.taskId, undefined, ['read_skill'])).toMatchObject({
      expectedGrantRevision: null,
      allowedTools: ['read_skill'],
    });
    expect(
      grantRequest(server, prior.taskId, { ...prior, status: 'REVOKED' }, prior.allowedTools),
    ).toMatchObject({
      expectedGrantRevision: prior.grantRevision,
    });
  });
  it('does not re-use a different chat, unlisted tool, changed catalog or offline server', () => {
    const server = preset('arxiv');
    const prior = granted(server);
    expect(grantStatus(server, prior)).toBe('current');
    expect(grantStatus({ ...server, revision: server.revision + 1 }, prior)).toBe('changed');
    expect(grantStatus(server, { ...prior, catalogHash: '0'.repeat(64) })).toBe('changed');
    expect(grantStatus({ ...server, status: 'UNREACHABLE' }, prior)).toBe('unavailable');
    expect(grantStatus(server, { ...prior, status: 'REVOKED' })).toBe('absent');
    expect(grantRequest(server, 'chat-2', prior, ['read_skill'])).toBeNull();
    expect(
      grantRequest(server, prior.taskId, { ...prior, serverId: 'other' }, ['read_skill']),
    ).toBeNull();
    expect(
      grantRequest({ ...server, status: 'UNREACHABLE' }, prior.taskId, prior, ['read_skill']),
    ).toBeNull();
    server.config.permittedTools.push('configured-only');
    expect(grantRequest(server, prior.taskId, prior, ['configured-only'])).toBeNull();
    server.catalog!.tools.find((tool) => tool.name === 'read_skill')!.permitted = false;
    expect(grantRequest(server, prior.taskId, prior, ['read_skill'])).toBeNull();
  });
});

describe('MCP settings editor', () => {
  it('keeps existing grants when toggles return to the original set and marks a new target as unchecked', () => {
    const existing = preset('arxiv');
    const reordered = {
      ...existing.config,
      permittedTools: existing.config.permittedTools.toReversed(),
    };
    expect(serverChange(reordered, '', existing)).toBeNull();
    const custom = { ...reordered, permittedTools: ['read_skill', 'custom_name'] };
    const preview = serverTools(toolPreview(custom, existing));
    expect(preview).toContainEqual(expect.objectContaining({ name: 'custom_name', listed: false }));
    expect(preview).toContainEqual(
      expect.objectContaining({ name: 'search_papers', listed: true }),
    );
    const replacement = ExternalMcpConfigSchema.parse({
      version: 1,
      id: 'arxiv',
      transport: 'streamable-http',
      endpoint: 'https://example.org/mcp',
      permittedTools: ['read_skill'],
    });
    expect(serverTools(toolPreview(replacement, existing))).toMatchObject([
      { name: 'read_skill', summary: '', listed: false, permitted: false },
    ]);
  });
  it('only pins a supported protocol on explicit selection and restores negotiation by omitting the pin', () => {
    for (const transport of ['stdio', 'streamable-http'] as const) {
      const initial = newConnection('example', transport);
      const protocol = connectionProtocol(initial)!;
      expect(protocol.current).toBe('');
      expect(protocol.options).toEqual(['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26']);
      expect(protocol.select('unrecognized')).toBe(initial);
      for (const version of protocol.options) {
        const pinned = protocol.select(version);
        expect(pinned).toEqual({ ...initial, protocolVersion: version });
        expect(connectionProtocol(pinned)!.select('')).toStrictEqual(initial);
      }
      expect(initial).not.toHaveProperty('protocolVersion');
    }
    expect(connectionProtocol(preset('arxiv').config)).toBeNull();
    expect(
      connectionProtocol({
        version: 1,
        id: 'plugin-server',
        transport: 'plugin',
        pluginId: 'example',
        projectId: null,
        permittedTools: [],
        timeoutMs: 15000,
      }),
    ).toBeNull();
    const text = JSON.stringify({
      version: 1,
      id: 'test',
      transport: 'stdio',
      command: 'C:\\tool.exe',
      protocolVersion: 'unknown',
    });
    expect(parseDraft({ kind: 'json', text }, null).error).toContain('协议版本无效');
  });
  it('keeps newly added servers closed until tools are chosen and validates both editor paths', () => {
    for (const transport of ['stdio', 'streamable-http'] as const) {
      const blank = newConnection('test', transport);
      expect(blank.permittedTools).toEqual([]);
      expect(parseDraft({ kind: 'fields', config: blank }, null).error).toBeTruthy();
      const valid =
        blank.transport === 'stdio'
          ? {
              ...blank,
              command: 'C:\\Program Files\\Node\\node.exe',
              args: ['server.mjs', 'two words'],
            }
          : { ...blank, endpoint: 'http://127.0.0.1:4321/mcp' };
      expect(parseDraft({ kind: 'fields', config: valid }, null).config).toEqual(valid);
      expect(parseDraft({ kind: 'json', text: JSON.stringify(valid) }, null).config).toEqual(valid);
      expect(parseDraft({ kind: 'json', text: JSON.stringify(valid) }, preset('arxiv')).error).toBe(
        '编辑服务时请保留服务 ID。',
      );
    }
    for (const command of ['node', 'C:\\Windows\\test.cmd', '/tmp/fixture.ps1']) {
      const text = JSON.stringify({ version: 1, id: 'test', transport: 'stdio', command });
      expect(parseDraft({ kind: 'json', text }, null).error).toBeTruthy();
    }
    const malformed = parseDraft({ kind: 'json', text: '{"private":"hidden-test"' }, null);
    expect(malformed.error).toContain('JSON');
    expect(malformed.error).not.toContain('hidden-test');
    const raw = {
      version: 1,
      id: 'test',
      transport: 'stdio',
      command: '/bin/example',
      permittedTools: ['echo', 'echo'],
    };
    expect(parseDraft({ kind: 'json', text: JSON.stringify(raw) }, null).error).toContain('重复');
  });
  it('never resaves unchanged configurations or carries a bearer token onto a different authentication method', () => {
    const github = { ...preset('github'), credentialConfigured: true };
    expect(canKeepToken(github.config, github)).toBe(true);
    expect(canKeepToken(github.config, { ...github, status: 'DISABLED' })).toBe(false);
    expect(serverChange(github.config, '', github)).toBeNull();
    expect(serverChange(github.config, ' fixture ', github)).toMatchObject({
      bearerToken: 'fixture',
      expectedRevision: 1,
    });
    expect(serverChange(github.config, '', { ...github, status: 'DISABLED' })).toMatchObject({
      expectedRevision: 1,
    });
    const next = ExternalMcpConfigSchema.parse({
      ...github.config,
      endpoint: 'https://other.test/mcp',
    });
    expect(canKeepToken(next, github)).toBe(false);
    expect(bearerEndpoint(next)).not.toBe(bearerEndpoint(github.config));
    const oauth = preset('openalex');
    expect(bearerEndpoint(oauth.config)).toBeNull();
    expect(serverChange(oauth.config, 'fixture', null)).not.toHaveProperty('bearerToken');
  });
});
