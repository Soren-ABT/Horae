import { writeFits } from './workspace-write-budget.js';
import { canonicalJson, HoraeError, type Task } from '../../contracts/src/index.js';
import {
  ToolCapabilityManifestSchema,
  USER_TASK_LIMITS,
  type UserToolRequest,
  type UserToolBatchPlan,
  type UserToolBatchHeld,
  type UserToolBudget,
  type ToolCapabilityManifest,
} from '../../contracts/src/user-task.js';
import { isObjectTool, OBJECT_TOOL_NAMES } from '../../contracts/src/objects.js';
import { toolDefinition, toolSchemaHash } from './tool-registry.js';
import { taskPlanAllowsEffects } from './task-plan-state.js';
import { toolRuleView } from './tool-rule-state.js';
import { findToolVeto } from './tool-rule-matching.js';
import type { ToolAdmissionRecords, ToolAdmissionHost } from './tool-admission-ports.js';
import { allowedWebSearch } from './web-search-state.js';
import { activeMcpBindings, currentMcpBinding } from './mcp-task-grants.js';

type PolicyAdmissionHost = Pick<
  ToolAdmissionHost,
  | 'runtimeCurrent'
  | 'clusters'
  | 'executions'
  | 'projectGrant'
  | 'workspace'
  | 'researchBinding'
  | 'knowledge'
  | 'workspaceAccount'
  | 'researchCheckScanReservation'
  | 'inspectionAllowed'
  | 'task'
  | 'toolRequests'
  | 'scopedKnowledgePending'
  | 'userTurns'
>;

import { isIndependentRead, TOOL_BATCH_LIMITS, toolBatchLane } from './tool-batch.js';
import { dialogueSearchFrameCurrent, dialogueSearchTurn } from './reasoning-dialogue-search.js';
function fail(code: string, message: string): never {
  throw new HoraeError(code, message);
}
const planReadTool = (name: string) =>
  name === 'mcp.catalog' || toolDefinition(name)?.concurrency === 'read';

/** Frozen root capabilities, current authority checks and conservative recovery accounting. */
export class ToolAdmissionPolicy {
  constructor(
    private records: ToolAdmissionRecords,
    private host: PolicyAdmissionHost,
  ) {}
  toolBudget(taskId: string): UserToolBudget {
    return (
      this.records.getRecord<UserToolBudget>('user-tool-budget', taskId) ?? {
        callsAllocated: 0,
        resultBytesUsed: 0,
        resultBytesReserved: 0,
        scannedBytesUsed: 0,
        scannedBytesReserved: 0,
      }
    );
  }
  toolCurrent(
    task: Task,
    request: UserToolRequest,
    rules = toolRuleView(this.records, task.id),
  ): boolean {
    if (!this.host.runtimeCurrent(request.originRuntime, task.id)) return false;
    if (
      findToolVeto(rules, request.call) ||
      (request.ruleFingerprint && request.ruleFingerprint !== rules.fingerprint)
    )
      return false;
    if (!planReadTool(request.call.name) && !taskPlanAllowsEffects(this.records, task))
      return false;
    const dialogue = dialogueSearchTurn(this.records, request);
    if (dialogue && !dialogueSearchFrameCurrent(this.records, task, dialogue)) return false;
    const scoped = this.host.clusters().toolCurrent(task, request);
    if (scoped !== null) return scoped;
    if (request.mcpBinding)
      return (
        !['CANCELLED', 'ACCEPTED'].includes(task.status) &&
        request.inputVersion === task.inputVersion &&
        request.contractVersion === task.contractVersion &&
        request.authorizationVersion === task.authorizationVersion &&
        canonicalJson(currentMcpBinding(this.records, task.id, request.mcpBinding.serverId)) ===
          canonicalJson(request.mcpBinding)
      );
    if (isObjectTool(request.call.name))
      return (
        !['CANCELLED', 'ACCEPTED'].includes(task.status) &&
        request.inputVersion === task.inputVersion &&
        request.contractVersion === task.contractVersion &&
        request.authorizationVersion === task.authorizationVersion &&
        task.allowedCapabilities.includes(request.call.name) &&
        (!['objects.transform', 'procedures.apply'].includes(request.call.name) ||
          (this.host.executions().grant(task.id)?.state === 'ACTIVE' &&
            task.allowedCapabilities.includes('workspace.run')))
      );
    if (['browser.control', 'agent.delegate', 'net.search'].includes(request.call.name))
      return (
        !['CANCELLED', 'ACCEPTED'].includes(task.status) &&
        request.inputVersion === task.inputVersion &&
        request.contractVersion === task.contractVersion &&
        request.authorizationVersion === task.authorizationVersion &&
        task.allowedCapabilities.includes(request.call.name) &&
        (request.call.name !== 'net.search' ||
          (!!request.webSearchRevision &&
            allowedWebSearch(this.records, task)?.profileRevision === request.webSearchRevision))
      );
    const grant = this.host.projectGrant(task.id);
    const workspace = this.host.workspace(task.id);
    return (
      !['CANCELLED', 'ACCEPTED'].includes(task.status) &&
      request.inputVersion === task.inputVersion &&
      request.contractVersion === task.contractVersion &&
      request.authorizationVersion === task.authorizationVersion &&
      (request.research
        ? canonicalJson(request.research) ===
          canonicalJson(this.host.researchBinding(task.id) ?? null)
        : request.knowledge
          ? this.host.knowledge().bindingAuthorized(task.id, request.knowledge)
          : request.workspaceId
            ? workspace?.id === request.workspaceId &&
              workspace.state === 'ACTIVE' &&
              workspace.revisionHash === request.revisionHash &&
              workspace.authorizationVersion === task.authorizationVersion
            : grant?.state === 'ACTIVE' &&
              grant.snapshotId === request.snapshotId &&
              grant.manifestHash === request.manifestHash &&
              grant.authorizationVersion === task.authorizationVersion) &&
      task.allowedCapabilities.includes(request.call.name)
    );
  }
  abandonToolReservation(taskId: string, request: UserToolRequest): void {
    const budget = this.toolBudget(taskId);
    // An interrupted local read may have consumed its whole conservative allocation.
    budget.scannedBytesReserved -= request.scannedBytesReserved;
    budget.scannedBytesUsed += request.scannedBytesReserved;
    budget.resultBytesReserved -= request.resultBytesReserved;
    budget.resultBytesUsed += request.resultBytesReserved;
    request.scannedBytesReserved = 0;
    request.resultBytesReserved = 0;
    this.records.putRecord('user-tool-budget', taskId, budget);
    if (request.writtenBytesReserved)
      this.host.workspaceAccount(
        taskId,
        request.writtenBytesReserved,
        -request.writtenBytesReserved,
      );
    request.writtenBytesReserved = 0;
  }
  capabilityManifest(task: Task, turnId: string): ToolCapabilityManifest {
    const grant = this.host.projectGrant(task.id),
      budget = this.toolBudget(task.id);
    const remainingCalls = Math.max(0, USER_TASK_LIMITS.toolCalls - budget.callsAllocated);
    const remainingResultBytes = Math.max(
      0,
      USER_TASK_LIMITS.toolResultBytes - budget.resultBytesUsed - budget.resultBytesReserved,
    );
    const remainingScannedBytes = Math.max(
      0,
      USER_TASK_LIMITS.toolScannedBytes - budget.scannedBytesUsed - budget.scannedBytesReserved,
    );
    const allowedTools: ToolCapabilityManifest['allowedTools'] =
      grant?.state === 'ACTIVE' &&
      grant.authorizationVersion === task.authorizationVersion &&
      remainingCalls > 0 &&
      remainingResultBytes >= 32768
        ? (['project.list', 'project.read', 'project.search'] as const).filter((name) =>
            task.allowedCapabilities.includes(name),
          )
        : [];
    const workspace = this.host.workspace(task.id);
    if (
      workspace?.state === 'ACTIVE' &&
      workspace.authorizationVersion === task.authorizationVersion &&
      remainingCalls > 0 &&
      remainingResultBytes >= 32768
    )
      allowedTools.push(
        ...(
          ['workspace.list', 'workspace.read', 'workspace.search', 'workspace.edit'] as const
        ).filter(
          (name) =>
            task.allowedCapabilities.includes(name) &&
            (name !== 'workspace.edit' || writeFits(workspace)),
        ),
      );
    const executionGrant = this.host.executions().grant(task.id),
      executionBudget = this.host.executions().budget(task.id);
    if (
      workspace?.state === 'ACTIVE' &&
      workspace.authorizationVersion === task.authorizationVersion &&
      executionGrant?.state === 'ACTIVE' &&
      executionGrant.authorizationVersion === task.authorizationVersion &&
      task.allowedCapabilities.includes('workspace.log') &&
      remainingCalls > 0 &&
      remainingResultBytes >= 32768
    )
      allowedTools.push('workspace.log');
    if (
      workspace?.state === 'ACTIVE' &&
      workspace.authorizationVersion === task.authorizationVersion &&
      executionGrant?.state === 'ACTIVE' &&
      executionGrant.authorizationVersion === task.authorizationVersion &&
      task.allowedCapabilities.includes('workspace.run') &&
      remainingCalls > 0 &&
      remainingResultBytes >= 32768 &&
      executionBudget.jobsAllocated < 100 &&
      executionBudget.timeMsUsed + executionBudget.timeMsReserved + 1000 <= 3600000
    )
      allowedTools.push('workspace.run');
    const knowledgeGrant = this.host.knowledge().grant(task.id);
    const knowledgeBindings = this.host.knowledge().authorizedBindings(task.id);
    if (knowledgeBindings.length > 0 && remainingCalls > 0 && remainingResultBytes >= 32768)
      allowedTools.push(
        ...(['knowledge.search', 'knowledge.read'] as const).filter((n) =>
          task.allowedCapabilities.includes(n),
        ),
      );
    const research = this.host.researchBinding(task.id);
    if (
      research &&
      remainingCalls > 0 &&
      remainingResultBytes >= 32768 &&
      remainingScannedBytes >= 8 * 1024 * 1024
    )
      allowedTools.push(
        ...(
          ['research.read', 'research.propose', 'research.patch', 'research.check'] as const
        ).filter(
          (name) =>
            task.allowedCapabilities.includes(name) &&
            (name !== 'research.check' ||
              remainingScannedBytes >= this.host.researchCheckScanReservation(task)),
        ),
      );
    const reasoningTurn = this.host
      .userTurns(task.id)
      .find((turn) => turn.id === turnId)?.reasoning;
    if (
      !reasoningTurn &&
      !this.records.getRecord('subagent-child', task.id) &&
      remainingCalls > 0 &&
      task.allowedCapabilities.includes('agent.delegate')
    )
      allowedTools.push('agent.delegate');
    const externalReady = !reasoningTurn && remainingCalls > 0 && remainingResultBytes >= 32768;
    if (externalReady && task.allowedCapabilities.includes('browser.control'))
      allowedTools.push('browser.control');
    if (remainingCalls > 0 && remainingResultBytes >= 32768)
      this.addObjectTools(task, allowedTools, executionGrant);
    const webSearch = externalReady ? allowedWebSearch(this.records, task) : null;
    if (webSearch) allowedTools.push('net.search');
    const mcpBindings = externalReady ? activeMcpBindings(this.records, task.id) : [];
    if (mcpBindings.length) allowedTools.push('mcp.catalog', 'mcp.call');
    // The model-facing projection, not just the envelope: a changed description or
    // argument schema invalidates every manifest keyed by the previous one.
    const planAllowsEffects = taskPlanAllowsEffects(this.records, task);
    const rules = toolRuleView(this.records, task.id);
    const availableTools = allowedTools.filter(
      (name) => !rules.deniedTools.includes(name) && (planAllowsEffects || planReadTool(name)),
    );
    const schemaHash = toolSchemaHash(availableTools);
    return ToolCapabilityManifestSchema.parse({
      version: 1,
      policyVersion: 'user-tools-v2',
      taskId: task.id,
      turnId,
      inputVersion: task.inputVersion,
      contractVersion: task.contractVersion,
      authorizationVersion: task.authorizationVersion,
      ...(rules.layers.some((layer) => layer.revision > 0)
        ? { ruleFingerprint: rules.fingerprint }
        : {}),
      snapshotId: grant?.snapshotId ?? null,
      manifestHash: grant?.manifestHash ?? null,
      workspaceId: workspace?.id ?? null,
      revisionHash: workspace?.revisionHash ?? null,
      knowledge: knowledgeGrant
        ? {
            collectionId: knowledgeGrant.collectionId,
            generationHash: knowledgeGrant.generationHash,
            catalogHash: knowledgeGrant.catalogHash,
          }
        : null,
      ...(knowledgeBindings.length ? { knowledgeBindings } : {}),
      ...(research ? { research } : {}),
      ...(webSearch ? { webSearchRevision: webSearch.profileRevision } : {}),
      ...(mcpBindings.length ? { mcpBindings } : {}),
      allowedTools: availableTools,
      schemaHash,
      remainingCalls,
      remainingResultBytes,
      remainingScannedBytes,
    });
  }
  private addObjectTools(
    task: Task,
    allowedTools: ToolCapabilityManifest['allowedTools'],
    executionGrant: ReturnType<ReturnType<ToolAdmissionHost['executions']>['grant']>,
  ): void {
    allowedTools.push(
      ...OBJECT_TOOL_NAMES.filter(
        (name) =>
          task.allowedCapabilities.includes(name) &&
          (name !== 'context.inspect' || this.host.inspectionAllowed(task.id)) &&
          (name !== 'procedures.apply' || allowedTools.includes('workspace.run')) &&
          (name !== 'objects.transform' ||
            (allowedTools.includes('workspace.run') &&
              executionGrant?.environment?.profile !== 'docker-offline-v1' &&
              !!executionGrant?.environment)),
      ),
    );
  }
  /** Called inside recoverUserRuns' original userWrite, after its run recovery loop. */
  recover(): void {
    for (const request of this.records.recordsInState<UserToolRequest>(
      'user-tool-request',
      'DISPATCHED',
    )) {
      if (request.call.name === 'workspace.run' || request.call.name === 'agent.delegate') continue;
      const task = this.host.task(request.taskId);
      if (this.toolCurrent(task, request)) {
        request.state = 'RECOVERY_REQUIRED';
        request.reason = 'PROCESS_RESTART';
      } else {
        this.abandonToolReservation(task.id, request);
        request.state = 'STALE';
        request.reason = 'TOOL_AUTHORIZATION_CHANGED';
      }
      this.records.putRecord('user-tool-request', request.id, request);
    }
  }
  abandonScopedKnowledge(task: Task, request: UserToolRequest): void {
    if (
      request.taskId !== task.id ||
      !request.knowledge ||
      !request.call.name.startsWith('knowledge.') ||
      !this.records.getRecord('cluster-tool-scope', request.id)
    )
      fail(
        'CLUSTER_TOOL_SCOPE_DENIED',
        'Only the exact scoped read can be conservatively abandoned',
      );
    const scanUpperBound = request.scannedBytesReserved,
      resultUpperBound = request.resultBytesReserved;
    if (request.scannedBytesReserved || request.resultBytesReserved || request.writtenBytesReserved)
      this.abandonToolReservation(task.id, request);
    request.state = 'STALE';
    request.reason = 'SCOPED_KNOWLEDGE_ABANDONED';
    this.records.putRecord('user-tool-request', request.id, request);
    this.records.appendEvent({
      taskId: task.id,
      type: 'UserScopedKnowledgeAbandoned',
      payload: {
        requestId: request.id,
        scanUpperBound,
        resultUpperBound,
        lateResultIsHistorical: true,
        processExitNotAsserted: true,
      },
    });
  }
  invalidateTools(taskId: string, reason: string): void {
    this.host.executions().stop(taskId, reason);
    for (const request of this.host.toolRequests(taskId, 'pending')) {
      if (request.state === 'QUEUED') {
        request.state = 'CANCELLED';
        request.reason = reason;
        this.records.putRecord('user-tool-request', request.id, request);
      }
    }
    for (const request of this.host.scopedKnowledgePending(taskId))
      this.abandonScopedKnowledge(this.host.task(taskId), request);
  }
  pending(taskId: string): UserToolRequest[] {
    const task = this.host.task(taskId);
    return [
      ...this.host.toolRequests(task.id, 'pending'),
      ...this.host.scopedKnowledgePending(task.id),
    ].filter(
      (request) =>
        this.toolCurrent(task, request) &&
        ['QUEUED', 'DISPATCHED', 'RECOVERY_REQUIRED'].includes(request.state),
    );
  }
  batch(task: Task): UserToolBatchPlan {
    const pending = this.host
      .toolRequests(task.id, 'pending')
      .filter(
        (request) =>
          ['QUEUED', 'DISPATCHED', 'RECOVERY_REQUIRED'].includes(request.state) &&
          request.inputVersion === task.inputVersion &&
          request.contractVersion === task.contractVersion &&
          request.authorizationVersion === task.authorizationVersion &&
          this.toolCurrent(task, request),
      );
    const plan = toolBatchLane(pending);
    const active = pending.filter((request) => request.state !== 'QUEUED');
    if (!active.length || !plan.members.length) return plan;

    // A second caller may re-plan between any two releases. In-flight reads
    // occupy slots in their own lane only. Recovery must reconcile first.
    const shared =
      plan.lane === 'PARALLEL_READS' &&
      active.every(
        (request) =>
          request.state === 'DISPATCHED' &&
          request.sourceTurnId === plan.sourceTurnId &&
          request.sourceOperationId === plan.sourceOperationId &&
          isIndependentRead(request.call.name),
      );
    const available = shared ? Math.max(0, TOOL_BATCH_LIMITS.maxParallelReads - active.length) : 0;
    const held = plan.members.splice(available);
    if (!plan.members.length) plan.reason = shared ? 'LANE_FULL' : 'AWAITING_SETTLEMENT';
    plan.held.unshift(
      ...held.map<UserToolBatchHeld>(({ requestId, batchIndex, name, concurrency }) => ({
        requestId,
        batchIndex,
        name,
        concurrency,
        reason: shared ? 'LANE_FULL' : 'AWAITS_EFFECT',
      })),
    );
    return plan;
  }
}
