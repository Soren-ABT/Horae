import { reusedPrefix, writeFits, type WriteBudget } from './workspace-write-budget.js';
import { ProcedureAuthority } from './procedure-state.js';
import { ToolSurfaceAuthority } from './tool-surface.js';
import { ContextInspectionAuthority } from './context-inspection.js';
import { ObjectAuthority } from './object-state.js';
import { isObjectTool } from '../../contracts/src/objects.js';
import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import { canonicalJson, type Task, type ModelExecutionRecord } from '../../contracts/src/index.js';
import {
  type ClusterPlan,
  type ClusterScope,
  type ClusterTurn,
} from '../../contracts/src/cluster.js';
import {
  type UserToolRequest,
  type UserToolBudget,
  type WorkProposal,
  ToolCapabilityManifestSchema,
} from '../../contracts/src/user-task.js';
import {
  ProjectSnapshotSummarySchema,
  ProjectToolCallSchema,
  ProjectManifestSchema,
  projectToolBounds,
} from '../../contracts/src/project.js';
import { WorkspaceToolCallSchema } from '../../contracts/src/workspace.js';
import { executeWorkspaceTool, loadWorkspaceRevision } from '../../workspaces/src/index.js';
import { executeProjectRead } from './project-read-protocol.js';
import { KnowledgeAuthority } from './knowledge-state.js';
import { type KnowledgeBinding } from '../../contracts/src/knowledge.js';
import { ExecutionAuthority } from './execution-state.js';
import { type Store, type ArtifactStore } from '../../storage/src/index.js';
import { userToolContextSchema } from './user-context.js';
import { toolSchemaHash } from './tool-registry.js';
import { outsideIssuedTargets, permitsIssuedEdit } from './native-tool-proposal.js';
import { evaluateToolRules } from './tool-rule-state.js';
import {
  instructionScopePaths,
  projectInstructionRefreshRequired,
} from './project-instructions.js';
import { type InstructionManifest } from '../../contracts/src/instructions.js';
import { agentMdEditRefreshRequired } from './agent-md-context.js';
import { RuntimeAuthority } from './runtime-state.js';
import { recordScopedProjectRead } from './scoped-project-receipt.js';
import { EvidenceViewAuthority } from './evidence-view-state.js';
import { putScopeToolResult } from './scope-tool-history.js';
import type {
  ClusterHost,
  ClusterPorts,
  ClusterToolFrame,
  TeamToolCall,
  ScopedToolAdapter,
} from './cluster-types.js';
import { digest, fail } from './cluster-invariants.js';

export class ClusterWorkTools {
  constructor(
    private store: Store,
    private artifacts: ArtifactStore,
    private host: Pick<ClusterHost, 'capabilities'>,
    private port: Pick<
      ClusterPorts,
      | 'toolId'
      | 'approveTool'
      | 'put'
      | 'finishPendingTool'
      | 'pathAllowed'
      | 'instructions'
      | 'record'
      | 'knowledgeBindings'
    >,
  ) {}
  tool(
    t: Task,
    p: ClusterPlan,
    s: ClusterScope,
    turn: ClusterTurn,
    proposal: WorkProposal,
    hash: string,
  ): void {
    let call = proposal.tool!;
    const originalCall = call,
      allowed = this.host.capabilities(t, turn.id);
    const execution = this.store.getRecord<ModelExecutionRecord>(
      'model-execution',
      turn.operationId,
    );
    new RuntimeAuthority(this.store, this.artifacts).assertCurrent(execution?.originRuntime, t.id);
    if (
      call.name === 'research.read' ||
      call.name === 'research.propose' ||
      call.name === 'research.patch' ||
      call.name === 'research.check'
    )
      fail('CLUSTER_TOOL_DENIED', 'Scoped workers cannot access root research records');
    if (call.name === 'browser.control')
      fail('CLUSTER_TOOL_DENIED', 'Scoped workers cannot operate the root browser window');
    const id = this.port.toolId(turn.id, turn.callIndex);
    const { outcome: decision } = evaluateToolRules(this.store, t, id, call, 'RELEASE');
    if (decision.decision === 'VETO') fail('TOOL_RULE_VETO', decision.reason);
    if (
      !s.allowedTools.includes(call.name as (typeof s.allowedTools)[number]) ||
      !allowed.includes(call.name) ||
      outsideIssuedTargets([call], execution?.request?.prompt) ||
      !permitsIssuedEdit(call, execution?.request?.prompt)
    )
      fail('CLUSTER_TOOL_DENIED', 'Tool exceeds scope or current grant');
    new ToolSurfaceAuthority(this.store, this.artifacts).assertIssued(turn.operationId, call.name);
    const budget = this.store.getRecord<UserToolBudget>('user-tool-budget', t.id) ?? {
      callsAllocated: 0,
      resultBytesUsed: 0,
      resultBytesReserved: 0,
      scannedBytesUsed: 0,
      scannedBytesReserved: 0,
    };
    if (budget.callsAllocated >= 1000) fail('TOOL_QUOTA_EXHAUSTED', 'Root shared tool limit');
    if (call.name === 'procedures.apply')
      call = new ProcedureAuthority(this.store, this.artifacts).compile(
        t,
        s.id,
        id,
        call,
        s.allowedTools.filter((n) => allowed.includes(n)),
      );
    if (call !== originalCall) {
      const { outcome } = evaluateToolRules(this.store, t, id, call, 'RELEASE');
      if (outcome.decision === 'VETO') fail('TOOL_RULE_VETO', outcome.reason);
    }
    const frame: ClusterToolFrame = { t, p, s, turn, proposal, hash, allowed };
    if (call.name === 'workspace.run' || call.name === 'objects.transform') {
      this.dispatchExecution(frame, call, originalCall, budget, id, execution);
      return;
    }
    let prepared: ScopedToolAdapter | undefined;
    if (call.name === 'objects.list') prepared = this.objectsList(frame, call);
    else if (call.name === 'objects.assess') prepared = this.objectsAssess(frame, call);
    else if (call.name === 'objects.read') prepared = this.objectsRead(frame, call);
    else if (call.name === 'procedures.read') prepared = this.procedureRead(frame, call);
    else if (call.name === 'context.inspect') prepared = this.inspectContext(frame, call);
    else if (call.name === 'tools.discover') prepared = this.discoverTools(frame, call);
    else if (call.name.startsWith('workspace.') && call.name !== 'workspace.log')
      prepared = this.workspace(frame, call, budget, id);
    else if (call.name.startsWith('project.')) prepared = this.project(frame, call);
    else if (call.name === 'research.view.read' || call.name === 'research.patch.propose')
      prepared = this.evidence(frame, call);
    else if (call.name.startsWith('knowledge.')) {
      this.knowledge(frame, call, budget, id, execution);
      return;
    } else if (call.name === 'workspace.log') prepared = this.workspaceLog(frame, call);
    else fail('CLUSTER_TOOL_UNAVAILABLE', 'No scoped adapter');
    if (!prepared) return;
    this.settle(frame, call, budget, prepared.bounds, prepared.execute, id);
  }
  dispatchExecution(
    frame: ClusterToolFrame,
    call: Extract<TeamToolCall, { name: 'workspace.run' | 'objects.transform' }>,
    originalCall: TeamToolCall,
    budget: UserToolBudget,
    id: string,
    execution: ModelExecutionRecord | undefined,
  ): void {
    const { t, p, s, turn, hash } = frame;
    const dataDir = dirname(this.artifacts.directory);
    if (!s.workspaceRevisionHash) fail('CLUSTER_WORKSPACE_REQUIRED', 'Scope has no workspace');
    const revision = loadWorkspaceRevision(dataDir, s.workspaceRevisionHash);
    let request: UserToolRequest = {
      ...(execution?.originRuntime ? { originRuntime: execution.originRuntime } : {}),
      ...(execution?.consumer ? { consumer: execution.consumer } : {}),
      id,
      batchIndex: turn.callIndex ?? 0,
      taskId: t.id,
      sourceTurnId: turn.id,
      sourceOperationId: turn.operationId,
      sourceProposalHash: hash,
      inputVersion: t.inputVersion,
      contractVersion: t.contractVersion,
      authorizationVersion: t.authorizationVersion,
      snapshotId: revision.project.id,
      manifestHash: revision.project.manifestHash,
      capabilityManifestHash: turn.contextArtifactHash,
      call,
      workspaceId: revision.workspaceId,
      revisionHash: s.workspaceRevisionHash,
      argsHash: digest(call),
      state: 'DISPATCHED',
      reason: null,
      attemptId: randomUUID(),
      attempt: 1,
      resultBytesReserved: 32768,
      scannedBytesReserved: 0,
      resultArtifactHash: null,
      receiptArtifactHash: null,
      resultStatus: null,
      consumedByTurn: null,
    };
    let compiled = request,
      inputBytes = 0;
    if (call.name === 'objects.transform') {
      const grant = new ExecutionAuthority(this.store, this.artifacts).grant(t.id);
      if (!grant?.environment || grant.environment.profile === 'docker-offline-v1')
        fail('ARTIFACT_EXECUTION_REQUIRED', 'Node/Python artifact execution is required');
      const objects = new ObjectAuthority(this.store, this.artifacts);
      inputBytes = objects.transformInputBytes(t, s.id, call);
      if (budget.scannedBytesUsed + budget.scannedBytesReserved + inputBytes > 512 * 1048576)
        fail('TOOL_QUOTA_EXHAUSTED', 'Transform input exceeds the shared scan budget');
      compiled = objects.prepareTransform(t, s.id, request, call);
      request = { ...compiled, call: originalCall };
    }
    if (budget.resultBytesUsed + budget.resultBytesReserved + 32768 > 32 * 1048576)
      fail('TOOL_QUOTA_EXHAUSTED', 'Root result limit');
    if (!this.port.approveTool(t, p, s, turn, call, hash, id)) return;
    request = { ...request, call: originalCall, argsHash: digest(originalCall) };
    this.store.putRecord('cluster-tool-scope', id, {
      scopeId: s.id,
      scopeEpoch: s.epoch,
      planId: p.id,
    });
    this.store.putRecord('user-tool-request', id, request);
    const job = new ExecutionAuthority(this.store, this.artifacts).create(t, compiled);
    request.executionJobId = job.id;
    this.store.putRecord('user-tool-request', id, request);
    budget.callsAllocated++;
    budget.resultBytesReserved += 32768;
    budget.scannedBytesUsed += inputBytes;
    this.store.putRecord('user-tool-budget', t.id, budget);
    s.pendingJobId = job.id;
    s.pendingToolRequestId = id;
    s.state = 'WAITING';
    this.port.put(p, s);
    this.port.finishPendingTool(p, s, id);
    return;
  }
  objectsList(
    frame: ClusterToolFrame,
    call: Extract<TeamToolCall, { name: 'objects.list' }>,
  ): ScopedToolAdapter {
    const { t, s } = frame;
    let bounds!: ScopedToolAdapter['bounds'], execute!: () => unknown;

    bounds = { maxScannedBytes: 0, maxResultBytes: 32768 };
    execute = () => new ObjectAuthority(this.store, this.artifacts).list(t, s.id, call);

    return { bounds, execute };
  }
  objectsAssess(
    frame: ClusterToolFrame,
    call: Extract<TeamToolCall, { name: 'objects.assess' }>,
  ): ScopedToolAdapter {
    const { t, s } = frame;
    let bounds!: ScopedToolAdapter['bounds'], execute!: () => unknown;

    bounds = { maxScannedBytes: 1048576, maxResultBytes: 32768 };
    execute = () => new ObjectAuthority(this.store, this.artifacts).assess(t, s.id, call);

    return { bounds, execute };
  }
  objectsRead(
    frame: ClusterToolFrame,
    call: Extract<TeamToolCall, { name: 'objects.read' }>,
  ): ScopedToolAdapter {
    const { t, s } = frame;
    let bounds!: ScopedToolAdapter['bounds'], execute!: () => unknown;

    bounds = { maxScannedBytes: call.arguments.maxBytes, maxResultBytes: 32768 };
    execute = () => new ObjectAuthority(this.store, this.artifacts).read(t, s.id, call);

    return { bounds, execute };
  }
  procedureRead(
    frame: ClusterToolFrame,
    call: Extract<TeamToolCall, { name: 'procedures.read' }>,
  ): ScopedToolAdapter {
    const { t, s } = frame;
    let bounds!: ScopedToolAdapter['bounds'], execute!: () => unknown;

    bounds = { maxScannedBytes: call.arguments.maxBytes ?? 4096, maxResultBytes: 32768 };
    const { version, offsetBytes, maxBytes } = call.arguments;
    execute = () =>
      new ProcedureAuthority(this.store, this.artifacts).read(
        t,
        s.id,
        version,
        offsetBytes,
        maxBytes,
      );

    return { bounds, execute };
  }
  inspectContext(
    frame: ClusterToolFrame,
    call: Extract<TeamToolCall, { name: 'context.inspect' }>,
  ): ScopedToolAdapter {
    const { t, s, turn } = frame;
    let bounds!: ScopedToolAdapter['bounds'], execute!: () => unknown;

    bounds = {
      maxScannedBytes: call.arguments.agentMd?.maxBytes ?? 0,
      maxResultBytes: call.arguments.agentMd ? 32768 : 8192,
    };
    execute = () =>
      new ContextInspectionAuthority(this.store, this.artifacts).inspect(
        t,
        s.id,
        turn.operationId,
        call.arguments.offset,
        call.arguments.limit,
        call.arguments.agentMd,
      );

    return { bounds, execute };
  }
  discoverTools(
    frame: ClusterToolFrame,
    call: Extract<TeamToolCall, { name: 'tools.discover' }>,
  ): ScopedToolAdapter {
    const { t, s, allowed } = frame;
    let bounds!: ScopedToolAdapter['bounds'], execute!: () => unknown;

    bounds = { maxScannedBytes: 0, maxResultBytes: 32768 };
    execute = () => {
      const current = s.allowedTools.filter((name) => allowed.includes(name));
      const names = new ToolSurfaceAuthority(this.store, this.artifacts).expand(
        t,
        s.id,
        current,
        call.arguments.names ?? [],
      );
      return {
        status: 'OK',
        scannedBytes: 0,
        payload: {
          availableTools: current,
          schema: names.length ? userToolContextSchema(names) : null,
        },
      };
    };

    return { bounds, execute };
  }
  workspace(
    frame: ClusterToolFrame,
    call: TeamToolCall,
    budget: UserToolBudget,
    id: string,
  ): ScopedToolAdapter | undefined {
    const { t, p, s, turn } = frame;
    const dataDir = dirname(this.artifacts.directory);
    let bounds!: ScopedToolAdapter['bounds'], execute!: () => unknown;

    if (!s.workspaceRevisionHash) fail('CLUSTER_WORKSPACE_REQUIRED', 'Scope has no workspace');
    const c = WorkspaceToolCallSchema.parse(call),
      rev = loadWorkspaceRevision(dataDir, s.workspaceRevisionHash);
    if (
      c.name === 'workspace.edit' &&
      c.arguments.edits.some((e) => !this.port.pathAllowed(s.writePaths, e.path))
    )
      fail('CLUSTER_WRITE_DENIED', 'Edit exceeds delegated paths');
    if (c.name === 'workspace.edit') {
      if (
        !s.allowedTools.includes('workspace.read') ||
        !this.host.capabilities(t, turn.id).includes('workspace.read')
      )
        fail(
          'CLUSTER_GUIDANCE_READ_DENIED',
          'Editing requires current scoped guidance read permission',
        );
      const applicable = this.port.instructions(t, s, instructionScopePaths(c)),
        loaded = (
          JSON.parse(this.artifacts.read(turn.contextArtifactHash).toString('utf8')) as {
            manifest?: { instructions?: InstructionManifest };
          }
        ).manifest?.instructions;
      if (
        projectInstructionRefreshRequired(applicable, loaded?.projectSources) ||
        agentMdEditRefreshRequired(this.artifacts, loaded?.agentMd, instructionScopePaths(c))
      ) {
        const result = {
            status: 'INVALID_REQUEST',
            scannedBytes: 0,
            payload: {
              kind: 'error',
              code: 'PROJECT_INSTRUCTIONS_REQUIRED',
              message: 'Read the current scoped project guidance before editing.',
            },
          },
          artifact = this.artifacts.put(canonicalJson(result));
        budget.callsAllocated++;
        budget.resultBytesUsed += artifact.size;
        this.store.putRecord('user-tool-budget', t.id, budget);
        putScopeToolResult(this.store, id, {
          scopeId: s.id,
          scopeEpoch: s.epoch,
          turn: turn.ordinal,
          artifactHash: artifact.hash,
          call: c,
        });
        this.port.record(
          p,
          'TOOL_RESULT',
          'kernel',
          s.id,
          { requestId: id, artifactHash: artifact.hash, effectReleased: false },
          s.epoch,
        );
        return;
      }
    }
    const manifest = ProjectManifestSchema.parse(
      JSON.parse(this.artifacts.read(rev.project.manifestHash).toString('utf8')),
    );
    bounds = {
      maxScannedBytes: manifest.totalBytes,
      maxResultBytes: 32768,
      maxWrittenBytes: c.name === 'workspace.edit' ? 1048576 : 0,
    };
    execute = () => executeWorkspaceTool(dataDir, s.workspaceRevisionHash!, c);

    return { bounds, execute };
  }
  project(frame: ClusterToolFrame, call: TeamToolCall): ScopedToolAdapter {
    const { t } = frame;
    const dataDir = dirname(this.artifacts.directory);
    let bounds!: ScopedToolAdapter['bounds'], execute!: () => unknown;

    const grant = this.store.getRecord<{
      snapshotId: string;
      state: string;
      authorizationVersion: number;
    }>('user-project-grant', t.id);
    if (!grant || grant.state !== 'ACTIVE' || grant.authorizationVersion !== t.authorizationVersion)
      fail('CLUSTER_PROJECT_REVOKED', 'Read grant changed');
    const summary = ProjectSnapshotSummarySchema.parse(
      this.store.getRecord('project-snapshot', grant.snapshotId),
    );
    const c = ProjectToolCallSchema.parse(call),
      manifest = ProjectManifestSchema.parse(
        JSON.parse(this.artifacts.read(summary.manifestHash).toString('utf8')),
      );
    bounds = projectToolBounds(manifest, c);
    execute = () => executeProjectRead(dataDir, summary, c);

    return { bounds, execute };
  }
  evidence(
    frame: ClusterToolFrame,
    call: Extract<TeamToolCall, { name: 'research.view.read' | 'research.patch.propose' }>,
  ): ScopedToolAdapter {
    const { t, s, turn } = frame;
    let bounds!: ScopedToolAdapter['bounds'], execute!: () => unknown;

    bounds = { maxScannedBytes: 262144, maxResultBytes: 32768 };
    execute = () => new EvidenceViewAuthority(this.store, this.artifacts).execute(t, s, turn, call);

    return { bounds, execute };
  }
  knowledge(
    frame: ClusterToolFrame,
    call: TeamToolCall,
    budget: UserToolBudget,
    id: string,
    execution: ModelExecutionRecord | undefined,
  ): void {
    const { t, p, s, turn, proposal, hash } = frame;

    const knowledge = new KnowledgeAuthority(this.store, this.artifacts),
      c = call as import('../../contracts/src/knowledge.js').KnowledgeToolCall;
    const context = JSON.parse(this.artifacts.read(turn.contextArtifactHash).toString('utf8')) as {
      packet: { allowedTools: string[] };
      manifest: { knowledgeBindings?: KnowledgeBinding[] };
    };
    if (!context.packet.allowedTools.includes(c.name))
      fail('CLUSTER_TOOL_DENIED', 'Knowledge tool was absent from the issued scope tool schema.');
    const frozen = context.manifest.knowledgeBindings ?? this.port.knowledgeBindings(p, s);
    const binding = knowledge.resolveTaskBinding(
      t.id,
      (
        proposal as WorkProposal & {
          knowledgeTarget?: { collectionId: string; generationHash: string };
          toolKnowledgeTargets?: Array<{ collectionId: string; generationHash: string } | null>;
        }
      ).toolKnowledgeTargets?.[turn.callIndex ?? 0] ?? proposal.knowledgeTarget,
      c.name === 'knowledge.read' ? c.arguments.documentId : undefined,
      frozen,
    );
    const capability = ToolCapabilityManifestSchema.parse({
      version: 1,
      policyVersion: 'user-tools-v2',
      taskId: t.id,
      turnId: turn.id,
      inputVersion: t.inputVersion,
      contractVersion: t.contractVersion,
      authorizationVersion: t.authorizationVersion,
      snapshotId: null,
      manifestHash: null,
      workspaceId: null,
      revisionHash: null,
      knowledge: binding,
      knowledgeBindings: [binding],
      allowedTools: [call.name],
      schemaHash: toolSchemaHash([call.name]),
      remainingCalls: 1000 - budget.callsAllocated,
      remainingResultBytes: 32 * 1048576 - budget.resultBytesUsed - budget.resultBytesReserved,
      remainingScannedBytes: 512 * 1048576 - budget.scannedBytesUsed - budget.scannedBytesReserved,
    });
    const request: UserToolRequest = {
      ...(execution?.originRuntime ? { originRuntime: execution.originRuntime } : {}),
      ...(execution?.consumer ? { consumer: execution.consumer } : {}),
      id,
      batchIndex: turn.callIndex ?? 0,
      taskId: t.id,
      sourceTurnId: turn.id,
      sourceOperationId: turn.operationId,
      sourceProposalHash: hash,
      inputVersion: t.inputVersion,
      contractVersion: t.contractVersion,
      authorizationVersion: t.authorizationVersion,
      snapshotId: binding.collectionId,
      manifestHash: binding.generationHash,
      capabilityManifestHash: this.artifacts.put(canonicalJson(capability)).hash,
      call: c,
      knowledge: binding,
      argsHash: digest(c),
      state: 'QUEUED',
      reason: null,
      attemptId: null,
      attempt: 0,
      resultBytesReserved: 0,
      scannedBytesReserved: 0,
      resultArtifactHash: null,
      receiptArtifactHash: null,
      resultStatus: null,
      consumedByTurn: null,
    };
    this.store.putRecord('cluster-tool-scope', id, {
      scopeId: s.id,
      scopeEpoch: s.epoch,
      planId: p.id,
    });
    this.store.putRecord('user-tool-request', id, request);
    s.pendingToolRequestId = id;
    s.state = 'WAITING';
    s.reason = 'KNOWLEDGE_TOOL_PENDING';
    this.port.put(p, s);
    this.port.record(
      p,
      'TOOL_QUEUED',
      'kernel',
      s.id,
      {
        requestId: id,
        knowledgeTarget: {
          collectionId: binding.collectionId,
          generationHash: binding.generationHash,
        },
      },
      s.epoch,
    );
    return;
  }
  workspaceLog(
    frame: ClusterToolFrame,
    call: Extract<TeamToolCall, { name: 'workspace.log' }>,
  ): ScopedToolAdapter {
    const { t, s } = frame;
    let bounds!: ScopedToolAdapter['bounds'], execute!: () => unknown;

    const authority = new ExecutionAuthority(this.store, this.artifacts),
      job = authority.job(t.id, call.arguments.jobId),
      mapping = this.store.getRecord<{ scopeId: string }>('cluster-tool-scope', job.toolRequestId);
    if (mapping?.scopeId !== s.id) fail('CLUSTER_LOG_DENIED', 'Logs belong to another scope');
    bounds = { maxScannedBytes: call.arguments.maxBytes, maxResultBytes: 32768 };
    execute = () =>
      authority.log(
        t.id,
        job.id,
        call.arguments.stream,
        call.arguments.offsetBytes,
        call.arguments.maxBytes,
      );

    return { bounds, execute };
  }
  settle(
    frame: ClusterToolFrame,
    call: TeamToolCall,
    budget: UserToolBudget,
    bounds: ScopedToolAdapter['bounds'],
    execute: () => unknown,
    id: string,
  ): void {
    const { t, p, s, turn, hash } = frame;
    if (
      budget.scannedBytesUsed + budget.scannedBytesReserved + bounds.maxScannedBytes >
        512 * 1048576 ||
      budget.resultBytesUsed + budget.resultBytesReserved + bounds.maxResultBytes > 32 * 1048576
    )
      fail('TOOL_QUOTA_EXHAUSTED', 'Root shared tool bytes exhausted');
    const writes = this.store.getRecord<WriteBudget>('workspace-write-budget', t.id) ?? {
      writtenBytesUsed: 0,
      writtenBytesReserved: 0,
    };
    if (!writeFits(writes, bounds.maxWrittenBytes ?? 0))
      fail('WORKSPACE_QUOTA_EXHAUSTED', 'Root shared write allocation exhausted');
    if (!this.port.approveTool(t, p, s, turn, call, hash, id)) return;
    const result = execute() as {
        status?: string;
        scannedBytes?: number;
        payload?: { kind: string; nextRevisionHash?: string; writtenBytes?: number };
      },
      artifact = this.artifacts.put(canonicalJson(result));
    if (artifact.size > bounds.maxResultBytes)
      fail('CLUSTER_TOOL_RESULT_LIMIT', 'Tool result exceeded allocation');
    if (!isObjectTool(call.name))
      new ObjectAuthority(this.store, this.artifacts).index(
        t,
        s.id,
        id,
        artifact.hash,
        'tool-result',
        call.name + '.json',
      );
    const projectProof = call.name.startsWith('project.')
      ? recordScopedProjectRead(
          this.store,
          this.artifacts,
          t,
          s,
          turn,
          id,
          hash,
          call,
          result,
          budget,
        )
      : {};
    if (call.name === 'research.patch.propose') {
      const patch = this.store.getRecord<
        import('../../contracts/src/evidence-view.js').EvidencePatch
      >('evidence-patch', call.arguments.patchId);
      if (patch)
        this.port.record(
          p,
          'EVIDENCE_PATCH',
          s.id,
          'root',
          {
            patchId: patch.patchId,
            artifactHash: patch.artifactHash,
            viewId: patch.viewId,
            reason: patch.reason,
            readSet: patch.readSet,
            writeSet: patch.writeSet,
            patch: patch.patch,
            counterexamples: patch.counterexamples,
            unresolved: patch.unresolved,
          },
          s.epoch,
        );
    }
    budget.callsAllocated++;
    budget.resultBytesUsed += artifact.size;
    budget.scannedBytesUsed += result.scannedBytes ?? bounds.maxScannedBytes;
    this.store.putRecord('user-tool-budget', t.id, budget);
    if (result.status === 'OK' && result.payload?.kind === 'edit') {
      writes.writtenBytesUsed += result.payload.writtenBytes ?? 0;
      if (call.name === 'workspace.edit') {
        const reused = reusedPrefix(
          call.arguments.edits,
          result.payload.writtenBytes ?? 0,
          result.scannedBytes ?? 0,
        );
        if (reused) writes.reusedPrefixBytes = (writes.reusedPrefixBytes ?? 0) + reused;
      }
      this.store.putRecord('workspace-write-budget', t.id, writes);
      s.workspaceRevisionHash = result.payload.nextRevisionHash!;
      this.port.put(p, s);
    }
    putScopeToolResult(this.store, id, {
      ...projectProof,
      scopeId: s.id,
      scopeEpoch: s.epoch,
      turn: turn.ordinal,
      artifactHash: artifact.hash,
      call,
    });
    this.port.finishPendingTool(p, s, id);
    this.port.record(
      p,
      'TOOL_RESULT',
      'kernel',
      s.id,
      { requestId: id, artifactHash: artifact.hash },
      s.epoch,
    );
  }
}
