import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { parseArgs } from 'node:util';
import {
  ExternalMcpConfigSchema,
  type ExternalMcpConfig,
} from '../../../packages/contracts/src/external-mcp.js';
import {
  callExternalMcp,
  discoverExternalMcp,
} from '../../../packages/control/src/external-mcp.js';
import type { McpHttpOptions } from '../../../packages/control/src/mcp-http-session.js';
import { HoraeApiError, type HoraeClient } from '../../../packages/sdk/src/index.js';
import { sessionClient } from './session-client.js';
import { setupMcp } from './mcp-setup.js';

async function saveMcpConfiguration(api: HoraeClient, config: ExternalMcpConfig) {
  const prior = await api.mcpServer(config.id).catch((error: unknown) => {
    if (error instanceof HoraeApiError && error.code === 'MCP_SERVER_NOT_FOUND') return null;
    throw error;
  });
  const bearerToken =
    config.transport === 'streamable-http' && config.authentication === 'bearer'
      ? process.env.HORAE_MCP_BEARER_TOKEN
      : undefined;
  return api.saveMcpServer({
    expectedRevision: prior?.revision ?? null,
    config,
    ...(bearerToken ? { bearerToken } : {}),
  });
}

async function manageMcp(args: string[]): Promise<unknown> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { server: { type: 'string' } },
  });
  const [operation, target, ...extra] = positionals;
  const api = sessionClient(values.server);
  if (operation === 'app' && target && extra.length === 1)
    return api.openMcpApp({ taskId: target, requestId: extra[0]! });
  if (operation === 'close-app' && target && !extra.length) return api.closeMcpApp(target);
  if (operation === 'setup' && !target)
    return setupMcp(api, (config) => saveMcpConfiguration(api, config));
  if (operation === 'servers' && !target) return api.mcpServers();
  if (operation === 'grants' && target && !extra.length) return api.mcpTaskGrants(target);
  if ((operation === 'grant' || operation === 'revoke') && target && extra[0]) {
    const [serverId, ...allowedTools] = extra;
    const prior = (await api.mcpTaskGrants(target)).find((grant) => grant.serverId === serverId);
    if (operation === 'revoke') {
      if (allowedTools.length || !prior)
        throw new Error('Use mcp revoke <session-id> <server-id>.');
      return api.changeMcpGrant({
        action: 'revoke',
        taskId: target,
        serverId,
        expectedGrantRevision: prior.grantRevision,
      });
    }
    const server = await api.mcpServer(serverId);
    if (!allowedTools.length || server.status !== 'READY' || !server.catalog)
      throw new Error('Refresh the server and use mcp grant <session-id> <server-id> <tool...>.');
    return api.changeMcpGrant({
      action: 'grant',
      taskId: target,
      serverId,
      expectedGrantRevision: prior?.grantRevision ?? null,
      serverRevision: server.revision,
      catalogHash: server.catalog.catalogHash,
      allowedTools,
    });
  }
  if (target && !extra.length && operation === 'configure') {
    const config = ExternalMcpConfigSchema.parse(JSON.parse(await readFile(target, 'utf8')));
    return saveMcpConfiguration(api, config);
  }
  if (operation === 'auth-status' && target && !extra.length) return api.mcpAuthorization(target);
  if (operation === 'auth-cancel' && target && extra.length === 1)
    return api.cancelMcpAuthorization(target, extra[0]!);
  if (
    target &&
    !extra.length &&
    ['status', 'refresh', 'disable', 'authorize', 'reconnect'].includes(operation ?? '')
  ) {
    const current = await api.mcpServer(target);
    if (operation === 'status') return current;
    const input = { serverId: target, expectedRevision: current.revision };
    if (operation === 'disable') return api.disableMcpServer(input);
    if (operation === 'authorize') return api.authorizeMcpServer(input);
    const server = await api.refreshMcpServer(input);
    if (
      operation === 'reconnect' &&
      server.status === 'AUTH_REQUIRED' &&
      server.config.transport === 'streamable-http' &&
      server.config.authentication === 'oauth'
    )
      return { server, authorization: await api.authorizeMcpServer(input) };
    return server;
  }
  throw new Error(
    'Use mcp setup | servers | configure <config.json> | status|refresh|reconnect|authorize|auth-status|disable <server-id> | auth-cancel <server-id> <attempt-id>.',
  );
}

export async function runMcpCli(args: string[]): Promise<unknown> {
  const [operation, configPath, catalogHash, tool, argumentsPath] = args;
  if (operation !== 'discover' && operation !== 'call') return manageMcp(args);
  if (
    !configPath ||
    !(
      (operation === 'discover' && args.length === 2) ||
      (operation === 'call' && args.length === 5)
    )
  )
    throw new Error(
      'Usage: mcp discover <config.json> | mcp call <config.json> <catalog-hash> <tool> <arguments.json>',
    );
  const config = ExternalMcpConfigSchema.parse(JSON.parse(await readFile(configPath, 'utf8')));
  const http: McpHttpOptions = {};
  if (config.transport === 'streamable-http' && config.authentication === 'bearer') {
    const token = process.env.HORAE_MCP_BEARER_TOKEN;
    if (token)
      http.authentication = {
        kind: 'bearer',
        identity: createHash('sha256').update(token).digest('hex'),
        token: async () => token,
      };
  }
  const cancellation = new AbortController();
  const interrupt = () => cancellation.abort(new Error('MCP_CANCELLED'));
  process.once('SIGINT', interrupt);
  try {
    return operation === 'discover'
      ? await discoverExternalMcp(config, cancellation.signal, http)
      : await callExternalMcp(
          config,
          { catalogHash, tool, arguments: JSON.parse(await readFile(argumentsPath!, 'utf8')) },
          cancellation.signal,
          http,
        );
  } finally {
    process.removeListener('SIGINT', interrupt);
  }
}
