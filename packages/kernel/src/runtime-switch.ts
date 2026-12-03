import { requireTaskRun } from './task-run-record.js';
import type {
  ReasoningWorkUnit,
  ReasoningAutoAdvisory,
} from '../../contracts/src/reasoning-assist.js';
import { loadWorkspaceRevision } from '../../workspaces/src/index.js';
import { ProjectManifestSchema } from '../../contracts/src/project.js';
import { dirname } from 'node:path';
import { ObjectAuthority } from './object-state.js';
import { randomUUID } from 'node:crypto';
import { canonicalJson, HoraeError, type Task, type Operation } from '../../contracts/src/index.js';
import type {
  RuntimeArchitectureSwitch,
  RuntimeControlCommand,
  TaskRuntimeBinding,
} from '../../contracts/src/runtime.js';
import type { TaskResourceSnapshot, RouteDecision } from '../../contracts/src/model-resources.js';
import {
  ClusterToolNameSchema,
  type ClusterPlan,
  type ClusterScope,
  type ClusterTurn,
} from '../../contracts/src/cluster.js';
import type {
  UserRunRecord,
  UserTaskRoot,
  UserTaskState,
  UserToolRequest,
} from '../../contracts/src/user-task.js';
import { hasPendingRuntimeResults, switchContextJobs } from './runtime-switch-reads.js';
import { userTurnForYield, yieldUnreleasedUserTurn } from './user-turn-yield.js';
import { cancelAdmittedOperation } from './operation-yield.js';
import type { Store, ArtifactStore } from '../../storage/src/index.js';
import { ModelResourceAuthority } from './model-resources.js';
import { HarnessPolicyAuthority } from './harness-policy.js';
import { ExecutionAuthority } from './execution-state.js';
import { RuntimeAuthority } from './runtime-state.js';

export function pendingArchitectureSwitch(store: Store, taskId: string) {
  const value = store.getRecord<RuntimeArchitectureSwitch>('runtime-switch-current', taskId);
  return value && ['DRAINING', 'BLOCKED'].includes(value.state) ? value : null;
}
export function assertRuntimeAdmission(store: Store, taskId: string) {
  if (pendingArchitectureSwitch(store, taskId))
    throw new HoraeError(
      'RUNTIME_SWITCH_PENDING',
      'Finish the current actions before admitting new work',
    );
}
/** Return only unissued allocations; released actions retain their settlement eligibility. */
export function yieldUnreleasedTaskActions(
  store: Store,
  taskId: string,
  abandonTool: (taskId: string, request: UserToolRequest) => void,
  reason: string,
) {
  const operations = store.recordsForTask<Operation>('operation', taskId);
  for (const op of operations.filter((o) => o.status === 'ADMITTED')) {
    const mapped = store.getRecord<ClusterTurn>('cluster-operation', op.id);
    const turn =
      mapped?.taskId === taskId && mapped.operationId === op.id
        ? (store.getRecord<ClusterTurn>('cluster-turn', mapped.id) ?? mapped)
        : null;
    if (turn?.taskId === taskId && turn.operationId === op.id && turn.id === mapped?.id) {
      cancelAdmittedOperation(store, taskId, op);
      turn.status = 'SETTLED';
      turn.observed = true;
      store.putRecord('cluster-operation', op.id, turn);
      store.putRecord('cluster-turn', turn.id, turn);
      const scope = store.getRecord<ClusterScope>('cluster-scope', turn.scopeId);
      if (
        scope?.taskId === taskId &&
        scope.planId === turn.planId &&
        (scope.epoch ?? 1) === (turn.scopeEpoch ?? 1)
      ) {
        scope.turnsYieldedBeforeRelease = (scope.turnsYieldedBeforeRelease ?? 0) + 1;
        store.putRecord('cluster-scope', scope.id, scope);
      }
    } else {
      const userTurn = userTurnForYield(store, taskId, op.id);
      if (userTurn) yieldUnreleasedUserTurn(store, userTurn);
      else cancelAdmittedOperation(store, taskId, op);
    }
    for (const job of switchContextJobs(store, taskId, op.id)) {
      job.state = 'FALLBACK';
      job.reason = reason;
      store.putRecord('context-job', job.id, job);
    }
    store.appendEvent({
      taskId,
      type: 'UnreleasedActionYielded',
      payload: { operationId: op.id, reason },
    });
  }
  const tools = store.recordsForTask<UserToolRequest>('user-tool-request', taskId);
  for (const request of tools.filter((t) => t.state === 'QUEUED')) {
    abandonTool(taskId, request);
    request.state = 'STALE';
    request.reason = reason;
    store.putRecord('user-tool-request', request.id, request);
    const owner = store.getRecord<{ scopeId: string }>('cluster-tool-scope', request.id);
    const scope = owner ? store.getRecord<ClusterScope>('cluster-scope', owner.scopeId) : null;
    if (scope?.taskId === taskId && scope.pendingToolRequestId === request.id) {
      scope.pendingToolRequestId = null;
      delete scope.toolBatch;
      scope.state = 'READY';
      scope.reason = reason;
      store.putRecord('cluster-scope', scope.id, scope);
    }
  }
  for (const job of switchContextJobs(store, taskId)) {
    job.state = 'FALLBACK';
    job.reason = reason;
    store.putRecord('context-job', job.id, job);
  }
}

interface Host {
  ownerEpoch: number;
  capabilities(task: Task): string[];
  configureCluster(input: unknown): void;
  configureReview(input: unknown): void;
  abandonTool(taskId: string, request: UserToolRequest): void;
}
/** A per-task drain barrier. The old runtime remains current until all released work is observed. */
export class RuntimeSwitchAuthority {
  constructor(
    private store: Store,
    private artifacts: ArtifactStore,
    private host: Host,
  ) {}
  private put(s: RuntimeArchitectureSwitch) {
    this.store.putRecord('runtime-switch', s.id, s);
    this.store.putRecord('runtime-switch-current', s.taskId, s);
  }
  request(task: Task, command: Extract<RuntimeControlCommand, { action: 'switch_architecture' }>) {
    if (['ACCEPTED', 'CANCELLED'].includes(task.status))
      throw new HoraeError('TASK_STOPPED', 'Closed tasks cannot switch');
    if (pendingArchitectureSwitch(this.store, task.id))
      throw new HoraeError('RUNTIME_SWITCH_PENDING', 'A switch is already pending');
    if (command.target === command.runtime.architecture)
      throw new HoraeError('RUNTIME_UNCHANGED', 'Choose the other architecture');
    const resources = new ModelResourceAuthority(this.store, this.artifacts);
    const snapshot = resources.snapshot(task.id);
    if (!snapshot)
      throw new HoraeError(
        'RESOURCE_SNAPSHOT_REQUIRED',
        'Switching requires frozen task resources',
      );
    const root = this.store.getRecord<UserTaskRoot>('user-root', task.id)!;
    if (
      command.target === 'ULTRA' &&
      !snapshot.pools
        .find((p) => p.role === 'LARGE_EXECUTOR')
        ?.members.some((c) => resources.available(c))
    )
      throw new HoraeError('ROLE_POOL_UNAVAILABLE', 'Ultra needs an available large executor');
    const pin = command.modelEntryId ?? snapshot.preferences.pinnedModelEntryId;
    const routeEpoch =
      Math.max(
        root.modelBinding.revision,
        ...this.store
          .recordsForTask<RouteDecision>('resource-route', task.id)
          .filter((r) => r.scopeId === 'root')
          .map((r) => r.epoch),
      ) + 1;
    const route = resources.route({
      taskId: task.id,
      scopeId: 'root',
      epoch: routeEpoch,
      role: command.target === 'ULTRA' ? 'COMMANDER' : snapshot.preferences.executorPool,
      ...(pin ? { pinnedModelEntryId: pin } : {}),
    });
    const state = this.store.getRecord<UserTaskState>('user-state', task.id)!;
    const run = state.runId ? requireTaskRun(this.store, task.id, state.runId) : null;
    const policies = new HarnessPolicyAuthority(this.store, this.artifacts);
    const selected = this.store.getRecord<{ hash: string }>('task-policy-selection', task.id);
    const current = policies.current(task.id);
    const policy = selected
      ? policies.get(selected.hash)
      : current.hash && current.manifest.architectures.includes(command.target)
        ? policies.get(current.hash)
        : policies.baseline(command.target);
    if (!policy.manifest.architectures.includes(command.target))
      throw new HoraeError(
        'POLICY_ARCHITECTURE_MISMATCH',
        'Selected policy does not support the target',
      );
    const { artifactHash: _, ...body } = snapshot;
    const next = {
      ...body,
      revision: snapshot.revision + 1,
      preferences: {
        ...snapshot.preferences,
        strategy: command.target,
        pinnedModelEntryId: pin ?? null,
      },
    };
    const value: RuntimeArchitectureSwitch = {
      id: command.commandId,
      taskId: task.id,
      source: command.runtime,
      target: command.target,
      state: 'DRAINING',
      reason: null,
      requestedAt: Date.now(),
      sourceOwnerEpoch: task.ownerEpoch,
      hostOwnerEpoch: this.host.ownerEpoch,
      inputVersion: task.inputVersion,
      contractVersion: task.contractVersion,
      authorizationVersion: task.authorizationVersion,
      sourceRunId: run?.id ?? null,
      resume: run?.state === 'ACTIVE' && !state.candidate,
      routeId: route.id,
      snapshotHash: this.artifacts.put(canonicalJson(next)).hash,
      policyHash: policy.hash,
      handoffHash: null,
    };
    this.put(value);
    task.revision++;
    task.updatedAt = new Date().toISOString();
    this.store.putRecord('task', task.id, task);
    this.store.appendEvent({
      taskId: task.id,
      type: 'RuntimeSwitchRequested',
      payload: { switchId: value.id, target: value.target },
    });
    this.advance(task.id);
  }
  cancel(taskId: string, reason = 'USER_CANCELLED') {
    const s = pendingArchitectureSwitch(this.store, taskId);
    if (!s) return;
    s.state = 'CANCELLED';
    s.reason = reason;
    this.put(s);
    const task = this.store.getRecord<Task>('task', taskId)!;
    task.revision++;
    this.store.putRecord('task', taskId, task);
    this.store.appendEvent({
      taskId,
      type: 'RuntimeSwitchCancelled',
      payload: { switchId: s.id, reason },
    });
  }
  pause(taskId: string) {
    const s = pendingArchitectureSwitch(this.store, taskId);
    if (s) {
      s.resume = false;
      this.put(s);
    }
  }
  advance(taskId: string) {
    const s = pendingArchitectureSwitch(this.store, taskId);
    if (!s) return;
    const task = this.store.getRecord<Task>('task', taskId)!;
    if (
      ['ACCEPTED', 'CANCELLED'].includes(task.status) ||
      task.ownerEpoch !== s.sourceOwnerEpoch ||
      task.inputVersion !== s.inputVersion ||
      task.contractVersion !== s.contractVersion ||
      task.authorizationVersion !== s.authorizationVersion
    ) {
      this.cancel(taskId, 'TASK_BOUNDARY_CHANGED');
      return;
    }
    yieldUnreleasedTaskActions(
      this.store,
      taskId,
      this.host.abandonTool,
      'RUNTIME_SWITCH_NOT_EXECUTED',
    );
    const operations = this.store.recordsForTask<Operation>('operation', taskId);
    const tools = this.store.recordsForTask<UserToolRequest>('user-tool-request', taskId);
    const unresolved =
      operations.some((o) => ['DISPATCHED', 'UNKNOWN'].includes(o.status)) ||
      tools.some((t) => ['DISPATCHED', 'RECOVERY_REQUIRED'].includes(t.state)) ||
      new ExecutionAuthority(this.store, this.artifacts).pending(taskId).length > 0 ||
      hasPendingRuntimeResults(this.store, taskId);
    if (unresolved) {
      s.state = operations.some((o) => o.status === 'UNKNOWN') ? 'BLOCKED' : 'DRAINING';
      s.reason = s.state === 'BLOCKED' ? 'UNKNOWN_EFFECT_OR_BILL' : 'WAITING_CURRENT_ACTIONS';
      this.put(s);
      return;
    }
    const resources = new ModelResourceAuthority(this.store, this.artifacts);
    const route = this.store.getRecord<RouteDecision>('resource-route', s.routeId)!;
    if (!resources.available(route.candidate)) {
      s.state = 'BLOCKED';
      s.reason = 'LOCKED_MODEL_UNAVAILABLE';
      this.put(s);
      return;
    }
    this.commit(task, s, route);
  }
  private commit(task: Task, s: RuntimeArchitectureSwitch, route: RouteDecision) {
    const taskId = task.id,
      runtime = new RuntimeAuthority(this.store, this.artifacts);
    const binding = runtime.binding(taskId)!;
    const state = this.store.getRecord<UserTaskState>('user-state', taskId)!;
    const run = state.runId ? requireTaskRun(this.store, taskId, state.runId) : null;
    const waitingForReview =
      !!state.candidate && run?.state === 'STOPPED' && run.reason === 'HUMAN_REVIEW_REQUIRED';
    const root = this.store.getRecord<UserTaskRoot>('user-root', taskId)!;
    const oldPlanId = this.store.getRecord<{ planId: string }>('cluster-current', taskId)?.planId;
    const oldPlan = oldPlanId ? this.store.getRecord<ClusterPlan>('cluster-plan', oldPlanId) : null;
    const scopes = this.store
      .recordsForTask<ClusterScope>('cluster-scope', taskId)
      .filter((c) => c.planId === oldPlan?.id);
    const reasoningUnits = this.store.recordsForTask<ReasoningWorkUnit>(
      'reasoning-work-unit',
      taskId,
    );
    const advisories = this.store.recordsForTask<ReasoningAutoAdvisory>(
      'reasoning-auto-advisory',
      taskId,
    );
    const settledTools = this.store
      .recordsForTask<UserToolRequest>('user-tool-request', taskId)
      .filter((r) => r.authorizationVersion === task.authorizationVersion && r.resultArtifactHash)
      .map((r) => ({
        id: r.id,
        artifactHash: r.resultArtifactHash!,
        receiptArtifactHash: r.receiptArtifactHash,
      }));
    s.handoffHash = this.artifacts.put(
      canonicalJson({
        version: 1,
        taskId,
        source: binding,
        target: s.target,
        inputVersion: task.inputVersion,
        contractVersion: task.contractVersion,
        authorizationVersion: task.authorizationVersion,
        root,
        state,
        reasoningUnits,
        advisories,
        settledTools,
        scopes: scopes.map((c) => ({
          id: c.id,
          epoch: c.epoch,
          packet: c.packet,
          frontier: c.frontier,
          candidate: c.candidate,
          resolution: c.resolution,
          workspaceRevisionHash: c.workspaceRevisionHash,
          baseWorkspaceRevisionHash: c.baseWorkspaceRevisionHash,
        })),
        deferredTools: this.store
          .recordsForTask<UserToolRequest>('user-tool-request', taskId)
          .filter((t) => t.reason === 'RUNTIME_SWITCH_NOT_EXECUTED'),
      }),
    ).hash;
    const objects = new ObjectAuthority(this.store, this.artifacts);
    objects.index(task, null, s.id, s.handoffHash, 'tool-result', 'architecture-handoff.json');
    for (const result of settledTools)
      objects.index(
        task,
        null,
        result.id,
        result.artifactHash,
        'tool-result',
        'retained-tool-result.json',
      );
    for (const unit of reasoningUnits) {
      if (unit.candidate)
        objects.index(
          task,
          null,
          unit.workUnitId,
          unit.candidate.artifactHash,
          'candidate',
          'retained-reasoning-candidate.json',
        );
      if (!['CANCELLED', 'FAILED', 'STALE'].includes(unit.state)) {
        unit.state = 'STALE';
        unit.reason = 'ARCHITECTURE_HANDOFF';
        unit.revision++;
        this.store.putRecord('reasoning-work-unit', unit.workUnitId, unit);
      }
      this.store.putRecord(
        'reasoning-current',
        unit.consumer?.scopeId && unit.consumer.scopeId !== 'root'
          ? canonicalJson([taskId, unit.consumer.scopeId])
          : taskId,
        { workUnitId: null },
      );
    }
    for (const advisory of advisories) {
      objects.index(
        task,
        null,
        advisory.workUnitId,
        advisory.reportArtifactHash,
        'tool-result',
        'retained-advisory.json',
      );
      if (advisory.status === 'PENDING') {
        advisory.status = 'STALE';
        this.store.putRecord('reasoning-auto-advisory', advisory.triggerId, advisory);
      }
    }
    for (const scope of scopes) {
      if (scope.candidate)
        objects.index(
          task,
          null,
          scope.id,
          scope.candidate.artifactHash,
          'candidate',
          'retained-worker-candidate.json',
        );
      if (scope.workspaceRevisionHash) {
        objects.index(
          task,
          null,
          scope.id,
          scope.workspaceRevisionHash,
          'tool-result',
          'retained-worker-workspace.json',
        );
        const workspace = loadWorkspaceRevision(
          dirname(this.artifacts.directory),
          scope.workspaceRevisionHash,
        );
        objects.index(
          task,
          null,
          scope.id,
          workspace.project.manifestHash,
          'tool-result',
          'retained-worker-manifest.json',
        );
        const manifest = ProjectManifestSchema.parse(
          JSON.parse(this.artifacts.read(workspace.project.manifestHash).toString('utf8')),
        );
        for (const file of manifest.entries)
          objects.index(task, null, scope.id, file.artifactHash, 'execution-file', file.path);
      }
    }
    this.store.putRecord('runtime-controller-archive', `${taskId}:${binding.generation}`, {
      binding,
      state: runtime.projection(taskId)!.state,
      handoffHash: s.handoffHash,
    });
    if (oldPlan) {
      oldPlan.state = 'DISABLED';
      this.store.putRecord('cluster-plan', oldPlan.id, oldPlan);
    }
    if (s.target === 'SINGLE') this.store.putRecord('cluster-current', taskId, null);
    for (const scope of scopes) {
      if (!['CANDIDATE', 'CLOSED', 'CANCELLED', 'FAILED'].includes(scope.state))
        scope.state = 'PAUSED';
      scope.reason = 'RUNTIME_SWITCH';
      this.store.putRecord('cluster-scope', scope.id, scope);
    }
    if (run) {
      run.state = 'STOPPED';
      run.reason = 'RUNTIME_SWITCH';
      this.store.putRecord('user-run', run.id, run);
    }
    state.runId = null;
    delete state.collaborationId;
    state.architectureHandoffHash = s.handoffHash;
    this.store.putRecord('user-state', taskId, state);
    const snapshot = {
      ...JSON.parse(this.artifacts.read(s.snapshotHash).toString('utf8')),
      artifactHash: s.snapshotHash,
    } as TaskResourceSnapshot;
    this.store.putRecord('task-resources', taskId, snapshot);
    root.modelBinding = { ...route.candidate.slot.modelBinding, revision: route.epoch };
    root.priceProfile = route.candidate.slot.priceProfile;
    root.maxOutputTokens = route.candidate.slot.maxOutputTokens;
    this.store.putRecord('user-root', taskId, root);
    task.modelBinding = root.modelBinding;
    task.ownerEpoch++;
    task.revision++;
    task.updatedAt = new Date().toISOString();
    task.status = state.candidate ? 'VERIFYING' : 'READY';
    task.stopReason = 'RUNTIME_SWITCH';
    this.store.putRecord('task', taskId, task);
    const next: TaskRuntimeBinding = {
      ...binding,
      architecture: s.target,
      implementationVersion: s.target === 'SINGLE' ? 'single-v1' : 'ultra-v1',
      generation: binding.generation + 1,
      revision: binding.revision + 1,
      resourcesSnapshotId: s.snapshotHash,
      policyArtifactHash: s.policyHash,
      migrationId: null,
    };
    this.store.putRecord('task-runtime', taskId, next);
    this.store.putRecord(
      s.target === 'SINGLE' ? 'single-runtime' : 'ultra-runtime',
      taskId,
      s.target === 'SINGLE'
        ? {
            taskId,
            revision: 1,
            phase: 'READY',
            resumePhase: null,
            runId: null,
            sessionId: null,
            contextViewId: null,
            pendingActionIds: [],
            incumbentCandidateId: null,
            lastEventSequence: 0,
          }
        : {
            taskId,
            revision: 1,
            teamPhase: 'READY',
            resumePhase: null,
            runId: null,
            commanderSessionId: null,
            planId: null,
            dispatchIntentIds: [],
            integrationCandidateIds: [],
            lastEventSequence: 0,
          },
    );
    if (s.target === 'ULTRA') {
      const tools = this.host
        .capabilities(task)
        .filter((n): n is (typeof ClusterToolNameSchema.options)[number] =>
          ClusterToolNameSchema.options.includes(
            n as (typeof ClusterToolNameSchema.options)[number],
          ),
        );
      const roles = (['LARGE_EXECUTOR', 'SMALL_EXECUTOR'] as const).flatMap((role) => {
        const c = snapshot.pools
          .find((p) => p.role === role)
          ?.members.find((c) => resourcesAvailable(this.store, this.artifacts, c));
        return c
          ? [
              {
                id: role === 'LARGE_EXECUTOR' ? 'large-executor' : 'small-executor',
                label: role === 'LARGE_EXECUTOR' ? '大模型执行者' : '小模型执行者',
                resourcePool: role,
                model: {
                  connectionId: c.slot.modelBinding.connectionId,
                  connectionRevision: c.slot.modelBinding.connectionRevision,
                  priceProfile: c.slot.priceProfile,
                  maxOutputTokens: c.slot.maxOutputTokens,
                },
                allowedTools: tools,
                writePaths: tools.includes('workspace.edit') ? ['.'] : [],
                canSpawn: false,
              },
            ]
          : [];
      });
      this.host.configureCluster({
        taskId,
        expectedRevision: task.revision,
        strategy: 'ULTRA',
        roles,
        resourcePolicy: {
          version: 2,
          snapshotId: snapshot.artifactHash,
          commanderRouteId: route.id,
          extraReview: snapshot.preferences.extraReview,
        },
        maxActive: snapshot.preferences.limits.maxActive,
        maxScopes: snapshot.preferences.limits.maxScopes,
        maxDepth: 1,
        maxTurnsPerScope: snapshot.preferences.limits.maxTurnsPerScope,
        providerConcurrency: Object.fromEntries(
          ['openai', 'anthropic', 'google'].map((p) => [p, snapshot.preferences.limits.maxActive]),
        ),
        reason: 'Same-conversation architecture switch',
      });
    } else if (snapshot.preferences.extraReview) {
      const reviewer = new ModelResourceAuthority(this.store, this.artifacts).route({
        taskId,
        scopeId: 'reviewer',
        epoch: route.epoch,
        role: snapshot.preferences.executorPool,
      }).candidate.slot;
      const recipe = {
        reviewer: {
          connectionId: reviewer.modelBinding.connectionId,
          connectionRevision: reviewer.modelBinding.connectionRevision,
          priceProfile: reviewer.priceProfile,
          maxOutputTokens: reviewer.maxOutputTokens,
        },
        rounds: snapshot.preferences.reviewRounds,
        reason: 'Retain the task review recipe',
      };
      if (state.candidate) this.store.putRecord('runtime-deferred-review', taskId, recipe);
      else
        this.host.configureReview({
          taskId,
          expectedRevision: this.store.getRecord<Task>('task', taskId)!.revision,
          ...recipe,
        });
    }
    const remaining = run ? Math.max(0, run.maxSteps - run.stepsAllocated) : 0;
    const liveState = this.store.getRecord<UserTaskState>('user-state', taskId)!;
    if (remaining) {
      const nextRun: UserRunRecord = {
        id: randomUUID(),
        previousRunId: run!.id,
        taskId,
        inputVersion: task.inputVersion,
        contractVersion: task.contractVersion,
        state:
          waitingForReview && liveState.candidate
            ? 'STOPPED'
            : s.resume && s.hostOwnerEpoch === this.host.ownerEpoch && !liveState.candidate
              ? 'ACTIVE'
              : 'PAUSED',
        reason:
          waitingForReview && liveState.candidate ? 'HUMAN_REVIEW_REQUIRED' : 'RUNTIME_SWITCH',
        maxSteps: remaining,
        stepsAllocated: 0,
        runtimeOwnerEpoch: this.host.ownerEpoch,
      };
      this.store.putRecord('user-run', nextRun.id, nextRun);
      this.store.putRecord('runtime-run-policy', nextRun.id, {
        taskId,
        runId: nextRun.id,
        policyHash: s.policyHash,
        sequence: this.store.appendEvent({
          taskId,
          type: 'RunPolicyFrozen',
          payload: { runId: nextRun.id, policyHash: s.policyHash },
        }),
      });
      liveState.runId = nextRun.id;
    }
    this.store.putRecord('user-state', taskId, liveState);
    const committedTask = this.store.getRecord<Task>('task', taskId)!;
    committedTask.status = liveState.candidate ? 'VERIFYING' : 'READY';
    committedTask.stopReason = liveState.candidate ? 'HUMAN_REVIEW_REQUIRED' : 'RUNTIME_SWITCH';
    this.store.putRecord('task', taskId, committedTask);
    s.state = 'COMMITTED';
    s.reason = null;
    this.put(s);
    this.store.appendEvent({
      taskId,
      type: 'RuntimeSwitchCommitted',
      payload: {
        switchId: s.id,
        generation: next.generation,
        handoffHash: s.handoffHash,
        target: s.target,
      },
    });
  }
}
function resourcesAvailable(
  store: Store,
  artifacts: ArtifactStore,
  candidate: import('../../contracts/src/model-resources.js').FrozenResourceCandidate,
) {
  return new ModelResourceAuthority(store, artifacts).available(candidate);
}
