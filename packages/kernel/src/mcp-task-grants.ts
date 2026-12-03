import { createHash } from 'node:crypto';
import { canonicalJson, HoraeError, type Task } from '../../contracts/src/index.js';
import { mcpToolVisible } from '../../contracts/src/external-mcp.js';
import {
  McpGrantChangeSchema,
  McpTaskGrantSchema,
  McpTaskScopeSchema,
  type McpTaskBinding,
  type McpTaskGrant,
} from '../../contracts/src/mcp-registry.js';
import type { Store } from '../../storage/src/index.js';
import { McpToolLeaseSchema } from '../../contracts/src/mcp-tool.js';
import type { UserToolRequest } from '../../contracts/src/user-task.js';
import { readMcpServer } from './mcp-registry.js';
import { findToolVeto } from './tool-rule-matching.js';
import { toolRuleView } from './tool-rule-state.js';
import { taskPlanAllowsEffects } from './task-plan-state.js';
import { pluginMcpBindingCurrent } from './extension-tools.js';

export const MCP_TASK_GRANT_RECORD = 'managed-mcp-grant';
type Reads = Pick<Store, 'getRecord'>;
const identity = (taskId: string, serverId: string) =>
  createHash('sha256')
    .update(canonicalJson([taskId, serverId]))
    .digest('hex');

function grant(store: Reads, taskId: string, serverId: string) {
  const raw = store.getRecord(MCP_TASK_GRANT_RECORD, identity(taskId, serverId));
  return raw === undefined ? null : McpTaskGrantSchema.parse(raw);
}

export function currentMcpBinding(
  store: Reads,
  taskId: string,
  serverId: string,
): McpTaskBinding | null {
  const scope = grant(store, taskId, serverId);
  if (!scope || scope.status !== 'ACTIVE') return null;
  const server = readMcpServer(store, serverId);
  const task =
    server?.config.transport === 'plugin' ? store.getRecord<Task>('task', taskId) : undefined;
  if (
    server?.status !== 'READY' ||
    server.revision !== scope.serverRevision ||
    server.catalog?.catalogHash !== scope.catalogHash ||
    (server.config.transport === 'plugin' &&
      (!task || !pluginMcpBindingCurrent(store, server, task)))
  )
    return null;
  const { taskId: _, status: _status, ...binding } = scope;
  return binding;
}

export function taskMcpGrants(
  store: Pick<Store, 'listTaskRecords'>,
  taskId: string,
): McpTaskGrant[] {
  return store
    .listTaskRecords<unknown>(MCP_TASK_GRANT_RECORD, taskId, 10_001)
    .map((raw) => McpTaskGrantSchema.parse(raw));
}

export function activeMcpBindings(
  store: Pick<Store, 'getRecord' | 'listTaskRecords'>,
  taskId: string,
): McpTaskBinding[] {
  return taskMcpGrants(store, taskId)
    .map((grant) => currentMcpBinding(store, taskId, grant.serverId))
    .filter(
      (binding): binding is McpTaskBinding => binding !== null && hasModelMcpTool(store, binding),
    )
    .sort((a, b) => (a.serverId < b.serverId ? -1 : a.serverId > b.serverId ? 1 : 0));
}

export function hasModelMcpTool(store: Reads, binding: McpTaskBinding, tool?: string): boolean {
  return (
    readMcpServer(store, binding.serverId)?.catalog?.tools.some(
      (entry) =>
        entry.permitted &&
        binding.allowedTools.includes(entry.name) &&
        mcpToolVisible(entry, 'model') &&
        (tool === undefined || entry.name === tool),
    ) ?? false
  );
}

export class McpTaskGrants {
  constructor(
    private readonly store: Store,
    private readonly owner: { id: string; epoch: number },
    private readonly task: (id: string) => Task,
  ) {}

  list(raw: unknown) {
    const { taskId } = McpTaskScopeSchema.parse(raw);
    return taskMcpGrants(this.store, this.task(taskId).id);
  }

  lease(raw: unknown) {
    const input = McpToolLeaseSchema.parse(raw);
    this.store.assertOwner(this.owner.id, this.owner.epoch, Date.now());
    const task = this.task(input.taskId);
    const request = this.store.getRecord<UserToolRequest>('user-tool-request', input.requestId);
    if (
      !request?.mcpBinding ||
      request.taskId !== task.id ||
      request.state !== 'DISPATCHED' ||
      request.attemptId !== input.attemptId ||
      request.inputVersion !== task.inputVersion ||
      request.contractVersion !== task.contractVersion ||
      request.authorizationVersion !== task.authorizationVersion ||
      ['ACCEPTED', 'CANCELLED'].includes(task.status) ||
      (request.call.name !== 'mcp.catalog' && request.call.name !== 'mcp.call')
    )
      return null;
    const rules = toolRuleView(this.store, task.id);
    if (
      findToolVeto(rules, request.call) ||
      (request.ruleFingerprint && request.ruleFingerprint !== rules.fingerprint) ||
      (request.call.name === 'mcp.call' && !taskPlanAllowsEffects(this.store, task))
    )
      return null;
    const binding = currentMcpBinding(this.store, task.id, request.call.arguments.serverId);
    return binding && canonicalJson(binding) === canonicalJson(request.mcpBinding)
      ? readMcpServer(this.store, binding.serverId)
      : null;
  }

  change(raw: unknown) {
    const input = McpGrantChangeSchema.parse(raw);
    return this.store.transaction(() => {
      this.store.assertOwner(this.owner.id, this.owner.epoch, Date.now());
      const task = this.task(input.taskId);
      const id = identity(task.id, input.serverId);
      const prior = grant(this.store, task.id, input.serverId);
      if ((prior?.grantRevision ?? null) !== input.expectedGrantRevision)
        throw new HoraeError('MCP_GRANT_CONFLICT', 'This session’s MCP grant changed');
      const next =
        input.action === 'revoke'
          ? McpTaskGrantSchema.parse({
              ...prior,
              status: 'REVOKED',
              grantRevision: prior!.grantRevision + 1,
            })
          : this.authorize(task, input, prior);
      this.store.putRecord(MCP_TASK_GRANT_RECORD, id, next);
      this.store.appendEvent({
        taskId: task.id,
        type: 'McpGrantChanged',
        payload: { serverId: next.serverId, revision: next.grantRevision, status: next.status },
      });
      return next;
    });
  }

  private authorize(
    task: Task,
    input: Extract<ReturnType<typeof McpGrantChangeSchema.parse>, { action: 'grant' }>,
    prior: McpTaskGrant | null,
  ): McpTaskGrant {
    if (['CANCELLED', 'ACCEPTED'].includes(task.status))
      throw new HoraeError('MCP_GRANT_TASK_CLOSED', 'The session has ended');
    const server = readMcpServer(this.store, input.serverId);
    if (
      server?.status !== 'READY' ||
      server.revision !== input.serverRevision ||
      server.catalog?.catalogHash !== input.catalogHash ||
      !pluginMcpBindingCurrent(this.store, server, task)
    )
      throw new HoraeError(
        'MCP_CATALOG_CHANGED',
        'Refresh the current MCP catalog before granting tools',
      );
    const permitted = new Set(
      server.catalog.tools.filter((tool) => tool.permitted).map((tool) => tool.name),
    );
    if (input.allowedTools.some((tool) => !permitted.has(tool)))
      throw new HoraeError(
        'MCP_TOOL_NOT_GRANTED',
        'The MCP server configuration does not allow this tool',
      );
    return {
      taskId: task.id,
      serverId: input.serverId,
      serverRevision: input.serverRevision,
      grantRevision: (prior?.grantRevision ?? 0) + 1,
      catalogHash: input.catalogHash,
      allowedTools: [...input.allowedTools].sort(),
      status: 'ACTIVE',
    };
  }
}
