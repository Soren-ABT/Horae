import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { IntegrationController } from '../../../packages/control/src/integration-controller.js';
import type {
  InitialMcpGrant,
  McpServerView,
} from '../../../packages/contracts/src/mcp-registry.js';
import { acpParams, invalidParams, type AcpTransport } from './acp-transport.js';
import { openAcpReverse, type AcpClientCapabilities } from './acp-reverse.js';

const name = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u);
const header = z.strictObject({ name: z.string().max(128), value: z.string().max(16_384) });
const spec = z.union([
  z.strictObject({
    type: z.literal('stdio').optional(),
    name,
    command: z.string().min(1).max(4096),
    args: z.array(z.string().max(4096)).max(32).default([]),
    env: z.array(header).max(0).default([]),
  }),
  z.strictObject({
    type: z.literal('http'),
    name,
    url: z.url(),
    headers: z.array(header).max(0).default([]),
  }),
]);

export function clientCapabilities(input: unknown): AcpClientCapabilities {
  const caps = input === undefined ? {} : acpParams(input);
  const fs = caps.fs === undefined ? {} : acpParams(caps.fs);
  return {
    read: fs.readTextFile === true,
    write: fs.writeTextFile === true,
    terminal: caps.terminal === true,
  };
}

export function clientMcpServers(raw: unknown) {
  const parsed = z.array(spec).max(15).safeParse(raw);
  if (!parsed.success || new Set(parsed.data.map((row) => row.name)).size !== parsed.data.length)
    invalidParams('Supply unique ACP MCP servers without inline credentials.');
  return parsed.data;
}
export type AcpMcpServer = ReturnType<typeof clientMcpServers>[number];

function readyGrant(server: McpServerView): InitialMcpGrant | null {
  if (server.status !== 'READY' || !server.catalog)
    invalidParams('Refresh the configured MCP server before opening ACP.');
  const allowedTools = server.catalog.tools
    .filter(({ permitted }) => permitted)
    .map(({ name }) => name);
  return allowedTools.length
    ? {
        serverId: server.config.id,
        serverRevision: server.revision,
        catalogHash: server.catalog.catalogHash,
        allowedTools,
      }
    : null;
}

function matches(server: McpServerView, expected: AcpMcpServer): boolean {
  const cfg = server.config;
  return (
    cfg.id === expected.name &&
    (expected.type === 'http'
      ? cfg.transport === 'streamable-http' &&
        new URL(cfg.endpoint).href === new URL(expected.url).href
      : cfg.transport === 'stdio' &&
        cfg.command === expected.command &&
        JSON.stringify(cfg.args) === JSON.stringify(expected.args))
  );
}

export async function acpIntegrations(
  api: IntegrationController,
  peer: Pick<AcpTransport, 'request'>,
  sessionId: string,
  cwd: string,
  caps: AcpClientCapabilities,
  requested: AcpMcpServer[],
) {
  const grants: InitialMcpGrant[] = [];
  if (requested.length) {
    const installed = await api.mcpServers();
    for (const items of requested) {
      const matched = installed.find((item) => matches(item, items));
      if (!matched)
        invalidParams('Register the matching MCP server in this Horae profile before opening ACP.');
      const grant = readyGrant(matched);
      if (grant) grants.push(grant);
    }
  }
  if (!caps.read && !caps.write && !caps.terminal) return { grants, close: async () => {} };
  const reverse = await openAcpReverse(peer, sessionId, cwd, caps);
  const serverId = 'ide-' + randomUUID();
  let revision: number | undefined;
  const close = async () => {
    await reverse.stop();
    if (revision !== undefined)
      await api.disableMcpServer({ serverId, expectedRevision: revision }).catch(() => {});
  };
  try {
    const saved = await api.saveMcpServer({
      expectedRevision: null,
      bearerToken: reverse.bearer,
      config: {
        id: serverId,
        version: 1,
        transport: 'streamable-http',
        endpoint: reverse.endpoint,
        authentication: 'bearer',
        protocolVersion: '2025-11-25',
        permittedTools: reverse.methods,
        timeoutMs: 45_000,
      },
    });
    revision = saved.revision;
    const grant = readyGrant(await api.refreshMcpServer({ serverId, expectedRevision: revision }));
    if (grant) grants.push(grant);
    return { grants, close };
  } catch (error) {
    await close();
    throw error;
  }
}

export async function applyAcpGrants(
  api: IntegrationController,
  taskId: string,
  grants: InitialMcpGrant[],
) {
  if (!grants.length) return;
  const current = await api.mcpTaskGrants(taskId);
  for (const grant of grants) {
    const existing = current.find(({ serverId }) => serverId === grant.serverId);
    if (
      existing?.status === 'ACTIVE' &&
      existing.serverRevision === grant.serverRevision &&
      existing.catalogHash === grant.catalogHash &&
      JSON.stringify(existing.allowedTools) === JSON.stringify(grant.allowedTools)
    )
      continue;
    await api.changeMcpGrant({
      ...grant,
      taskId,
      action: 'grant',
      expectedGrantRevision: existing?.grantRevision ?? null,
    });
  }
}
