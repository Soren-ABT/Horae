import { selectForHandoff } from './resource-chat-snapshot.js';
import { startInitialReasoning } from './initial-reasoning.js';
import { resourceCatalogRevision } from './resource-catalog-read.js';
import { initializeDesktopMemory } from './global-memory.js';
import { HoraeError } from '../../contracts/src/index.js';
import {
  CreateAndStartResourceTaskInputSchema,
  RefreshTaskModelResourcesInputSchema,
  TaskResourceHandoffInputSchema,
  UserOpenRefusalSchema,
  type UserOpenRefusal,
} from '../../contracts/src/user-open.js';
import type { CollaborationSlot } from '../../contracts/src/collaboration.js';
import type {
  ResourcePreferences,
  TaskResourceSnapshot,
} from '../../contracts/src/model-resources.js';
import { configuredDiscussionLimit } from '../../contracts/src/reasoning-dialogue.js';
import type { ClusterRoleInputSchema, ClusterPlan } from '../../contracts/src/cluster.js';
import type { z } from 'zod';
import type { Engine, TaskView } from './engine.js';
import type { NavigationAuthority } from './navigation-state.js';
import type { ApprovalAuthority } from './approval-state.js';
import type { Store, ArtifactStore } from '../../storage/src/index.js';
import { canonicalJson } from '../../contracts/src/index.js';
import { ModelResourceAuthority } from './model-resources.js';
import { McpTaskGrants } from './mcp-task-grants.js';

function modelInput(slot: CollaborationSlot) {
  return {
    connectionId: slot.modelBinding.connectionId,
    connectionRevision: slot.modelBinding.connectionRevision,
    priceProfile: slot.priceProfile,
    maxOutputTokens: slot.maxOutputTokens,
  };
}

/** Called under the worker receipt transaction; resource selection never performs network I/O. */
export function prepareResourceTask(
  engine: Engine,
  navigation: NavigationAuthority,
  raw: unknown,
  approvals: ApprovalAuthority,
  resources: ModelResourceAuthority,
  modelOnly = false,
): { view: TaskView; maxSteps: number } {
  const input = CreateAndStartResourceTaskInputSchema.parse(raw);
  const overrides: Partial<ResourcePreferences> = { extraReview: false };
  for (const key of ['strategy', 'executorPool', 'pinnedModelEntryId', 'autoReasoning'] as const)
    if (input[key] !== undefined) Object.assign(overrides, { [key]: input[key] });
  const snapshot = resources.freezeTask(input.taskId, input.expectedResourcesRevision, overrides),
    preferences = snapshot.preferences;
  const project = input.projectId
    ? navigation
        .list({ includeArchived: true })
        .projects.find((p) => p.id === input.projectId && !p.deletedAt)
    : null;
  if (input.projectId && !project)
    throw new HoraeError('PROJECT_NOT_FOUND', 'Choose a current project');
  if (project && input.projectRevision !== undefined && project.revision !== input.projectRevision)
    throw new HoraeError('PROJECT_VERSION_CONFLICT', 'Selected project changed before submission');
  const snapshotId = project?.roots.find((root) => root.id === project.primaryRootId)?.snapshotId;
  const workspaceEdits =
    !modelOnly && !!snapshotId && (input.enableProjectEdits || preferences.workspaceEdits);
  const primary = resources.route({
    taskId: input.taskId,
    scopeId: 'root',
    epoch: 1,
    role: preferences.strategy === 'ULTRA' ? 'COMMANDER' : preferences.executorPool,
    ...(preferences.pinnedModelEntryId
      ? { pinnedModelEntryId: preferences.pinnedModelEntryId }
      : {}),
  });
  let view = engine.userCreate(
    input.taskId,
    {
      ...modelInput(primary.candidate.slot),
      mode: input.mode,
      goal: input.goal,
      ...(input.title !== undefined && { title: input.title }),
      budgetMicroUsd: modelOnly ? 1 : preferences.limits.maxCalls,
      ...(input.hardConstraints ? { hardConstraints: input.hardConstraints } : {}),
      ...(snapshotId ? { projectSnapshotId: snapshotId } : {}),
    },
    modelOnly,
    input.initialWebSearch,
  );
  approvals.ensure(input.taskId, preferences.approvalMode);
  if (input.attachments) view = engine.userAttachRoot(input.taskId, input.attachments);
  if (workspaceEdits)
    view = engine.userEnableWorkspace(
      { taskId: input.taskId, expectedRevision: view.task.revision },
      input.enableProjectEdits === true,
    );
  if (preferences.strategy === 'ULTRA') {
    if (
      !snapshot.pools
        .find((pool) => pool.role === 'LARGE_EXECUTOR')
        ?.members.some((member) => resources.available(member))
    )
      throw new HoraeError('ROLE_POOL_UNAVAILABLE', 'Ultra needs an available large executor');
    const roles: z.infer<typeof ClusterRoleInputSchema>[] = [];
    for (const role of ['LARGE_EXECUTOR', 'SMALL_EXECUTOR'] as const) {
      const pool = snapshot.pools.find((pool) => pool.role === role);
      const candidate = pool?.members.find((member) => resources.available(member));
      if (!candidate) continue;
      const allowedTools: z.infer<typeof ClusterRoleInputSchema>['allowedTools'] = snapshotId
        ? ['project.list', 'project.read', 'project.search']
        : [];
      if (input.attachments?.length) allowedTools.push('knowledge.search', 'knowledge.read');
      if (view.task.allowedCapabilities.includes('workspace.edit'))
        allowedTools.push('workspace.list', 'workspace.read', 'workspace.search', 'workspace.edit');
      // V2 '.' is the already-authorized immutable task working copy, never a host directory.
      const writePaths = allowedTools.includes('workspace.edit') ? ['.'] : [];
      roles.push({
        id: role === 'LARGE_EXECUTOR' ? 'large-executor' : 'small-executor',
        label: role === 'LARGE_EXECUTOR' ? '大模型执行者' : '小模型执行者',
        resourcePool: role,
        model: modelInput(candidate.slot),
        allowedTools,
        writePaths,
        canSpawn: false,
      });
    }
    if (!roles.length)
      throw new HoraeError('RESOURCE_POOL_EMPTY', 'Ultra needs an available execution pool');
    view = engine.userClusterConfigure({
      taskId: input.taskId,
      expectedRevision: view.task.revision,
      strategy: 'ULTRA',
      roles,
      resourcePolicy: {
        version: 2,
        snapshotId: snapshot.artifactHash,
        commanderRouteId: primary.id,
        extraReview: false,
      },
      maxActive: preferences.limits.maxActive,
      maxScopes: preferences.limits.maxScopes,
      maxDepth: 1,
      maxTurnsPerScope: preferences.limits.maxTurnsPerScope,
      providerConcurrency: {
        openai: preferences.limits.maxActive,
        anthropic: preferences.limits.maxActive,
        google: preferences.limits.maxActive,
      },
      reason: 'User selected resource-based Ultra for this task',
    });
  }
  const legacyAuto =
    !preferences.reasoning && preferences.strategy === 'ULTRA' && input.autoReasoning === true;
  const reasoningMode = preferences.reasoning?.mode ?? 'MANUAL';
  view = engine.userReasoningPolicyConfigure({
    taskId: input.taskId,
    expectedRevision: view.task.revision,
    mode: legacyAuto ? 'AUTO' : reasoningMode,
    ...(legacyAuto
      ? {}
      : {
          dialogue: {
            enabled: reasoningMode === 'AUTO',
            maxDiscussionRounds: configuredDiscussionLimit(preferences.reasoning),
          },
        }),
    reason: 'Use the reasoning policy selected for this conversation',
  }).view;
  engine.runtimeBind(input.taskId, preferences.strategy, snapshot.artifactHash, modelOnly);
  return { view, maxSteps: input.runMaxSteps ?? preferences.limits.maxSteps };
}

export function createAndStartResourceTask(
  engine: Engine,
  navigation: NavigationAuthority,
  raw: unknown,
  approvals: ApprovalAuthority,
  resources: ModelResourceAuthority,
  purpose: 'CONVERSATION' | 'APPROVAL_REVIEW' = 'CONVERSATION',
): { view: TaskView; runId: string } {
  const input = CreateAndStartResourceTaskInputSchema.parse(raw);
  const prepared = prepareResourceTask(
    engine,
    navigation,
    input,
    approvals,
    resources,
    purpose === 'APPROVAL_REVIEW',
  );
  const view = engine.userStart({
    taskId: input.taskId,
    expectedRevision: prepared.view.task.revision,
    maxSteps: prepared.maxSteps,
  });
  if (purpose === 'CONVERSATION')
    navigation.attachTask(input.taskId, input.projectId ? { projectId: input.projectId } : {});
  const runId = engine.userGet({ taskId: input.taskId, limit: 1 })?.run?.id;
  if (!runId)
    throw new HoraeError(
      'RUN_NOT_FOUND',
      'Resource task creation did not produce a run authorization',
    );
  if (input.initialReasoning) {
    if (purpose !== 'CONVERSATION')
      throw new HoraeError('ROLE_POOL_UNAVAILABLE', 'Conversation required');
    startInitialReasoning(
      engine,
      resources,
      view,
      runId,
      input.initialReasoning,
      input.goal,
      prepared.maxSteps,
    );
    return { view: engine.view(input.taskId), runId };
  }
  return { view, runId };
}

export function decideResourceTaskOpen(
  store: Store,
  engine: Engine,
  navigation: NavigationAuthority,
  raw: unknown,
  approvals: ApprovalAuthority,
  resources: ModelResourceAuthority,
  owner: { id: string; epoch: number },
): { view: TaskView; runId: string } | UserOpenRefusal {
  const input = CreateAndStartResourceTaskInputSchema.parse(raw);
  try {
    return store.transaction(() => {
      const opened = createAndStartResourceTask(engine, navigation, input, approvals, resources);
      if (input.desktopMemory)
        initializeDesktopMemory(store, input.taskId, input.desktopMemory === 'PAUSE');
      new McpTaskGrants(store, owner, (id) => engine.view(id).task).initialize(
        opened.view.task,
        input.initialMcpGrants,
        input.useDefaultMcp === true,
      );
      return opened;
    });
  } catch (error) {
    const refusal = UserOpenRefusalSchema.safeParse({
      kind: 'user-open-refusal',
      requestId: input.requestId,
      taskId: input.taskId,
      code: error instanceof HoraeError ? error.code : null,
      createdAt: Date.now(),
    });
    if (!refusal.success) throw error;
    return refusal.data;
  }
}

/** Explicitly updates future recipients after pause; issued work and bound executors remain frozen. */
export function refreshTaskModelResources(
  store: Store,
  artifacts: ArtifactStore,
  engine: Engine,
  resources: ModelResourceAuthority,
  raw: unknown,
): { view: TaskView; snapshot: TaskResourceSnapshot } {
  const input = RefreshTaskModelResourcesInputSchema.parse(raw);
  return store.transaction(() => {
    const current = engine.userGet({ taskId: input.taskId, limit: 1 });
    if (!current || !resources.snapshot(input.taskId))
      throw new HoraeError(
        'RESOURCE_SNAPSHOT_REQUIRED',
        'Only resource-based tasks can update their candidate pool',
      );
    const task = current.view.task;
    if (task.revision !== input.expectedRevision)
      throw new HoraeError('VERSION_CONFLICT', 'Task changed before resource refresh');
    if (['CANCELLED', 'ACCEPTED'].includes(task.status))
      throw new HoraeError('TASK_STOPPED', 'Closed tasks cannot update recipients');
    if (current.run && ['ACTIVE', 'PAUSING'].includes(current.run.state))
      throw new HoraeError('RUN_ACTIVE', 'Pause the task before updating its resources');
    if (
      current.view.operations.some((op) =>
        ['ADMITTED', 'DISPATCHED', 'UNKNOWN'].includes(op.status),
      ) ||
      engine.executionPending({ taskId: task.id }).length ||
      engine.userToolPending({ taskId: task.id }).length ||
      store
        .listRecords<{ taskId: string; state: string }>('cluster-pending-tool')
        .some((p) => p.taskId === task.id && p.state === 'PENDING')
    )
      throw new HoraeError(
        'UNRESOLVED_OPERATION',
        'Settle calls and tools before updating authorized recipients',
      );
    const snapshot = resources.refreshTask(task.id, input.expectedResourcesRevision);
    const pointer = store.getRecord<{ planId: string }>('cluster-current', task.id),
      plan = pointer ? store.getRecord<ClusterPlan>('cluster-plan', pointer.planId) : undefined;
    if (plan?.resourcePolicy) {
      const template =
        plan.roles.find((role) => role.resourcePool === 'LARGE_EXECUTOR') ?? plan.roles[0];
      for (const resourcePool of ['LARGE_EXECUTOR', 'SMALL_EXECUTOR'] as const) {
        const candidate = snapshot.pools
          .find((pool) => pool.role === resourcePool)
          ?.members.find((member) => resources.available(member));
        if (!candidate) continue;
        const existing = plan.roles.find((role) => role.resourcePool === resourcePool);
        if (existing) existing.slot = candidate.slot;
        else if (template)
          plan.roles.push({
            ...template,
            id: resourcePool === 'LARGE_EXECUTOR' ? 'large-executor' : 'small-executor',
            label: resourcePool === 'LARGE_EXECUTOR' ? '大模型执行者' : '小模型执行者',
            resourcePool,
            slot: candidate.slot,
            canSpawn: false,
          });
      }
      plan.resourcePolicy = { ...plan.resourcePolicy, snapshotId: snapshot.artifactHash };
      plan.revision++;
      plan.configArtifactHash = artifacts.put(
        canonicalJson({
          version: 2,
          kind: 'cluster-resource-refresh',
          previousConfigArtifactHash: plan.configArtifactHash,
          snapshotHash: snapshot.artifactHash,
          plan,
        }),
      ).hash;
      store.putRecord('cluster-plan', plan.id, plan);
    }
    task.revision++;
    task.updatedAt = new Date().toISOString();
    store.putRecord('task', task.id, task);
    store.appendEvent({
      taskId: task.id,
      type: 'TaskModelResourcesRefreshed',
      payload: {
        revision: task.revision,
        snapshotHash: snapshot.artifactHash,
        snapshotRevision: snapshot.revision,
      },
    });
    return { view: engine.view(task.id), snapshot };
  });
}

/** Explicit root replacement: preserve history, freeze a new route, and require a fresh run. */
export function handoffTaskModelResources(
  store: Store,
  artifacts: ArtifactStore,
  engine: Engine,
  resources: ModelResourceAuthority,
  raw: unknown,
): { view: TaskView; snapshot: TaskResourceSnapshot | null } {
  const input = TaskResourceHandoffInputSchema.parse(raw);
  return store.transaction(() => {
    const current = engine.userGet({ taskId: input.taskId, limit: 1 });
    let snapshot = resources.snapshot(input.taskId);
    if (!current || (!snapshot && !current.forkModel))
      throw new HoraeError(
        'RESOURCE_SNAPSHOT_REQUIRED',
        'A resource handoff requires the original task snapshot',
      );
    const task = current.view.task;
    if (task.revision !== input.expectedRevision)
      throw new HoraeError('VERSION_CONFLICT', 'Task changed before resource handoff');
    if (['CANCELLED', 'ACCEPTED'].includes(task.status))
      throw new HoraeError('TASK_STOPPED', 'Closed tasks cannot change executors');
    if (current.run && ['ACTIVE', 'PAUSING'].includes(current.run.state))
      throw new HoraeError('RUN_ACTIVE', 'Pause before changing the root executor');
    if (
      current.view.operations.some((op) =>
        ['ADMITTED', 'DISPATCHED', 'UNKNOWN'].includes(op.status),
      ) ||
      engine.executionPending({ taskId: task.id }).length ||
      engine.userToolPending({ taskId: task.id }).length ||
      store
        .listRecords<{ taskId: string; state: string }>('cluster-pending-tool')
        .some((p) => p.taskId === task.id && p.state === 'PENDING')
    )
      throw new HoraeError('UNRESOLVED_OPERATION', 'Settle calls and tools before root handoff');
    const cluster = engine.userCluster({ taskId: task.id }),
      oldPlan = cluster.plan;
    if (
      cluster.scopes.some(
        (scope) =>
          !['CANCELLED', 'CLOSED'].includes(scope.state) &&
          !(
            scope.state === 'CANDIDATE' &&
            scope.resolution &&
            scope.resolution.disposition !== 'DEFER'
          ),
      )
    )
      throw new HoraeError(
        'CLUSTER_WORK_UNRESOLVED',
        'Finish or explicitly close all execution scopes before root handoff',
      );
    requireIdleReasoning(store, current);
    if (!snapshot) return switchForkModel(store, resources, engine, current, input, oldPlan);
    const policy = engine.userReasoningPolicyGet({ taskId: task.id }).policy;
    const previousSnapshotHash = snapshot.artifactHash;
    if (input.expectedResourcesRevision !== undefined)
      snapshot = selectForHandoff(
        store,
        artifacts,
        resources,
        snapshot,
        input.modelEntryId,
        input.expectedResourcesRevision,
      );
    // Handoff binds the next model. Request release checks account capacity when a call starts.
    const routeOptions = { checkAccountCapacity: false };
    const route = resources.route(
      {
        taskId: task.id,
        scopeId: 'root',
        epoch: current.root.modelBinding.revision + 1,
        role:
          snapshot.preferences.strategy === 'ULTRA'
            ? 'COMMANDER'
            : snapshot.preferences.executorPool,
        pinnedModelEntryId: input.modelEntryId,
      },
      routeOptions,
    );
    const archiveHash = artifacts.put(
      canonicalJson({
        version: 2,
        kind: 'resource-root-handoff-source',
        root: current.root,
        plan: oldPlan,
        scopes: cluster.scopes,
        resourceSnapshotHash: previousSnapshotHash,
        previousHandoff: current.handoff,
        reason: input.reason,
        routeDecisionId: route.id,
      }),
    ).hash;
    // Retire the plan before the generic migration's sync: terminal scope epochs/history stay intact.
    if (oldPlan) store.putRecord('cluster-plan', oldPlan.id, { ...oldPlan, state: 'DISABLED' });
    let view = engine.userMigrate(
      {
        taskId: task.id,
        expectedRevision: task.revision,
        mode: input.mode ?? task.mode,
        ...modelInput(route.candidate.slot),
        reason: input.reason,
      },
      true,
    );
    if (snapshot.preferences.strategy === 'ULTRA') {
      if (!oldPlan?.resourcePolicy)
        throw new HoraeError(
          'CLUSTER_PLAN_CHANGED',
          'The resource commander requires its existing Ultra policy',
        );
      const roles = oldPlan.roles.flatMap(({ slot: oldSlot, ...role }) => {
        const candidate = snapshot.pools
          .find((pool) => pool.role === role.resourcePool)
          ?.members.find((member) => resources.available(member));
        return candidate ? [{ ...role, model: modelInput(candidate.slot) }] : [];
      });
      if (!roles.some((role) => role.resourcePool === 'LARGE_EXECUTOR'))
        throw new HoraeError('ROLE_POOL_UNAVAILABLE', 'Ultra needs an available large executor');
      view = engine.userClusterConfigure({
        taskId: task.id,
        expectedRevision: view.task.revision,
        strategy: 'ULTRA',
        resourcePolicy: {
          ...oldPlan.resourcePolicy,
          commanderRouteId: route.id,
          extraReview: false,
        },
        roles,
        maxActive: oldPlan.maxActive,
        maxScopes: oldPlan.maxScopes,
        maxDepth: 1,
        maxTurnsPerScope: oldPlan.maxTurnsPerScope,
        providerConcurrency: oldPlan.providerConcurrency,
        protectedRootTurns: oldPlan.protectedRootTurns,
        reason: input.reason,
      });
    }
    view = engine.userReasoningPolicyConfigure({
      taskId: task.id,
      expectedRevision: view.task.revision,
      mode: policy.mode,
      ...(policy.maxAutoMicroUsd === null ? {} : { maxAutoMicroUsd: policy.maxAutoMicroUsd }),
      reason: 'Preserve local reasoning policy after explicit resource handoff',
    }).view;
    store.putRecord('resource-root-handoff', `${task.id}:${route.epoch}`, {
      taskId: task.id,
      epoch: route.epoch,
      artifactHash: archiveHash,
      routeDecisionId: route.id,
      previousPlanId: oldPlan?.id ?? null,
    });
    store.appendEvent({
      taskId: task.id,
      type: 'ResourceRootHandoffCommitted',
      payload: {
        artifactHash: archiveHash,
        routeDecisionId: route.id,
        modelEntryId: route.modelEntryId,
      },
    });
    return { view, snapshot };
  });
}

function switchForkModel(
  store: Store,
  resources: ModelResourceAuthority,
  engine: Engine,
  current: NonNullable<ReturnType<Engine['userGet']>>,
  input: z.infer<typeof TaskResourceHandoffInputSchema>,
  plan: ClusterPlan | null,
) {
  const task = current.view.task;
  if (
    !current.forkModel ||
    plan ||
    current.collaboration ||
    (input.mode && input.mode !== task.mode)
  )
    throw new HoraeError(
      'RESOURCE_SNAPSHOT_REQUIRED',
      'Only a single-model fork can switch directly',
    );
  if (resourceCatalogRevision(store) !== input.expectedResourcesRevision)
    throw new HoraeError('RESOURCE_VERSION_CONFLICT', 'Model catalog changed');
  const candidate = resources.materialize(input.modelEntryId);
  if (!resources.available(candidate))
    throw new HoraeError('MODEL_ENTRY_UNAVAILABLE', 'Selected chat model is unavailable');
  const view = engine.userMigrate({
    taskId: task.id,
    expectedRevision: task.revision,
    mode: task.mode,
    ...modelInput(candidate.slot),
    reason: input.reason,
  });
  return { view, snapshot: null };
}

function requireIdleReasoning(store: Store, current: NonNullable<ReturnType<Engine['userGet']>>) {
  const task = current.view.task;
  if (
    current.reasoningAdvisories.some((advisory) => advisory.status === 'PENDING') ||
    store
      .listRecords<{ taskId: string; state: string }>('reasoning-work-unit')
      .some(
        (unit) =>
          unit.taskId === task.id &&
          !['RETURNED', 'CANCELLED', 'FAILED', 'STALE'].includes(unit.state),
      )
  )
    throw new HoraeError('REASONING_ACTIVE', 'Dispose active reasoning before root handoff');
}
