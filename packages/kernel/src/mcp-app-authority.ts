import { createHash } from 'node:crypto';
import { canonicalJson, HoraeError, type Task } from '../../contracts/src/index.js';
import { mcpToolVisible } from '../../contracts/src/external-mcp.js';
import {
  McpAppReleaseSchema,
  McpAppSettleSchema,
  OpenMcpAppSchema,
} from '../../contracts/src/mcp-app.js';
import type { UserToolRequest } from '../../contracts/src/user-task.js';
import type { Store } from '../../storage/src/index.js';
import { readMcpServer } from './mcp-registry.js';
import { currentMcpBinding } from './mcp-task-grants.js';
import { findToolVeto } from './tool-rule-matching.js';
import { toolRuleView } from './tool-rule-state.js';
import { taskPlanAllowsEffects } from './task-plan-state.js';

const RECORD = 'mcp-app-action';

interface AppAction {
  taskId: string;
  appId: string;
  sourceRequestId: string;
  serverId: string;
  catalogHash: string;
  grantRevision: number;
  tool: string;
  argsDigest: string;
  status: 'RELEASED' | 'SUCCEEDED' | 'FAILED';
}

export class McpAppAuthority {
  constructor(
    private readonly store: Store,
    private readonly owner: { id: string; epoch: number },
    private readonly task: (id: string) => Task,
  ) {}

  inspect(raw: unknown) {
    const { taskId, requestId } = OpenMcpAppSchema.parse(raw);
    this.assertOwner();
    const task = this.task(taskId);
    const request = this.store.getRecord<UserToolRequest>('user-tool-request', requestId);
    if (
      request?.taskId !== task.id ||
      request.state !== 'SUCCEEDED' ||
      request.call.name !== 'mcp.call' ||
      !request.mcpBinding ||
      !request.resultArtifactHash ||
      request.authorizationVersion !== task.authorizationVersion ||
      ['CANCELLED', 'ACCEPTED'].includes(task.status)
    )
      throw new HoraeError(
        'MCP_APP_UNAVAILABLE',
        'The tool result is unavailable for this session',
      );
    const binding = currentMcpBinding(this.store, taskId, request.mcpBinding.serverId);
    if (!binding || canonicalJson(binding) !== canonicalJson(request.mcpBinding))
      throw new HoraeError('MCP_GRANT_CHANGED', 'The session app grant changed');
    const server = readMcpServer(this.store, binding.serverId)!;
    const call = request.call.arguments;
    const tool = server.catalog!.tools.find((item) => item.name === call.tool);
    if (!tool?.ui?.resourceUri || !mcpToolVisible(tool, 'app'))
      throw new HoraeError('MCP_APP_UNAVAILABLE', 'This tool result does not declare an app');
    const appTools = server
      .catalog!.tools.filter(
        (item) =>
          item.permitted && binding.allowedTools.includes(item.name) && mcpToolVisible(item, 'app'),
      )
      .map(({ name, description }) => ({ name, description }));
    return {
      server,
      binding,
      appTools,
      tool: tool.name,
      resourceUri: tool.ui.resourceUri,
      arguments: call.arguments,
      resultArtifactHash: request.resultArtifactHash,
    };
  }

  release(raw: unknown) {
    const { taskId, requestId, appId, actionId, call } = McpAppReleaseSchema.parse(raw);
    return this.store.transaction(() => {
      const scope = this.inspect({ taskId, requestId });
      const { serverId, catalogHash, grantRevision } = scope.binding;
      if (
        !scope.appTools.some((tool) => tool.name === call.name) ||
        !taskPlanAllowsEffects(this.store, this.task(taskId)) ||
        findToolVeto(toolRuleView(this.store, taskId), {
          name: 'mcp.call',
          arguments: { serverId, tool: call.name, arguments: call.arguments },
        })
      )
        throw new HoraeError('MCP_APP_TOOL_DENIED', 'This app cannot call the requested tool');
      if (this.store.getRecord(RECORD, actionId) !== undefined)
        throw new HoraeError('MCP_APP_ACTION_USED', 'This app action has already been released');
      const record: AppAction = {
        taskId,
        appId,
        sourceRequestId: requestId,
        serverId,
        catalogHash,
        grantRevision,
        tool: call.name,
        argsDigest: createHash('sha256').update(canonicalJson(call.arguments)).digest('hex'),
        status: 'RELEASED',
      };
      this.store.putRecord(RECORD, actionId, record);
      this.store.appendEvent({
        taskId,
        type: 'McpAppToolReleased',
        payload: { actionId, ...record },
      });
      return true;
    });
  }

  settle(raw: unknown) {
    const { actionId, status, resultDigest } = McpAppSettleSchema.parse(raw);
    return this.store.transaction(() => {
      this.assertOwner();
      const record = this.store.getRecord<AppAction>(RECORD, actionId);
      if (!record || record.status !== 'RELEASED') return false;
      this.store.putRecord(RECORD, actionId, { ...record, status });
      this.store.appendEvent({
        taskId: record.taskId,
        type: 'McpAppToolSettled',
        payload: { actionId, status, resultDigest },
      });
      return true;
    });
  }

  private assertOwner(): void {
    this.store.assertOwner(this.owner.id, this.owner.epoch, Date.now());
  }
}
