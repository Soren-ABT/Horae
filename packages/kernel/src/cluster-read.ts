import { IntegrationAuthority } from './integration-state.js';
import { dirname } from 'node:path';
import { canonicalJson, HoraeError, type Task } from '../../contracts/src/index.js';
import {
  GetUserClusterInputSchema,
  type ClusterPlan,
  type ClusterScope,
  type ClusterMessage,
  type ClusterTurn,
  type UserClusterView,
} from '../../contracts/src/cluster.js';
import { type UserWorkspace, type UserToolRequest } from '../../contracts/src/user-task.js';
import {
  ProjectSnapshotSummarySchema,
  ProjectManifestSchema,
} from '../../contracts/src/project.js';
import { loadWorkspaceRevision } from '../../workspaces/src/index.js';
import { KnowledgeAuthority } from './knowledge-state.js';
import { TaskAttachmentAuthority } from './attachment-state.js';
import {
  RecallKnowledgeInputSchema,
  type RecallKnowledgeInput,
} from '../../contracts/src/attachments.js';
import { KnowledgeBindingSchema, type KnowledgeBinding } from '../../contracts/src/knowledge.js';
import { type Store, type ArtifactStore } from '../../storage/src/index.js';
import { loadProjectInstructions } from './project-instructions.js';
import { type ProjectInstruction } from '../../contracts/src/instructions.js';
import { ModelResourceAuthority } from './model-resources.js';
import type { ClusterHost, ClusterPorts } from './cluster-types.js';
import { fail } from './cluster-invariants.js';
export interface ClusterReadServices {
  resources(): Pick<ModelResourceAuthority, 'snapshot' | 'available'>;
  integrationCheck: IntegrationAuthority['check'];
  knowledge(): Pick<
    KnowledgeAuthority,
    'authorizedBindings' | 'load' | 'grant' | 'resolveTaskBinding'
  >;
  materials(): Pick<TaskAttachmentAuthority, 'catalogPage'>;
  projectInstructions(input: Parameters<typeof loadProjectInstructions>[1]): ProjectInstruction[];
}
export class ClusterReadAuthority {
  constructor(
    private store: Pick<Store, 'getRecord' | 'putRecord' | 'listRecords' | 'recordsForTask'>,
    private artifacts: Pick<ArtifactStore, 'read' | 'directory'>,
    private host: Pick<
      ClusterHost,
      'rootReasoningConsumer' | 'task' | 'view' | 'capabilities' | 'allowLegacyReasoningRequest'
    >,
    private port: Pick<
      ClusterPorts,
      | 'plan'
      | 'messages'
      | 'rootReady'
      | 'scopes'
      | 'page'
      | 'readyWait'
      | 'put'
      | 'counts'
      | 'turns'
      | 'op'
      | 'contextOperations'
      | 'current'
      | 'reasoningConsumer'
      | 'dispatchOrder'
      | 'rootTail'
      | 'unresolved'
      | 'scope'
      | 'turn'
    >,
    private services: ClusterReadServices,
  ) {}
  context(taskId: string) {
    const p = this.port.plan(taskId);
    if (!p || p.state === 'DISABLED') return null;
    const resources = this.services.resources(),
      snapshot = p.resourcePolicy ? resources.snapshot(taskId) : null;
    const events = this.port
        .messages(p)
        .filter((m) => m.to === 'root' && m.sequence > p.rootInboxCursor)
        .slice(0, 4),
      context = {
        id: p.id,
        revision: p.revision,
        strategy: p.strategy,
        ...(p.resourcePolicy
          ? {
              resourcePolicy: p.resourcePolicy,
              executionContract:
                'You are the sole commander. Delegate bounded execution to approved resource pools, manage dependencies, inspect evidence and integrate results. Workers cannot spawn; their delegation suggestions return to your mailbox. Keep long work on its current executor; handoff requires a structured checkpoint. Root completion still requires kernel acceptance.',
            }
          : {}),
        ...(p.resourcePolicy &&
        this.host.rootReasoningConsumer &&
        this.host.allowLegacyReasoningRequest?.(taskId) !== false
          ? { reasoningRequest: { consumer: this.host.rootReasoningConsumer(taskId) } }
          : {}),
        ...(snapshot
          ? {
              resourcePools: snapshot.pools
                .filter((pool) =>
                  ['LARGE_EXECUTOR', 'SMALL_EXECUTOR', 'REASONING'].includes(pool.role),
                )
                .map((pool) => ({
                  role: pool.role,
                  strategy: pool.strategy,
                  defaultModelEntryId: pool.defaultModelEntryId,
                  members: pool.members.map((member) => ({
                    id: member.modelEntryId,
                    label: member.label.slice(0, 48),
                    model: member.slot.modelBinding.model.slice(0, 80),
                    available: resources.available(member),
                  })),
                })),
            }
          : {}),
        state: p.state,
        ownerEpoch: p.ownerEpoch,
        roles: p.roles.map((r) => ({
          id: r.id,
          label: r.label,
          model: r.slot.modelBinding.model,
          provider: r.slot.modelBinding.provider,
          allowedTools: r.allowedTools,
          writePaths: r.writePaths,
          canSpawn: r.canSpawn,
          ...(r.resourcePool ? { resourcePool: r.resourcePool } : {}),
        })),
        maxActive: p.maxActive,
        maxDepth: p.maxDepth,
        rootWaiting: p.rootWaiting,
        rootReady: this.port.rootReady(taskId),
        integrationValidation: this.services.integrationCheck(
          this.host.task(taskId),
          this.store.getRecord<UserWorkspace>('user-workspace', taskId)?.revisionHash ?? null,
        ),
        scopes: this.port.scopes(p).map((s) => ({
          id: s.id,
          parentId: s.parentId,
          roleId: s.roleId,
          epoch: s.epoch,
          state: s.state,
          reasonExcerpt: s.reason?.slice(0, 256) ?? null,
          reasonTruncated: (s.reason?.length ?? 0) > 256,
          dependencyCount: s.dependencies.length,
          candidateArtifactHash: s.candidate?.artifactHash ?? null,
          resolution: s.resolution?.disposition ?? null,
          ...(s.routeDecisionId ? { routeDecisionId: s.routeDecisionId } : {}),
        })),
        mailbox: {
          afterSequence: p.rootInboxCursor,
          throughSequence: events.at(-1)?.sequence ?? p.rootInboxCursor,
          hasMore: this.port
            .messages(p)
            .some(
              (m) => m.to === 'root' && m.sequence > (events.at(-1)?.sequence ?? p.rootInboxCursor),
            ),
          events: events.map((m) => ({
            id: m.id,
            sequence: m.sequence,
            from: m.from,
            type: m.type,
            page: this.port.page(m.artifactHash, 0, m.type === 'STATUS' ? 65536 : 2048),
          })),
        },
        protocol:
          'status reads exact candidate UTF-8 pages; only root merge can INCLUDE/REJECT/DEFER. Root candidate requires all live scopes resolved or explicitly cancelled; no worker result grants root PASS.',
      };
    if (Buffer.byteLength(canonicalJson(context)) > (p.resourcePolicy ? 65536 : 24576))
      fail(
        'CLUSTER_CONTEXT_LIMIT',
        'Cluster index exceeds its bounded metadata allowance; narrow the approved role configuration',
      );
    return context;
  }
  freezeRootTurn(taskId: string, turnId: string) {
    const p = this.port.plan(taskId),
      ctx = this.context(taskId);
    if (p && ctx)
      this.store.putRecord('cluster-root-turn', turnId, {
        planId: p.id,
        throughSequence: ctx.mailbox.throughSequence,
      });
  }
  ackRootTurn(taskId: string, turnId: string) {
    const p = this.port.plan(taskId),
      f = this.store.getRecord<{ planId: string; throughSequence: number }>(
        'cluster-root-turn',
        turnId,
      );
    if (!p || f?.planId !== p.id) return;
    const waitWasReady = p.rootWaiting && this.port.readyWait(p, p.rootWaiting, 'root');
    p.rootInboxCursor = Math.max(p.rootInboxCursor, f.throughSequence);
    if (waitWasReady) p.rootWaiting = null;
    for (const m of this.port
      .messages(p)
      .filter((m) => m.to === 'root' && m.sequence <= p.rootInboxCursor)) {
      m.status = 'APPLIED';
      this.store.putRecord('cluster-message', m.id, m);
      this.store.putRecord('cluster-outbox', m.id, { ...m, status: 'APPLIED' });
    }
    this.port.put(p);
  }
  view(raw: unknown): UserClusterView {
    const i = GetUserClusterInputSchema.parse(raw),
      task = this.host.task(i.taskId),
      p = i.planId
        ? (this.store.getRecord<ClusterPlan>('cluster-plan', i.planId) ??
          fail('CLUSTER_PLAN_NOT_FOUND', 'No registered plan'))
        : this.port.plan(task.id),
      counts = this.port.counts(task.id);
    if (p && p.taskId !== task.id) fail('CLUSTER_SCOPE_MISMATCH', 'Plan belongs to another task');
    const all = p ? this.port.messages(p).filter((m) => m.sequence > i.afterSequence) : [],
      page = all.slice(0, i.limit);
    const scopes = p
      ? this.port.scopes(p).map((s) => {
          const usage = { spent: 0, reserved: 0, unknown: 0 };
          for (const turn of this.port.turns(p).filter((turn) => turn.scopeId === s.id)) {
            const o = this.port.op(turn.operationId);
            if (o.actualCost !== null) usage.spent += o.actualCost;
            else if (o.status === 'UNKNOWN') usage.unknown += o.reserve;
            else usage.reserved += o.reserve;
          }
          for (const o of this.port.contextOperations(task.id, s.id)) {
            if (o.actualCost !== null) usage.spent += o.actualCost;
            else if (o.status === 'UNKNOWN') usage.unknown += o.reserve;
            else usage.reserved += o.reserve;
          }
          const request = s.pendingToolRequestId
            ? this.store.getRecord<UserToolRequest>('user-tool-request', s.pendingToolRequestId)
            : null;
          const mapping = request
            ? this.store.getRecord<{ scopeId: string; scopeEpoch: number; planId: string }>(
                'cluster-tool-scope',
                request.id,
              )
            : null;
          const knowledgeToolRunnable = !!(
            request &&
            request.taskId === task.id &&
            mapping?.planId === p.id &&
            mapping.scopeId === s.id &&
            mapping.scopeEpoch === s.epoch &&
            this.port.current(p, task) &&
            request.inputVersion === task.inputVersion &&
            request.contractVersion === task.contractVersion &&
            request.authorizationVersion === task.authorizationVersion &&
            (request.state === 'QUEUED' ||
              (['SUCCEEDED', 'FAILED'].includes(request.state) &&
                request.resultArtifactHash &&
                request.receiptArtifactHash))
          );
          return {
            ...s,
            usage,
            reasoningConsumer: (() => {
              const current = this.port.reasoningConsumer(task.id, s.id);
              return current?.active ? current.consumer : null;
            })(),
            ...(request?.call.name.startsWith('knowledge.') ? { knowledgeToolRunnable } : {}),
          };
        })
      : [];
    let bytes = 0;
    const bounded: Array<ClusterMessage & { message: string }> = [];
    for (const m of page) {
      let message: string;
      try {
        message = this.artifacts.read(m.artifactHash).toString('utf8');
      } catch {
        message = 'Original unavailable: ' + m.artifactHash;
      }
      const item = { ...m, message },
        size = Buffer.byteLength(canonicalJson(item));
      if (bytes + size > 256 * 1024) break;
      bytes += size;
      bounded.push(item);
    }
    return {
      ...(p ? { dispatchOrder: this.port.dispatchOrder(p, task) } : {}),
      plan: p,
      scopes,
      messages: bounded,
      nextAfterSequence:
        all.length > bounded.length ? (bounded.at(-1)?.sequence ?? i.afterSequence) : null,
      hasMore: all.length > bounded.length,
      budget: this.host.view(task.id).budget,
      ...(p
        ? this.port.rootTail(p)
        : { minimumRootCalls: 0, protectedRootMicroUsd: 0, protectedReasoningMicroUsd: 0 }),
      ...counts,
      rootReady: this.port.rootReady(task.id),
      unresolvedScopeIds: this.port.unresolved(task.id).map((s) => s.id),
      eventSequence: (p?.nextSequence ?? 1) - 1,
    };
  }
  allowedArtifacts(p: ClusterPlan, scopeId: string) {
    const own = this.store
      .listRecords<{ scopeId: string; artifactHash: string }>('cluster-tool-result')
      .filter((r) => r.scopeId === scopeId)
      .flatMap((r) => {
        const result = JSON.parse(this.artifacts.read(r.artifactHash).toString('utf8')) as {
          sourceRefs?: Array<{ artifactHash: string }>;
        };
        return [r.artifactHash, ...(result.sourceRefs ?? []).map((ref) => ref.artifactHash)];
      });
    if (scopeId !== 'root') {
      const s = this.port.scope(p, scopeId);
      return [
        ...s.packet.artifactHashes,
        ...own,
        ...(s.candidate ? [s.candidate.artifactHash] : []),
      ];
    }
    const t = this.host.task(p.taskId),
      hashes = [
        ...this.store
          .recordsForTask<{
            taskId: string;
            scopeId: string | null;
            inputVersion: number;
            authorizationVersion: number;
            sources: Array<{ exposure: string; artifactHash: string }>;
          }>('runtime-context-view', p.taskId)
          .filter(
            (v) =>
              v.scopeId === null &&
              v.inputVersion === t.inputVersion &&
              v.authorizationVersion === t.authorizationVersion,
          )
          .flatMap((v) =>
            v.sources.filter((s) => s.exposure === 'CONTENT').map((s) => s.artifactHash),
          ),
        ...this.host
          .view(p.taskId)
          .operations.filter(
            (o) => o.status === 'SUCCEEDED' && o.authorizationVersion === t.authorizationVersion,
          )
          .flatMap((o) => (o.artifactHash ? [o.artifactHash] : [])),
        ...this.store
          .recordsForTask<{ taskId: string; artifactHash: string }>('user-message', p.taskId)
          .map((m) => m.artifactHash),
        ...this.store
          .recordsForTask<UserToolRequest>('user-tool-request', p.taskId)
          .filter(
            (r) =>
              r.inputVersion === p.inputVersion &&
              r.authorizationVersion === p.authorizationVersion &&
              r.resultArtifactHash,
          )
          .map((r) => r.resultArtifactHash!),
      ];
    const grant = this.store.getRecord<{
      state: string;
      snapshotId: string;
      authorizationVersion: number;
    }>('user-project-grant', p.taskId);
    if (
      grant?.state === 'ACTIVE' &&
      grant.authorizationVersion === t.authorizationVersion &&
      this.host.capabilities(t, 'cluster-transfer').includes('project.read')
    ) {
      const summary = ProjectSnapshotSummarySchema.parse(
          this.store.getRecord('project-snapshot', grant.snapshotId),
        ),
        manifest = ProjectManifestSchema.parse(
          JSON.parse(this.artifacts.read(summary.manifestHash).toString('utf8')),
        );
      hashes.push(summary.manifestHash, ...manifest.entries.map((e) => e.artifactHash));
    }
    const workspace = this.store.getRecord<UserWorkspace>('user-workspace', p.taskId);
    if (
      workspace?.state === 'ACTIVE' &&
      workspace.authorizationVersion === t.authorizationVersion &&
      this.host.capabilities(t, 'cluster-transfer').includes('workspace.read')
    ) {
      const rev = loadWorkspaceRevision(dirname(this.artifacts.directory), workspace.revisionHash),
        manifest = ProjectManifestSchema.parse(
          JSON.parse(this.artifacts.read(rev.project.manifestHash).toString('utf8')),
        );
      hashes.push(workspace.revisionHash, ...manifest.entries.map((e) => e.artifactHash));
    }
    const authority = this.services.knowledge();
    if (this.host.capabilities(t, 'cluster-transfer').includes('knowledge.read'))
      for (const binding of authority.authorizedBindings(t.id)) {
        if (binding.documentIds === undefined) hashes.push(binding.generationHash);
        hashes.push(
          ...authority
            .load(binding)
            .documents.filter(
              (document) => !binding.documentIds || binding.documentIds.includes(document.id),
            )
            .map((document) => document.artifactHash),
        );
      }
    return hashes;
  }
  knowledgeBindings(p: ClusterPlan, s: ClusterScope): KnowledgeBinding[] {
    const authority = this.services.knowledge();
    const saved = this.store.getRecord<{
      taskId: string;
      planId: string;
      scopeId: string;
      bindings: KnowledgeBinding[];
      artifactHash: string;
    }>('cluster-knowledge-scope', s.id);
    let frozen: KnowledgeBinding[];
    if (saved) {
      if (
        saved.taskId !== p.taskId ||
        saved.planId !== p.id ||
        saved.scopeId !== s.id ||
        s.knowledgeScopeArtifactHash !== saved.artifactHash ||
        this.artifacts.read(saved.artifactHash).toString('utf8') !==
          canonicalJson({
            taskId: saved.taskId,
            planId: saved.planId,
            scopeId: saved.scopeId,
            bindings: saved.bindings,
          })
      )
        fail('CLUSTER_KNOWLEDGE_CHANGED', 'Frozen scope knowledge differs from its original.');
      frozen = saved.bindings.map((binding) => KnowledgeBindingSchema.parse(binding));
    } else {
      if (s.knowledgeScopeArtifactHash)
        fail('CLUSTER_KNOWLEDGE_CHANGED', 'Frozen scope knowledge record is missing.');
      const primary = authority.grant(p.taskId);
      frozen =
        primary?.state === 'ACTIVE'
          ? [
              {
                collectionId: primary.collectionId,
                generationHash: primary.generationHash,
                catalogHash: primary.catalogHash,
              },
            ]
          : [];
    }
    if (!s.allowedTools.some((name) => name.startsWith('knowledge.'))) return [];
    return frozen.flatMap((binding) => {
      try {
        return [authority.resolveTaskBinding(p.taskId, binding, undefined, [binding])];
      } catch (error) {
        if (error instanceof HoraeError && error.code === 'KNOWLEDGE_SCOPE_DENIED') return [];
        throw error;
      }
    });
  }
  instructions(t: Task, s: ClusterScope, paths: string[]): ProjectInstruction[] {
    if (
      s.workspaceRevisionHash &&
      s.allowedTools.includes('workspace.read') &&
      this.host.capabilities(t, 'cluster-guidance').includes('workspace.read')
    ) {
      const revision = loadWorkspaceRevision(
          dirname(this.artifacts.directory),
          s.workspaceRevisionHash,
        ),
        manifest = ProjectManifestSchema.parse(
          JSON.parse(this.artifacts.read(revision.project.manifestHash).toString('utf8')),
        );
      return this.services.projectInstructions({
        entries: manifest.entries,
        snapshotId: revision.project.id,
        manifestHash: revision.project.manifestHash,
        revisionHash: s.workspaceRevisionHash,
        authorizationVersion: t.authorizationVersion,
        source: 'working-copy',
        scopePaths: paths,
      });
    }
    if (
      s.allowedTools.includes('project.read') &&
      this.host.capabilities(t, 'cluster-guidance').includes('project.read')
    ) {
      const grant = this.store.getRecord<{
        snapshotId: string;
        state: string;
        authorizationVersion: number;
      }>('user-project-grant', t.id);
      if (
        !grant ||
        grant.state !== 'ACTIVE' ||
        grant.authorizationVersion !== t.authorizationVersion
      )
        fail('CLUSTER_PROJECT_REVOKED', 'Project guidance grant changed');
      const summary = ProjectSnapshotSummarySchema.parse(
          this.store.getRecord('project-snapshot', grant.snapshotId),
        ),
        manifest = ProjectManifestSchema.parse(
          JSON.parse(this.artifacts.read(summary.manifestHash).toString('utf8')),
        );
      return this.services.projectInstructions({
        entries: manifest.entries,
        snapshotId: summary.id,
        manifestHash: summary.manifestHash,
        authorizationVersion: t.authorizationVersion,
        source: 'project-snapshot',
        scopePaths: paths,
      });
    }
    return [];
  }
  materialPage(t: Task, s: ClusterScope, bindings: KnowledgeBinding[]) {
    const authority = this.services.materials();
    const request = s.recallKnowledge ?? RecallKnowledgeInputSchema.parse({});
    try {
      if (request.offset > 0 && !request.expectedCatalogHash)
        fail('INVALID_KNOWLEDGE_CURSOR', 'A later material page requires its catalog hash.');
      return authority.catalogPage(t.id, request, bindings);
    } catch (error) {
      if (
        !(error instanceof HoraeError) ||
        (error.code !== 'KNOWLEDGE_CATALOG_CHANGED' && error.code !== 'INVALID_KNOWLEDGE_CURSOR')
      )
        throw error;
      // A stale cursor is recoverable. Never silently claim the requested page was returned.
      s.knowledgeRecallReset = error.code;
      s.recallKnowledge = { query: request.query, offset: 0, limit: request.limit };
      return authority.catalogPage(t.id, s.recallKnowledge, bindings);
    }
  }
  validateMaterialRecall(
    t: Task,
    p: ClusterPlan,
    s: ClusterScope,
    turn: ClusterTurn,
    request: RecallKnowledgeInput,
  ) {
    const context = JSON.parse(this.artifacts.read(turn.contextArtifactHash).toString('utf8')) as {
      packet: { allowedTools: string[] };
      manifest: { knowledgeBindings?: KnowledgeBinding[] };
    };
    if (
      !context.packet.allowedTools.some(
        (name) =>
          name.startsWith('knowledge.') &&
          s.allowedTools.includes(name as ClusterScope['allowedTools'][number]) &&
          t.allowedCapabilities.includes(name),
      )
    )
      fail(
        'CLUSTER_TOOL_DENIED',
        'Material recall requires issued and current knowledge authority.',
      );
    const current = this.knowledgeBindings(p, s);
    const bindings = (context.manifest.knowledgeBindings ?? []).flatMap((raw) => {
      const issued = KnowledgeBindingSchema.parse(raw),
        active = current.find(
          (binding) =>
            binding.collectionId === issued.collectionId &&
            binding.generationHash === issued.generationHash &&
            binding.catalogHash === issued.catalogHash,
        );
      if (!active) return [];
      const documentIds =
        active.documentIds === undefined
          ? issued.documentIds
          : issued.documentIds === undefined
            ? active.documentIds
            : active.documentIds.filter((id) => issued.documentIds!.includes(id));
      return documentIds?.length === 0
        ? []
        : [{ ...active, ...(documentIds === undefined ? {} : { documentIds }) }];
    });
    if (!bindings.length)
      fail('CLUSTER_TOOL_DENIED', 'No issued material scope is still authorized.');
    // Validate before consuming the frontier/inbox. The directory confers no document-read receipt.
    const pending = { ...s, recallKnowledge: request };
    delete pending.knowledgeRecallReset;
    this.materialPage(t, pending, bindings);
    return { request: pending.recallKnowledge!, reset: pending.knowledgeRecallReset };
  }
  verify(task: Task) {
    const p = this.port.plan(task.id);
    if (!p || p.state === 'DISABLED') return;
    if (
      p.inputVersion !== task.inputVersion ||
      p.contractVersion !== task.contractVersion ||
      p.authorizationVersion !== task.authorizationVersion ||
      p.ownerEpoch !== task.ownerEpoch
    )
      fail('CLUSTER_STALE_PLAN', 'Cluster authority changed');
    this.artifacts.read(p.configArtifactHash);
    if (this.port.unresolved(task.id).length)
      fail('CLUSTER_INCOMPLETE', 'Resolve or explicitly cancel all scopes before final acceptance');
    for (const s of this.port.scopes(p)) {
      if (s.resolution) {
        if (!s.candidate || s.resolution.candidateArtifactHash !== s.candidate.artifactHash)
          fail('CLUSTER_STALE_CANDIDATE', 'Resolution differs from candidate');
        this.artifacts.read(s.candidate.artifactHash);
        const turn = this.port.turn(s.candidate.operationId);
        if (!turn || !turn.observed || this.port.op(turn.operationId).status !== 'SUCCEEDED')
          fail('CLUSTER_EVIDENCE_REQUIRED', 'Candidate has no settled source');
        this.artifacts.read(turn.contextArtifactHash);
        this.artifacts.read(turn.requestArtifactHash);
      }
    }
  }
}
