import { HoraeError } from '../../contracts/src/index.js';
import type { McpToolResult } from '../../contracts/src/mcp-tool.js';
import type { UserToolRequest } from '../../contracts/src/user-task.js';

export function verifyMcpToolResult(request: UserToolRequest, result: McpToolResult): void {
  const { mcpBinding: binding, call } = request;
  const invalid = () =>
    new HoraeError('TOOL_RECEIPT_MISMATCH', 'MCP observation does not match its authorized call');
  if (!binding || call.name !== result.name) throw invalid();
  const observation = result.status === 'OK' ? result.payload : result.payload.observation;
  if (!observation) return;
  if (observation.serverId !== binding.serverId || observation.catalogHash !== binding.catalogHash)
    throw invalid();
  if (call.name === 'mcp.call') {
    if (
      !('tool' in observation) ||
      'kind' in observation ||
      observation.tool !== call.arguments.tool ||
      observation.status !== (result.status === 'OK' ? 'SUCCEEDED' : 'FAILED')
    )
      throw invalid();
  } else if (call.name === 'mcp.catalog') {
    if (!('kind' in observation) || result.status !== 'OK') throw invalid();
    if (observation.kind === 'tools') {
      if (
        call.arguments.tool !== undefined ||
        observation.items.some(({ name }) => !binding.allowedTools.includes(name))
      )
        throw invalid();
    } else if (observation.tool !== call.arguments.tool) {
      throw invalid();
    }
  }
}
