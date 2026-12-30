import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { mcpScopeDirectory } from '../apps/desktop/src/renderer/integrations/mcp-scope.js';
import { mcpScopeDestination } from '../apps/desktop/src/renderer/features/settings/mcp-scope.js';
import {
  grantStatus,
  serverTools,
} from '../apps/desktop/src/renderer/features/settings/mcp-catalog.js';
import { McpInventory } from '../apps/desktop/src/renderer/features/settings/mcp-tools.js';
import type { McpTaskGrant, McpServerView } from '../packages/contracts/src/mcp-registry.js';
import { defaultMcpServers } from '../packages/knowledge/src/scholarly-catalog.js';

const { credentialRef, ...preset } = defaultMcpServers().find(
  (server) => server.config.id === 'arxiv',
)!;
const server: McpServerView = { ...preset, credentialConfigured: !!credentialRef };
const intent = { taskId: 'current', serverId: server.config.id, grantRevision: 3 };
const active: McpTaskGrant = {
  ...intent,
  serverRevision: server.revision,
  catalogHash: server.catalog!.catalogHash,
  allowedTools: ['read_skill', 'search_papers'],
  status: 'ACTIVE',
};
const revoked: McpTaskGrant = { ...active, grantRevision: 4, status: 'REVOKED' };
const foreign = { ...active, taskId: 'other', allowedTools: ['private_tool'] };
const chats = { taskId: 'current', loading: false, failed: false, grants: [active] };
const directory = { servers: [server], loading: false, loadFailed: false };

describe('MCP scope handoff', () => {
  it('puts verified grants first only in the chat inventory and never mutates the source list', () => {
    const tools = serverTools(server);
    const order = tools.map((tool) => tool.name);
    const inventory = (ready: boolean, granted?: string[]) =>
      renderToStaticMarkup(
        createElement(McpInventory, { config: server.config, tools, ready, granted }),
      );
    const names = (html: string) =>
      [...html.matchAll(/<code[^>]*>([^<]+)<\/code>/gu)].map((match) => match[1]);
    const html = inventory(true, active.allowedTools);
    expect(names(html).slice(0, 2)).toEqual(['read_skill', 'search_papers']);
    expect(html.match(/data-granted="true"/gu)).toHaveLength(2);
    expect(names(inventory(true))).toEqual(order);
    const offline = inventory(false, active.allowedTools);
    expect(names(offline)).toEqual(order);
    expect(offline).not.toContain('data-granted');
    expect(tools.map((tool) => tool.name)).toEqual(order);
  });
  it('indexes only active grants for the selected chat and returns no connection details', () => {
    const data = mcpScopeDirectory('current', [
      active,
      foreign,
      { ...revoked, serverId: 'removed' },
    ]);
    expect(data.serverCount).toBe(1);
    expect(data.toolCount).toBe(2);
    expect(data.filter('')).toStrictEqual([
      {
        serverId: 'arxiv',
        grantRevision: 3,
        toolCount: 2,
        tools: ['read_skill', 'search_papers'],
      },
    ]);
    expect(data.filter('private_tool')).toEqual([]);
    expect(data.filter(active.catalogHash)).toEqual([]);
    expect(mcpScopeDirectory('', [active]).filter('')).toEqual([]);
  });
  it('cannot restore a revoked record via stale, repeated or out-of-order input', () => {
    for (const rows of [
      [active, revoked],
      [revoked, active],
      [{ ...revoked, grantRevision: 3 }, active],
    ]) {
      expect(mcpScopeDirectory('current', rows).serverCount).toBe(0);
    }
  });
  it('presents matching tools first and keeps the source order intact', () => {
    const data = mcpScopeDirectory('current', [active]);
    const row = data.filter('ＡＲＸＩＶ SEARCH')[0]!;
    expect(row.tools).toEqual(['search_papers', 'read_skill']);
    row.tools.pop();
    expect(data.filter('read SEARCH')[0]?.tools).toHaveLength(2);
    expect(data.filter('arxiv missing')).toEqual([]);
    expect(data.filter('')[0]?.tools).toEqual(['read_skill', 'search_papers']);
    expect(active.allowedTools).toEqual(['read_skill', 'search_papers']);
  });
  it('ranks a direct server id before a tool match and caps only the displayed results', () => {
    const many = Array.from({ length: 12 }, (_, index) => ({
      ...active,
      serverId: 'a' + index,
      allowedTools: ['arxiv'],
    }));
    const data = mcpScopeDirectory('current', [...many, active]);
    expect(data.serverCount).toBe(13);
    expect(data.toolCount).toBe(14);
    expect(data.filter('')).toHaveLength(8);
    expect(data.filter('arxiv', 1)[0]?.serverId).toBe('arxiv');
    expect(data.filter('', 0)).toEqual([]);
    expect(data.filter('read_skill')[0]?.serverId).toBe('arxiv');
  });
  it('waits for the selected chat, grants and service list, separating failures from a changed grant', () => {
    expect(
      mcpScopeDestination(intent, 'current', { ...chats, taskId: '', loading: true }, directory),
    ).toBe('waiting');
    expect(mcpScopeDestination(intent, 'current', { ...chats, grants: undefined }, directory)).toBe(
      'waiting',
    );
    expect(mcpScopeDestination(intent, 'current', chats, { ...directory, loading: true })).toBe(
      'waiting',
    );
    expect(mcpScopeDestination(intent, 'current', { ...chats, grants: null }, directory)).toBe(
      'failed',
    );
    expect(mcpScopeDestination(intent, 'current', chats, { ...directory, loadFailed: true })).toBe(
      'failed',
    );
    expect(
      mcpScopeDestination(intent, 'current', { ...chats, taskId: '', failed: true }, directory),
    ).toBe('failed');
  });
  it('never focuses an old, ambiguous, missing, foreign or revoked grant', () => {
    for (const grants of [
      [],
      [foreign],
      [active, active],
      [revoked],
      [{ ...active, grantRevision: 8 }],
    ]) {
      expect(mcpScopeDestination(intent, 'current', { ...chats, grants }, directory)).toBe(
        'changed',
      );
    }
    expect(mcpScopeDestination(intent, 'other', chats, directory)).toBe('changed');
    expect(mcpScopeDestination(intent, 'current', { ...chats, taskId: 'other' }, directory)).toBe(
      'changed',
    );
    expect(mcpScopeDestination(intent, 'current', chats, { ...directory, servers: [] })).toBe(
      'changed',
    );
    expect(mcpScopeDestination(intent, null, null, directory)).toBe('changed');
  });
  it('locates an unchanged saved grant even when the ordinary settings row must show a warning', () => {
    expect(mcpScopeDestination(intent, 'current', chats, directory)).toBe('verified');
    const changed = { ...server, revision: server.revision + 1 };
    expect(
      mcpScopeDestination(intent, 'current', chats, { ...directory, servers: [changed] }),
    ).toBe('verified');
    expect(grantStatus(changed, active)).toBe('changed');
  });
});
