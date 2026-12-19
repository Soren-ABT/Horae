import { randomUUID } from 'node:crypto';
import { HoraeError, canonicalJson } from '../../contracts/src/index.js';
import {
  mcpToolVisible,
  type ExternalMcpCall,
  type ExternalMcpResult,
} from '../../contracts/src/external-mcp.js';
import type { ManagedMcpServer } from '../../contracts/src/mcp-registry.js';
import {
  MCP_TOOL_RESULT_BYTES,
  type McpToolDescriptor,
  type McpToolResult,
} from '../../contracts/src/mcp-tool.js';
import type { UserToolNextResult } from '../../contracts/src/user-task.js';
import type { KernelClient, TaskView } from './index.js';

export interface McpToolExecutionPort {
  call(
    server: ManagedMcpServer,
    input: ExternalMcpCall,
    signal: AbortSignal | undefined,
    beforeCall: () => Promise<void>,
    scope?: { taskId: string; requestId: string; turnId: string },
  ): Promise<ExternalMcpResult>;
}

function readCatalog(server: ManagedMcpServer, descriptor: McpToolDescriptor): McpToolResult {
  if (descriptor.call.name !== 'mcp.catalog' || !server.catalog)
    throw new HoraeError('MCP_CATALOG_UNAVAILABLE', 'The approved tool catalog is unavailable');
  const { serverId, catalogHash } = descriptor.mcp;
  const input = descriptor.call.arguments;
  const tools = server.catalog.tools.filter(
    (tool) =>
      tool.permitted &&
      mcpToolVisible(tool, 'model') &&
      descriptor.mcp.allowedTools.includes(tool.name),
  );
  if (input.tool === undefined) {
    const items = tools
      .slice(input.offset, input.offset + 8)
      .map(({ name, description }) => ({ name, description }));
    return {
      name: 'mcp.catalog',
      status: 'OK',
      payload: {
        kind: 'tools',
        serverId,
        catalogHash,
        items,
        nextOffset: input.offset + items.length < tools.length ? input.offset + items.length : null,
      },
    };
  }
  const tool = tools.find((tool) => tool.name === input.tool);
  if (!tool)
    throw new HoraeError('MCP_TOOL_NOT_GRANTED', 'This session does not grant the selected tool');
  const characters = Array.from(canonicalJson(tool.inputSchema));
  const end = Math.min(input.offset + 4096, characters.length);
  return {
    name: 'mcp.catalog',
    status: 'OK',
    payload: {
      kind: 'schema',
      serverId,
      catalogHash,
      tool: tool.name,
      content: characters.slice(input.offset, end).join(''),
      nextOffset: end < characters.length ? end : null,
    },
  };
}

async function invoke(
  client: KernelClient,
  taskId: string,
  turnId: string,
  descriptor: McpToolDescriptor,
  options: { mcp?: McpToolExecutionPort; signal?: AbortSignal },
): Promise<McpToolResult> {
  options.signal?.throwIfAborted();
  const { requestId, attemptId, mcp, call } = descriptor;
  const authorize = async () => {
    const server = await client.request<ManagedMcpServer | null>('mcp.toolLease', {
      taskId,
      requestId,
      attemptId,
    });
    if (
      server?.revision !== mcp.serverRevision ||
      server?.catalog?.catalogHash !== mcp.catalogHash ||
      server.config.id !== mcp.serverId
    )
      throw new HoraeError('MCP_GRANT_CHANGED', 'The MCP release is no longer current');
    return server;
  };
  const server = await authorize();
  if (call.name === 'mcp.catalog') return readCatalog(server, descriptor);
  if (!options.mcp)
    throw new HoraeError('MCP_EXECUTOR_REQUIRED', 'MCP requires the configured control service');
  options.signal?.throwIfAborted();
  const result = await options.mcp.call(
    server,
    {
      tool: call.arguments.tool,
      arguments: call.arguments.arguments,
      catalogHash: mcp.catalogHash,
    },
    options.signal,
    async () => {
      await authorize();
    },
    { taskId, requestId, turnId },
  );
  return result.status === 'SUCCEEDED'
    ? { name: 'mcp.call', status: 'OK', payload: result }
    : {
        name: 'mcp.call',
        status: 'ERROR',
        payload: { code: 'MCP_TOOL_ERROR', observation: result },
      };
}

export async function executeReleasedMcpTool(
  client: KernelClient,
  issued: UserToolNextResult,
  descriptor: McpToolDescriptor,
  options: { mcp?: McpToolExecutionPort; signal?: AbortSignal },
): Promise<TaskView> {
  const task = issued.view.task;
  let result: McpToolResult;
  try {
    result = await invoke(client, task.id, issued.request!.sourceTurnId, descriptor, options);
    if (Buffer.byteLength(canonicalJson(result)) > MCP_TOOL_RESULT_BYTES)
      throw new HoraeError(
        'MCP_RESULT_LIMIT',
        'The MCP observation exceeds the reserved result bytes',
      );
  } catch (error) {
    result = {
      name: descriptor.call.name,
      status: 'ERROR',
      payload: { code: error instanceof HoraeError ? error.code : 'MCP_RESULT_UNKNOWN' },
    };
  }
  const artifact = await client.putArtifact(canonicalJson(result));
  const receipt = await client.putArtifact(
    canonicalJson({
      version: 1,
      executorVersion: 'managed-mcp-v1',
      requestId: descriptor.requestId,
      attemptId: descriptor.attemptId,
      argsHash: descriptor.argsHash,
      binding: descriptor.mcp,
      resultArtifactHash: artifact.hash,
    }),
  );
  return client.request('user.toolResult', {
    id: randomUUID(),
    taskId: task.id,
    ownerEpoch: task.ownerEpoch,
    requestId: descriptor.requestId,
    receiptArtifactHash: receipt.hash,
  });
}
