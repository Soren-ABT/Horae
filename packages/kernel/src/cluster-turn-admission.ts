import { findTaskRun } from './task-run-record.js';
import { WorkSharingAuthority } from './work-sharing.js';
import { pendingArchitectureSwitch } from './runtime-switch.js';
import { WorkPlanAuthority } from './work-plan.js';
import { HarnessPolicyAuthority } from './harness-policy.js';
import { accountCapacity } from './resource-quota.js';
import { UltraContextCompiler } from './ultra-context-compiler.js';
import { fitScopeHistory, workerContextBytes } from './scope-history-window.js';
import { dirname } from 'node:path';
import {
  canonicalJson,
  HoraeError,
  type Task,
  type ModelExecutionRecord,
} from '../../contracts/src/index.js';
import {
  ClusterNextInputSchema,
  type ClusterPlan,
  type ClusterScope,
  type ClusterTurn,
  type ClusterNextResult,
} from '../../contracts/src/cluster.js';
import { type UserToolRequest, WorkProposalSchema } from '../../contracts/src/user-task.js';
import { loadWorkspaceRevision } from '../../workspaces/src/index.js';
import { KnowledgeToolReceiptSchema } from '../../contracts/src/user-knowledge.js';
import { KnowledgeAuthority } from './knowledge-state.js';
import { ExecutionAuthority } from './execution-state.js';
import { estimateReservation } from '../../providers/src/billing.js';
import { type Store, type ArtifactStore } from '../../storage/src/index.js';
import { ModelResourceAuthority } from './model-resources.js';
import { RuntimeAuthority } from './runtime-state.js';
import { CandidateAuthority } from './candidate-state.js';
import { orderReadyWork } from './team-scheduler.js';
import { putScopeToolResult } from './scope-tool-history.js';
import { ContextManagementAuthority } from './context-management.js';
import type {
  ClusterHost,
  ClusterPorts,
  PendingClusterTool,
  ClusterTurnFrame,
} from './cluster-types.js';
import { digest, fail, terminal } from './cluster-invariants.js';
import type { ClusterTurnContext } from './cluster-turn-context.js';
import type { ClusterRecords } from './cluster-records.js';

export class ClusterTurnAdmission {
  constructor(
    private store: Store,
    private artifacts: ArtifactStore,
    private host: Pick<
      ClusterHost,
      | 'view'
      | 'task'
      | 'ownerEpoch'
      | 'state'
      | 'verifyReasoningReservation'
      | 'capabilities'
      | 'prepare'
      | 'issueDialogueReports'
    >,
    private port: Pick<
      ClusterPorts,
      | 'scope'
      | 'turns'
      | 'op'
      | 'rootTail'
      | 'scopes'
      | 'turn'
      | 'plan'
      | 'current'
      | 'putTurn'
      | 'finishJob'
      | 'toolCurrent'
      | 'put'
      | 'finishPendingTool'
      | 'record'
      | 'tool'
      | 'advanceToolBatch'
      | 'readyWait'
      | 'counts'
      | 'contextOperations'
    >,
    private compiler: Pick<ClusterTurnContext, 'build'>,
  ) {}
  dependenciesReady(p: ClusterPlan, s: ClusterScope, t: Task): boolean {
    return s.dependencies.every((id) => {
      const producer = this.port.scope(p, id),
        edge = s.dependencyEdges?.find((e) => e.producerScopeId === id);
      const selected = edge?.selectedObject;
      if (!selected && (!producer.candidate || producer.candidate.scopeEpoch !== producer.epoch))
        return false;
      const hash = selected?.artifactHash ?? producer.candidate!.artifactHash;
      if ((edge?.requiredGate ?? 'DRAFT') === 'DRAFT') return true;
      try {
        const parsed = WorkProposalSchema.safeParse(
          JSON.parse(this.artifacts.read(hash).toString('utf8')),
        );
        if (!parsed.success || parsed.data.kind !== 'candidate') return false;
        if (edge?.objectType === 'workspace') {
          const workspace =
            selected?.workspaceRevisionHash ?? producer.candidate?.workspaceRevisionHash;
          if (!workspace) return false;
          loadWorkspaceRevision(dirname(this.artifacts.directory), workspace);
        }
        if (edge?.requiredGate === 'VERIFIED') {
          const authority = new CandidateAuthority(this.store, this.artifacts);
          const candidate = authority
            .versions(t.id)
            .find((c) => c.scopeId === id && c.artifactHash === hash);
          if (!candidate) return false;
          const assessment = authority.assess(t, candidate);
          return (
            assessment.status !== 'INELIGIBLE' &&
            edge.requiredConditionIds.length > 0 &&
            edge.requiredConditionIds.every((id) => assessment.coveredConditionIds.includes(id))
          );
        }
        return true;
      } catch {
        return false;
      }
    });
  }
  dispatchOrder(p: ClusterPlan, t: Task) {
    const unresolved = new Set(
      this.port
        .turns(p)
        .filter((turn) =>
          ['ADMITTED', 'DISPATCHED', 'UNKNOWN'].includes(this.port.op(turn.operationId).status),
        )
        .map((turn) => turn.scopeId),
    );
    const available =
      this.host.view(t.id).budget.available - this.port.rootTail(p).protectedRootMicroUsd;
    const resources = new ModelResourceAuthority(this.store, this.artifacts);
    return orderReadyWork(
      this.port.scopes(p),
      (s) => {
        const reserve = estimateReservation(s.slot.priceProfile).reserveMicroUsd;
        const used = this.port
          .turns(p)
          .filter((turn) => turn.scopeId === s.id)
          .reduce((sum, turn) => {
            const op = this.port.op(turn.operationId);
            return sum + (op.actualCost ?? op.reserve);
          }, 0);
        const lease = resources.credential(
            s.slot.modelBinding.connectionId,
            s.slot.modelBinding.connectionRevision,
          ),
          api = lease ? resources.api(lease.apiConnectionId) : null;
        return (
          ['READY', 'RUNNING'].includes(s.state) &&
          !unresolved.has(s.id) &&
          !s.pendingJobId &&
          !s.pendingToolRequestId &&
          !s.reasoningWait &&
          this.dependenciesReady(p, s, t) &&
          reserve <=
            available +
              (s.packet.compositionCheckIds?.length
                ? Math.min(reserve, this.port.rootTail(p).protectedVerificationMicroUsd)
                : 0) &&
          used + reserve <= s.budgetMicroUsd &&
          s.turnsAllocated - (s.turnsYieldedBeforeRelease ?? 0) < s.maxTurns &&
          (!api || !accountCapacity(this.store, api))
        );
      },
      {
        mode: new HarnessPolicyAuthority(this.store, this.artifacts).current(t.id).manifest
          .scheduler,
        availableTurns: Math.max(
          0,
          Math.floor(
            available /
              Math.max(
                1,
                Math.min(
                  ...this.port
                    .scopes(p)
                    .map((s) => estimateReservation(s.slot.priceProfile).reserveMicroUsd),
                ),
              ),
          ),
        ),
      },
    );
  }
  release(execution: ModelExecutionRecord) {
    const turn = this.port.turn(execution.operationId);
    if (!turn) return false;
    const t = this.host.task(turn.taskId),
      p = this.port.plan(t.id);
    if (
      !p ||
      p.id !== turn.planId ||
      !this.port.current(p, t) ||
      p.state !== 'ACTIVE' ||
      p.runtimeOwnerEpoch !== this.host.ownerEpoch
    )
      fail('STALE_SCOPE', 'Cluster turn no longer owns release');
    const s = this.port.scope(p, turn.scopeId),
      state = this.host.state(t.id),
      run = state.runId ? findTaskRun(this.store, t.id, state.runId) : null;
    if (
      s.epoch !== turn.scopeEpoch ||
      s.state !== 'RUNNING' ||
      turn.runtimeOwnerEpoch !== this.host.ownerEpoch ||
      run?.state !== 'ACTIVE' ||
      canonicalJson(s.slot.modelBinding) !== canonicalJson(execution.binding)
    )
      fail('STALE_SCOPE', 'Worker owner changed');
    this.host.verifyReasoningReservation?.(t.id);
    const current = this.host.capabilities(t, turn.id);
    const issued = JSON.parse(this.artifacts.read(turn.contextArtifactHash).toString('utf8')) as {
      packet: { allowedTools: string[] };
    };
    if (
      s.allowedTools.some((n) => !n.startsWith('knowledge.') && !current.includes(n)) ||
      issued.packet.allowedTools.some(
        (name) => name.startsWith('knowledge.') && !t.allowedCapabilities.includes(name),
      )
    )
      fail('AUTHORIZATION_CHANGED', 'Worker grants narrowed');
    turn.status = 'DISPATCHED';
    this.port.putTurn(turn);
    return true;
  }
  next(raw: unknown): ClusterNextResult {
    const i = ClusterNextInputSchema.parse(raw),
      t = this.host.task(i.taskId),
      p = this.port.plan(t.id);
    if (!p || p.id !== i.planId) fail('CLUSTER_PLAN_CHANGED', 'Cluster changed');
    const s = this.port.scope(p, i.scopeId),
      none = (reason: string | null): ClusterNextResult => ({
        view: this.host.view(t.id),
        scope: s,
        turn: null,
        execution: null,
        reason,
        executionJobId: s.pendingJobId,
      });
    if (pendingArchitectureSwitch(this.store, t.id))
      return { ...none('RUNTIME_SWITCH_PENDING'), executionJobId: null };
    if (i.ownerEpoch !== t.ownerEpoch || i.scopeEpoch !== s.epoch || !this.port.current(p, t))
      return none('STALE_SCOPE');
    if (p.state !== 'ACTIVE' || p.runtimeOwnerEpoch !== this.host.ownerEpoch)
      return none('CLUSTER_PAUSED');
    const state = this.host.state(t.id),
      run = state.runId ? findTaskRun(this.store, t.id, state.runId) : null;
    if (!run || run.state !== 'ACTIVE') return none('RUN_PAUSED');
    const frame: ClusterTurnFrame = { i, t, p, s, none };
    const waiting = this.pending(frame);
    if (waiting) return waiting;
    const stopped = this.ready(frame);
    if ('view' in stopped) return stopped;
    const allocation = this.capacity(frame, stopped.turns);
    if ('view' in allocation) return allocation;
    const context = this.compiler.build(frame);
    const compiled = this.prompt(frame, context);
    if ('view' in compiled) return compiled;
    return this.admit(frame, context, allocation, compiled.prompt, compiled.managed);
  }
  pending(frame: ClusterTurnFrame): ClusterNextResult | undefined {
    const { t, p, s, none } = frame;
    if (s.pendingJobId) {
      const job = new ExecutionAuthority(this.store, this.artifacts).job(t.id, s.pendingJobId);
      if (job.state !== 'CLEANED') return none('WAITING_EXECUTION');
      this.port.finishJob(t, job);
      Object.assign(s, this.port.scope(p, s.id));
    }
    if (s.pendingToolRequestId && !s.pendingJobId) {
      const request = this.store.getRecord<UserToolRequest>(
        'user-tool-request',
        s.pendingToolRequestId,
      );
      if (request?.call.name.startsWith('knowledge.')) {
        const result = this.knowledgeResult(frame, request);
        if (result) return result;
      }
      const effect = this.pendingEffect(frame);
      if (effect) return effect;
    }
  }
  knowledgeResult(
    frame: ClusterTurnFrame,
    request: UserToolRequest,
  ): ClusterNextResult | undefined {
    const { t, p, s, none } = frame;

    if (!this.port.toolCurrent(t, request)) {
      s.state = 'BLOCKED';
      s.reason = 'KNOWLEDGE_TOOL_SCOPE_CHANGED';
      this.port.put(p, s);
      return none(s.reason);
    }
    if (request.state === 'QUEUED') {
      s.reason = 'KNOWLEDGE_TOOL_PENDING';
      this.port.put(p, s);
      return { ...none(s.reason), knowledgeToolRequestId: request.id };
    }
    if (request.state === 'DISPATCHED' || request.state === 'RECOVERY_REQUIRED') {
      s.reason =
        request.state === 'DISPATCHED'
          ? 'KNOWLEDGE_TOOL_DISPATCHED'
          : 'KNOWLEDGE_TOOL_RECOVERY_REQUIRED';
      this.port.put(p, s);
      return none(s.reason);
    }
    if (
      (request.state === 'SUCCEEDED' || request.state === 'FAILED') &&
      request.resultArtifactHash &&
      request.receiptArtifactHash
    ) {
      const receipt = KnowledgeToolReceiptSchema.parse(
        JSON.parse(this.artifacts.read(request.receiptArtifactHash, 512 * 1024).toString('utf8')),
      );
      if (
        receipt.requestId !== request.id ||
        receipt.attemptId !== request.attemptId ||
        receipt.argsHash !== request.argsHash ||
        receipt.resultArtifactHash !== request.resultArtifactHash ||
        canonicalJson(receipt.knowledge) !== canonicalJson(request.knowledge)
      )
        fail(
          'CLUSTER_KNOWLEDGE_RECEIPT_INVALID',
          'Settled scoped knowledge receipt differs from its issued attempt.',
        );
      const result = new KnowledgeAuthority(this.store, this.artifacts).verifyResult(
        request.knowledge!,
        request.call as import('../../contracts/src/knowledge.js').KnowledgeToolCall,
        JSON.parse(this.artifacts.read(request.resultArtifactHash, 32768).toString('utf8')),
        request.knowledgeRanking,
      );
      if (
        result.status !== request.resultStatus ||
        (request.state === 'SUCCEEDED') !== (result.status === 'OK')
      )
        fail(
          'CLUSTER_KNOWLEDGE_RECEIPT_INVALID',
          'Knowledge result status differs from settled authority.',
        );
      const turn = this.store.getRecord<ClusterTurn>('cluster-turn', request.sourceTurnId)!;
      putScopeToolResult(this.store, request.id, {
        taskId: t.id,
        planId: p.id,
        scopeId: s.id,
        scopeEpoch: s.epoch,
        turn: turn.ordinal,
        artifactHash: request.resultArtifactHash,
        receiptArtifactHash: request.receiptArtifactHash,
        requestId: request.id,
        knowledge: request.knowledge!,
        call: request.call,
      });
      this.port.finishPendingTool(p, s, request.id);
      this.port.record(
        p,
        'TOOL_RESULT',
        'kernel',
        s.id,
        {
          requestId: request.id,
          artifactHash: request.resultArtifactHash,
          receiptArtifactHash: request.receiptArtifactHash,
          externalExecutor: 'builtin-knowledge-mcp-v1',
        },
        s.epoch,
      );
    } else {
      s.state = 'BLOCKED';
      s.reason = request.reason ?? 'KNOWLEDGE_TOOL_UNRESOLVED';
      this.port.put(p, s);
      return none(s.reason);
    }
  }
  pendingEffect(frame: ClusterTurnFrame): ClusterNextResult | undefined {
    const { t, p, s, none } = frame;
    const pending = this.store.getRecord<PendingClusterTool>(
      'cluster-pending-tool',
      s.pendingToolRequestId!,
    );
    if (pending?.state === 'PENDING') {
      if (
        pending.taskId !== t.id ||
        pending.planId !== p.id ||
        pending.scopeId !== s.id ||
        pending.scopeEpoch !== s.epoch
      )
        return none('STALE_SCOPE');
      const turn =
        this.store.getRecord<ClusterTurn>('cluster-turn', pending.turnId) ??
        fail('CLUSTER_TURN_NOT_FOUND', 'Pending effect source is missing');
      try {
        const proposal = WorkProposalSchema.parse(
          JSON.parse(this.artifacts.read(pending.proposalArtifactHash).toString('utf8')),
        );
        const callIndex = pending.callIndex ?? 0;
        const call = [proposal.tool!, ...(proposal.toolBatch ?? [])][callIndex]!;
        this.store.transaction(() =>
          this.port.tool(
            t,
            p,
            s,
            { ...turn, callIndex },
            { ...proposal, tool: call },
            pending.proposalArtifactHash,
          ),
        );
      } catch (error) {
        s.state = 'BLOCKED';
        s.reason = error instanceof HoraeError ? error.code : 'CLUSTER_TOOL_ERROR';
        this.port.put(p, s);
        this.port.record(
          p,
          'BLOCKED',
          s.id,
          'root',
          { reason: s.reason, effectReleased: false },
          s.epoch,
        );
        return none(s.reason);
      }
      return none(
        s.pendingJobId
          ? 'WAITING_EXECUTION'
          : s.pendingToolRequestId
            ? 'APPROVAL_PENDING'
            : 'TOOL_APPLIED',
      );
    }
  }
  ready(frame: ClusterTurnFrame): ClusterNextResult | { turns: ClusterTurn[] } {
    const { t, p, s, none } = frame;
    if (terminal(s) || ['PAUSED', 'BLOCKED'].includes(s.state)) return none(s.reason ?? s.state);
    if (s.toolBatch && !s.pendingJobId && !s.pendingToolRequestId) {
      this.port.advanceToolBatch(t, p, s);
      return {
        ...none(
          s.pendingJobId
            ? 'WAITING_EXECUTION'
            : s.pendingToolRequestId
              ? 'TOOL_PENDING'
              : 'TOOL_APPLIED',
        ),
        ...(s.reason === 'KNOWLEDGE_TOOL_PENDING' && s.pendingToolRequestId
          ? { knowledgeToolRequestId: s.pendingToolRequestId }
          : {}),
      };
    }
    if (s.reasoningWait) return none('WAITING_REASONING');
    if (s.waiting) {
      if (!this.port.readyWait(p, s.waiting, s.id)) return none('WAITING');
      s.waiting = null;
      s.state = 'READY';
      this.port.put(p, s);
    }
    const failedDependency = s.dependencies.find((id) => {
      const dep = this.port.scope(p, id);
      return (
        ['FAILED', 'CANCELLED', 'CLOSED'].includes(dep.state) &&
        (!dep.candidate || dep.candidate.scopeEpoch !== dep.epoch)
      );
    });
    if (failedDependency) {
      s.state = 'BLOCKED';
      s.reason = 'DEPENDENCY_FAILED:' + failedDependency;
      this.port.put(p, s);
      this.port.record(p, 'BLOCKED', s.id, 'root', { reason: s.reason }, s.epoch);
      return none(s.reason);
    }
    if (
      new WorkPlanAuthority(this.store, this.artifacts).enabled(t.id) &&
      new WorkPlanAuthority(this.store, this.artifacts).clock(t).remainingMs === 0
    ) {
      s.state = 'BLOCKED';
      s.reason = 'WORK_DEADLINE_REACHED';
      this.port.put(p, s);
      return none(s.reason);
    }
    if (!this.dependenciesReady(p, s, t)) return none('DEPENDENCIES');
    const turns = this.port.turns(p).filter((turn) => turn.scopeId === s.id),
      pending = turns.find((turn) =>
        ['ADMITTED', 'DISPATCHED', 'UNKNOWN'].includes(this.port.op(turn.operationId).status),
      );
    const unobserved = turns.find(
      (turn) =>
        !turn.observed &&
        turn.scopeEpoch === s.epoch &&
        ['SUCCEEDED', 'FAILED'].includes(this.port.op(turn.operationId).status),
    );
    if (unobserved)
      return {
        view: this.host.view(t.id),
        scope: s,
        turn: unobserved,
        execution: this.store.getRecord<ModelExecutionRecord>(
          'model-execution',
          unobserved.operationId,
        )!,
        reason: 'OBSERVE_REQUIRED',
        executionJobId: null,
      };
    if (pending) {
      if (this.port.op(pending.operationId).status === 'ADMITTED' && pending.scopeEpoch === s.epoch)
        return {
          view: this.host.view(t.id),
          scope: s,
          turn: pending,
          execution: this.store.getRecord<ModelExecutionRecord>(
            'model-execution',
            pending.operationId,
          )!,
          reason: null,
          executionJobId: null,
        };
      return none('UNRESOLVED_OPERATION');
    }
    if (s.turnsAllocated - (s.turnsYieldedBeforeRelease ?? 0) >= s.maxTurns) {
      s.state = 'BLOCKED';
      s.reason = 'STEP_LIMIT';
      this.port.put(p, s);
      this.port.record(p, 'BLOCKED', s.id, 'root', { reason: s.reason }, s.epoch);
      return none(s.reason);
    }
    return { turns };
  }
  capacity(frame: ClusterTurnFrame, turns: ClusterTurn[]) {
    const { t, p, s, none } = frame;
    const resourceAuthority = new ModelResourceAuthority(this.store, this.artifacts),
      credential = resourceAuthority.credential(
        s.slot.modelBinding.connectionId,
        s.slot.modelBinding.connectionRevision,
      ),
      api = credential ? resourceAuthority.api(credential.apiConnectionId) : null;
    if (api && accountCapacity(this.store, api)) return none('MODEL_ACCOUNT_BUSY');
    const counts = this.port.counts(t.id);
    const order = this.dispatchOrder(p, t);
    if (new RuntimeAuthority(this.store, this.artifacts).binding(t.id)?.architecture === 'ULTRA') {
      const slots = Math.min(
        p.maxActive - counts.activeCalls,
        p.providerConcurrency[s.slot.modelBinding.provider] -
          counts.providerActive[s.slot.modelBinding.provider],
      );
      const sameProvider = order.filter(
        (item) =>
          this.port.scope(p, item.scopeId).slot.modelBinding.provider ===
          s.slot.modelBinding.provider,
      );
      if (slots > 0 && sameProvider.findIndex((item) => item.scopeId === s.id) >= slots)
        return none('SCHEDULER_PRIORITY');
    }
    if (
      counts.activeCalls >= p.maxActive ||
      counts.providerActive[s.slot.modelBinding.provider] >=
        p.providerConcurrency[s.slot.modelBinding.provider]
    )
      return none('BACKPRESSURE');
    const reserve = estimateReservation(s.slot.priceProfile).reserveMicroUsd,
      tail = Math.max(
        0,
        this.port.rootTail(p).protectedRootMicroUsd -
          (s.packet.compositionCheckIds?.length
            ? Math.min(reserve, this.port.rootTail(p).protectedVerificationMicroUsd)
            : 0),
      );
    this.host.verifyReasoningReservation?.(t.id);
    const scoped = turns.reduce(
      (sum, turn) => {
        const o = this.port.op(turn.operationId);
        return sum + (o.actualCost ?? o.reserve);
      },
      this.port
        .contextOperations(t.id, s.id)
        .reduce((sum, o) => sum + (o.actualCost ?? o.reserve), 0),
    );
    if (
      this.host.view(t.id).budget.available < reserve + tail ||
      scoped + reserve > s.budgetMicroUsd
    ) {
      s.state = 'BLOCKED';
      s.reason = 'BUDGET_PROTECTED';
      this.port.put(p, s);
      this.port.record(p, 'BLOCKED', s.id, 'root', { reason: s.reason }, s.epoch);
      return none(s.reason);
    }
    return { counts, order, reserve, tail };
  }
  prompt(frame: ClusterTurnFrame, context: ReturnType<ClusterTurnContext['build']>) {
    const { t, p, s, none } = frame;
    const { packet, instructions, template, knowledgeBindings, supplementRecords } = context;
    let prompt: string;
    let maxBytes: number;
    try {
      maxBytes = workerContextBytes(s.slot);
      prompt = new UltraContextCompiler().worker(
        template.text +
          '\nYou are a delegated worker. Local candidates and memory are unverified. Use localHistory for scoped recall; root private history is unavailable. memoryUpdates must cite source IDs and artifact hashes actually loaded, with exact expectedVersion. Return a version 1 work proposal.',
        packet,
        maxBytes,
        (budget) => fitScopeHistory(this.store, this.artifacts, s, context, budget),
      );
    } catch (error) {
      if (!(error instanceof HoraeError)) throw error;
      s.state = 'BLOCKED';
      s.reason = error.code;
      this.port.put(p, s);
      this.port.record(p, 'BLOCKED', s.id, 'root', { reason: s.reason }, s.epoch);
      return none(s.reason);
    }
    const managed = new ContextManagementAuthority(this.store, this.artifacts).prepare(
      t,
      { taskId: t.id, runId: this.host.state(t.id).runId!, scopeId: s.id, scopeEpoch: s.epoch },
      {
        packet,
        prompt,
        manifest: {
          instructions,
          contextBudget: { hardByteLimit: maxBytes, finalPromptBytes: Buffer.byteLength(prompt) },
          userSupplementSourceRefs: supplementRecords.map((m) => ({
            id: m.id,
            artifactHash: m.artifactHash,
          })),
          ...(knowledgeBindings.length ? { knowledgeBindings } : {}),
        },
      },
      knowledgeBindings,
      s.slot.priceProfile.unit === 'modelCalls'
        ? maxBytes
        : Math.min(maxBytes, s.slot.priceProfile.inputTokenCeiling - s.slot.maxOutputTokens),
    );
    if (managed.contextJobId) {
      s.pendingContextJobId = managed.contextJobId;
      s.contextManagementRunnable = true;
      s.state = 'WAITING';
      s.reason = 'CONTEXT_MANAGEMENT';
      this.port.put(p, s);
      return { ...none('CONTEXT_MANAGEMENT'), contextJobId: managed.contextJobId };
    }
    delete s.pendingContextJobId;
    delete s.contextManagementRunnable;
    prompt = managed.context.prompt;
    if (Buffer.byteLength(prompt) > maxBytes) {
      s.state = 'BLOCKED';
      s.reason = 'CONTEXT_CAPACITY';
      this.port.put(p, s);
      this.port.record(p, 'BLOCKED', s.id, 'root', { reason: s.reason }, s.epoch);
      return none(s.reason);
    }
    return { prompt, managed };
  }
  admit(
    frame: ClusterTurnFrame,
    context: ReturnType<ClusterTurnContext['build']>,
    allocation: {
      counts: ReturnType<ClusterRecords['counts']>;
      order: ReturnType<ClusterTurnAdmission['dispatchOrder']>;
      reserve: number;
      tail: number;
    },
    prompt: string,
    managed: ReturnType<ContextManagementAuthority['prepare']>,
  ): ClusterNextResult {
    const { t, p, s } = frame;
    const { turnId, msgs } = context;
    const { order, reserve, tail } = allocation;
    const turn: ClusterTurn = {
      id: turnId,
      taskId: t.id,
      planId: p.id,
      scopeId: s.id,
      scopeEpoch: s.epoch,
      ownerEpoch: t.ownerEpoch,
      runtimeOwnerEpoch: this.host.ownerEpoch,
      inputVersion: t.inputVersion,
      contractVersion: t.contractVersion,
      authorizationVersion: t.authorizationVersion,
      ordinal: s.turnsAllocated + 1,
      operationId: '',
      contextArtifactHash: this.artifacts.put(canonicalJson(managed.context)).hash,
      requestArtifactHash: '',
      responseArtifactHash: null,
      observed: false,
      messageCursor: msgs.at(-1)?.sequence ?? s.inboxCursor,
      status: 'ADMITTED',
    };
    turn.operationId =
      'cluster-' + digest({ planId: p.id, scopeId: s.id, epoch: s.epoch, ordinal: turn.ordinal });
    new WorkSharingAuthority(this.store).disclosed(
      t.id,
      s.id,
      turn.operationId,
      [
        ...msgs.map((m) => m.artifactHash),
        ...s.dependencies.flatMap((id) => {
          const producer = this.port.scope(p, id);
          return producer.candidate ? [producer.candidate.artifactHash] : [];
        }),
      ],
      'DIRECTED_MESSAGES_AND_DEPENDENCIES',
    );

    if (s.dependencyEdges) {
      for (const edge of s.dependencyEdges) {
        if (!edge.selectedObject) {
          const source = this.port.scope(p, edge.producerScopeId).candidate!;
          const candidate = new CandidateAuthority(this.store, this.artifacts)
            .versions(t.id)
            .find(
              (c) => c.scopeId === edge.producerScopeId && c.artifactHash === source.artifactHash,
            );
          edge.selectedObject = {
            candidateId: candidate?.id ?? source.turnId,
            artifactHash: source.artifactHash,
            workspaceRevisionHash: source.workspaceRevisionHash,
          };
          edge.consumedByOperationId = turn.operationId;
        }
      }
      turn.dependencySelections = s.dependencyEdges.map((edge) => ({
        edgeId: edge.id,
        ...edge.selectedObject!,
      }));
    }
    const execution = this.host.prepare(t, s, turn, prompt);
    const report = this.host.issueDialogueReports?.(t, s.id, turn.id, prompt);
    if (report) Object.assign(turn, report);
    this.store.appendEvent({
      taskId: t.id,
      type: 'RuntimeSchedulerDecision',
      payload: {
        scopeId: s.id,
        policyHash: new HarnessPolicyAuthority(this.store, this.artifacts).current(t.id).hash,
        reserve,
        protectedRoot: tail,
        order: order.slice(0, 16),
      },
    });
    const issuedScope = this.store.getRecord<ClusterScope>('cluster-scope', s.id);
    if (execution.nativeSessionId) s.sessionId = execution.nativeSessionId;
    if (issuedScope?.contextViewId) s.contextViewId = issuedScope.contextViewId;
    this.port.putTurn(turn);
    s.turnsAllocated++;
    s.state = 'RUNNING';
    this.port.put(p, s);
    this.port.record(
      p,
      'TURN_ADMITTED',
      'kernel',
      s.id,
      {
        turnId: turn.id,
        operationId: turn.operationId,
        scheduling: order.find((item) => item.scopeId === s.id) ?? null,
        dependencySelections: turn.dependencySelections ?? [],
      },
      s.epoch,
    );
    return {
      view: this.host.view(t.id),
      scope: s,
      turn,
      execution,
      reason: null,
      executionJobId: null,
    };
  }
}
