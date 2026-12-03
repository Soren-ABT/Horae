import { createInterface } from 'node:readline/promises';
import {
  ExternalMcpConfigSchema,
  type ExternalMcpConfig,
} from '../../../packages/contracts/src/external-mcp.js';
import type { McpServerView } from '../../../packages/contracts/src/mcp-registry.js';
import type { HoraeClient } from '../../../packages/sdk/src/index.js';

export async function setupMcp(
  api: HoraeClient,
  save: (config: ExternalMcpConfig) => Promise<McpServerView>,
): Promise<unknown> {
  if (!process.stdin.isTTY || !process.stderr.isTTY)
    throw new Error('Use mcp setup in a terminal or mcp configure <config.json>.');
  const terminal = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const id = (await terminal.question('Server ID: ')).trim();
    const transport = (await terminal.question('Transport (stdio or streamable-http): ')).trim();
    let location;
    if (transport === 'stdio') {
      const command = (await terminal.question('Absolute command path: ')).trim();
      const args = JSON.parse(
        (await terminal.question('Arguments as a JSON array ([]): ')) || '[]',
      );
      location = { command, args };
    } else if (transport === 'streamable-http') {
      const endpoint = (await terminal.question('MCP endpoint: ')).trim();
      const authentication =
        (await terminal.question('Authentication (none, bearer or oauth): ')).trim() || 'none';
      if (authentication === 'bearer' && !process.env.HORAE_MCP_BEARER_TOKEN)
        throw new Error(
          'Set HORAE_MCP_BEARER_TOKEN before setting up a bearer-authenticated server.',
        );
      location = { endpoint, authentication };
    } else {
      throw new Error('Choose stdio or streamable-http.');
    }
    const permittedTools = (
      await terminal.question('Permitted tool names, separated by commas (optional): ')
    )
      .split(',')
      .map((name) => name.trim())
      .filter(Boolean);
    const config = ExternalMcpConfigSchema.parse({
      version: 1,
      id,
      transport,
      permittedTools,
      ...location,
    });
    const saved = await save(config);
    const input = { serverId: saved.config.id, expectedRevision: saved.revision };
    const server = await api.refreshMcpServer(input);
    if (
      config.transport === 'streamable-http' &&
      config.authentication === 'oauth' &&
      server.status === 'AUTH_REQUIRED'
    )
      return { server, authorization: await api.authorizeMcpServer(input) };
    return server;
  } finally {
    terminal.close();
  }
}
