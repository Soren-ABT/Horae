import { randomUUID } from 'node:crypto';
import { canonicalJson, type Task } from '../../contracts/src/index.js';
import { USER_TASK_LIMITS } from '../../contracts/src/user-task.js';
import type { UserToolNextResult, UserToolRequest } from '../../contracts/src/user-task.js';
import {
  WEB_SEARCH_RESULT_BYTES,
  type WebSearchToolDescriptor,
} from '../../contracts/src/web-search.js';
import { MCP_TOOL_RESULT_BYTES, type McpToolDescriptor } from '../../contracts/src/mcp-tool.js';
import type {
  ToolAdmissionHost,
  ToolAdmissionRecords,
  ToolArtifacts,
  ToolReleaseContext,
} from './tool-admission-ports.js';
import type { ToolAdmissionPolicy } from './tool-admission-policy.js';
import { allowedWebSearch } from './web-search-state.js';
import { currentMcpBinding } from './mcp-task-grants.js';

type IntegrationTarget =
  Pick<WebSearchToolDescriptor, 'call' | 'webSearch'> | Pick<McpToolDescriptor, 'call' | 'mcp'>;

function target(
  records: ToolAdmissionRecords,
  task: Task,
  request: UserToolRequest,
): IntegrationTarget | null {
  const { call } = request;
  if (call.name === 'net.search') {
    const binding = allowedWebSearch(records, task);
    return binding && binding.profileRevision === request.webSearchRevision
      ? { call, webSearch: binding }
      : null;
  }
  if (call.name !== 'mcp.catalog' && call.name !== 'mcp.call') return null;
  const binding = currentMcpBinding(records, task.id, call.arguments.serverId);
  return binding &&
    request.mcpBinding &&
    canonicalJson(binding) === canonicalJson(request.mcpBinding)
    ? { call, mcp: binding }
    : null;
}

export function releaseIntegrationTool(
  context: ToolReleaseContext,
  records: ToolAdmissionRecords,
  artifacts: ToolArtifacts,
  host: Pick<ToolAdmissionHost, 'save' | 'view'>,
  policy: ToolAdmissionPolicy,
): UserToolNextResult {
  const { task, request } = context;
  const name = request.call.name;
  const search = name === 'net.search';
  const selected = target(records, task, request);
  const limit = search ? WEB_SEARCH_RESULT_BYTES : MCP_TOOL_RESULT_BYTES;
  const budget = policy.toolBudget(task.id);
  const failure = context.recover
    ? search
      ? 'NET_SEARCH_RESULT_UNKNOWN'
      : 'MCP_RESULT_UNKNOWN'
    : !selected
      ? search
        ? 'NET_SEARCH_AUTHORIZATION_CHANGED'
        : 'MCP_GRANT_CHANGED'
      : budget.callsAllocated >= USER_TASK_LIMITS.toolCalls ||
          budget.resultBytesUsed + budget.resultBytesReserved + limit >
            USER_TASK_LIMITS.toolResultBytes
        ? 'TOOL_QUOTA_EXHAUSTED'
        : null;
  if (failure || !selected) {
    if (request.resultBytesReserved) policy.abandonToolReservation(task.id, request);
    const code = failure ?? 'INTEGRATION_GRANT_CHANGED';
    request.state = 'FAILED';
    request.reason = code;
    request.resultStatus = 'ERROR';
    request.settledAt = new Date().toISOString();
    request.resultArtifactHash = artifacts.put(
      canonicalJson({ name, status: 'ERROR', payload: { code } }),
    ).hash;
    records.putRecord('user-tool-request', request.id, request);
    host.save(task, 'UserToolDenied', { requestId: request.id, reason: code });
    return { view: host.view(task.id), released: true, request, descriptor: null };
  }
  budget.callsAllocated++;
  budget.resultBytesReserved += limit;
  request.state = 'DISPATCHED';
  request.attemptId = randomUUID();
  request.attempt++;
  request.dispatchedAt = new Date().toISOString();
  request.resultBytesReserved = limit;
  records.putRecord('user-tool-budget', task.id, budget);
  records.putRecord('user-tool-request', request.id, request);
  host.save(task, 'UserToolReleased', {
    requestId: request.id,
    attemptId: request.attemptId,
    name,
    snapshotId: request.snapshotId,
    monetaryCharge: 0,
    accounting: search ? 'task-scoped-web-search' : 'task-scoped-mcp',
    ...('webSearch' in selected
      ? { profileRevision: selected.webSearch.profileRevision }
      : {
          profileRevision: selected.mcp.serverRevision,
          grantRevision: selected.mcp.grantRevision,
        }),
  });
  return {
    view: host.view(task.id),
    released: true,
    request,
    descriptor: {
      requestId: request.id,
      attemptId: request.attemptId,
      argsHash: request.argsHash,
      ...selected,
    },
  };
}
