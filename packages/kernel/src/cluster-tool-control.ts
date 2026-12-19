import { pendingArchitectureSwitch } from './runtime-switch.js';
import { scopedRequestId } from './native-call-plan.js';
import { ProcedureValidationAuthority } from './procedure-validation.js';
import {
  canonicalJson,
  HoraeError,
  type Task,
  type ModelExecutionRecord,
} from '../../contracts/src/index.js';
import {
  type ClusterPlan,
  type ClusterScope,
  type ClusterTurn,
} from '../../contracts/src/cluster.js';
import {
  type UserToolRequest,
  type UserToolBudget,
  type WorkProposal,
  WorkProposalSchema,
} from '../../contracts/src/user-task.js';
import { type ExecutionJob } from '../../contracts/src/user-execution.js';
import { KnowledgeAuthority } from './knowledge-state.js';
import { type KnowledgeBinding } from '../../contracts/src/knowledge.js';
import { type Store, type ArtifactStore } from '../../storage/src/index.js';
import { ApprovalAuthority, approvalDenialCode } from './approval-state.js';
import {
  userDenialFeedback,
  type ApprovalDescriptor,
  type ApprovalRequest,
} from '../../contracts/src/approval.js';
import { putScopeToolResult } from './scope-tool-history.js';
import type { ClusterHost, ClusterPorts, PendingClusterTool } from './cluster-types.js';
import { digest, fail } from './cluster-invariants.js';
import { findToolAsk } from './tool-rule-matching.js';
import { toolRuleView } from './tool-rule-state.js';
import { readPermissionState } from './permission-state.js';
import { resolveSandbox } from './sandbox-policy.js';

export class ClusterToolControl {
  constructor(
    private store: Store,
    private artifacts: ArtifactStore,
    private host: Pick<ClusterHost, 'state' | 'task' | 'ownerEpoch' | 'capabilities'>,
    private port: Pick<
      ClusterPorts,
      'put' | 'tool' | 'scope' | 'record' | 'plan' | 'current' | 'knowledgeBindings'
    >,
  ) {}
  advanceToolBatch(t: Task, p: ClusterPlan, s: ClusterScope): void {
    if (pendingArchitectureSwitch(this.store, t.id)) return;
    const batch = s.toolBatch!;
    if (batch.scopeEpoch !== s.epoch) {
      delete s.toolBatch;
      this.port.put(p, s);
      return;
    }
    const turn = this.store.getRecord<ClusterTurn>('cluster-turn', batch.turnId)!;
    const proposal = WorkProposalSchema.parse(
      JSON.parse(this.artifacts.read(batch.proposalArtifactHash).toString('utf8')),
    );
    const calls = [proposal.tool!, ...(proposal.toolBatch ?? [])];
    const callIndex = batch.nextIndex;
    const call = calls[callIndex];
    if (!call) {
      delete s.toolBatch;
      this.port.put(p, s);
      return;
    }
    batch.nextIndex++;
    this.port.put(p, s);
    try {
      this.store.transaction(() =>
        this.port.tool(
          t,
          p,
          s,
          { ...turn, callIndex },
          { ...proposal, tool: call },
          batch.proposalArtifactHash,
        ),
      );
    } catch (error) {
      if (call.name === 'procedures.apply' && error instanceof HoraeError)
        new ProcedureValidationAuthority(this.store, this.artifacts).reject(
          t,
          s.id,
          this.toolId(turn.id, callIndex),
          call,
          error.code,
        );
      if (
        !this.store.getRecord<ModelExecutionRecord>('model-execution', turn.operationId)
          ?.nativeSessionId
      )
        throw error;
      Object.assign(s, this.port.scope(p, s.id));
      const code = error instanceof HoraeError ? error.code : 'CLUSTER_TOOL_ERROR';
      const result = this.artifacts.put(
        canonicalJson({ status: 'INVALID_REQUEST', payload: { kind: 'error', code } }),
      );
      const id = this.toolId(turn.id, callIndex);
      putScopeToolResult(this.store, id, {
        taskId: t.id,
        scopeId: s.id,
        scopeEpoch: s.epoch,
        turn: turn.ordinal,
        artifactHash: result.hash,
        call,
      });
      this.finishPendingTool(p, s, id);
      this.port.record(
        p,
        'TOOL_RESULT',
        'kernel',
        s.id,
        { requestId: id, artifactHash: result.hash, effectReleased: false },
        s.epoch,
      );
    }
    if (batch.nextIndex >= calls.length) delete s.toolBatch;
    this.port.put(p, s);
  }
  toolId(turnId: string, callIndex = 0): string {
    return scopedRequestId(turnId, callIndex);
  }
  approveTool(
    t: Task,
    p: ClusterPlan,
    s: ClusterScope,
    turn: ClusterTurn,
    call: NonNullable<WorkProposal['tool']>,
    hash: string,
    id: string,
  ): boolean {
    if (
      call.name !== 'workspace.edit' &&
      call.name !== 'workspace.run' &&
      call.name !== 'objects.transform'
    )
      return true;
    if (
      !s.workspaceRevisionHash ||
      (call.name !== 'objects.transform' &&
        call.arguments.expectedRevisionHash !== s.workspaceRevisionHash)
    )
      fail('CLUSTER_STALE_WORKSPACE', 'Effect must target this scope immutable head');
    const runId =
      this.host.state(t.id).runId ??
      fail('RUN_NOT_FOUND', 'Effect requires an existing bounded run');
    const descriptor: ApprovalDescriptor = {
      actionId: id,
      call,
      runId,
      sourceTurnId: turn.id,
      sourceOperationId: turn.operationId,
      scopeId: s.id,
      scopeEpoch: s.epoch,
      planId: p.id,
      planRevision: p.revision,
      resourceRevisionHash: s.workspaceRevisionHash,
    };
    // Worker tools address a revision or isolated execution environment, never
    // a host path. Neither the legacy AUTO policy nor scope delegation can widen it.
    const permission = readPermissionState(this.store, t.id);
    const boundary = resolveSandbox(
      { mode: permission.sandbox, approval: permission.approval, roots: [] },
      { kind: call.name === 'workspace.edit' ? 'workspace-write' : 'execution-environment' },
    );
    if (boundary.verdict === 'denied') fail('SANDBOX_DENIED', boundary.reason);
    const ask = boundary.verdict === 'ask' || !!findToolAsk(toolRuleView(this.store, t.id), call);
    if (ask && permission.approval === 'never')
      fail('TOOL_RULE_APPROVAL_DISABLED', 'A tool rule requires approval for this action');
    const approvals = new ApprovalAuthority(this.store, {
        task: (taskId) => this.host.task(taskId),
      }),
      verdict = approvals.guard(t, descriptor, { pending: ask });
    if (verdict.status === 'PENDING') {
      if (!this.store.getRecord('cluster-pending-tool', id))
        this.port.record(
          p,
          'BLOCKED',
          s.id,
          'root',
          { reason: 'APPROVAL_REQUIRED', approvalId: verdict.request!.id, actionId: id },
          s.epoch,
        );
      this.store.putRecord('cluster-pending-tool', id, {
        taskId: t.id,
        planId: p.id,
        scopeId: s.id,
        scopeEpoch: s.epoch,
        turnId: turn.id,
        callIndex: turn.callIndex ?? 0,
        proposalArtifactHash: hash,
        state: 'PENDING',
      } satisfies PendingClusterTool);
      s.state = 'WAITING';
      s.reason = 'APPROVAL_REQUIRED';
      s.pendingToolRequestId = id;
      this.port.put(p, s);
      return false;
    }
    if (verdict.status !== 'ALLOW')
      fail(
        verdict.status === 'DENIED'
          ? 'APPROVAL_DENIED'
          : verdict.status === 'RELEASED'
            ? 'APPROVAL_ALREADY_RELEASED'
            : 'APPROVAL_STALE',
        'The exact pending effect is not currently approved',
      );
    approvals.markReleased(t, descriptor);
    return true;
  }
  finishPendingTool(p: ClusterPlan, s: ClusterScope, id: string) {
    const pending = this.store.getRecord<PendingClusterTool>('cluster-pending-tool', id);
    if (pending) {
      pending.state = 'APPLIED';
      this.store.putRecord('cluster-pending-tool', id, pending);
    }
    if (s.pendingToolRequestId === id && !s.pendingJobId) s.pendingToolRequestId = null;
    s.reason = null;
    if (!s.pendingJobId) s.state = 'READY';
    this.port.put(p, s);
  }
  approvalDecided(request: ApprovalRequest) {
    const d = request.descriptor,
      p = this.port.plan(request.taskId);
    if (
      !p ||
      p.id !== d.planId ||
      d.scopeId === 'root' ||
      !['APPROVED', 'DENIED', 'STALE'].includes(request.status)
    )
      return;
    const s = this.port.scope(p, d.scopeId);
    if (
      s.epoch !== d.scopeEpoch ||
      s.pendingToolRequestId !== d.actionId ||
      s.state !== 'WAITING' ||
      s.reason !== 'APPROVAL_REQUIRED'
    )
      return;
    const nativeDenied =
      request.status === 'DENIED' &&
      !!this.store.getRecord<ModelExecutionRecord>('model-execution', d.sourceOperationId)
        ?.nativeSessionId;
    s.state = request.status === 'APPROVED' ? 'READY' : 'BLOCKED';
    s.reason =
      request.status === 'APPROVED'
        ? null
        : request.status === 'DENIED'
          ? approvalDenialCode(request)
          : 'APPROVAL_STALE';
    if (request.status !== 'APPROVED') {
      const pending = this.store.getRecord<PendingClusterTool>('cluster-pending-tool', d.actionId);
      if (pending) {
        pending.state = request.status === 'DENIED' ? 'DENIED' : 'STALE';
        this.store.putRecord('cluster-pending-tool', d.actionId, pending);
      }
      const feedback = userDenialFeedback(request);
      const artifact = this.artifacts.put(
        canonicalJson({
          status: 'INVALID_REQUEST',
          scannedBytes: 0,
          payload: {
            kind: 'error',
            code: s.reason,
            message: 'The exact effect was not released; no write or execution job occurred.',
            ...(feedback ? { userFeedback: feedback } : {}),
          },
        }),
      );
      const turn = this.store.getRecord<ClusterTurn>('cluster-turn', d.sourceTurnId);
      putScopeToolResult(this.store, d.actionId, {
        scopeId: s.id,
        scopeEpoch: s.epoch,
        turn: turn?.ordinal ?? s.turnsAllocated,
        artifactHash: artifact.hash,
        call: d.call,
      });
      const budget = this.store.getRecord<UserToolBudget>('user-tool-budget', p.taskId) ?? {
        callsAllocated: 0,
        resultBytesUsed: 0,
        resultBytesReserved: 0,
        scannedBytesUsed: 0,
        scannedBytesReserved: 0,
      };
      budget.resultBytesUsed += artifact.size;
      this.store.putRecord('user-tool-budget', p.taskId, budget);
      s.pendingToolRequestId = null;
    }
    if (nativeDenied) {
      s.state = 'READY';
      s.reason = null;
    }
    this.port.put(p, s);
    this.port.record(
      p,
      request.status === 'APPROVED' ? 'APPROVAL_READY' : nativeDenied ? 'TOOL_RESULT' : 'BLOCKED',
      'user',
      'root',
      { scopeId: s.id, approvalId: request.id, reason: s.reason, effectReleased: false },
      s.epoch,
    );
    return true;
  }
  toolCurrent(task: Task, request: UserToolRequest): boolean | null {
    const m = this.store.getRecord<{ scopeId: string; scopeEpoch: number; planId: string }>(
      'cluster-tool-scope',
      request.id,
    );
    if (!m) return null;
    if (
      request.call.name === 'research.read' ||
      request.call.name === 'research.propose' ||
      request.call.name === 'research.patch' ||
      request.call.name === 'research.check'
    )
      return false;
    const p = this.port.plan(task.id);
    if (!p || p.id !== m.planId || !this.port.current(p, task) || p.state !== 'ACTIVE')
      return false;
    const s = this.port.scope(p, m.scopeId);
    if (request.call.name.startsWith('knowledge.')) {
      if (
        s.epoch !== m.scopeEpoch ||
        ['PAUSED', 'CANCELLED', 'CLOSED'].includes(s.state) ||
        request.inputVersion !== task.inputVersion ||
        request.contractVersion !== task.contractVersion ||
        request.authorizationVersion !== task.authorizationVersion ||
        !s.allowedTools.includes(request.call.name as (typeof s.allowedTools)[number]) ||
        !task.allowedCapabilities.includes(request.call.name) ||
        !request.knowledge
      )
        return false;
      const turn = this.store.getRecord<ClusterTurn>('cluster-turn', request.sourceTurnId);
      if (
        !turn ||
        turn.scopeId !== s.id ||
        turn.planId !== p.id ||
        turn.scopeEpoch !== s.epoch ||
        turn.ownerEpoch !== task.ownerEpoch ||
        turn.runtimeOwnerEpoch !== this.host.ownerEpoch ||
        turn.inputVersion !== task.inputVersion ||
        turn.contractVersion !== task.contractVersion ||
        turn.authorizationVersion !== task.authorizationVersion ||
        turn.operationId !== request.sourceOperationId ||
        turn.responseArtifactHash !== request.sourceProposalHash ||
        request.id !== this.toolId(turn.id, request.batchIndex) ||
        request.argsHash !== digest(request.call)
      )
        return false;
      const context = JSON.parse(
        this.artifacts.read(turn.contextArtifactHash).toString('utf8'),
      ) as {
        packet: { allowedTools: string[] };
        manifest: { knowledgeBindings?: KnowledgeBinding[] };
      };
      if (!context.packet.allowedTools.includes(request.call.name)) return false;
      const authority = new KnowledgeAuthority(this.store, this.artifacts);
      try {
        const scopeBinding = authority.resolveTaskBinding(
          task.id,
          request.knowledge,
          request.call.name === 'knowledge.read'
            ? (
                request.call as import('../../contracts/src/knowledge.js').KnowledgeToolCall & {
                  name: 'knowledge.read';
                }
              ).arguments.documentId
            : undefined,
          this.port.knowledgeBindings(p, s),
        );
        const issuedBinding = authority.resolveTaskBinding(
          task.id,
          request.knowledge,
          undefined,
          context.manifest.knowledgeBindings ?? this.port.knowledgeBindings(p, s),
        );
        const covered = (binding: KnowledgeBinding) =>
          binding.documentIds === undefined ||
          (request.knowledge!.documentIds !== undefined &&
            request.knowledge!.documentIds!.every((id) => binding.documentIds!.includes(id)));
        return (
          covered(scopeBinding) &&
          covered(issuedBinding) &&
          (request.call.name !== 'knowledge.read' ||
            !request.knowledge.documentIds ||
            request.knowledge.documentIds.includes(
              (
                request.call as import('../../contracts/src/knowledge.js').KnowledgeToolCall & {
                  name: 'knowledge.read';
                }
              ).arguments.documentId,
            ))
        );
      } catch (error) {
        if (
          error instanceof HoraeError &&
          ['KNOWLEDGE_SCOPE_DENIED', 'KNOWLEDGE_TARGET_REQUIRED'].includes(error.code)
        )
          return false;
        throw error;
      }
    }
    return (
      s.epoch === m.scopeEpoch &&
      !['PAUSED', 'CANCELLED', 'CLOSED'].includes(s.state) &&
      (request.call.name === 'objects.transform' ||
        request.call.name === 'procedures.apply' ||
        s.workspaceRevisionHash === request.revisionHash) &&
      s.allowedTools.includes(request.call.name as (typeof s.allowedTools)[number]) &&
      this.host.capabilities(task, request.sourceTurnId).includes(request.call.name)
    );
  }
  finishJob(t: Task, job: ExecutionJob) {
    const m = this.store.getRecord<{ scopeId: string; scopeEpoch: number; planId: string }>(
      'cluster-tool-scope',
      job.toolRequestId,
    );
    if (!m) return false;
    const p = this.store.getRecord<ClusterPlan>('cluster-plan', m.planId)!,
      s = this.port.scope(p, m.scopeId),
      r = this.store.getRecord<UserToolRequest>('user-tool-request', job.toolRequestId)!;
    if (r.resultArtifactHash) return true;
    const bytes = this.artifacts.read(job.resultArtifactHash!),
      budget = this.store.getRecord<UserToolBudget>('user-tool-budget', t.id)!;
    budget.resultBytesReserved -= r.resultBytesReserved;
    budget.resultBytesUsed += bytes.length;
    this.store.putRecord('user-tool-budget', t.id, budget);
    r.resultBytesReserved = 0;
    r.resultArtifactHash = job.resultArtifactHash;
    r.state = this.toolCurrent(t, r) ? 'SUCCEEDED' : 'STALE';
    r.receiptArtifactHash = this.artifacts.put(
      canonicalJson({ requestId: r.id, jobId: job.id, resultArtifactHash: r.resultArtifactHash }),
    ).hash;
    this.store.putRecord('user-tool-request', r.id, r);
    if (s.pendingJobId === job.id) {
      s.pendingJobId = null;
      s.pendingToolRequestId = null;
      if (s.epoch === m.scopeEpoch && r.state === 'SUCCEEDED') {
        s.state = 'READY';
        putScopeToolResult(this.store, r.id, {
          scopeId: s.id,
          scopeEpoch: s.epoch,
          turn: s.turnsAllocated,
          artifactHash: r.resultArtifactHash!,
          call: r.call,
          requestId: r.id,
          receiptArtifactHash: r.receiptArtifactHash!,
        });
      }
      this.port.put(p, s);
    }
    return true;
  }
}
