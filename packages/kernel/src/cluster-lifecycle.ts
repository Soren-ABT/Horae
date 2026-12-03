import { randomUUID } from 'node:crypto';
import { canonicalJson, type Task } from '../../contracts/src/index.js';
import {
  type ClusterPlan,
  type ClusterRole,
  type ClusterScope,
  type ClusterTurn,
} from '../../contracts/src/cluster.js';
import { type WorkProposal, WorkProposalSchema } from '../../contracts/src/user-task.js';
import { type Store, type ArtifactStore } from '../../storage/src/index.js';
import type { ClusterHost, ClusterPorts } from './cluster-types.js';
import { digest, fail, terminal } from './cluster-invariants.js';
import { cancelAdmittedOperation } from './operation-yield.js';

export class ClusterLifecycleAuthority {
  constructor(
    private store: Pick<Store, 'getRecord' | 'putRecord' | 'recordsInState'>,
    private artifacts: Pick<ArtifactStore, 'read' | 'put'>,
    private host: Pick<ClusterHost, 'task' | 'root' | 'ownerEpoch'>,
    private port: Pick<
      ClusterPorts,
      | 'plan'
      | 'current'
      | 'scope'
      | 'turns'
      | 'op'
      | 'put'
      | 'record'
      | 'controlTree'
      | 'scopes'
      | 'putTurn'
    >,
  ) {}
  reasoningConsumer(taskId: string, scopeId: string) {
    const p = this.port.plan(taskId);
    if (!p) return null;
    // Historical reasoning keeps its old scope after a commander handoff. A lookup
    // must report that consumer as unavailable rather than break history projection.
    const s = this.store.getRecord<ClusterScope>('cluster-scope', scopeId);
    if (!s || s.planId !== p.id || s.taskId !== taskId) return null;
    const t = this.host.task(taskId);
    return {
      consumer: {
        scopeId,
        epoch: s.epoch,
        premiseVersion: digest({
          packet: s.packetArtifactHash,
          workspace: s.workspaceRevisionHash,
          epoch: s.epoch,
          inputVersion: t.inputVersion,
          authorizationVersion: t.authorizationVersion,
        }),
      },
      slot: s.slot,
      active:
        p.state === 'ACTIVE' && this.port.current(p, t) && !terminal(s) && s.state !== 'PAUSED',
    };
  }
  setReasoningWait(
    taskId: string,
    consumer: { scopeId: string; epoch: number; premiseVersion: string },
    workUnitId: string | null,
    expectedWorkUnitId?: string,
    unresolvedReason?: string,
  ) {
    const p = this.port.plan(taskId);
    if (!p) {
      if (!workUnitId) return;
      fail('CLUSTER_PLAN_CHANGED', 'Reasoning consumer has no cluster');
    }
    const record = this.store.getRecord<ClusterScope>('cluster-scope', consumer.scopeId);
    if (!workUnitId && (!record || record.planId !== p.id || record.epoch !== consumer.epoch))
      return;
    const s = this.port.scope(p, consumer.scopeId),
      current = this.reasoningConsumer(taskId, s.id)!;
    if (s.epoch !== consumer.epoch || current.consumer.premiseVersion !== consumer.premiseVersion) {
      if (!workUnitId) return;
      fail('STALE_SCOPE', 'Reasoning consumer changed');
    }
    if (workUnitId) {
      if (
        s.pendingJobId ||
        s.pendingToolRequestId ||
        this.port
          .turns(p)
          .some(
            (turn) =>
              turn.scopeId === s.id &&
              ['ADMITTED', 'DISPATCHED', 'UNKNOWN'].includes(this.port.op(turn.operationId).status),
          )
      )
        fail('CLUSTER_NOT_QUIESCENT', 'Settle current scope effects before reasoning');
      s.reasoningWait = {
        workUnitId,
        epoch: consumer.epoch,
        premiseVersion: consumer.premiseVersion,
      };
      s.state = 'WAITING';
      s.reason = 'REASONING';
    } else {
      if (expectedWorkUnitId && s.reasoningWait?.workUnitId !== expectedWorkUnitId) return;
      if (unresolvedReason) {
        s.state = 'WAITING';
        s.reason = unresolvedReason;
      } else {
        const wasWaitingForReasoning = !!s.reasoningWait && s.state === 'WAITING';
        delete s.reasoningWait;
        if (wasWaitingForReasoning) {
          s.state = 'READY';
          s.reason = null;
        }
      }
    }
    this.port.put(p, s);
    this.port.record(
      p,
      workUnitId || unresolvedReason ? 'REASONING_WAIT' : 'REASONING_RETURNED',
      'kernel',
      s.id,
      { workUnitId, ...(unresolvedReason ? { unresolvedReason } : {}) },
      s.epoch,
    );
  }
  acceptReasoningResponse(
    taskId: string,
    consumer: { scopeId: string; epoch: number; premiseVersion: string },
    workUnitId: string,
    proposal: WorkProposal,
    responseArtifactHash: string,
  ) {
    const p = this.port.plan(taskId);
    if (!p) fail('CLUSTER_PLAN_CHANGED', 'Reasoning consumer has no cluster');
    const s = this.port.scope(p, consumer.scopeId),
      current = this.reasoningConsumer(taskId, s.id)!;
    if (
      !current.active ||
      canonicalJson(current.consumer) !== canonicalJson(consumer) ||
      s.reasoningWait?.workUnitId !== workUnitId
    )
      fail('STALE_SCOPE', 'Advisory must return to its exact waiting consumer');
    if (this.artifacts.read(responseArtifactHash).toString('utf8') !== canonicalJson(proposal)) {
      const original = JSON.parse(this.artifacts.read(responseArtifactHash).toString('utf8'));
      if (canonicalJson(WorkProposalSchema.parse(original)) !== canonicalJson(proposal))
        fail(
          'CLUSTER_REASONING_RESPONSE_CHANGED',
          'Consumer response differs from its sealed original',
        );
    }
    if (!['progress', 'needs_input', 'candidate'].includes(proposal.kind))
      fail('CLUSTER_PROPOSAL_UNSUPPORTED', 'Advisory consumer response cannot dispatch effects');
    s.frontier = proposal.frontier;
    if (proposal.kind === 'needs_input') {
      s.state = 'WAITING';
      s.reason = 'NEEDS_INPUT';
    }
    this.port.put(p, s);
    this.port.record(
      p,
      'REASONING_RESPONSE',
      'kernel',
      s.id,
      { workUnitId, responseArtifactHash, proposal, assurance: 'UNVERIFIED_ADVISORY' },
      s.epoch,
    );
  }
  sync(task: Task) {
    const p = this.port.plan(task.id);
    if (!p || ['DISABLED', 'CANCELLED'].includes(p.state)) return;
    if (
      p.inputVersion !== task.inputVersion &&
      p.contractVersion === task.contractVersion &&
      p.authorizationVersion === task.authorizationVersion &&
      !['CANCELLED', 'ACCEPTED'].includes(task.status) &&
      canonicalJson(p.primary.modelBinding) === canonicalJson(this.host.root(task.id).modelBinding)
    ) {
      this.port.controlTree(task, 'INVALIDATE', 'INPUT_SUPERSEDED');
      const fresh: ClusterPlan = {
        ...p,
        id: randomUUID(),
        revision: 1,
        state: 'PAUSED',
        inputVersion: task.inputVersion,
        ownerEpoch: task.ownerEpoch,
        runtimeOwnerEpoch: this.host.ownerEpoch,
        rootWaiting: null,
        rootInboxCursor: 0,
        nextSequence: 1,
      };
      fresh.configArtifactHash = this.artifacts.put(
        canonicalJson({
          version: 1,
          kind: 'cluster-generation',
          previousPlanId: p.id,
          previousConfigArtifactHash: p.configArtifactHash,
          id: fresh.id,
          taskId: task.id,
          inputVersion: task.inputVersion,
          contractVersion: task.contractVersion,
          authorizationVersion: task.authorizationVersion,
          roles: fresh.roles,
          primary: fresh.primary,
          policy: {
            strategy: fresh.strategy,
            maxActive: fresh.maxActive,
            maxScopes: fresh.maxScopes,
            maxDepth: fresh.maxDepth,
            maxTurnsPerScope: fresh.maxTurnsPerScope,
            providerConcurrency: fresh.providerConcurrency,
            protectedRootTurns: fresh.protectedRootTurns,
          },
        }),
      ).hash;
      this.port.put(fresh);
      this.store.putRecord('cluster-current', task.id, { planId: fresh.id });
      this.port.record(
        fresh,
        'GENERATION',
        'kernel',
        'root',
        { previousPlanId: p.id, inputVersion: task.inputVersion },
        fresh.revision,
      );
      return;
    }
    if (
      p.state === 'PAUSED' &&
      p.inputVersion === task.inputVersion &&
      p.contractVersion === task.contractVersion &&
      p.authorizationVersion === task.authorizationVersion &&
      p.ownerEpoch !== task.ownerEpoch &&
      task.status !== 'CANCELLED'
    ) {
      p.ownerEpoch = task.ownerEpoch;
      p.revision++;
      this.port.put(p);
      return;
    }
    if (
      task.status === 'ACCEPTED' &&
      p.inputVersion === task.inputVersion &&
      p.contractVersion === task.contractVersion &&
      p.authorizationVersion === task.authorizationVersion &&
      p.ownerEpoch === task.ownerEpoch
    )
      return;
    if (!this.port.current(p, task))
      this.port.controlTree(
        task,
        task.status === 'CANCELLED' ? 'CANCEL' : 'INVALIDATE',
        'ROOT_AUTHORITY_CHANGED',
      );
  }
  authorizationChanged(task: Task, reason: string) {
    const previous = this.port.plan(task.id);
    if (
      !previous?.resourcePolicy ||
      previous.strategy !== 'ULTRA' ||
      previous.authorizationVersion === task.authorizationVersion ||
      ['ACCEPTED', 'CANCELLED'].includes(task.status)
    )
      return;
    this.port.controlTree(task, 'INVALIDATE', reason);
    const additions: ClusterRole['allowedTools'] =
      reason === 'UserWorkspaceEnabled'
        ? ['workspace.list', 'workspace.read', 'workspace.search', 'workspace.edit']
        : reason === 'UserExecutionEnabled'
          ? ['workspace.run', 'workspace.log']
          : ['UserKnowledgeBound', 'UserAttachmentsActivated'].includes(reason)
            ? ['knowledge.search', 'knowledge.read']
            : [];
    const roles = previous.roles.map((role) => ({
      ...role,
      allowedTools: [
        ...new Set(
          [...role.allowedTools, ...additions].filter((name) =>
            task.allowedCapabilities.includes(name),
          ),
        ),
      ],
      writePaths: task.allowedCapabilities.includes('workspace.edit')
        ? reason === 'UserWorkspaceEnabled'
          ? ['.']
          : role.writePaths
        : [],
    }));
    const fresh: ClusterPlan = {
      ...previous,
      id: randomUUID(),
      revision: 1,
      state: 'PAUSED',
      inputVersion: task.inputVersion,
      contractVersion: task.contractVersion,
      authorizationVersion: task.authorizationVersion,
      ownerEpoch: task.ownerEpoch,
      runtimeOwnerEpoch: this.host.ownerEpoch,
      roles,
      rootWaiting: null,
      rootInboxCursor: 0,
      nextSequence: 1,
    };
    fresh.configArtifactHash = this.artifacts.put(
      canonicalJson({
        version: 1,
        kind: 'cluster-resource-authorization',
        previousPlanId: previous.id,
        previousConfigArtifactHash: previous.configArtifactHash,
        id: fresh.id,
        taskId: task.id,
        inputVersion: task.inputVersion,
        contractVersion: task.contractVersion,
        authorizationVersion: task.authorizationVersion,
        roles,
        primary: fresh.primary,
        resourcePolicy: fresh.resourcePolicy,
        policy: {
          strategy: fresh.strategy,
          maxActive: fresh.maxActive,
          maxScopes: fresh.maxScopes,
          maxDepth: fresh.maxDepth,
          maxTurnsPerScope: fresh.maxTurnsPerScope,
          providerConcurrency: fresh.providerConcurrency,
          protectedRootTurns: fresh.protectedRootTurns,
        },
      }),
    ).hash;
    this.port.put(fresh);
    this.store.putRecord('cluster-current', task.id, { planId: fresh.id });
    this.port.record(
      fresh,
      'GENERATION',
      'kernel',
      'root',
      {
        previousPlanId: previous.id,
        reason,
        existingScopesRetained: true,
      },
      fresh.revision,
    );
  }
  recover() {
    for (const p of this.store.recordsInState<ClusterPlan>('cluster-plan', 'ACTIVE')) {
      p.state = 'PAUSED';
      for (const s of this.port.scopes(p)) {
        if (!terminal(s)) {
          s.state = 'PAUSED';
          s.reason = 'PROCESS_RESTART';
          this.port.put(p, s);
        }
      }
      for (const turn of this.port.turns(p)) {
        const op = this.port.op(turn.operationId);
        if (op.status === 'DISPATCHED') {
          op.status = 'UNKNOWN';
          op.effectOutcome = 'UNKNOWN';
          this.store.putRecord('operation', op.id, op);
        } else if (op.status === 'ADMITTED') {
          op.status = 'CANCELLED';
          op.actualCost = 0;
          turn.status = 'SUPERSEDED';
          this.store.putRecord('operation', op.id, op);
          this.port.putTurn(turn);
        }
      }
      this.port.put(p);
    }
  }
  yieldUnreleased(
    task: Task,
    reason: 'STEP_LIMIT' | 'INPUT_QUEUED' | 'GOAL_BUDGET_EXHAUSTED' | 'REASONING_SOURCE_CHANGED',
    selected?: ClusterTurn,
  ) {
    const p = this.port.plan(task.id);
    if (!p || p.state !== 'ACTIVE') return;
    for (const turn of selected ? [selected] : this.port.turns(p)) {
      if (turn.taskId !== task.id || turn.planId !== p.id) continue;
      const op = this.port.op(turn.operationId);
      if (op.id !== turn.operationId || !cancelAdmittedOperation(this.store, task.id, op)) continue;
      turn.status = 'SUPERSEDED';
      this.port.putTurn(turn);
      const s = this.port.scope(p, turn.scopeId);
      if (s.epoch === turn.scopeEpoch) {
        s.turnsYieldedBeforeRelease = (s.turnsYieldedBeforeRelease ?? 0) + 1;
        if (s.state === 'RUNNING') {
          s.state = 'READY';
          if (reason === 'REASONING_SOURCE_CHANGED') s.reason = reason;
        }
        this.port.put(p, s);
      }
      this.port.record(
        p,
        'TURN_YIELDED',
        'kernel',
        s.id,
        {
          turnId: turn.id,
          operationId: op.id,
          reason,
          unusedTurnAllocationReturned: s.epoch === turn.scopeEpoch,
        },
        s.epoch,
      );
    }
  }
}
