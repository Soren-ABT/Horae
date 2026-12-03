import { HoraeError, canonicalJson, type Task } from '../../contracts/src/index.js';
import {
  type UserToolRequest,
  type UserTaskState,
  type UserToolNextResult,
  type UserToolRecoverInputSchema,
} from '../../contracts/src/user-task.js';
import type {
  ToolAdmissionRecords,
  ToolArtifacts,
  ToolAdmissionHost,
  ToolAdmissionInput,
  ToolReleaseContext,
} from './tool-admission-ports.js';
import { ToolAdmissionPolicy } from './tool-admission-policy.js';
import { evaluateToolRules } from './tool-rule-state.js';
import { BrowserToolAdmission } from './tool-admission-browser.js';
import { releaseIntegrationTool } from './tool-admission-integrations.js';
import { ProjectToolAdmission } from './tool-admission-project.js';
import { KnowledgeToolAdmission } from './tool-admission-knowledge.js';
import { ToolResultVisibility } from './tool-result-visibility.js';
import { lifecycleVeto } from './lifecycle-hooks.js';
function fail(code: string, message: string): never {
  throw new HoraeError(code, message);
}

/** Parsed next/recover transaction body. Policy and each tool family retain distinct owners. */
export class UserToolAdmission {
  private readonly policy: ToolAdmissionPolicy;
  private readonly browser: BrowserToolAdmission;
  private readonly project: ProjectToolAdmission;
  private readonly knowledge: KnowledgeToolAdmission;
  private readonly visibility: ToolResultVisibility;
  constructor(
    private records: ToolAdmissionRecords,
    private artifacts: ToolArtifacts,
    private host: ToolAdmissionHost,
  ) {
    this.policy = new ToolAdmissionPolicy(records, host);
    this.browser = new BrowserToolAdmission(records, artifacts, host, this.policy);
    this.project = new ProjectToolAdmission(records, artifacts, host, this.policy);
    this.knowledge = new KnowledgeToolAdmission(records, artifacts, host, this.policy);
    this.visibility = new ToolResultVisibility(records, artifacts, host, this.policy);
  }
  executeNext(input: ToolAdmissionInput, recover: boolean): UserToolNextResult {
    const task = this.host.task(input.taskId),
      state = this.host.userState(task.id);
    this.host.fence(task, input);
    const request = input.scope
      ? this.records.getRecord<UserToolRequest>('user-tool-request', input.scope.requestId)
      : recover
        ? this.records.getRecord<UserToolRequest>(
            'user-tool-request',
            (input as ReturnType<typeof UserToolRecoverInputSchema.parse>).requestId,
          )
        : input.requestId
          ? this.records.getRecord<UserToolRequest>('user-tool-request', input.requestId)
          : this.host
              .toolRequests(task.id)
              .find((item) => item.state === 'QUEUED' && this.policy.toolCurrent(task, item));
    const none = (): UserToolNextResult => ({
      view: this.host.view(task.id),
      released: false,
      request: request ?? null,
      descriptor: null,
    });
    if (!this.host.subagentCurrent(task.id)) return none();
    if (!recover && this.host.pendingArchitectureSwitch(task.id)) return none();
    if (!recover && this.host.workDeadlineExpired(task)) {
      this.host.expireWorkDeadline(task);
      return none();
    }
    if (!request) return none();

    this.validateScope(input, request, recover);
    const context = this.admit(task, state, request, recover, none);
    return context ? this.route(context) : none();
  }
  private validateScope(
    input: ToolAdmissionInput,
    request: UserToolRequest,
    recover: boolean,
  ): void {
    if (input.scope) {
      const mapping = this.records.getRecord<{
        planId: string;
        scopeId: string;
        scopeEpoch: number;
      }>('cluster-tool-scope', request.id);
      if (
        !mapping ||
        mapping.planId !== input.scope.planId ||
        mapping.scopeId !== input.scope.scopeId ||
        mapping.scopeEpoch !== input.scope.scopeEpoch ||
        !request.knowledge ||
        !['knowledge.search', 'knowledge.read'].includes(request.call.name) ||
        (recover &&
          (input as ReturnType<typeof UserToolRecoverInputSchema.parse>).requestId !==
            input.scope.requestId)
      )
        fail(
          'CLUSTER_TOOL_SCOPE_DENIED',
          'Runtime request does not identify the exact scoped knowledge release',
        );
    } else if (this.records.getRecord('cluster-tool-scope', request.id)) {
      fail(
        'CLUSTER_TOOL_SCOPE_DENIED',
        'A scoped knowledge request requires its exact runtime scope',
      );
    }
  }
  private admit(
    task: Task,
    state: UserTaskState,
    request: UserToolRequest,
    recover: boolean,
    none: () => UserToolNextResult,
  ): ToolReleaseContext | null {
    if (recover && ['workspace.run', 'workspace.log'].includes(request.call.name))
      fail(
        'EXECUTION_AUTHORITY_REQUIRED',
        'Execution jobs must reconcile their original container identity',
      );
    if (this.host.executions().pending(task.id).length) return null;
    if (request.taskId !== task.id) fail('NOT_FOUND', 'Tool request is not in this task');
    const evaluated = evaluateToolRules(this.records, task, request.id, request.call, 'RELEASE');
    const { view: rules, outcome: hook } = evaluated;
    const pluginVeto = !recover && lifecycleVeto(this.records, task, request);
    if (pluginVeto || hook.decision === 'VETO' || !this.policy.toolCurrent(task, request, rules)) {
      if (['QUEUED', 'DISPATCHED', 'RECOVERY_REQUIRED'].includes(request.state)) {
        this.policy.abandonToolReservation(task.id, request);
        request.state = 'STALE';
        request.reason = pluginVeto
          ? 'PLUGIN_HOOK_VETO'
          : hook.decision === 'VETO'
            ? 'TOOL_RULE_VETO'
            : 'TOOL_AUTHORIZATION_CHANGED';
        this.records.putRecord('user-tool-request', request.id, request);
      }
      return null;
    }
    if (
      recover
        ? !['DISPATCHED', 'RECOVERY_REQUIRED'].includes(request.state)
        : request.state !== 'QUEUED'
    )
      return null;
    const run = state.runId ? this.host.userRun(state.runId, task.id) : null;
    if (
      !recover &&
      (!run ||
        !['ACTIVE', 'STOPPED'].includes(run.state) ||
        (run.state === 'STOPPED' && run.reason !== 'STEP_LIMIT'))
    )
      return null;
    if (
      this.host.operations(task.id).some((op) => ['DISPATCHED', 'UNKNOWN'].includes(op.status)) ||
      this.host.costBoundViolated(task.id)
    )
      return null;
    const source = this.host.op(task.id, request.sourceOperationId);
    if (source.status !== 'SUCCEEDED' || source.actualCost === null) return null;
    const reasoningSource = this.host
      .userTurns(task.id)
      .find((turn) => turn.id === request.sourceTurnId);
    if (reasoningSource?.reasoning) {
      try {
        this.host.reasonings().validate(task, reasoningSource);
      } catch {
        request.state = 'STALE';
        request.reason = 'REASONING_FRAME_CLOSED';
        this.records.putRecord('user-tool-request', request.id, request);
        return null;
      }
    }
    if (
      reasoningSource?.reasoning &&
      (!this.host.reasonings().canObserve(task, reasoningSource) ||
        ['workspace.edit', 'workspace.run'].includes(request.call.name))
    ) {
      request.state = 'STALE';
      request.reason = 'REASONING_FRAME_CLOSED';
      this.records.putRecord('user-tool-request', request.id, request);
      return null;
    }

    return { task, request, recover, run, none };
  }
  private route(context: ToolReleaseContext): UserToolNextResult {
    const { task, request, recover, run } = context;
    if (
      request.call.name === 'objects.list' ||
      request.call.name === 'objects.read' ||
      request.call.name === 'objects.assess' ||
      request.call.name === 'objects.transform' ||
      request.call.name === 'procedures.read' ||
      request.call.name === 'procedures.apply' ||
      request.call.name === 'tools.discover' ||
      request.call.name === 'context.inspect'
    )
      return this.host.releaseObjectTool(task, request, recover);
    if (
      request.call.name === 'research.view.read' ||
      request.call.name === 'research.patch.propose'
    )
      fail('TOOL_POLICY_DENIED', 'Scoped evidence tools require a worker view');
    if (request.research) return this.host.releaseResearchTool(task, request, recover);
    if (
      request.call.name === 'research.read' ||
      request.call.name === 'research.propose' ||
      request.call.name === 'research.patch' ||
      request.call.name === 'research.check'
    )
      fail('TOOL_POLICY_DENIED', 'Research request lacks its frozen policy binding');
    if (request.knowledge) return this.knowledge.release(task, request, recover);
    if (request.call.name === 'knowledge.search' || request.call.name === 'knowledge.read')
      fail('TOOL_POLICY_DENIED', 'Knowledge request lacks its frozen collection binding');
    if (request.call.name === 'browser.control')
      return this.browser.releaseBrowserTool(task, request, recover, run);
    if (['net.search', 'mcp.catalog', 'mcp.call'].includes(request.call.name))
      return releaseIntegrationTool(context, this.records, this.artifacts, this.host, this.policy);
    if (request.call.name === 'agent.delegate') {
      if (recover)
        fail('SUBAGENT_REPLAY_UNSAFE', 'Reconcile the original delegate; never dispatch it twice');
      try {
        const subagent = this.records.transaction(() => this.host.subagents().start(task, request));
        request.state = 'DISPATCHED';
        request.attemptId = subagent.id;
        request.attempt++;
        request.dispatchedAt = new Date().toISOString();
        this.records.putRecord('user-tool-request', request.id, request);
        this.host.save(task, 'SubagentStarted', { subagentId: subagent.id, requestId: request.id });
        return {
          view: this.host.view(task.id),
          released: true,
          request,
          descriptor: null,
          subagent,
        };
      } catch (error) {
        if (!(error instanceof HoraeError)) throw error;
        request.state = 'FAILED';
        request.reason = error.code;
        request.resultStatus = 'INVALID_REQUEST';
        request.settledAt = new Date().toISOString();
        request.resultArtifactHash = this.artifacts.put(
          canonicalJson({
            status: 'INVALID_REQUEST',
            code: error.code,
            message: error.message,
          }),
        ).hash;
        this.records.putRecord('user-tool-request', request.id, request);
        this.host.save(task, 'SubagentDenied', { requestId: request.id, reason: error.code });
        return { view: this.host.view(task.id), released: true, request, descriptor: null };
      }
    }

    return this.project.release(context);
  }
  capabilityManifest(task: Task, turnId: string) {
    return this.policy.capabilityManifest(task, turnId);
  }
  toolCurrent(task: Task, request: UserToolRequest) {
    return this.policy.toolCurrent(task, request);
  }
  toolBudget(taskId: string) {
    return this.policy.toolBudget(taskId);
  }
  abandonToolReservation(taskId: string, request: UserToolRequest) {
    this.policy.abandonToolReservation(taskId, request);
  }
  recover(): void {
    this.policy.recover();
  }
  pending(taskId: string) {
    return this.policy.pending(taskId);
  }
  batch(taskId: string) {
    return this.policy.batch(taskId);
  }
  invalidateTools(taskId: string, reason: string): void {
    this.policy.invalidateTools(taskId, reason);
  }
  abandonScopedKnowledge(task: Task, request: UserToolRequest): void {
    this.policy.abandonScopedKnowledge(task, request);
  }
  toolResultDisclosed(request: UserToolRequest) {
    return this.visibility.toolResultDisclosed(request);
  }
  toolResultRequired(task: Task, request: UserToolRequest, priorContract = false) {
    return this.visibility.toolResultRequired(task, request, priorContract);
  }
  toolResultDisclosable(task: Task, request: UserToolRequest) {
    return this.visibility.toolResultDisclosable(task, request);
  }
}
