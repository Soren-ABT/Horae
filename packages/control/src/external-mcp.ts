import { createHash } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import { dirname, isAbsolute } from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { canonicalJson, HoraeError } from '../../contracts/src/index.js';
import { hostExecEnvironment } from '../../contracts/src/host-exec.js';
import {
  ExternalMcpCallSchema,
  ExternalMcpCatalogSchema,
  ExternalMcpConfigSchema,
  MCP_APP_MIME,
  McpToolUiSchema,
  mcpToolVisible,
  type ExternalMcpCatalog,
  type ExternalMcpConfig,
  type ExternalMcpResult,
  type ExternalMcpTool,
} from '../../contracts/src/external-mcp.js';
import { withMcpStdioSession } from '../../knowledge/src/mcp-stdio-session.js';
import { withMcpHttpSession, type McpHttpOptions } from './mcp-http-session.js';

const MAX_TRANSPORT_BYTES = 256 * 1024;
const MAX_TOOL_LIST_BYTES = 128 * 1024;
const MAX_RESULT_BYTES = 32_768;
const digest = (value: unknown) => createHash('sha256').update(canonicalJson(value)).digest('hex');

function fail(code: string, message: string): never {
  throw new HoraeError(code, message);
}

function requestOptions(config: ExternalMcpConfig, signal: AbortSignal) {
  return {
    signal,
    timeout: config.timeoutMs,
    maxTotalTimeout: config.timeoutMs,
    resetTimeoutOnProgress: false,
  };
}

async function readCatalog(
  client: Client,
  config: ExternalMcpConfig,
  signal: AbortSignal,
  launchHash: string,
): Promise<ExternalMcpCatalog> {
  const info = client.getServerVersion();
  if (!info || !client.getServerCapabilities()?.tools)
    fail('MCP_TOOLS_UNAVAILABLE', 'The selected server does not expose tools');
  const tools: ExternalMcpTool[] = [];
  const names = new Set<string>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await client.listTools(cursor ? { cursor } : undefined, {
      ...requestOptions(config, signal),
      cacheMode: 'bypass',
    });
    for (const tool of page.tools) {
      if (!tool.name || tool.name.length > 128 || names.has(tool.name) || tools.length >= 128)
        fail(
          'MCP_TOOL_CATALOG_INVALID',
          'The server returned duplicate or overlarge tool metadata',
        );
      names.add(tool.name);
      const ui = McpToolUiSchema.safeParse(tool._meta?.ui);
      if (tool._meta?.ui !== undefined && !ui.success)
        fail('MCP_TOOL_CATALOG_INVALID', 'The server returned invalid app metadata');
      tools.push({
        name: tool.name,
        description: tool.description?.slice(0, 512) ?? null,
        inputSchema: tool.inputSchema,
        permitted: config.permittedTools.includes(tool.name),
        ...(ui.success ? { ui: ui.data } : {}),
      });
    }
    cursor = page.nextCursor;
    if (cursor) {
      if (cursors.has(cursor) || cursors.size >= 3)
        fail('MCP_CATALOG_PAGE_LIMIT', 'The tool catalog exceeds four pages');
      cursors.add(cursor);
    }
  } while (cursor);
  tools.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const catalog = {
    version: 1 as const,
    serverId: config.id,
    launchHash,
    serverInfo: { name: info.name, version: info.version },
    tools,
  };
  const encoded = canonicalJson(catalog);
  if (Buffer.byteLength(encoded) > MAX_TOOL_LIST_BYTES)
    fail('MCP_TOOL_CATALOG_INVALID', 'Tool declarations are too large');
  return ExternalMcpCatalogSchema.parse({ ...catalog, catalogHash: digest(catalog) });
}

export function createExternalMcpClient(config: ExternalMcpConfig): Client {
  return new Client(
    { name: 'horae-mcp-client', version: '1.0.0' },
    {
      capabilities: { extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: [MCP_APP_MIME] } } },
      inputRequired: { autoFulfill: false },
      listMaxPages: 4,
      defaultCacheTtlMs: 0,
      cachePartition: config.id,
      ...(config.protocolVersion
        ? {
            versionNegotiation: {
              mode: config.protocolVersion.startsWith('2025-')
                ? 'legacy'
                : { pin: config.protocolVersion },
            },
          }
        : {}),
    },
  );
}

async function useServer<T>(
  config: ExternalMcpConfig,
  signal: AbortSignal | undefined,
  http: McpHttpOptions,
  action: (client: Client, signal: AbortSignal, launchHash: string) => Promise<T>,
) {
  signal?.throwIfAborted();
  const client = createExternalMcpClient(config);
  const connectedAction = (connected: Client, current: AbortSignal, launchHash: string) => {
    if (
      config.protocolVersion &&
      connected.getNegotiatedProtocolVersion() !== config.protocolVersion
    )
      fail(
        'MCP_PROTOCOL_VERSION_MISMATCH',
        'The MCP server negotiated a different protocol revision',
      );
    return action(connected, current, launchHash);
  };
  if (config.transport === 'streamable-http') {
    const launchHash = digest({
      version: config.version,
      id: config.id,
      transport: config.transport,
      endpoint: new URL(config.endpoint).href,
      protocolVersion: config.protocolVersion ?? null,
      authentication: config.authentication,
      authorizationIdentity:
        config.authentication === 'none' ? null : (http.authentication?.identity ?? null),
      permittedTools: [...new Set(config.permittedTools)].sort(),
    });
    return withMcpHttpSession(client, config, http, signal, (connected, current) =>
      connectedAction(connected, current, launchHash),
    );
  }
  if (config.transport === 'plugin' || config.transport === 'builtin')
    fail(
      'PLUGIN_INSTALLATION_REQUIRED',
      'Use the profile integration to call a locked plugin tool',
    );
  if (
    !isAbsolute(config.command) ||
    (config.cwd && !isAbsolute(config.cwd)) ||
    /\.(?:bat|cmd|com|ps1)$/i.test(config.command)
  )
    fail(
      'MCP_INVALID_COMMAND',
      'Set an absolute executable path and optional absolute working directory',
    );
  const command = await realpath(config.command);
  if (!(await stat(command)).isFile())
    fail('MCP_INVALID_COMMAND', 'The selected executable is missing');
  const cwd = config.cwd ? await realpath(config.cwd) : dirname(command);
  if (!(await stat(cwd)).isDirectory())
    fail('MCP_INVALID_DIRECTORY', 'The selected working directory is missing');
  const launchHash = digest({
    version: config.version,
    id: config.id,
    transport: config.transport,
    protocolVersion: config.protocolVersion ?? null,
    command,
    cwd,
    args: config.args,
    permittedTools: [...new Set(config.permittedTools)].sort(),
  });
  return withMcpStdioSession(
    client,
    {
      command,
      args: config.args,
      cwd,
      env: hostExecEnvironment(process.env),
      stderr: 'pipe',
      maxBufferSize: MAX_TRANSPORT_BYTES,
    },
    {
      domain: 'MCP',
      requestMs: config.timeoutMs,
      lifetimeMs: Math.min(120_000, config.timeoutMs * 3),
      ...(signal ? { signal } : {}),
    },
    (connected, current) => connectedAction(connected, current, launchHash),
  );
}

export function discoverExternalMcp(
  rawConfig: unknown,
  signal?: AbortSignal,
  http: McpHttpOptions = {},
): Promise<ExternalMcpCatalog> {
  const config = ExternalMcpConfigSchema.parse(rawConfig);
  return useServer(config, signal, http, (client, current, launchHash) =>
    readCatalog(client, config, current, launchHash),
  );
}

interface McpCallOptions extends McpHttpOptions {
  outputLimitBytes?: number;
  beforeCall?: () => Promise<void>;
  consumer?: 'model' | 'app';
}

export async function requestExternalMcpTool(
  rawConfig: unknown,
  rawCall: unknown,
  signal?: AbortSignal,
  http: McpCallOptions = {},
) {
  const config = ExternalMcpConfigSchema.parse(rawConfig);
  const call = ExternalMcpCallSchema.parse(rawCall);
  if (!config.permittedTools.includes(call.tool))
    fail('MCP_TOOL_NOT_GRANTED', 'The configuration has no grant for this tool');
  if (Buffer.byteLength(canonicalJson(call.arguments)) > 32_768)
    fail('MCP_ARGUMENT_LIMIT', 'Tool arguments exceed 32 KiB');
  return useServer(config, signal, http, async (client, current, launchHash) => {
    const catalog = await readCatalog(client, config, current, launchHash);
    if (
      catalog.catalogHash !== call.catalogHash ||
      !catalog.tools.some(
        (tool) =>
          tool.name === call.tool &&
          tool.permitted &&
          (!http.consumer || mcpToolVisible(tool, http.consumer)),
      )
    )
      fail('MCP_CATALOG_CHANGED', 'Discover the server again before calling this tool');
    await http.beforeCall?.();
    current.throwIfAborted();
    return client.callTool(
      { name: call.tool, arguments: call.arguments },
      requestOptions(config, current),
    );
  });
}

export async function callExternalMcp(
  rawConfig: unknown,
  rawCall: unknown,
  signal?: AbortSignal,
  http: McpCallOptions = {},
): Promise<ExternalMcpResult> {
  const config = ExternalMcpConfigSchema.parse(rawConfig);
  const call = ExternalMcpCallSchema.parse(rawCall);
  const response = await requestExternalMcpTool(config, call, signal, http);
  const bytes = Buffer.from(
    canonicalJson({
      content: response.content,
      structuredContent: response.structuredContent ?? null,
    }),
    'utf8',
  );
  const outputLimit = Math.min(MAX_RESULT_BYTES, http.outputLimitBytes ?? MAX_RESULT_BYTES);
  const text = new TextDecoder('utf-8').decode(bytes.subarray(0, outputLimit), {
    stream: bytes.length > outputLimit,
  });
  return {
    version: 1,
    serverId: config.id,
    tool: call.tool,
    catalogHash: call.catalogHash,
    status: response.isError ? 'FAILED' : 'SUCCEEDED',
    assurance: 'NOT_PROVEN',
    text,
    truncated: bytes.length > outputLimit,
  };
}

export async function readExternalMcpApp(
  config: ExternalMcpConfig,
  input: { catalogHash: string; tool: string; resourceUri: string },
  signal: AbortSignal,
  options: McpHttpOptions,
  authorize: () => Promise<void>,
): Promise<string> {
  return useServer(config, signal, options, async (client, current, launchHash) => {
    const catalog = await readCatalog(client, config, current, launchHash);
    if (
      catalog.catalogHash !== input.catalogHash ||
      !catalog.tools.some(
        (tool) =>
          tool.name === input.tool && tool.permitted && tool.ui?.resourceUri === input.resourceUri,
      )
    )
      fail('MCP_CATALOG_CHANGED', 'The app is no longer in the approved catalog');
    await authorize();
    const resource = await client.readResource(
      { uri: input.resourceUri },
      requestOptions(config, current),
    );
    const content = resource.contents.length === 1 ? resource.contents[0] : undefined;
    if (
      content?.uri !== input.resourceUri ||
      content.mimeType !== MCP_APP_MIME ||
      !('text' in content) ||
      Buffer.byteLength(content.text, 'utf8') > 192 * 1024
    )
      fail('MCP_APP_RESOURCE_INVALID', 'The MCP app did not return the requested HTML resource');
    return content.text;
  });
}
