import { requireTaskRun } from './task-run-record.js';
import { IntegrationAuthority } from './integration-state.js';
import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import { canonicalJson, type Task } from '../../contracts/src/index.js';
import {
  ConfigureUserClusterInputSchema,
  type ClusterPlan,
  type ClusterRole,
  type ClusterScope,
} from '../../contracts/src/cluster.js';
import { type CollaborationSlot } from '../../contracts/src/collaboration.js';
import { type UserWorkspace, type UserToolRequest } from '../../contracts/src/user-task.js';
import { ProjectManifestSchema } from '../../contracts/src/project.js';
import { executeWorkspaceTool, loadWorkspaceRevision } from '../../workspaces/src/index.js';
import { ExecutionAuthority } from './execution-state.js';
import { type Store, type ArtifactStore } from '../../storage/src/index.js';
import type { TaskView } from '../../contracts/src/task-view.js';
import { ModelResourceAuthority } from './model-resources.js';
import { RouteDecision } from '../../contracts/src/model-resources.js';
import type { ClusterHost, ClusterPorts } from './cluster-types.js';
import { fail, terminal } from './cluster-invariants.js';

export class ClusterControlAuthority {
  constructor(
    private store: Store,
    private artifacts: ArtifactStore,
    private host: Pick<
      ClusterHost,
      | 'task'
      | 'root'
      | 'view'
      | 'state'
      | 'capabilities'
      | 'slot'
      | 'ownerEpoch'
      | 'event'
      | 'cancelReasoningConsumer'
      | 'abandonScopedKnowledge'
      | 'publishWorkspace'
    >,
    private port: Pick<
      ClusterPorts,
      'plan' | 'put' | 'record' | 'scope' | 'turns' | 'op' | 'putTurn' | 'current' | 'scopes'
    >,
  ) {}
  configure(raw: unknown, preserveTask = false): TaskView {
    const i = ConfigureUserClusterInputSchema.parse(raw),
      t = this.host.task(i.taskId),
      root = this.host.root(t.id);
    const resourceSnapshot = new ModelResourceAuthority(this.store, this.artifacts).snapshot(t.id);
    const delegated =
      resourceSnapshot?.preferences.strategy === 'SINGLE' &&
      !resourceSnapshot.preferences.extraReview &&
      i.strategy === 'DELEGATED' &&
      !i.resourcePolicy;
    if (
      resourceSnapshot &&
      !delegated &&
      (!i.resourcePolicy ||
        resourceSnapshot.preferences.strategy !== 'ULTRA' ||
        i.resourcePolicy.extraReview !== resourceSnapshot.preferences.extraReview)
    )
      fail(
        'RESOURCE_STRATEGY_FROZEN',
        'Resource-based Ultra must preserve the frozen strategy and review recipe',
      );
    if (t.revision !== i.expectedRevision) fail('VERSION_CONFLICT', 'Task changed');
    if (['ACCEPTED', 'CANCELLED'].includes(t.status)) fail('TASK_STOPPED', `Task is ${t.status}`);
    if (
      this.host
        .view(t.id)
        .operations.some((o) => ['ADMITTED', 'DISPATCHED', 'UNKNOWN'].includes(o.status)) ||
      new ExecutionAuthority(this.store, this.artifacts).pending(t.id).length
    )
      fail('CLUSTER_NOT_QUIESCENT', 'Reconcile existing effects before changing the cluster');
    const state = this.host.state(t.id),
      run = state.runId ? requireTaskRun(this.store, t.id, state.runId) : null;
    if (run && ['ACTIVE', 'PAUSING'].includes(run.state))
      fail('RUN_ACTIVE', 'Pause before changing cluster policy');
    if (i.resourcePolicy) {
      const resources = new ModelResourceAuthority(this.store, this.artifacts),
        snapshot = resources.snapshot(t.id);
      if (!snapshot || snapshot.artifactHash !== i.resourcePolicy.snapshotId)
        fail(
          'CLUSTER_RESOURCE_SNAPSHOT_CHANGED',
          'Ultra requires the authorized task resource snapshot',
        );
      const commander = this.store.getRecord<RouteDecision>(
        'resource-route',
        i.resourcePolicy.commanderRouteId,
      );
      if (
        !commander ||
        commander.taskId !== t.id ||
        commander.scopeId !== 'root' ||
        commander.role !== 'COMMANDER' ||
        commander.epoch !== root.modelBinding.revision ||
        canonicalJson({
          ...commander.candidate.slot.modelBinding,
          revision: root.modelBinding.revision,
        }) !== canonicalJson(root.modelBinding)
      )
        fail('CLUSTER_COMMANDER_CHANGED', 'Ultra root must retain its frozen commander binding');
    }
    const capabilities = this.host.capabilities(t, 'cluster-config');
    const roles: ClusterRole[] = i.roles.map((r) => {
      if (r.model.priceProfile.unit !== t.budgetUnit)
        fail('BUDGET_UNIT_MISMATCH', 'Every worker must use the root task accounting unit');
      if (r.allowedTools.some((n) => !capabilities.includes(n)))
        fail('CLUSTER_PERMISSION_ESCALATION', 'Role tools must be a subset of current grants');
      this.checkPaths(r.writePaths, !!i.resourcePolicy);
      if (r.allowedTools.includes('workspace.edit') && !r.writePaths.length)
        fail('CLUSTER_WRITE_SCOPE_REQUIRED', 'Writer needs explicit paths');
      const slot = this.host.slot(r.model);
      if (
        delegated &&
        !resourceSnapshot.pools.some((pool) =>
          pool.members.some(
            ({ slot: frozen }) =>
              frozen.modelBinding.connectionId === slot.modelBinding.connectionId &&
              frozen.modelBinding.connectionRevision === slot.modelBinding.connectionRevision &&
              canonicalJson(frozen.priceProfile) === canonicalJson(slot.priceProfile) &&
              slot.maxOutputTokens <= frozen.maxOutputTokens,
          ),
        )
      )
        fail('CLUSTER_ROLE_MODEL_NOT_FROZEN', 'A delegated role must use an approved frozen model');
      return {
        id: r.id,
        label: r.label,
        slot,
        allowedTools: [...new Set(r.allowedTools)],
        writePaths: r.writePaths,
        canSpawn: r.canSpawn,
        ...(r.resourcePool ? { resourcePool: r.resourcePool } : {}),
      };
    });
    const old = this.port.plan(t.id);
    if (old) {
      old.state = 'DISABLED';
      this.port.put(old);
    }
    delete state.collaborationId;
    if (!preserveTask) {
      state.candidate = null;
      state.runId = null;
      t.contractVersion++;
      t.ownerEpoch++;
    }
    t.status = 'READY';
    t.stopReason = 'CLUSTER_CONFIGURED';
    const p: ClusterPlan = {
      id: randomUUID(),
      taskId: t.id,
      revision: 1,
      strategy: i.strategy,
      ...(i.resourcePolicy ? { resourcePolicy: i.resourcePolicy } : {}),
      state: 'ACTIVE',
      inputVersion: t.inputVersion,
      contractVersion: t.contractVersion,
      authorizationVersion: t.authorizationVersion,
      ownerEpoch: t.ownerEpoch,
      runtimeOwnerEpoch: this.host.ownerEpoch,
      configArtifactHash: '',
      roles,
      primary: {
        modelBinding: root.modelBinding,
        priceProfile: root.priceProfile as CollaborationSlot['priceProfile'],
        maxOutputTokens: root.maxOutputTokens,
      },
      maxActive: i.maxActive,
      maxScopes: i.maxScopes,
      maxDepth: i.maxDepth,
      maxTurnsPerScope: i.maxTurnsPerScope,
      providerConcurrency: i.providerConcurrency,
      protectedRootTurns: i.protectedRootTurns,
      rootWaiting: null,
      rootInboxCursor: 0,
      nextSequence: 1,
    };
    p.configArtifactHash = this.artifacts.put(canonicalJson({ ...p, reason: i.reason })).hash;
    this.port.put(p);
    this.store.putRecord('cluster-current', t.id, { planId: p.id });
    this.store.putRecord('user-state', t.id, state);
    this.port.record(
      p,
      'CONFIGURED',
      'user',
      'root',
      { strategy: p.strategy, roles: p.roles.map((r) => r.id) },
      p.revision,
    );
    this.host.event(t, 'ClusterConfigured', { planId: p.id });
    return this.host.view(t.id);
  }
  checkPaths(paths: string[], wholeWorkspace = false) {
    for (const p of paths)
      if (
        !(wholeWorkspace && p === '.') &&
        (p.startsWith('/') ||
          p.includes('\\') ||
          p.split('/').some((x) => !x || x === '.' || x === '..') ||
          p.includes(':') ||
          /[\0*?]/.test(p))
      )
        fail(
          'CLUSTER_INVALID_WRITE_PATH',
          'Write paths must be normalized relative paths or directory prefixes',
        );
  }
  pathAllowed(paths: string[], path: string) {
    return paths.some((p) => p === '.' || path === p || path.startsWith(p + '/'));
  }
  descendant(p: ClusterPlan, id: string, parent: string): boolean {
    let next = id;
    const seen = new Set<string>();
    while (next !== 'root') {
      if (next === parent) return true;
      if (seen.has(next)) fail('CLUSTER_CYCLE', 'Containment cycle');
      seen.add(next);
      next = this.port.scope(p, next).parentId;
    }
    return parent === 'root';
  }
  stopScope(p: ClusterPlan, s: ClusterScope, state: ClusterScope['state'], reason: string) {
    if (s.reasoningWait) this.host.cancelReasoningConsumer?.(p.taskId, s.id, s.epoch, reason);
    if (s.pendingToolRequestId) {
      const request = this.store.getRecord<UserToolRequest>(
        'user-tool-request',
        s.pendingToolRequestId,
      );
      if (request?.call.name.startsWith('knowledge.')) {
        if (!this.host.abandonScopedKnowledge)
          fail(
            'CLUSTER_KNOWLEDGE_STOP_UNAVAILABLE',
            'Scoped knowledge interruption requires conservative quota settlement.',
          );
        this.host.abandonScopedKnowledge(this.host.task(p.taskId), request);
        s.pendingToolRequestId = null;
      }
    }
    s.epoch++;
    delete s.reasoningWait;
    delete s.recallKnowledge;
    delete s.knowledgeRecallReset;
    s.state = state;
    s.reason = reason;
    s.waiting = null;
    for (const turn of this.port.turns(p).filter((t) => t.scopeId === s.id && !t.observed)) {
      const op = this.port.op(turn.operationId);
      if (op.status === 'ADMITTED') {
        op.status = 'CANCELLED';
        op.actualCost = 0;
        this.store.putRecord('operation', op.id, op);
      }
      turn.status = 'SUPERSEDED';
      this.port.putTurn(turn);
    }
    if (s.pendingJobId)
      new ExecutionAuthority(this.store, this.artifacts).stopJob(p.taskId, s.pendingJobId);
    this.port.put(p, s);
    this.port.record(p, 'CONTROL', 'kernel', s.id, { state, reason, epoch: s.epoch }, s.epoch);
  }
  controlTree(
    task: Task,
    kind: 'PAUSE' | 'CANCEL' | 'INTERRUPT' | 'INVALIDATE' | 'RESUME',
    reason: string,
  ) {
    const p = this.port.plan(task.id);
    if (!p || ['DISABLED', 'CANCELLED'].includes(p.state)) return;
    if (kind === 'RESUME') {
      if (!this.port.current(p, task)) return;
      p.state = 'ACTIVE';
      p.runtimeOwnerEpoch = this.host.ownerEpoch;
      for (const s of this.port.scopes(p))
        if (
          s.state === 'PAUSED' &&
          ['USER_PAUSED', 'PROCESS_RESTART', 'USER_INTERRUPTED'].includes(s.reason ?? '') &&
          !this.port
            .turns(p)
            .some(
              (turn) =>
                turn.scopeId === s.id &&
                ['DISPATCHED', 'UNKNOWN'].includes(this.port.op(turn.operationId).status),
            )
        ) {
          s.state = 'READY';
          s.reason = null;
          this.port.put(p, s);
        }
      this.port.put(p);
      return;
    }
    p.state = kind === 'CANCEL' || kind === 'INVALIDATE' ? 'CANCELLED' : 'PAUSED';
    for (const s of this.port.scopes(p))
      if (
        !['CANCELLED', 'CLOSED'].includes(s.state) &&
        (kind === 'CANCEL' || kind === 'INVALIDATE' || (!terminal(s) && s.state !== 'PAUSED'))
      )
        this.stopScope(
          p,
          s,
          kind === 'CANCEL' || kind === 'INVALIDATE' ? 'CANCELLED' : 'PAUSED',
          reason,
        );
    this.port.put(p);
  }
  mergeWorkspace(t: Task, s: ClusterScope) {
    const dataDir = dirname(this.artifacts.directory),
      workspace = this.store.getRecord<UserWorkspace>('user-workspace', t.id);
    if (
      !workspace ||
      workspace.state !== 'ACTIVE' ||
      workspace.authorizationVersion !== t.authorizationVersion
    )
      fail('CLUSTER_WORKSPACE_REVOKED', 'No active root working copy');
    const base = loadWorkspaceRevision(dataDir, s.baseWorkspaceRevisionHash!),
      head = loadWorkspaceRevision(dataDir, s.workspaceRevisionHash!);
    const bm = ProjectManifestSchema.parse(
        JSON.parse(this.artifacts.read(base.project.manifestHash).toString('utf8')),
      ),
      hm = ProjectManifestSchema.parse(
        JSON.parse(this.artifacts.read(head.project.manifestHash).toString('utf8')),
      );
    const b = new Map(bm.entries.map((e) => [e.path, e])),
      h = new Map(hm.entries.map((e) => [e.path, e]));
    const paths = [...new Set([...b.keys(), ...h.keys()])]
      .filter((path) => b.get(path)?.artifactHash !== h.get(path)?.artifactHash)
      .sort();
    if (paths.length > 16)
      fail('CLUSTER_MERGE_LIMIT', 'Integrate at most sixteen files per candidate');
    const edits = paths.map((path) => {
      if (!this.pathAllowed(s.writePaths, path))
        fail('CLUSTER_WRITE_DENIED', 'Branch changed an undelegated path');
      const before = b.get(path),
        after = h.get(path);
      return !after
        ? { op: 'delete', path, expectedHash: before!.artifactHash }
        : before
          ? {
              op: 'write',
              path,
              expectedHash: before.artifactHash,
              content: this.artifacts.read(after.artifactHash).toString('utf8'),
            }
          : {
              op: 'create',
              path,
              expectedHash: null,
              content: this.artifacts.read(after.artifactHash).toString('utf8'),
            };
    });
    if (!edits.length) return;
    const result = executeWorkspaceTool(dataDir, workspace.revisionHash, {
      name: 'workspace.edit',
      arguments: { expectedRevisionHash: workspace.revisionHash, edits },
    });
    if (result.status !== 'OK' || result.payload.kind !== 'edit')
      fail('CLUSTER_MERGE_CONFLICT', 'Root changed a branch file; resolve explicitly');
    // Only explicit root inclusion publishes scoped bytes. The shared authority
    // retains a durable intent until the real outer transaction has settled.
    this.host.publishWorkspace(
      t.id,
      s.id + ':' + s.epoch,
      workspace.revisionHash,
      result.payload.nextRevisionHash,
    );
    workspace.revisionHash = result.payload.nextRevisionHash;
    workspace.sequence = loadWorkspaceRevision(dataDir, workspace.revisionHash).sequence;
    workspace.review = null;
    this.store.putRecord('user-workspace', t.id, workspace);
    new IntegrationAuthority(this.store, this.artifacts).assembled(
      t,
      s.id,
      s.candidate!.artifactHash,
      workspace.revisionHash,
    );
  }
}
