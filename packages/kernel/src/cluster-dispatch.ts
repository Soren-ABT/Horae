import { WorkPlanAuthority } from './work-plan.js';
import { canonicalJson } from '../../contracts/src/index.js';
import { type ClusterAction, type ClusterScope } from '../../contracts/src/cluster.js';
import { type UserWorkspace } from '../../contracts/src/user-task.js';
import { KnowledgeAuthority } from './knowledge-state.js';
import { type Store, type ArtifactStore } from '../../storage/src/index.js';
import { ModelResourceAuthority } from './model-resources.js';
import { RuntimeAuthority } from './runtime-state.js';
import type { ClusterHost, ClusterPorts, ClusterActionFrame } from './cluster-types.js';
import { digest, fail } from './cluster-invariants.js';
import { putScopeObjectGrant } from './scope-object-grants.js';
import type { ObjectRef } from '../../contracts/src/objects.js';

export class ClusterDispatchAuthority {
  constructor(
    private store: Store,
    private artifacts: ArtifactStore,
    private host: Pick<ClusterHost, 'capabilities' | 'root'>,
    private port: Pick<
      ClusterPorts,
      | 'scopes'
      | 'pathAllowed'
      | 'checkPaths'
      | 'scope'
      | 'descendant'
      | 'allowedArtifacts'
      | 'knowledgeBindings'
      | 'put'
      | 'record'
    >,
  ) {}
  spawn(frame: ClusterActionFrame, a: Extract<ClusterAction, { kind: 'spawn' }>): void {
    const admitted = this.admit(frame, a);
    this.create(frame, a, admitted);
  }
  admit(frame: ClusterActionFrame, a: Extract<ClusterAction, { kind: 'spawn' }>) {
    const { i, p, t, actor, fromModel } = frame;
    if (a.scopeId === 'root')
      fail('CLUSTER_SCOPE_RESERVED', 'The root identifier belongs to the coordinator');
    new WorkPlanAuthority(this.store, this.artifacts).assertTime(t);
    new WorkPlanAuthority(this.store, this.artifacts).assertPacket(t, a.packet, a.scopeId);
    if (p.resourcePolicy && actor)
      fail(
        'CLUSTER_DELEGATION_DENIED',
        'Only the V2 commander may dispatch; send a proposal to root',
      );
    if (fromModel && !actor && p.strategy !== 'ULTRA')
      fail('CLUSTER_EXPLICIT_DISPATCH_REQUIRED', 'Delegated mode requires explicit user dispatch');
    if (actor && !actor.canSpawn) fail('CLUSTER_DELEGATION_DENIED', 'Scope cannot delegate');
    if (this.store.getRecord('cluster-scope', a.scopeId))
      fail('ID_CONFLICT', 'Scope identifier already exists');
    const role =
      p.roles.find((r) => r.id === a.roleId) ??
      fail('CLUSTER_ROLE_NOT_FOUND', 'Role is not approved');
    if (this.port.scopes(p).length >= p.maxScopes || (actor?.depth ?? 0) + 1 > p.maxDepth)
      fail('CLUSTER_FANOUT_LIMIT', 'Scope/depth limit');
    if (
      this.port.scopes(p).reduce((n, s) => n + Buffer.byteLength(canonicalJson(s.packet)), 0) +
        Buffer.byteLength(canonicalJson(a.packet)) >
      512 * 1024
    )
      fail(
        'CLUSTER_PACKET_LIMIT',
        'Cluster task-packet storage exceeds the 512 KiB projection limit',
      );
    const parentTools = actor?.allowedTools ?? this.host.capabilities(t, 'spawn');
    if (role.allowedTools.some((n) => !parentTools.includes(n)))
      fail('CLUSTER_PERMISSION_ESCALATION', 'Child tools exceed parent');
    if (actor && role.writePaths.some((path) => !this.port.pathAllowed(actor.writePaths, path)))
      fail('CLUSTER_PERMISSION_ESCALATION', 'Child write paths exceed parent');
    if ((a.allowedTools || a.writePaths) && !p.resourcePolicy)
      fail(
        'CLUSTER_RESOURCE_POLICY_REQUIRED',
        'Per-work authority selection requires a resource plan',
      );
    const workTools = [...(a.allowedTools ?? role.allowedTools)],
      workPaths = a.writePaths ?? role.writePaths;
    if (
      workTools.some((tool) => !role.allowedTools.includes(tool)) ||
      workPaths.some((path) => !this.port.pathAllowed(role.writePaths, path))
    )
      fail('CLUSTER_PERMISSION_ESCALATION', 'Work authority may only narrow the approved role');
    this.port.checkPaths(workPaths, !!p.resourcePolicy);
    if (workTools.includes('workspace.edit') && !workPaths.length)
      fail('CLUSTER_WRITE_SCOPE_REQUIRED', 'Writer needs explicit work paths');
    const root = this.host.root(t.id);
    if (a.packet.criterionIds.some((id) => !root.acceptanceCriteria.some((c) => c.id === id)))
      fail('CLUSTER_CRITERION_REQUIRED', 'Local work must cover existing root criteria');
    if (new RuntimeAuthority(this.store, this.artifacts).binding(t.id)) {
      for (const name of [
        'tools.discover',
        ...(parentTools.includes('context.inspect') ? ['context.inspect'] : []),
        'objects.list',
        'objects.read',
        'objects.assess',
        'procedures.read',
        ...(workTools.includes('workspace.run') && parentTools.includes('objects.transform')
          ? ['objects.transform', 'procedures.apply']
          : []),
      ] as const)
        if (!workTools.includes(name as ClusterScope['allowedTools'][number]))
          workTools.push(name as ClusterScope['allowedTools'][number]);
    }
    const dependencyIds = [
      ...new Set([
        ...a.dependencies,
        ...(a.dependencyEdges ?? []).map((edge) => edge.producerScopeId),
      ]),
    ];
    if (
      new Set((a.dependencyEdges ?? []).map((edge) => edge.producerScopeId)).size !==
      (a.dependencyEdges ?? []).length
    )
      fail('CLUSTER_DUPLICATE_DEPENDENCY', 'Each producer has one explicit dependency edge');
    for (const edge of a.dependencyEdges ?? []) {
      if (edge.requiredGate === 'VERIFIED' && !edge.requiredConditionIds.length)
        fail('CLUSTER_CONDITIONS_REQUIRED', 'Verified dependencies require explicit conditions');
      if (edge.requiredConditionIds.some((id) => !root.acceptanceCriteria.some((c) => c.id === id)))
        fail(
          'CLUSTER_CRITERION_REQUIRED',
          'Dependency conditions must belong to the root contract',
        );
    }
    const plannedWork = new WorkPlanAuthority(this.store, this.artifacts)
      .current(t.id)
      ?.works.find((w) => w.id === a.scopeId);
    if (
      new WorkPlanAuthority(this.store, this.artifacts).enabled(t.id) &&
      canonicalJson([...dependencyIds].sort()) !==
        canonicalJson([...(plannedWork?.dependencies ?? [])].sort())
    )
      fail('WORK_DEPENDENCIES_MISMATCH', 'Dispatch must preserve the planned dependency graph');
    for (const dep of dependencyIds) {
      this.port.scope(p, dep);
      if (dep === a.scopeId || dep === i.scopeId || this.port.descendant(p, i.scopeId, dep))
        fail('CLUSTER_CYCLE', 'A child cannot depend on its current parent or ancestor');
    }
    const allowed = new Set(this.port.allowedArtifacts(p, i.scopeId));
    if (a.reviewOf) {
      if (!p.resourcePolicy || actor)
        fail('CLUSTER_REVIEW_DENIED', 'Only the resource commander may commission a review');
      const source = this.port.scope(p, a.reviewOf.scopeId);
      if (
        !source.candidate ||
        source.candidate.scopeEpoch !== source.epoch ||
        source.candidate.artifactHash !== a.reviewOf.candidateArtifactHash
      )
        fail('CLUSTER_STALE_CANDIDATE', 'Review must target the exact current candidate');
      if (!a.packet.artifactHashes.includes(a.reviewOf.candidateArtifactHash))
        fail('CLUSTER_REVIEW_SOURCE_REQUIRED', 'Review packet must include the original candidate');
      allowed.add(a.reviewOf.candidateArtifactHash);
    }
    for (const h of a.packet.artifactHashes) {
      if (!allowed.has(h))
        fail('CLUSTER_ARTIFACT_DENIED', 'Task packet references undisclosed data');
      this.artifacts.read(h);
    }
    // Preserve the exact readable object identity when passing an observed dataset to a worker.
    return { role, workTools, workPaths, dependencyIds };
  }
  create(
    frame: ClusterActionFrame,
    a: Extract<ClusterAction, { kind: 'spawn' }>,
    admitted: ReturnType<ClusterDispatchAuthority['admit']>,
  ): void {
    const { i, p, t, actor } = frame;
    const { role, workTools, workPaths, dependencyIds } = admitted;
    for (const object of this.store.recordsForTask<{
      taskId: string;
      authorizationVersion: number;
      scopeId: string | null;
      ref: ObjectRef;
    }>('runtime-object', t.id))
      if (
        object.authorizationVersion === t.authorizationVersion &&
        a.packet.artifactHashes.includes(object.ref.version) &&
        ((object.scopeId === null && i.scopeId === 'root') || object.scopeId === i.scopeId)
      )
        putScopeObjectGrant(this.store, {
          taskId: t.id,
          producerScopeId: i.scopeId,
          consumerScopeId: a.scopeId,
          scopeEpoch: 1,
          planId: p.id,
          authorizationVersion: t.authorizationVersion,
          object: object.ref,
        });
    const workspace = this.store.getRecord<UserWorkspace>('user-workspace', t.id),
      base = actor?.workspaceRevisionHash ?? workspace?.revisionHash ?? null;
    const resources = new ModelResourceAuthority(this.store, this.artifacts);
    const route =
      p.resourcePolicy && role.resourcePool
        ? resources.route({
            taskId: t.id,
            scopeId: a.scopeId,
            epoch: 1,
            role: role.resourcePool,
            ...(a.modelId ? { requestedModelEntryId: a.modelId } : {}),
          })
        : null;
    if (a.modelId && !route)
      fail('CLUSTER_ROUTE_UNAVAILABLE', 'Explicit model selection requires a resource pool');
    const s: ClusterScope = {
      id: a.scopeId,
      taskId: t.id,
      planId: p.id,
      parentId: i.scopeId,
      roleId: role.id,
      epoch: 1,
      depth: (actor?.depth ?? 0) + 1,
      state: 'READY',
      reason: null,
      slot: route?.candidate.slot ?? role.slot,
      ...(route ? { routeDecisionId: route.id } : {}),
      ...(a.reviewOf ? { reviewOf: a.reviewOf } : {}),
      packet: a.packet,
      packetArtifactHash: this.artifacts.put(canonicalJson(a.packet)).hash,
      allowedTools: a.reviewOf
        ? workTools.filter((name) => name !== 'workspace.edit' && name !== 'workspace.run')
        : workTools,
      writePaths: a.reviewOf ? [] : workPaths,
      canSpawn: role.canSpawn,
      dependencies: dependencyIds,
      dependencyEdges: dependencyIds.map((dep) => ({
        id: 'edge-' + digest({ scopeId: a.scopeId, producerScopeId: dep }).slice(0, 40),
        producerScopeId: dep,
        consumerScopeId: a.scopeId,
        requiredGate: 'DRAFT' as const,
        objectType: 'work-proposal' as const,
        requiredConditionIds: [],
        ...(a.dependencyEdges ?? []).find((e) => e.producerScopeId === dep),
        selectedObject: null,
        consumedByOperationId: null,
      })),
      estimatedRemainingTurns: a.estimatedRemainingTurns ?? 1,
      readySequence: p.nextSequence,
      waiting: null,
      maxTurns: Math.min(a.maxTurns ?? p.maxTurnsPerScope, p.maxTurnsPerScope),
      turnsAllocated: 0,
      turnsYieldedBeforeRelease: 0,
      budgetMicroUsd: Math.min(a.budgetMicroUsd ?? t.budgetLimit, t.budgetLimit),
      inboxCursor: 0,
      frontier: null,
      candidate: null,
      resolution: null,
      baseWorkspaceRevisionHash: base,
      workspaceRevisionHash: base,
      pendingJobId: null,
      pendingToolRequestId: null,
    };
    const authority = new KnowledgeAuthority(this.store, this.artifacts);
    const bindings = s.allowedTools.some((name) => name.startsWith('knowledge.'))
      ? actor
        ? this.port.knowledgeBindings(p, actor)
        : authority.authorizedBindings(t.id)
      : [];
    const snapshot = { taskId: t.id, planId: p.id, scopeId: s.id, bindings };
    const artifactHash = this.artifacts.put(canonicalJson(snapshot)).hash;
    s.knowledgeScopeArtifactHash = artifactHash;
    this.store.putRecord('cluster-knowledge-scope', s.id, { ...snapshot, artifactHash });
    this.port.put(p, s);
    this.port.record(
      p,
      'SPAWNED',
      i.scopeId,
      s.id,
      { roleId: s.roleId, packetArtifactHash: s.packetArtifactHash },
      s.epoch,
    );
  }
}
