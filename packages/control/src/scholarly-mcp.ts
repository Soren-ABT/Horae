import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { McpServer, fromJsonSchema } from '@modelcontextprotocol/server';
import { canonicalJson, HoraeError } from '../../contracts/src/index.js';
import type {
  ExternalMcpCall,
  ExternalMcpConfig,
  ExternalMcpResult,
} from '../../contracts/src/external-mcp.js';
import { scholarlyCatalog } from '../../knowledge/src/scholarly-catalog.js';
import { scholarlyTools, type ScholarlyTool } from '../../contracts/src/mcp-presets.js';

export async function callScholarlyMcp(
  config: ExternalMcpConfig,
  call: ExternalMcpCall,
  signal: AbortSignal,
  run: (tool: ScholarlyTool, args: Record<string, unknown>) => Promise<unknown>,
): Promise<ExternalMcpResult> {
  const catalog = scholarlyCatalog(config);
  if (
    catalog.catalogHash !== call.catalogHash ||
    !catalog.tools.some((t) => t.name === call.tool && t.permitted)
  )
    throw new HoraeError('MCP_GRANT_CHANGED', 'Refresh the research MCP grant');
  const server = new McpServer(catalog.serverInfo, { capabilities: { tools: {} } });
  for (const spec of catalog.tools) {
    const tool = spec.name as ScholarlyTool;
    server.registerTool(
      tool,
      { description: spec.description!, inputSchema: fromJsonSchema(spec.inputSchema) },
      async (args) => {
        signal.throwIfAborted();
        const value = await run(tool, scholarlyTools[tool].schema.parse(args));
        const text = canonicalJson(value);
        if (Buffer.byteLength(text) > 24 * 1024)
          throw new Error('结果较长，请缩小范围或分批读取。');
        return { resultType: 'complete' as const, content: [{ type: 'text' as const, text }] };
      },
    );
  }
  const client = new Client({ name: 'horae-research', version: '1.0.0' });
  const [local, remote] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(remote);
    await client.connect(local, { signal, timeout: config.timeoutMs });
    const response = await client.callTool(
      { name: call.tool, arguments: call.arguments },
      { signal, timeout: config.timeoutMs },
    );
    const first = response.content[0];
    return {
      version: 1,
      serverId: config.id,
      catalogHash: call.catalogHash,
      tool: call.tool,
      status: response.isError ? 'FAILED' : 'SUCCEEDED',
      assurance: 'NOT_PROVEN',
      text: first?.type === 'text' ? first.text : '',
      truncated: false,
    };
  } finally {
    await Promise.allSettled([client.close(), server.close()]);
  }
}
