import { WorkSharingAuthority } from './work-sharing.js';
import { assertRuntimeAdmission } from './runtime-switch.js';
import { WorkPlanAuthority, packetHash } from './work-plan.js';
import { canonicalJson } from '../../contracts/src/index.js';
import {
  UserClusterActionInputSchema,
  type ClusterAction,
  type UserClusterView,
} from '../../contracts/src/cluster.js';
import { type Store, type ArtifactStore } from '../../storage/src/index.js';
import { ModelResourceAuthority } from './model-resources.js';
import { EvidenceViewAuthority } from './evidence-view-state.js';
import { ResearchProvenance } from '../../contracts/src/research.js';
import type { ClusterHost, ClusterPorts, ClusterActionFrame } from './cluster-types.js';
import { digest, fail } from './cluster-invariants.js';
import type { ClusterDispatchAuthority } from './cluster-dispatch.js';

export class ClusterActionAuthority {
  constructor(
    private store: Store,
    private artifacts: ArtifactStore,
    private host: Pick<ClusterHost, 'task' | 'event' | 'acceptEvidencePatch' | 'capabilities'>,
    private port: Pick<
      ClusterPorts,
      | 'plan'
      | 'view'
      | 'current'
      | 'scope'
      | 'put'
      | 'record'
      | 'turns'
      | 'op'
      | 'allowedArtifacts'
      | 'readyWait'
      | 'descendant'
      | 'scopes'
      | 'page'
      | 'mergeWorkspace'
      | 'pathAllowed'
      | 'stopScope'
    >,
    private dispatch: Pick<ClusterDispatchAuthority, 'spawn'>,
  ) {}
  action(
    raw: unknown,
    fromModel = false,
    provenance: ResearchProvenance = { kind: 'USER' },
  ): UserClusterView {
    const i = UserClusterActionInputSchema.parse(raw),
      p = this.port.plan(i.taskId),
      t = this.host.task(i.taskId);
    if (!p || p.id !== i.planId) fail('CLUSTER_PLAN_CHANGED', 'No matching cluster');
    const previous = this.store.getRecord<{ hash: string }>('cluster-action', i.id),
      hash = digest(i);
    if (previous) {
      if (previous.hash !== hash) fail('ID_CONFLICT', 'Action identifier was reused');
      return this.port.view({ taskId: t.id });
    }
    if (i.ownerEpoch !== t.ownerEpoch || !this.port.current(p, t))
      fail('STALE_OWNER', 'Root authority changed');
    const actor = i.scopeId === 'root' ? null : this.port.scope(p, i.scopeId);
    if (i.scopeEpoch !== (actor?.epoch ?? p.revision)) fail('STALE_SCOPE', 'Scope owner changed');
    const target =
      'target' in i.action ? i.action.target : i.action.kind === 'send' ? i.action.to : null;
    if (
      i.expectedTargetEpoch !== undefined &&
      (!target || target === 'root' || this.port.scope(p, target).epoch !== i.expectedTargetEpoch)
    )
      fail('STALE_SCOPE', 'Member target changed');
    const control = ['interrupt', 'cancel', 'close'].includes(i.action.kind);
    if (
      !control &&
      (p.state !== 'ACTIVE' || (actor && ['CANCELLED', 'CLOSED', 'PAUSED'].includes(actor.state)))
    )
      fail('CLUSTER_PAUSED', 'Scope is not runnable');
    if (!control) {
      assertRuntimeAdmission(this.store, t.id);
      this.artifacts.read(p.configArtifactHash);
    }
    const a = i.action;
    const frame: ClusterActionFrame = { i, p, t, actor, fromModel, provenance };
    switch (a.kind) {
      case 'share_evidence':
        this.share_evidence(frame, a);
        break;
      case 'accept_evidence_patch':
        this.accept_evidence_patch(frame, a);
        break;
      case 'spawn':
        this.dispatch.spawn(frame, a);
        break;
      case 'revise_work':
        this.revise_work(frame, a);
        break;
      case 'send':
        this.send(frame, a);
        break;
      case 'wait':
        this.wait(frame, a);
        break;
      case 'status':
        this.status(frame, a);
        break;
      case 'merge':
        this.merge(frame, a);
        break;
      case 'handoff':
        this.handoff(frame, a);
        break;
      case 'resume_member':
        this.resumeMember(frame, a);
        break;
      default:
        this.stop(frame, a);
    }
    this.store.putRecord('cluster-action', i.id, { hash, taskId: t.id, planId: p.id });
    this.host.event(this.host.task(t.id), 'ClusterActionCommitted', {
      actionId: i.id,
      kind: a.kind,
      scopeId: i.scopeId,
    });
    return this.port.view({ taskId: t.id });
  }
  share_evidence(
    frame: ClusterActionFrame,
    a: Extract<ClusterAction, { kind: 'share_evidence' }>,
  ): void {
    const { p, t, actor } = frame;

    if (actor) fail('CLUSTER_ROOT_ONLY', 'Only the commander can grant an evidence view');
    const { kind, ...grant } = a;
    const worker = this.port.scope(p, a.scopeId);
    const view = new EvidenceViewAuthority(this.store, this.artifacts).issue(t, worker, grant);
    worker.allowedTools = [
      ...new Set([
        ...worker.allowedTools,
        'research.view.read' as const,
        ...(view.editableKinds.length && t.allowedCapabilities.includes('research.patch')
          ? ['research.patch.propose' as const]
          : []),
      ]),
    ];
    this.port.put(p, worker);
    this.port.record(
      p,
      'EVIDENCE_VIEW',
      'root',
      a.scopeId,
      { viewId: view.viewId, viewHash: view.viewHash },
      this.port.scope(p, a.scopeId).epoch,
    );
  }
  accept_evidence_patch(
    frame: ClusterActionFrame,
    a: Extract<ClusterAction, { kind: 'accept_evidence_patch' }>,
  ): void {
    const { p, t, actor, fromModel, provenance } = frame;

    if (actor || !this.host.acceptEvidencePatch)
      fail('CLUSTER_ROOT_ONLY', 'Only the root research service can accept a patch');
    if (fromModel && provenance.kind !== 'ROOT_MODEL')
      fail('RESEARCH_ROOT_MODEL_REQUIRED', 'A model acceptance needs its settled root operation');
    const receipt = this.host.acceptEvidencePatch(t, a.patchId, a.dossier, provenance);
    Object.assign(t, this.host.task(t.id));
    this.port.record(
      p,
      'EVIDENCE_PATCH_ACCEPTED',
      'root',
      'root',
      { receipt, reason: a.reason },
      p.revision,
    );
  }
  revise_work(frame: ClusterActionFrame, a: Extract<ClusterAction, { kind: 'revise_work' }>): void {
    const { p, t, actor } = frame;

    if (actor) fail('CLUSTER_ROOT_ONLY', 'Only root may revise the work contract');
    const s = this.port.scope(p, a.target);
    if (packetHash(s.packet) !== a.expectedPacketHash)
      fail('WORK_PACKET_CONFLICT', 'Read the exact previous packet before revising');
    if (
      this.port
        .turns(p)
        .some(
          (turn) =>
            turn.scopeId === s.id &&
            (['ADMITTED', 'DISPATCHED', 'UNKNOWN'].includes(
              this.port.op(turn.operationId).status,
            ) ||
              !turn.observed),
        ) ||
      s.pendingJobId ||
      s.pendingToolRequestId ||
      s.reasoningWait
    )
      fail('CLUSTER_NOT_QUIESCENT', 'Settle the scope before revising its packet');
    new WorkPlanAuthority(this.store, this.artifacts).assertPacket(t, a.packet, s.id);
    if (
      [...s.packet.obligations, ...(s.frontier?.unresolved ?? [])].some(
        (item) => !a.packet.obligations.includes(item),
      )
    )
      fail('WORK_OBLIGATION_DROPPED', 'Carry forward unresolved obligations in the revised packet');
    const allowed = new Set([
      ...this.port.allowedArtifacts(p, 'root'),
      ...this.port.allowedArtifacts(p, s.id),
    ]);
    if (a.packet.artifactHashes.some((h) => !allowed.has(h)))
      fail('CLUSTER_ARTIFACT_DENIED', 'Revised packet references undisclosed artifacts');
    this.store.putRecord('work-packet-history', `${s.id}:${s.epoch}`, {
      taskId: t.id,
      scopeId: s.id,
      epoch: s.epoch,
      packet: s.packet,
      candidate: s.candidate,
      frontier: s.frontier,
    });
    const work = new WorkPlanAuthority(this.store, this.artifacts)
      .current(t.id)
      ?.works.find((w) => w.id === s.id);
    if (work) {
      for (const id of work.dependencies) this.port.scope(p, id);
      s.dependencies = [...work.dependencies];
      s.dependencyEdges = s.dependencies.map(
        (id) =>
          s.dependencyEdges?.find((e) => e.producerScopeId === id) ?? {
            id: 'edge-' + digest({ scopeId: s.id, producerScopeId: id }).slice(0, 40),
            producerScopeId: id,
            consumerScopeId: s.id,
            requiredGate: 'STRUCTURED' as const,
            objectType: 'work-proposal' as const,
            requiredConditionIds: [],
            selectedObject: null,
            consumedByOperationId: null,
          },
      );
      for (const edge of s.dependencyEdges!) {
        edge.selectedObject = null;
        edge.consumedByOperationId = null;
      }
    }
    s.epoch++;
    s.packet = a.packet;
    s.packetArtifactHash = this.artifacts.put(canonicalJson(a.packet)).hash;
    s.candidate = null;
    s.resolution = null;
    s.state = 'READY';
    s.reason = null;
    delete s.localRecall;
    delete s.recallKnowledge;
    delete s.knowledgeRecallReset;
    this.port.put(p, s);
    this.port.record(
      p,
      'WORK_REVISED',
      'root',
      s.id,
      { reason: a.reason, packetArtifactHash: s.packetArtifactHash },
      s.epoch,
    );
  }
  send(frame: ClusterActionFrame, a: Extract<ClusterAction, { kind: 'send' }>): void {
    const { i, p, actor } = frame;

    if (a.to !== 'root')
      new WorkSharingAuthority(this.store).assert(
        this.port.scope(p, a.to),
        a.messageType === 'CORRECTION' || a.messageType === 'CONFLICT'
          ? 'CONSTRAINT'
          : a.informationKind,
      );
    const key = p.id + ':' + a.messageId,
      prior = this.store.getRecord<{ hash: string }>('cluster-send', key);
    const sh = digest({ taskId: p.taskId, planId: p.id, from: i.scopeId, ...a });
    if (prior && prior.hash !== sh) fail('ID_CONFLICT', 'Message identifier conflict');
    if (!prior) {
      this.port.record(p, a.messageType, i.scopeId, a.to, a.message, actor?.epoch ?? p.revision);
      this.store.putRecord('cluster-send', key, { hash: sh });
    }
    if (!prior && a.to !== 'root') {
      const target = this.port.scope(p, a.to);
      if (
        target.state === 'WAITING' &&
        (target.waiting
          ? this.port.readyWait(p, target.waiting, target.id)
          : target.reason === 'NEEDS_INPUT' && ['FOLLOW_UP', 'CORRECTION'].includes(a.messageType))
      ) {
        target.state = 'READY';
        target.waiting = null;
        this.port.put(p, target);
      }
    }
  }
  wait(frame: ClusterActionFrame, a: Extract<ClusterAction, { kind: 'wait' }>): void {
    const { i, p, actor } = frame;

    for (const id of a.scopeIds) {
      this.port.scope(p, id);
      if (id === i.scopeId || !this.port.descendant(p, id, i.scopeId))
        fail('CLUSTER_WAIT_CYCLE', 'Wait only on descendants');
    }
    const wait = {
      scopeIds: [...new Set(a.scopeIds)],
      mode: a.mode,
      afterSequence: Math.max(a.afterSequence, actor?.inboxCursor ?? p.rootInboxCursor),
    };
    if (actor) {
      actor.waiting = wait;
      actor.state = 'WAITING';
      this.port.put(p, actor);
    } else {
      p.rootWaiting = wait;
      this.port.put(p);
    }
    this.port.record(p, 'WAIT', i.scopeId, i.scopeId, wait, actor?.epoch ?? p.revision);
  }
  status(frame: ClusterActionFrame, a: Extract<ClusterAction, { kind: 'status' }>): void {
    const { i, p, actor } = frame;

    const targets = a.scopeIds.length
      ? a.scopeIds.map((id) => this.port.scope(p, id))
      : this.port.scopes(p);
    if (
      actor &&
      targets.some(
        (s) =>
          s.id !== actor.id &&
          !actor.dependencies.includes(s.id) &&
          !this.port.descendant(p, s.id, actor.id),
      )
    )
      fail('CLUSTER_DATA_SCOPE_DENIED', 'Candidate reads require a dependency or containment link');
    if (a.scopeIds.length && targets.length * a.maxBytes > 49152)
      fail('CLUSTER_STATUS_LIMIT', 'Select fewer scopes or smaller pages');
    this.port.record(
      p,
      'STATUS',
      'kernel',
      i.scopeId,
      targets.map((s) => ({
        id: s.id,
        state: s.state,
        epoch: s.epoch,
        dependencies: s.dependencies,
        candidate: s.candidate,
        resolution: s.resolution,
        ...(a.scopeIds.length && s.candidate
          ? { page: this.port.page(s.candidate.artifactHash, a.offsetBytes, a.maxBytes) }
          : {}),
      })),
      actor?.epoch ?? p.revision,
    );
  }
  merge(frame: ClusterActionFrame, a: Extract<ClusterAction, { kind: 'merge' }>): void {
    const { p, t, actor } = frame;

    if (actor) fail('CLUSTER_ROOT_ONLY', 'Only main line can adjudicate integration');
    const s = this.port.scope(p, a.scopeId);
    if (
      !s.candidate ||
      s.candidate.artifactHash !== a.candidateArtifactHash ||
      s.candidate.scopeEpoch !== s.epoch
    )
      fail('CLUSTER_STALE_CANDIDATE', 'Merge targets current candidate exactly');
    this.artifacts.read(a.candidateArtifactHash);
    if (
      p.resourcePolicy?.extraReview &&
      !s.reviewOf &&
      a.disposition === 'INCLUDE' &&
      !this.port
        .scopes(p)
        .some(
          (review) =>
            review.reviewOf?.scopeId === s.id &&
            review.reviewOf.candidateArtifactHash === a.candidateArtifactHash &&
            review.candidate?.scopeEpoch === review.epoch &&
            review.state === 'CANDIDATE',
        )
    )
      fail(
        'CLUSTER_REVIEW_REQUIRED',
        'Complete a separate review of this exact candidate before integration',
      );
    if (
      a.disposition === 'INCLUDE' &&
      s.workspaceRevisionHash &&
      s.baseWorkspaceRevisionHash &&
      s.workspaceRevisionHash !== s.baseWorkspaceRevisionHash
    )
      this.port.mergeWorkspace(t, s);
    s.resolution = {
      candidateArtifactHash: a.candidateArtifactHash,
      disposition: a.disposition,
      reason: a.reason,
    };
    this.port.put(p, s);
    this.port.record(p, 'MERGED', 'root', 'root', { scopeId: s.id, ...s.resolution }, p.revision);
  }
  handoff(frame: ClusterActionFrame, a: Extract<ClusterAction, { kind: 'handoff' }>): void {
    const { i, p, t, actor } = frame;

    if (p.resourcePolicy && actor)
      fail('CLUSTER_CONTROL_DENIED', 'Only the V2 commander may reassign execution');
    if (actor && !this.port.descendant(p, a.target, actor.id))
      fail('CLUSTER_CONTROL_DENIED', 'Cannot hand off unrelated scope');
    const s = this.port.scope(p, a.target),
      role =
        p.roles.find((r) => r.id === a.roleId) ?? fail('CLUSTER_ROLE_NOT_FOUND', 'Role missing');
    if (
      this.port
        .turns(p)
        .some(
          (turn) =>
            turn.scopeId === s.id &&
            ['ADMITTED', 'DISPATCHED', 'UNKNOWN'].includes(this.port.op(turn.operationId).status),
        ) ||
      s.pendingJobId ||
      s.pendingToolRequestId ||
      s.reasoningWait
    )
      fail('CLUSTER_NOT_QUIESCENT', 'Reconcile scope before handoff');
    if (
      !p.resourcePolicy &&
      (role.allowedTools.some((n) => !s.allowedTools.includes(n)) ||
        role.writePaths.some((path) => !this.port.pathAllowed(s.writePaths, path)))
    )
      fail('CLUSTER_PERMISSION_ESCALATION', 'Handoff may shrink authority only');
    if (p.resourcePolicy && typeof a.checkpoint === 'string')
      fail(
        'CLUSTER_CHECKPOINT_REQUIRED',
        'Resource handoff requires a structured continuity checkpoint',
      );
    if (typeof a.checkpoint !== 'string') {
      const checkpoint = a.checkpoint;
      if (
        checkpoint.sourceScopeEpoch !== s.epoch ||
        checkpoint.workspaceRevisionHash !== s.workspaceRevisionHash
      )
        fail(
          'CLUSTER_CHECKPOINT_STALE',
          'Checkpoint must name the exact current scope and workspace',
        );
      if (
        s.packet.obligations.some((item) => !checkpoint.obligations.includes(item)) ||
        (s.frontier?.unresolved ?? []).some((item) => !checkpoint.obligations.includes(item))
      )
        fail(
          'CLUSTER_CHECKPOINT_INCOMPLETE',
          'Checkpoint cannot omit existing unresolved obligations',
        );
      const allowed = new Set(this.port.allowedArtifacts(p, s.id));
      for (const hash of checkpoint.artifactHashes) {
        if (!allowed.has(hash))
          fail('CLUSTER_ARTIFACT_DENIED', 'Checkpoint references undisclosed artifacts');
        this.artifacts.read(hash);
      }
    }
    const resources = new ModelResourceAuthority(this.store, this.artifacts);
    const route =
      p.resourcePolicy && role.resourcePool
        ? resources.route({
            taskId: t.id,
            scopeId: s.id,
            epoch: s.epoch + 1,
            role: role.resourcePool,
            ...(a.modelId ? { requestedModelEntryId: a.modelId } : {}),
          })
        : null;
    if (a.modelId && !route)
      fail('CLUSTER_ROUTE_UNAVAILABLE', 'Explicit model selection requires a resource pool');
    const previous = { epoch: s.epoch, slot: s.slot, routeDecisionId: s.routeDecisionId ?? null };
    s.epoch++;
    delete s.recallKnowledge;
    delete s.knowledgeRecallReset;
    s.roleId = role.id;
    s.slot = route?.candidate.slot ?? role.slot;
    if (route) s.routeDecisionId = route.id;
    const inheritedTools = s.allowedTools;
    s.allowedTools = p.resourcePolicy
      ? s.allowedTools.filter((tool) => role.allowedTools.includes(tool))
      : [...role.allowedTools];
    const derived = inheritedTools.filter(
      (tool) =>
        [
          'objects.list',
          'objects.read',
          'objects.assess',
          'tools.discover',
          'procedures.read',
        ].includes(tool) ||
        (tool === 'context.inspect' && this.host.capabilities(t, 'redispatch').includes(tool)) ||
        (['objects.transform', 'procedures.apply'].includes(tool) &&
          s.allowedTools.includes('workspace.run')) ||
        (tool === 'research.view.read' && t.allowedCapabilities.includes('research.read')) ||
        (tool === 'research.patch.propose' && t.allowedCapabilities.includes('research.patch')),
    );
    s.allowedTools = [...new Set([...s.allowedTools, ...derived])];
    s.writePaths = p.resourcePolicy
      ? [
          ...new Set([
            ...s.writePaths.filter((path) => this.port.pathAllowed(role.writePaths, path)),
            ...role.writePaths.filter((path) => this.port.pathAllowed(s.writePaths, path)),
          ]),
        ]
      : role.writePaths;
    s.canSpawn = s.canSpawn && role.canSpawn;
    s.state = 'READY';
    s.reason = null;
    s.candidate = null;
    s.resolution = null;
    s.frontier = {
      summary: typeof a.checkpoint === 'string' ? a.checkpoint : a.checkpoint.summary,
      nextSteps: typeof a.checkpoint === 'string' ? [] : a.checkpoint.nextSteps,
      unresolved:
        typeof a.checkpoint === 'string'
          ? (s.frontier?.unresolved ?? [])
          : a.checkpoint.obligations,
    };
    if (typeof a.checkpoint !== 'string')
      s.handoffCheckpointHash = this.artifacts.put(
        canonicalJson({
          version: 1,
          taskId: t.id,
          scopeId: s.id,
          previous,
          next: { epoch: s.epoch, slot: s.slot, routeDecisionId: s.routeDecisionId ?? null },
          checkpoint: a.checkpoint,
        }),
      ).hash;
    this.port.put(p, s);
    this.port.record(p, 'HANDOFF', i.scopeId, s.id, a.checkpoint, s.epoch);
  }
  stop(
    frame: ClusterActionFrame,
    a: Extract<ClusterAction, { kind: 'interrupt' | 'cancel' | 'close' }>,
  ): void {
    const { p, actor } = frame;

    const target = a.target;
    if (target === 'root')
      fail('CLUSTER_ROOT_CONTROL_REQUIRED', 'Use fenced task stop for the whole cluster');
    if (actor && target !== actor.id && !this.port.descendant(p, target, actor.id))
      fail('CLUSTER_CONTROL_DENIED', 'Cannot stop unrelated scope');
    const scopes = this.port.scopes(p).filter((s) => this.port.descendant(p, s.id, target));
    for (const s of scopes)
      this.port.stopScope(
        p,
        s,
        a.kind === 'interrupt' ? 'PAUSED' : a.kind === 'close' ? 'CLOSED' : 'CANCELLED',
        a.kind === 'interrupt' ? 'SCOPE_INTERRUPT:' + a.reason : a.reason,
      );
  }
  private resumeMember(
    frame: ClusterActionFrame,
    action: Extract<ClusterAction, { kind: 'resume_member' }>,
  ): void {
    const { actor, fromModel, i, p } = frame;
    if (actor || fromModel || i.expectedTargetEpoch === undefined)
      fail('CLUSTER_CONTROL_DENIED', 'An operator must resume the exact member epoch');
    const scope = this.port.scope(p, action.target);
    if (scope.state !== 'PAUSED')
      fail('CLUSTER_MEMBER_NOT_PAUSED', 'Only a paused member can be resumed');
    if (
      scope.pendingJobId ||
      scope.pendingToolRequestId ||
      this.port
        .turns(p)
        .some(
          (turn) =>
            turn.scopeId === scope.id &&
            ['DISPATCHED', 'UNKNOWN'].includes(this.port.op(turn.operationId).status),
        )
    )
      fail('CLUSTER_NOT_QUIESCENT', 'Reconcile member operations before resuming');
    scope.state = 'READY';
    scope.reason = null;
    this.port.put(p, scope);
    this.port.record(
      p,
      'CONTROL',
      'root',
      scope.id,
      { state: scope.state, reason: action.reason, epoch: scope.epoch },
      scope.epoch,
    );
  }
}
