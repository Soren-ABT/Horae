import { ObjectAuthority } from '../packages/kernel/src/object-state.js';
import { WorkPlanAuthority, packetHash } from '../packages/kernel/src/work-plan.js';
import { workTiming } from '../packages/kernel/src/work-timing.js';
import { CandidateAuthority } from '../packages/kernel/src/candidate-state.js';
import { ProcedureAuthority } from '../packages/kernel/src/procedure-state.js';
import { statisticsProcedure } from '../packages/kernel/src/procedure-templates.js';
import { CONTROL_HASH, collectArtifactStream } from '../packages/execution/src/artifact-profile.js';
import { ExecutionToolResultSchema } from '../packages/contracts/src/user-execution.js';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openStore, ArtifactStore, type Store } from '../packages/storage/src/index.js';
import { Engine } from '../packages/kernel/src/engine.js';
import { NavigationAuthority } from '../packages/kernel/src/navigation-state.js';
import { ApprovalAuthority } from '../packages/kernel/src/approval-state.js';
import { ModelResourceAuthority } from '../packages/kernel/src/model-resources.js';
import {
  activeMcpBindings,
  McpTaskGrants,
  taskMcpGrants,
} from '../packages/kernel/src/mcp-task-grants.js';
import { McpRegistry } from '../packages/kernel/src/mcp-registry.js';
import type { InitialMcpGrant } from '../packages/contracts/src/mcp-registry.js';
import type { DomainMode } from '../packages/contracts/src/modes.js';
import {
  createAndStartResourceTask,
  decideResourceTaskOpen,
  refreshTaskModelResources,
  handoffTaskModelResources,
} from '../packages/kernel/src/task-resource-open.js';
import { ClusterAuthority } from '../packages/kernel/src/cluster-state.js';
import {
  ConfigureUserClusterInputSchema,
  type ClusterAction,
  type ClusterScope,
} from '../packages/contracts/src/cluster.js';
import { canonicalJson } from '../packages/contracts/src/index.js';
import { EXECUTION_ENVIRONMENT } from '../packages/contracts/src/execution.js';
import type { ModelExecutionRecord } from '../packages/contracts/src/model-execution.js';
import type { WorkProposal } from '../packages/contracts/src/user-task.js';
import type { ExecutionActionRelease } from '../packages/contracts/src/user-execution.js';
import {
  KnowledgeGenerationSchema,
  KnowledgeSummarySchema,
} from '../packages/contracts/src/knowledge.js';
import { KnowledgeToolReceiptSchema } from '../packages/contracts/src/user-knowledge.js';
import { expectedKnowledgeCatalog } from '../packages/knowledge/src/catalog.js';
import type * as KnowledgeBroker from '../packages/knowledge/src/broker.js';
const { executeKnowledgeTool } = (await import(
  new URL('../dist/packages/knowledge/src/broker.js', import.meta.url).href
)) as typeof KnowledgeBroker;

const envs: Array<{ store: Store; dir: string }> = [];
afterEach(() => {
  for (const e of envs.splice(0)) {
    e.store.close();
    if (
      dirname(resolve(e.dir)) !== resolve(tmpdir()) ||
      !basename(e.dir).startsWith('horae-ultra-resources-')
    )
      throw new Error('UNSAFE_TEST_CLEANUP');
    rmSync(e.dir, { recursive: true, force: true, maxRetries: 5 });
  }
});
function setup(
  strategy: 'SINGLE' | 'ULTRA' = 'ULTRA',
  extraReview = false,
  workspace = false,
  pin?: string,
  initialReadOnlyProject = false,
) {
  const dir = mkdtempSync(join(tmpdir(), 'horae-ultra-resources-')),
    store = openStore(dir),
    artifacts = new ArtifactStore(dir);
  const id = randomUUID(),
    owner = { id, epoch: store.claimOwner(id, Date.now(), 60000) };
  const engine = new Engine(store, artifacts, owner),
    navigation = new NavigationAuthority(store, artifacts, owner);
  const resources = new ModelResourceAuthority(store, artifacts),
    approvals = new ApprovalAuthority(store, { task: (id) => engine.view(id).task });
  envs.push({ store, dir });
  resources.saveApi(
    {
      version: 2,
      id: 'api',
      revision: 1,
      label: 'Offline',
      provider: 'openai',
      endpoint: 'https://offline.example/v1',
      credentialRef: randomUUID(),
      credentialGeneration: 1,
      quotaGroupId: 'account',
      quota: { concurrency: 4 },
      enabled: true,
      deleted: false,
    },
    null,
  );
  for (const model of ['commander', 'commander-alt', 'large-a', 'large-b', 'small'])
    resources.saveModel({ id: model, apiConnectionId: 'api', model, maxOutputTokens: 1000 });
  for (const [role, models] of [
    ['COMMANDER', ['commander', 'commander-alt']],
    ['LARGE_EXECUTOR', ['large-a', 'large-b']],
    ['SMALL_EXECUTOR', ['small']],
  ] as const)
    resources.savePool({
      role,
      expectedRevision: 0,
      members: models.map((modelEntryId) => ({ modelEntryId })),
      defaultModelEntryId: models[0],
      strategy: role === 'LARGE_EXECUTOR' ? 'RANDOM' : 'FIXED',
    });
  if (workspace) {
    const file = artifacts.put('Original content\n'),
      createdAt = new Date().toISOString();
    const manifest = artifacts.put(
      canonicalJson({
        version: 1,
        kind: 'project-snapshot',
        policyVersion: 'project-readonly-v1',
        createdAt,
        consistency: 'per-file-capture',
        entries: [{ path: 'README.md', artifactHash: file.hash, size: file.size }],
        totalBytes: file.size,
        excludedCount: 0,
        partial: false,
        exclusions: [],
      }),
    );
    engine.projectRegister({
      id: 'snapshot',
      label: 'Offline working copy',
      manifestHash: manifest.hash,
      createdAt,
      fileCount: 1,
      totalBytes: file.size,
      excludedCount: 0,
      partial: false,
      policyVersion: 'project-readonly-v1',
    });
    const sourceRoot = initialReadOnlyProject ? join(dir, 'project') : dir;
    if (initialReadOnlyProject) {
      mkdirSync(sourceRoot);
      writeFileSync(join(sourceRoot, 'README.md'), 'Original content\n');
      store.putRecord('project-source', 'snapshot', { sourceRoot });
    }
    navigation.projectCreate({
      id: 'project',
      name: 'Offline project',
      roots: [{ id: 'source', label: 'Source', path: sourceRoot, snapshotId: 'snapshot' }],
      primaryRootId: 'source',
    });
    resources.savePreferences({ expectedRevision: 0, workspaceEdits: !initialReadOnlyProject });
  }
  const taskId = randomUUID(),
    input = {
      requestId: randomUUID(),
      taskId,
      goal: 'Deliver bounded work and preserve obligations',
      strategy,
      extraReview,
      autoReasoning: false,
      ...(pin ? { pinnedModelEntryId: pin } : {}),
      ...(workspace ? { projectId: 'project' } : {}),
      ...(initialReadOnlyProject ? { enableProjectEdits: true } : {}),
    };
  if (initialReadOnlyProject)
    store.putRecord('permission-state', taskId, {
      taskId,
      revision: 1,
      sandbox: 'read-only',
      approval: 'ask',
      updatedAt: new Date().toISOString(),
      dangerAcknowledgedAt: null,
    });
  const result = store.transaction(() =>
    createAndStartResourceTask(engine, navigation, input, approvals, resources),
  );
  return {
    dir,
    store,
    artifacts,
    engine,
    navigation,
    approvals,
    resources,
    owner,
    taskId,
    input,
    result,
  };
}
type Env = ReturnType<typeof setup>;
describe('desktop MCP mode defaults', () => {
  function open(e: Env, mode: DomainMode, selection?: InitialMcpGrant[]) {
    const taskId = randomUUID();
    const opened = decideResourceTaskOpen(
      e.store,
      e.engine,
      e.navigation,
      {
        ...e.input,
        requestId: randomUUID(),
        taskId,
        mode,
        useDefaultMcp: true,
        ...(selection ? { initialMcpGrants: selection } : {}),
      },
      e.approvals,
      e.resources,
      e.owner,
    );
    expect(opened).toHaveProperty('runId');
    return taskId;
  }
  function changeMode(e: Env, taskId: string, mode: DomainMode) {
    const before = e.engine.userGet({ taskId })!;
    if (before.run?.state === 'ACTIVE')
      e.engine.userPause({ taskId, expectedRevision: before.view.task.revision });
    handoffTaskModelResources(e.store, e.artifacts, e.engine, e.resources, {
      taskId,
      expectedRevision: e.engine.view(taskId).task.revision,
      modelEntryId: before.root.modelBinding.model,
      mode,
      reason: 'Use a different domain for this task.',
    });
  }
  function searchOnly(e: Env): InitialMcpGrant {
    const server = new McpRegistry(e.store, e.owner).read({ serverId: 'arxiv' })!;
    return {
      serverId: 'arxiv',
      serverRevision: server.revision,
      catalogHash: server.catalog!.catalogHash,
      allowedTools: ['search_papers'],
    };
  }
  function connect(registry: McpRegistry, serverId: 'github' | 'openalex') {
    const { config, revision } = registry.read({ serverId })!;
    const hash = (value: unknown) =>
      createHash('sha256').update(canonicalJson(value)).digest('hex');
    const catalog = {
      version: 1,
      serverId,
      serverInfo: { name: serverId, version: 'offline' },
      launchHash: hash(config),
      tools: config.permittedTools.map((name) => ({
        name,
        description: null,
        inputSchema: { type: 'object' },
        permitted: true,
      })),
    };
    registry.observe({
      serverId,
      expectedRevision: revision,
      observation: { status: 'READY', catalog: { ...catalog, catalogHash: hash(catalog) } },
    });
  }
  function context(e: Env, taskId: string) {
    const current = e.engine.userGet({ taskId })!;
    const next = e.engine.userNextTurn({
      id: randomUUID(),
      taskId,
      ownerEpoch: current.view.task.ownerEpoch,
      runId: current.run!.id,
    });
    return e.artifacts.read(next.turn!.contextArtifactHash).toString('utf8');
  }
  it('limits automatic scholarly grants to research and respects a disabled service', () => {
    const e = setup('SINGLE');
    expect(activeMcpBindings(e.store, open(e, 'general'))).toEqual([]);
    expect(activeMcpBindings(e.store, open(e, 'coding'))).toEqual([]);
    const taskId = open(e, 'research');
    expect(activeMcpBindings(e.store, taskId)).toMatchObject([{ serverId: 'arxiv' }]);
    const packet = context(e, taskId);
    expect(packet).toContain('paperWorkflow');
    expect(packet).toContain('search_library');
    expect(packet).not.toContain('search_works');
    new McpRegistry(e.store, e.owner).disable({ serverId: 'arxiv', expectedRevision: 1 });
    expect(activeMcpBindings(e.store, open(e, 'research'))).toEqual([]);
  });
  it('keeps explicit access in general but tailors research hints to the granted tools', () => {
    const e = setup('SINGLE');
    const taskId = open(e, 'general', [searchOnly(e)]);
    expect(activeMcpBindings(e.store, taskId)).toMatchObject([searchOnly(e)]);
    expect(context(e, taskId)).not.toContain('paperWorkflow');
    const packet = context(e, open(e, 'research', [searchOnly(e)]));
    expect(packet).toContain('paperWorkflow');
    expect(packet).toContain('search_papers');
    expect(packet).not.toContain('save_paper');
    expect(packet).not.toContain('read_skill');
  });
  it('keeps GitHub independent and advertises ready OpenAlex even if arXiv is disabled', () => {
    const e = setup('SINGLE');
    const registry = new McpRegistry(e.store, e.owner);
    connect(registry, 'github');
    connect(registry, 'openalex');
    registry.disable({ serverId: 'arxiv', expectedRevision: 1 });
    const coding = open(e, 'coding');
    const services = () => activeMcpBindings(e.store, coding).map((entry) => entry.serverId);
    expect(services()).toEqual(['github']);
    changeMode(e, coding, 'research');
    expect(services()).toEqual(['github', 'openalex']);
    changeMode(e, coding, 'general');
    expect(services()).toEqual(['github']);
    const packet = context(e, open(e, 'research'));
    expect(packet).toContain('search_works');
    expect(packet).not.toContain('search_papers');
  });
  it('restores only its own defaults and never overrides a manual revocation', () => {
    const e = setup('SINGLE');
    const taskId = open(e, 'general');
    changeMode(e, taskId, 'research');
    expect(activeMcpBindings(e.store, taskId)).toMatchObject([{ serverId: 'arxiv' }]);
    changeMode(e, taskId, 'coding');
    expect(activeMcpBindings(e.store, taskId)).toEqual([]);
    changeMode(e, taskId, 'research');
    expect(activeMcpBindings(e.store, taskId)).toMatchObject([{ serverId: 'arxiv' }]);
    new McpTaskGrants(e.store, e.owner, (id) => e.engine.view(id).task).change({
      action: 'revoke',
      taskId,
      serverId: 'arxiv',
      expectedGrantRevision: taskMcpGrants(e.store, taskId)[0]!.grantRevision,
    });
    changeMode(e, taskId, 'coding');
    changeMode(e, taskId, 'research');
    expect(activeMcpBindings(e.store, taskId)).toEqual([]);
  });
  it('preserves explicit selections and never opts existing tasks in during a handoff', () => {
    const e = setup('SINGLE');
    const explicit = open(e, 'research', [searchOnly(e)]);
    changeMode(e, explicit, 'general');
    expect(activeMcpBindings(e.store, explicit)).toMatchObject([searchOnly(e)]);
    const disabled = open(e, 'coding', []);
    changeMode(e, disabled, 'research');
    expect(activeMcpBindings(e.store, disabled)).toEqual([]);
    changeMode(e, e.taskId, 'research');
    expect(activeMcpBindings(e.store, e.taskId)).toEqual([]);
  });
  it('leaves manually narrowed grants unchanged and never re-grants a disabled service', () => {
    const e = setup('SINGLE');
    const taskId = open(e, 'research');
    const selection = searchOnly(e);
    new McpTaskGrants(e.store, e.owner, (id) => e.engine.view(id).task).change({
      ...selection,
      taskId,
      action: 'grant',
      expectedGrantRevision: taskMcpGrants(e.store, taskId)[0]!.grantRevision,
    });
    changeMode(e, taskId, 'coding');
    expect(activeMcpBindings(e.store, taskId)).toMatchObject([selection]);
    changeMode(e, taskId, 'research');
    expect(activeMcpBindings(e.store, taskId)).toMatchObject([selection]);
    const defaults = open(e, 'research');
    changeMode(e, defaults, 'general');
    new McpRegistry(e.store, e.owner).disable({ serverId: 'arxiv', expectedRevision: 1 });
    changeMode(e, defaults, 'research');
    expect(activeMcpBindings(e.store, defaults)).toEqual([]);
  });
});
function settleModel(
  e: Env,
  execution: ModelExecutionRecord,
  proposal: WorkProposal,
  scoped = true,
) {
  const lease = e.resources.credential(execution.config.id, execution.config.revision)!;
  if (
    e.engine.view(e.taskId).operations.find((o) => o.id === execution.operationId)?.status ===
    'ADMITTED'
  )
    e.engine.modelRelease({
      id: randomUUID(),
      taskId: e.taskId,
      ownerEpoch: e.engine.view(e.taskId).task.ownerEpoch,
      operationId: execution.operationId,
      credentialLease: {
        apiConnectionId: lease.apiConnectionId,
        credentialGeneration: lease.credentialGeneration,
        quotaGroupId: lease.quotaGroupId,
      },
    });
  const candidate = e.artifacts.put(canonicalJson(proposal)),
    stream = e.artifacts.put('Synthetic model evidence; no network call.');
  e.engine.modelResult(
    {
      id: randomUUID(),
      taskId: e.taskId,
      ownerEpoch: e.engine.view(e.taskId).task.ownerEpoch,
      operationId: execution.operationId,
      candidateArtifactHash: candidate.hash,
      streamArtifactHash: stream.hash,
    },
    {
      terminal: true,
      reason: 'complete',
      hasErrors: false,
      candidateArtifactHash: candidate.hash,
      responseArtifactHash: candidate.hash,
      streamArtifactHash: stream.hash,
      billing: {
        status: 'UNPRICED',
        costMicroUsd: null,
        unit: 'modelCalls',
        reason: 'PRICE_NOT_CONFIGURED',
        profileHash: execution.priceProfileHash,
      },
    },
  );
  if (scoped) e.engine.clusterObserve({ taskId: e.taskId, operationId: execution.operationId });
}
function registerKnowledge(e: Env) {
  const bytes = e.artifacts.put('Authorized local source evidence'),
    path = 'source.txt',
    createdAt = new Date().toISOString();
  const document = {
    id: createHash('sha256').update(path).digest('hex'),
    path,
    title: path,
    artifactHash: bytes.hash,
    size: bytes.size,
    mediaType: 'text/plain' as const,
    provenance: 'user-imported-text' as const,
    extractor: 'utf8-identity-v1' as const,
  };
  const generation = KnowledgeGenerationSchema.parse({
    version: 1,
    kind: 'knowledge-generation',
    collectionId: 'collection',
    label: 'Local source',
    createdAt,
    previousGenerationHash: null,
    sourceManifestHash: e.artifacts.put('{}').hash,
    consistency: 'per-file-capture',
    indexVersion: 'unicode-bm25-v1',
    documents: [document],
    totalBytes: bytes.size,
    excludedCount: 0,
    partial: false,
  });
  const generationHash = e.artifacts.put(canonicalJson(generation)).hash,
    catalog = expectedKnowledgeCatalog();
  e.engine.knowledgeRegister({
    summary: KnowledgeSummarySchema.parse({
      id: generation.collectionId,
      label: generation.label,
      generationHash,
      previousGenerationHash: null,
      createdAt,
      documentCount: 1,
      totalBytes: bytes.size,
      excludedCount: 0,
      partial: false,
      profile: catalog.profile,
    }),
    catalog,
  });
  return { document, collectionId: generation.collectionId, generationHash };
}
const view = (e: Env) => e.engine.userCluster({ taskId: e.taskId });
function action(e: Env, action: ClusterAction, scopeId = 'root', id = randomUUID()) {
  const v = view(e);
  return e.engine.userClusterAction({
    id,
    taskId: e.taskId,
    planId: v.plan!.id,
    ownerEpoch: e.engine.view(e.taskId).task.ownerEpoch,
    scopeId,
    scopeEpoch:
      scopeId === 'root' ? v.plan!.revision : v.scopes.find((s) => s.id === scopeId)!.epoch,
    action,
  });
}
const packet = {
  goal: 'Solve this bounded part',
  criterionIds: ['human-delivery'],
  acceptance: ['Provide checkable output'],
  facts: ['Known input'],
  obligations: ['Keep this unresolved obligation'],
  artifactHashes: [] as string[],
};
function spawn(e: Env, id = 'work', modelId?: string) {
  return action(e, {
    kind: 'spawn',
    scopeId: id,
    roleId: 'large-executor',
    packet,
    dependencies: [],
    ...(modelId ? { modelId } : {}),
  });
}
function next(e: Env, id = 'work') {
  const v = view(e),
    s = v.scopes.find((s) => s.id === id)!;
  return e.engine.clusterNext({
    id: randomUUID(),
    taskId: e.taskId,
    planId: v.plan!.id,
    ownerEpoch: e.engine.view(e.taskId).task.ownerEpoch,
    scopeId: id,
    scopeEpoch: s.epoch,
  });
}
function candidate(e: Env, id: string) {
  const s = e.store.getRecord<ClusterScope>('cluster-scope', id)!,
    artifactHash = e.artifacts.put(
      canonicalJson({
        version: 1,
        kind: 'candidate',
        message: 'Unverified scoped result',
        frontier: { summary: 'Done', nextSteps: [], unresolved: [] },
      }),
    ).hash;
  const updated: ClusterScope = {
    ...s,
    state: 'CANDIDATE',
    candidate: {
      artifactHash,
      operationId: randomUUID(),
      turnId: randomUUID(),
      scopeEpoch: s.epoch,
      workspaceRevisionHash: s.workspaceRevisionHash,
    },
  };
  e.store.putRecord('cluster-scope', s.id, updated);
  return artifactHash;
}

describe('resource-based Ultra authoritative admission', () => {
  it('asks for a concrete first-send edit on a real bound project without changing read-only permissions', () => {
    const e = setup('SINGLE', false, true, undefined, true);
    const { taskId, engine } = e;
    const state = () => engine.userGet({ taskId })!;
    const { ownerEpoch } = state().view.task;
    const { runId } = e.result;
    const nextRoot = () => engine.userNextTurn({ id: randomUUID(), taskId, ownerEpoch, runId });
    const release = () => engine.userToolNext({ id: randomUUID(), taskId, ownerEpoch });
    const workspace = state().workspace!;
    expect(workspace.rootPath).toBe(join(e.dir, 'project'));
    const before = engine.userPermissionGet({ taskId });
    expect(before).toMatchObject({ sandbox: 'read-only', approval: 'ask' });
    const first = nextRoot();
    expect(first.execution!.request.prompt).toContain('workspace.edit');
    settleModel(
      e,
      first.execution!,
      {
        version: 1,
        kind: 'tool',
        message: 'Create a separate file.',
        frontier: { summary: 'Write', nextSteps: [], unresolved: [] },
        tool: {
          name: 'workspace.edit',
          arguments: {
            expectedRevisionHash: workspace.revisionHash,
            edits: [{ op: 'create', path: 'report.tex', expectedHash: null, content: 'New text' }],
          },
        },
      },
      false,
    );
    expect(release().released).toBe(false);
    const approvals = engine.userApprovalList({ taskId });
    expect(approvals.pendingCount).toBe(1);
    const request = approvals.requests[0]!;
    expect(request.descriptor).toMatchObject({
      scopeId: 'root',
      runId,
      resourceRevisionHash: workspace.revisionHash,
    });
    const file = join(workspace.rootPath!, 'report.tex');
    expect(existsSync(file)).toBe(false);
    expect(state().run).toMatchObject({ state: 'PAUSED', reason: 'WAITING_APPROVAL' });
    const feedback = 'Please keep the project unchanged.';
    const result = engine.userApprovalDecide({
      taskId,
      approvalId: request.id,
      expectedPolicyRevision: approvals.policy.revision,
      decision: 'DENY',
      reason: feedback,
    });
    expect(result.resume?.runId).toBe(runId);
    expect(release().request?.reason).toBe('APPROVAL_DENIED');
    expect(nextRoot().execution!.request.prompt).toContain(feedback);
    expect(engine.userPermissionGet({ taskId })).toEqual(before);
    expect(existsSync(file)).toBe(false);
    expect(state().workspace!.sequence).toBe(0);
  });
  it.each(['APPROVE', 'DENY', 'never'] as const)(
    'holds scoped edits at the read-only boundary even under legacy AUTO (%s)',
    (decision) => {
      const e = setup('ULTRA', false, true);
      const { taskId, engine } = e;
      const policy = engine.userApprovalConfigure({
        taskId,
        expectedRevision: engine.view(taskId).task.revision,
        expectedPolicyRevision: engine.userApprovalList({ taskId }).policy.revision,
        mode: 'AUTO',
      });
      engine.userSetPermission({
        taskId,
        expectedRevision: 0,
        sandbox: 'read-only',
        approval: decision === 'never' ? 'never' : 'ask',
      });
      spawn(e);
      const before = view(e).scopes[0]!.workspaceRevisionHash!;
      const root = engine.userGet({ taskId })!.workspace!.revisionHash;
      settleModel(e, next(e).execution!, {
        version: 1,
        kind: 'tool',
        message: 'Propose a scoped edit.',
        frontier: { summary: 'Local edit', nextSteps: [], unresolved: [] },
        tool: {
          name: 'workspace.edit',
          arguments: {
            expectedRevisionHash: before,
            edits: [
              { op: 'create', path: 'approval.txt', expectedHash: null, content: 'Scoped edit' },
            ],
          },
        },
      });
      const scope = () => view(e).scopes[0]!;
      const approvals = () => engine.userApprovalList({ taskId });
      expect(scope().workspaceRevisionHash).toBe(before);
      if (decision === 'never') {
        expect(scope()).toMatchObject({ state: 'BLOCKED', reason: 'SANDBOX_DENIED' });
        expect(approvals().requests).toHaveLength(0);
      } else {
        expect(scope()).toMatchObject({ state: 'WAITING', reason: 'APPROVAL_REQUIRED' });
        expect(approvals().pendingCount).toBe(1);
        const request = approvals().requests[0]!;
        expect(request.descriptor).toMatchObject({
          scopeId: 'work',
          resourceRevisionHash: before,
          actionId: scope().pendingToolRequestId,
        });
        const input = {
          taskId,
          approvalId: request.id,
          expectedPolicyRevision: policy.revision,
          decision,
          reason: 'Review this exact scope and change.',
        };
        expect(engine.userApprovalDecide(input).resume?.runId).toBe(request.descriptor.runId);
        if (decision === 'APPROVE') {
          expect(scope().state).toBe('READY');
          next(e);
          expect(scope().workspaceRevisionHash).not.toBe(before);
        } else {
          expect(scope().workspaceRevisionHash).toBe(before);
          expect(scope().reason).toBe('APPROVAL_DENIED');
        }
        const settled = scope().workspaceRevisionHash;
        engine.userApprovalDecide(input);
        expect(scope().workspaceRevisionHash).toBe(settled);
        expect(scope().pendingToolRequestId).toBeNull();
        expect(approvals().requests.map((r) => r.status)).toEqual([
          decision === 'APPROVE' ? 'RELEASED' : 'DENIED',
        ]);
      }
      expect(engine.userGet({ taskId })!.workspace!.revisionHash).toBe(root);
    },
  );
  it.each(['SINGLE', 'ULTRA'] as const)(
    'controls %s with exact runtime identity and an idempotent pause receipt',
    (strategy) => {
      const e = setup(strategy),
        before = e.engine.userGet({ taskId: e.taskId })!,
        binding = before.runtime!.binding;
      const runtime = {
        taskId: binding.taskId,
        architecture: binding.architecture,
        implementationVersion: binding.implementationVersion,
        generation: binding.generation,
      };
      const pause = {
        commandId: randomUUID(),
        runtime,
        expectedTaskRevision: before.view.task.revision,
        expectedBindingRevision: binding.revision,
        action: 'pause',
      };
      const paused = e.engine.runtimeControl(pause);
      expect(e.engine.runtimeControl(pause)).toEqual(paused);
      expect(e.engine.userGet({ taskId: e.taskId })!.run!.state).toBe('PAUSED');
      expect(e.engine.view(e.taskId).budget).toEqual(before.view.budget);
      expect(() =>
        e.engine.runtimeControl({
          ...pause,
          commandId: randomUUID(),
          expectedTaskRevision: paused.task.revision,
          runtime: { ...runtime, generation: runtime.generation + 1 },
        }),
      ).toThrow('another runtime generation');
      e.engine.runtimeControl({
        commandId: randomUUID(),
        runtime,
        expectedTaskRevision: paused.task.revision,
        expectedBindingRevision: binding.revision,
        action: 'resume',
        runId: before.run!.id,
      });
      expect(e.engine.userGet({ taskId: e.taskId })!.run!.state).toBe('ACTIVE');
    },
  );

  it('starts the chosen pair before the first root turn and rolls back missing initial reasoning models', () => {
    const e = setup('SINGLE');
    const open = (taskId: string, bModelEntryId: string) =>
      decideResourceTaskOpen(
        e.store,
        e.engine,
        e.navigation,
        {
          ...e.input,
          taskId,
          requestId: randomUUID(),
          initialReasoning: { kind: 'BILATERAL_DIALOGUE', aModelEntryId: 'small', bModelEntryId },
        },
        e.approvals,
        e.resources,
        e.owner,
      );
    const missing = randomUUID();
    expect(open(missing, 'large-a')).toMatchObject({
      kind: 'user-open-refusal',
      code: 'ROLE_POOL_UNAVAILABLE',
    });
    expect(e.engine.userGet({ taskId: missing })).toBeNull();
    e.resources.savePool({
      role: 'REASONING',
      expectedRevision: 0,
      members: [{ modelEntryId: 'small' }, { modelEntryId: 'large-a' }],
    });
    const blocked = randomUUID();
    expect(open(blocked, 'commander')).toMatchObject({
      kind: 'user-open-refusal',
      code: 'LOCKED_MODEL_UNAVAILABLE',
    });
    expect(e.resources.snapshot(blocked)).toBeNull();
    const taskId = randomUUID();
    const result = open(taskId, 'large-a');
    expect(result).toHaveProperty('runId');
    const { total, units } = e.engine.userReasoningList({ taskId });
    expect(total).toBe(1);
    const { unit } = e.engine.userReasoningGet({ taskId, workUnitId: units[0]!.workUnitId });
    expect(unit.dialogue?.slots.A.modelBinding.model).toBe('small');
    expect(unit.dialogue?.slots.B.modelBinding.model).toBe('large-a');
    expect(unit.origin).toBe('MANUAL');
    expect(e.engine.view(taskId).operations).toHaveLength(0);
  });
  it('pins the Ultra commander without constraining executor pool assignment', () => {
    const e = setup('ULTRA', false, false, 'commander-alt');
    expect(e.engine.userGet({ taskId: e.taskId })!.root.modelBinding.model).toBe('commander-alt');
    spawn(e, 'executor', 'large-a');
    expect(view(e).scopes[0]!.slot.modelBinding.model).toBe('large-a');
  });
  it('rejects an Ultra root pin outside its commander pool', () => {
    expect(() => setup('ULTRA', false, false, 'large-a')).toThrow('LOCKED_MODEL_UNAVAILABLE');
  });
  it('starts a single executor without a cluster or credential duplication', () => {
    const e = setup('SINGLE');
    expect(view(e).plan).toBeNull();
    expect(['large-a', 'large-b']).toContain(
      e.engine.userGet({ taskId: e.taskId })!.root.modelBinding.model,
    );
    expect(e.resources.catalog().connections).toHaveLength(1);
    expect(e.engine.view(e.taskId).operations).toHaveLength(0);
    expect(
      e.resources.snapshot(e.taskId)!.pools.find((p) => p.role === 'CONTEXT')!.members,
    ).toEqual([]);
  });
  it('creates an actual commander root and bounded non-spawning executor roles', () => {
    const e = setup(),
      v = view(e);
    expect(e.engine.userGet({ taskId: e.taskId })!.root.modelBinding.model).toBe('commander');
    expect(v.plan).toMatchObject({
      strategy: 'ULTRA',
      maxDepth: 1,
      resourcePolicy: { version: 2 },
    });
    expect(v.plan!.roles.every((role) => !role.canSpawn && role.resourcePool)).toBe(true);
    spawn(e, 'work', 'large-b');
    expect(view(e).scopes[0]!.slot.modelBinding.model).toBe('large-b');
    expect(() =>
      action(
        e,
        { kind: 'spawn', scopeId: 'nested', roleId: 'small-executor', packet, dependencies: [] },
        'work',
      ),
    ).toThrow(/commander/);
  });
  it('persists one random binding across replay, reconstruction and issued turns', () => {
    const e = setup(),
      id = randomUUID(),
      a = {
        kind: 'spawn' as const,
        scopeId: 'work',
        roleId: 'large-executor',
        packet,
        dependencies: [],
      };
    action(e, a, 'root', id);
    const before = view(e).scopes[0]!;
    action(e, a, 'root', id);
    e.engine = new Engine(e.store, e.artifacts, e.owner);
    const issued = next(e);
    expect(issued.execution!.binding).toEqual(before.slot.modelBinding);
    expect(view(e).scopes[0]!.routeDecisionId).toBe(before.routeDecisionId);
    expect(e.store.listRecords('resource-route')).toHaveLength(2);
  });
  it('rejects a commander-selected model outside the task pool without creating a scope', () => {
    const e = setup();
    expect(() => spawn(e, 'bad', 'commander')).toThrow(/LOCKED_MODEL_UNAVAILABLE/);
    expect(view(e).scopes).toEqual([]);
    expect(e.engine.view(e.taskId).operations).toEqual([]);
  });
  it('keeps new pool members outside an already frozen task', () => {
    const e = setup();
    e.resources.saveModel({ id: 'later', apiConnectionId: 'api', model: 'later' });
    const old = e.resources.pool('LARGE_EXECUTOR');
    e.resources.savePool({
      role: old.role,
      strategy: old.strategy,
      defaultModelEntryId: old.defaultModelEntryId,
      expectedRevision: old.revision,
      members: [...old.members, { modelEntryId: 'later' }],
    });
    expect(() => spawn(e, 'late-work', 'later')).toThrow(/LOCKED_MODEL_UNAVAILABLE/);
  });
  it('requires a complete current checkpoint and freezes the new epoch binding', () => {
    const e = setup();
    spawn(e, 'work', 'large-a');
    expect(() =>
      action(e, {
        kind: 'handoff',
        target: 'work',
        roleId: 'large-executor',
        checkpoint: 'Only a summary',
      }),
    ).toThrow(/structured/);
    const checkpoint = {
      version: 1 as const,
      summary: 'Continue bounded work',
      facts: ['Known input'],
      obligations: [],
      nextSteps: ['Finish remaining work'],
      artifactHashes: [],
      sourceScopeEpoch: 1,
      workspaceRevisionHash: null,
    };
    expect(() =>
      action(e, {
        kind: 'handoff',
        target: 'work',
        roleId: 'large-executor',
        modelId: 'large-b',
        checkpoint,
      }),
    ).toThrow(/omit/);
    action(e, {
      kind: 'handoff',
      target: 'work',
      roleId: 'large-executor',
      modelId: 'large-b',
      checkpoint: { ...checkpoint, obligations: packet.obligations },
    });
    const s = view(e).scopes[0]!;
    expect(s).toMatchObject({
      epoch: 2,
      canSpawn: false,
      frontier: { unresolved: packet.obligations, nextSteps: checkpoint.nextSteps },
    });
    expect(s.slot.modelBinding.model).toBe('large-b');
    expect(JSON.parse(e.artifacts.read(s.handoffCheckpointHash!).toString())).toMatchObject({
      previous: { epoch: 1 },
      next: { epoch: 2 },
    });
    expect(next(e).execution!.binding.model).toBe('large-b');
  });
  it('will not hand off an admitted or unknown operation', () => {
    const e = setup();
    spawn(e);
    const issued = next(e);
    expect(issued.execution).not.toBeNull();
    expect(() =>
      action(e, {
        kind: 'handoff',
        target: 'work',
        roleId: 'large-executor',
        checkpoint: {
          version: 1,
          summary: 'Switch',
          facts: [],
          obligations: packet.obligations,
          nextSteps: [],
          artifactHashes: [],
          sourceScopeEpoch: 1,
          workspaceRevisionHash: null,
        },
      }),
    ).toThrow(/Reconcile/);
    expect(view(e).scopes[0]!.epoch).toBe(1);
  });
  it('includes the exact worker candidate immediately with an old extra-review preference', () => {
    const e = setup('ULTRA', true);
    spawn(e);
    const artifactHash = candidate(e, 'work');
    action(e, {
      kind: 'merge',
      scopeId: 'work',
      candidateArtifactHash: artifactHash,
      disposition: 'INCLUDE',
      reason: 'Integrate',
    });
    expect(view(e).scopes.find((s) => s.id === 'work')!.resolution!.disposition).toBe('INCLUDE');
    expect(view(e).scopes.map((s) => s.id)).toEqual(['work']);
  });
  it('rolls back resource snapshot and task creation on project version refusal', () => {
    const e = setup('SINGLE'),
      taskId = randomUUID();
    const result = decideResourceTaskOpen(
      e.store,
      e.engine,
      e.navigation,
      { ...e.input, taskId, requestId: randomUUID(), projectId: 'missing', projectRevision: 2 },
      e.approvals,
      e.resources,
      e.owner,
    );
    expect(result).toMatchObject({ kind: 'user-open-refusal', code: 'PROJECT_NOT_FOUND' });
    expect(e.resources.snapshot(taskId)).toBeNull();
    expect(e.engine.userGet({ taskId })).toBeNull();
  });
  it('preserves legacy schema semantics while rejecting recursive V2 configuration', () => {
    const e = setup(),
      p = view(e).plan!;
    const input = {
      taskId: e.taskId,
      expectedRevision: 1,
      strategy: 'ULTRA',
      roles: p.roles.map(({ slot, ...r }) => ({
        ...r,
        model: {
          connectionId: slot.modelBinding.connectionId,
          connectionRevision: 1,
          priceProfile: slot.priceProfile,
          maxOutputTokens: slot.maxOutputTokens,
        },
        canSpawn: true,
      })),
      maxDepth: 2,
      reason: 'Historical permissions',
    };
    expect(ConfigureUserClusterInputSchema.safeParse(input).success).toBe(true);
    expect(
      ConfigureUserClusterInputSchema.safeParse({ ...input, resourcePolicy: p.resourcePolicy })
        .success,
    ).toBe(false);
  });
  it('ignores extra review stored by a previous single-executor client', () => {
    const e = setup('SINGLE', true),
      current = e.engine.userGet({ taskId: e.taskId })!;
    expect(current.collaboration).toBeNull();
    expect(e.resources.catalog().connections).toHaveLength(1);
    expect(e.engine.view(e.taskId).operations).toHaveLength(0);
  });
  it('requires a large execution pool for new Ultra tasks even with a small pool present', () => {
    const e = setup('SINGLE'),
      pool = e.resources.pool('LARGE_EXECUTOR');
    e.resources.savePool({ role: 'LARGE_EXECUTOR', expectedRevision: pool.revision, members: [] });
    const taskId = randomUUID();
    expect(() =>
      e.store.transaction(() =>
        createAndStartResourceTask(
          e.engine,
          e.navigation,
          { ...e.input, taskId, requestId: randomUUID(), strategy: 'ULTRA' },
          e.approvals,
          e.resources,
        ),
      ),
    ).toThrow(/large executor/);
    expect(e.engine.userGet({ taskId })).toBeNull();
  });
  it('waits only the requesting scope and rejects stale clear operations', () => {
    const e = setup();
    spawn(e, 'waiting');
    spawn(e, 'other');
    const authority = (e.engine as unknown as { clusters(): ClusterAuthority }).clusters(),
      consumer = authority.reasoningConsumer(e.taskId, 'waiting')!.consumer;
    authority.setReasoningWait(e.taskId, consumer, 'reasoning-one');
    expect(next(e, 'waiting').reason).toBe('WAITING_REASONING');
    expect(next(e, 'other').execution).not.toBeNull();
    authority.setReasoningWait(e.taskId, consumer, null, 'old-unit');
    expect(view(e).scopes.find((s) => s.id === 'waiting')!.reasoningWait!.workUnitId).toBe(
      'reasoning-one',
    );
    const proposal = {
        version: 1 as const,
        kind: 'progress' as const,
        message: 'A conditional advisory is available',
        frontier: {
          summary: 'Check the advisory against evidence',
          nextSteps: ['Verify assumptions'],
          unresolved: packet.obligations,
        },
      },
      hash = e.artifacts.put(canonicalJson(proposal)).hash;
    authority.acceptReasoningResponse(e.taskId, consumer, 'reasoning-one', proposal, hash);
    authority.setReasoningWait(e.taskId, consumer, null, 'reasoning-one');
    const current = view(e).scopes.find((s) => s.id === 'waiting')!;
    expect(current.state).toBe('READY');
    expect(current.candidate).toBeNull();
    expect(current.frontier!.unresolved).toEqual(packet.obligations);
  });
  it('refreshes future candidates only while paused and preserves existing bindings', () => {
    const e = setup();
    spawn(e, 'bound', 'large-a');
    const oldScope = view(e).scopes[0]!,
      rootBinding = e.engine.userGet({ taskId: e.taskId })!.root.modelBinding;
    expect(() =>
      refreshTaskModelResources(e.store, e.artifacts, e.engine, e.resources, {
        taskId: e.taskId,
        expectedRevision: e.engine.view(e.taskId).task.revision,
        expectedResourcesRevision: e.resources.catalog().revision,
      }),
    ).toThrow(/Pause/);
    e.resources.saveModel({ id: 'later', apiConnectionId: 'api', model: 'later' });
    const pool = e.resources.pool('LARGE_EXECUTOR');
    e.resources.savePool({
      role: pool.role,
      expectedRevision: pool.revision,
      members: [...pool.members, { modelEntryId: 'later' }],
    });
    e.engine.userPause({
      taskId: e.taskId,
      expectedRevision: e.engine.view(e.taskId).task.revision,
    });
    const result = refreshTaskModelResources(e.store, e.artifacts, e.engine, e.resources, {
      taskId: e.taskId,
      expectedRevision: e.engine.view(e.taskId).task.revision,
      expectedResourcesRevision: e.resources.catalog().revision,
    });
    expect(result.snapshot.revision).toBe(2);
    expect(
      result.snapshot.pools
        .find((p) => p.role === 'LARGE_EXECUTOR')!
        .members.some((m) => m.modelEntryId === 'later'),
    ).toBe(true);
    expect(e.engine.userGet({ taskId: e.taskId })!.root.modelBinding).toEqual(rootBinding);
    expect(view(e).scopes[0]!.slot).toEqual(oldScope.slot);
    expect(view(e).plan!.resourcePolicy!.snapshotId).toBe(result.snapshot.artifactHash);
  });
  it('hands a single root to an explicit frozen member and blocks the legacy bypass', () => {
    const e = setup('SINGLE'),
      old = e.engine.userGet({ taskId: e.taskId })!;
    e.engine.userPause({
      taskId: e.taskId,
      expectedRevision: e.engine.view(e.taskId).task.revision,
    });
    expect(() =>
      e.engine.userMigrate({
        taskId: e.taskId,
        expectedRevision: e.engine.view(e.taskId).task.revision,
        mode: 'general',
        connectionId: old.root.modelBinding.connectionId,
        connectionRevision: old.root.modelBinding.connectionRevision,
        priceProfile: old.root.priceProfile,
        maxOutputTokens: old.root.maxOutputTokens,
        reason: 'Bypass resource routing',
      }),
    ).toThrow(/resource handoff/);
    const modelEntryId = old.root.modelBinding.model === 'large-a' ? 'large-b' : 'large-a';
    handoffTaskModelResources(e.store, e.artifacts, e.engine, e.resources, {
      taskId: e.taskId,
      expectedRevision: e.engine.view(e.taskId).task.revision,
      modelEntryId,
      reason: 'Explicit model replacement at a quiescent boundary',
    });
    const current = e.engine.userGet({ taskId: e.taskId })!;
    expect(current.root.modelBinding).toMatchObject({ model: modelEntryId, revision: 2 });
    expect(current.root.goal).toBe(old.root.goal);
    expect(current.run).toBeNull();
    expect(current.handoff).not.toBeNull();
    expect(e.store.listRecords('resource-root-handoff')).toHaveLength(1);
  });
  it('replaces a settled Ultra commander without changing old scope history', () => {
    const e = setup();
    spawn(e);
    const artifactHash = candidate(e, 'work');
    action(e, {
      kind: 'merge',
      scopeId: 'work',
      candidateArtifactHash: artifactHash,
      disposition: 'INCLUDE',
      reason: 'Reviewed local result',
    });
    e.engine.userPause({
      taskId: e.taskId,
      expectedRevision: e.engine.view(e.taskId).task.revision,
    });
    const before = view(e),
      oldScope = e.store.getRecord<ClusterScope>('cluster-scope', before.scopes[0]!.id)!,
      authority = (e.engine as unknown as { clusters(): ClusterAuthority }).clusters();
    expect(authority.reasoningConsumer(e.taskId, oldScope.id)).not.toBeNull();
    handoffTaskModelResources(e.store, e.artifacts, e.engine, e.resources, {
      taskId: e.taskId,
      expectedRevision: e.engine.view(e.taskId).task.revision,
      modelEntryId: 'commander-alt',
      reason: 'Transfer command after completed work',
    });
    const current = view(e);
    expect(current.plan!.id).not.toBe(before.plan!.id);
    expect(current.plan!.primary.modelBinding.model).toBe('commander-alt');
    expect(current.plan!.resourcePolicy!.version).toBe(2);
    expect(e.store.getRecord('cluster-scope', oldScope.id)).toEqual(oldScope);
    expect(authority.reasoningConsumer(e.taskId, oldScope.id)).toBeNull();
    expect(authority.reasoningConsumer(e.taskId, 'unknown-historical-scope')).toBeNull();
    expect(current.scopes).toEqual([]);
    expect(e.engine.userGet({ taskId: e.taskId })!.run).toBeNull();
  });
  it('hands the same resource model across domains without duplicating task resources or authority', () => {
    const e = setup('SINGLE', false, true),
      before = e.engine.userGet({ taskId: e.taskId })!,
      snapshot = e.resources.snapshot(e.taskId)!,
      catalog = e.resources.catalog();
    e.engine.userPause({ taskId: e.taskId, expectedRevision: before.view.task.revision });
    handoffTaskModelResources(e.store, e.artifacts, e.engine, e.resources, {
      taskId: e.taskId,
      expectedRevision: e.engine.view(e.taskId).task.revision,
      modelEntryId: before.root.modelBinding.model,
      mode: 'coding',
      reason: 'Move this same task into the coding domain.',
    });
    const after = e.engine.userGet({ taskId: e.taskId })!;
    expect(after.view.task.id).toBe(e.taskId);
    expect(after.view.task.mode).toBe('coding');
    expect(after.root.goal).toBe(before.root.goal);
    expect(after.root.modelBinding.connectionId).toBe(before.root.modelBinding.connectionId);
    expect(after.view.task.allowedCapabilities).toEqual(before.view.task.allowedCapabilities);
    expect(after.workspace!.revisionHash).toBe(before.workspace!.revisionHash);
    expect(e.resources.snapshot(e.taskId)).toEqual(snapshot);
    expect(e.resources.catalog()).toEqual(catalog);
    expect(after.handoff).not.toBeNull();
    expect(after.run).toBeNull();
  });
  it('rejects commander replacement while a paused executor still owns work', () => {
    const e = setup();
    spawn(e);
    e.engine.userPause({
      taskId: e.taskId,
      expectedRevision: e.engine.view(e.taskId).task.revision,
    });
    expect(() =>
      handoffTaskModelResources(e.store, e.artifacts, e.engine, e.resources, {
        taskId: e.taskId,
        expectedRevision: e.engine.view(e.taskId).task.revision,
        modelEntryId: 'commander-alt',
        reason: 'Cannot abandon work',
      }),
    ).toThrow(/all execution scopes/);
    expect(e.engine.userGet({ taskId: e.taskId })!.root.modelBinding.model).toBe('commander');
    expect(e.store.listRecords('resource-root-handoff')).toEqual([]);
  });
  it('rejects legacy strategy and arbitrary reviewer entry points on resource tasks', () => {
    const e = setup(),
      original = view(e).plan!;
    e.engine.userPause({
      taskId: e.taskId,
      expectedRevision: e.engine.view(e.taskId).task.revision,
    });
    const fence = {
      taskId: e.taskId,
      expectedRevision: e.engine.view(e.taskId).task.revision,
      reason: 'Old interface cannot alter the new strategy',
    };
    expect(() => e.engine.userClusterDisable(fence)).toThrow(/frozen/);
    expect(e.engine).not.toHaveProperty('userCollaborationDisable');
    const slot = original.roles[0]!.slot,
      model = {
        connectionId: slot.modelBinding.connectionId,
        connectionRevision: slot.modelBinding.connectionRevision,
        priceProfile: slot.priceProfile,
        maxOutputTokens: slot.maxOutputTokens,
      };
    expect(e.engine).not.toHaveProperty('userCollaborationConfigure');
    expect(() =>
      e.engine.userClusterConfigure({
        ...fence,
        strategy: 'DELEGATED',
        roles: [{ id: 'old-role', label: 'Old mode', model }],
      }),
    ).toThrow(/frozen/);
    expect(view(e).plan!.id).toBe(original.id);
  });
  it('rebuilds future work on explicit workspace revoke and enable without expanding old scopes', () => {
    const e = setup('ULTRA', false, true);
    spawn(e, 'old-work');
    const old = view(e).scopes[0]!,
      workspace = e.engine.userGet({ taskId: e.taskId })!.workspace!;
    e.engine.userRevokeWorkspace({
      taskId: e.taskId,
      expectedRevision: e.engine.view(e.taskId).task.revision,
      expectedAuthorizationVersion: e.engine.view(e.taskId).task.authorizationVersion,
      workspaceId: workspace.id,
    });
    expect(view(e).plan!.state).toBe('PAUSED');
    expect(
      view(e).plan!.roles.every(
        (role) =>
          role.writePaths.length === 0 &&
          role.allowedTools.every((name) => !name.startsWith('workspace.')),
      ),
    ).toBe(true);
    expect(e.store.getRecord<ClusterScope>('cluster-scope', old.id)!.allowedTools).toEqual(
      old.allowedTools,
    );
    e.engine.userStart({
      taskId: e.taskId,
      expectedRevision: e.engine.view(e.taskId).task.revision,
      maxSteps: 40,
    });
    spawn(e, 'read-only');
    const readOnly = view(e).scopes[0]!;
    expect(readOnly.allowedTools).not.toContain('workspace.edit');
    e.engine.userEnableWorkspace({
      taskId: e.taskId,
      expectedRevision: e.engine.view(e.taskId).task.revision,
    });
    expect(view(e).plan!.state).toBe('PAUSED');
    expect(
      view(e).plan!.roles.every(
        (role) => role.writePaths.includes('.') && role.allowedTools.includes('workspace.edit'),
      ),
    ).toBe(true);
    expect(e.store.getRecord<ClusterScope>('cluster-scope', readOnly.id)!.allowedTools).toEqual(
      readOnly.allowedTools,
    );
    e.engine.userApprovalConfigure({
      taskId: e.taskId,
      expectedRevision: e.engine.view(e.taskId).task.revision,
      expectedPolicyRevision: e.engine.userApprovalList({ taskId: e.taskId }).policy.revision,
      mode: 'AUTO',
    });
    e.engine.userStart({
      taskId: e.taskId,
      expectedRevision: e.engine.view(e.taskId).task.revision,
      maxSteps: 40,
    });
    spawn(e, 'editor');
    const editor = view(e).scopes[0]!;
    settleModel(e, next(e, 'editor').execution!, {
      version: 1,
      kind: 'tool',
      message: 'Write the explicitly authorized working copy.',
      frontier: { summary: 'Local edit', nextSteps: [], unresolved: [] },
      tool: {
        name: 'workspace.edit',
        arguments: {
          expectedRevisionHash: editor.workspaceRevisionHash!,
          edits: [
            { op: 'create', path: 'authorized.txt', expectedHash: null, content: 'Scoped edit' },
          ],
        },
      },
    });
    expect(view(e).scopes[0]!.workspaceRevisionHash).not.toBe(editor.workspaceRevisionHash);
    expect(e.engine.userGet({ taskId: e.taskId })!.workspace!.revisionHash).toBe(
      workspace.revisionHash,
    );
  });
  it('rebuilds future knowledge access after explicit grant and revoke while preserving old read provenance', async () => {
    const e = setup(),
      source = registerKnowledge(e);
    spawn(e, 'before-knowledge');
    const before = view(e).scopes[0]!;
    e.engine.userBindKnowledge({
      taskId: e.taskId,
      expectedRevision: e.engine.view(e.taskId).task.revision,
      collectionId: source.collectionId,
      generationHash: source.generationHash,
    });
    expect(view(e).plan!.state).toBe('PAUSED');
    expect(e.store.getRecord<ClusterScope>('cluster-scope', before.id)!.allowedTools).toEqual(
      before.allowedTools,
    );
    e.engine.userStart({
      taskId: e.taskId,
      expectedRevision: e.engine.view(e.taskId).task.revision,
      maxSteps: 40,
    });
    spawn(e, 'reader');
    const reader = view(e).scopes[0]!,
      readerPlan = view(e).plan!;
    settleModel(e, next(e, 'reader').execution!, {
      version: 1,
      kind: 'tool',
      message: 'Read the authorized local source.',
      frontier: { summary: 'Collect evidence', nextSteps: [], unresolved: [] },
      knowledgeTarget: { collectionId: source.collectionId, generationHash: source.generationHash },
      tool: {
        name: 'knowledge.read',
        arguments: { documentId: source.document.id, offsetBytes: 0, maxBytes: 4096 },
      },
    });
    const queued = next(e, 'reader');
    const released = e.engine.userToolNext({
      id: randomUUID(),
      taskId: e.taskId,
      ownerEpoch: e.engine.view(e.taskId).task.ownerEpoch,
      scope: {
        planId: readerPlan.id,
        scopeId: reader.id,
        scopeEpoch: reader.epoch,
        requestId: queued.knowledgeToolRequestId!,
      },
    });
    expect(released.released).toBe(true);
    const descriptor = released.descriptor!;
    if (!('knowledge' in descriptor)) throw new Error('Expected a scoped knowledge descriptor');
    const result = await executeKnowledgeTool(e.dir, descriptor.knowledge, descriptor.call),
      resultArtifact = e.artifacts.put(canonicalJson(result));
    const receipt = e.artifacts.put(
      canonicalJson(
        KnowledgeToolReceiptSchema.parse({
          version: 1,
          executorVersion: 'builtin-knowledge-mcp-v1',
          requestId: descriptor.requestId,
          attemptId: descriptor.attemptId,
          argsHash: descriptor.argsHash,
          knowledge: descriptor.knowledge,
          resultArtifactHash: resultArtifact.hash,
        }),
      ),
    );
    e.engine.userToolResult({
      id: randomUUID(),
      taskId: e.taskId,
      ownerEpoch: e.engine.view(e.taskId).task.ownerEpoch,
      requestId: descriptor.requestId,
      receiptArtifactHash: receipt.hash,
    });
    expect(e.artifacts.read(resultArtifact.hash).toString('utf8')).toContain(
      'Authorized local source evidence',
    );
    e.engine.userRevokeKnowledge({
      taskId: e.taskId,
      expectedRevision: e.engine.view(e.taskId).task.revision,
      expectedAuthorizationVersion: e.engine.view(e.taskId).task.authorizationVersion,
    });
    expect(view(e).plan!.state).toBe('PAUSED');
    expect(
      view(e).plan!.roles.every((role) =>
        role.allowedTools.every((name) => !name.startsWith('knowledge.')),
      ),
    ).toBe(true);
    expect(e.store.getRecord<ClusterScope>('cluster-scope', reader.id)!.allowedTools).toEqual(
      reader.allowedTools,
    );
    expect(e.artifacts.read(receipt.hash).toString('utf8')).toContain(resultArtifact.hash);
    e.engine.userStart({
      taskId: e.taskId,
      expectedRevision: e.engine.view(e.taskId).task.revision,
      maxSteps: 40,
    });
    spawn(e, 'after-knowledge');
    const current = next(e, 'after-knowledge');
    expect(current.execution).not.toBeNull();
    expect(current.scope!.allowedTools).not.toContain('knowledge.read');
    expect(current.execution!.request.prompt).not.toContain('Authorized local source evidence');
  });
  it('authorizes execution only for future Ultra scopes and preserves isolated run/log gates', () => {
    const e = setup('ULTRA', false, true);
    spawn(e, 'before');
    const oldPlan = view(e).plan!,
      oldScope = view(e).scopes[0]!;
    const runProposal = (revision: string): WorkProposal => ({
      version: 1,
      kind: 'tool',
      message: 'Run the scoped test.',
      frontier: { summary: 'Observe exact execution', nextSteps: [], unresolved: [] },
      tool: {
        name: 'workspace.run',
        arguments: { expectedRevisionHash: revision, argv: ['node', '--version'], timeoutMs: 1000 },
      },
    });
    settleModel(e, next(e, 'before').execution!, runProposal(oldScope.workspaceRevisionHash!));
    expect(view(e).scopes[0]!.reason).toBe('CLUSTER_TOOL_DENIED');
    expect(e.store.listRecords('execution-job')).toEqual([]);
    e.engine.executionEnvironmentRegister({
      status: 'AVAILABLE',
      reasonCode: 'READY',
      reason: 'Synthetic isolation fixture, no container launched.',
      checkedAt: new Date().toISOString(),
      environment: EXECUTION_ENVIRONMENT,
      engineVersion: 'test',
      apiVersion: '1.51',
    });
    e.engine.userEnableExecution({
      taskId: e.taskId,
      expectedRevision: e.engine.view(e.taskId).task.revision,
      environmentId: EXECUTION_ENVIRONMENT.id,
      environmentRevision: EXECUTION_ENVIRONMENT.revision,
    });
    const authorized = view(e);
    expect(authorized.plan!.id).not.toBe(oldPlan.id);
    expect(authorized.plan!.state).toBe('PAUSED');
    expect(
      authorized.plan!.roles.every(
        (role) =>
          role.allowedTools.includes('workspace.run') &&
          role.allowedTools.includes('workspace.log'),
      ),
    ).toBe(true);
    const retained = e.store.getRecord<ClusterScope>('cluster-scope', oldScope.id)!;
    expect(retained.state).toBe('CANCELLED');
    expect(retained.allowedTools).toEqual(oldScope.allowedTools);
    expect(authorized.scopes).toEqual([]);
    e.engine.userApprovalConfigure({
      taskId: e.taskId,
      expectedRevision: e.engine.view(e.taskId).task.revision,
      expectedPolicyRevision: e.engine.userApprovalList({ taskId: e.taskId }).policy.revision,
      mode: 'AUTO',
    });
    e.engine.userStart({
      taskId: e.taskId,
      expectedRevision: e.engine.view(e.taskId).task.revision,
      maxSteps: 40,
    });
    spawn(e, 'after');
    const scope = view(e).scopes[0]!;
    settleModel(e, next(e, 'after').execution!, runProposal(scope.workspaceRevisionHash!));
    const jobId = next(e, 'after').executionJobId!;
    expect(jobId).toBeTruthy();
    const claim = () =>
      e.engine.executionClaim({
        id: randomUUID(),
        taskId: e.taskId,
        ownerEpoch: e.engine.view(e.taskId).task.ownerEpoch,
        jobId,
        reconcile: false,
      });
    const observe = (released: ExecutionActionRelease, result: unknown) =>
      e.engine.executionObserve({
        id: randomUUID(),
        taskId: e.taskId,
        ownerEpoch: e.engine.view(e.taskId).task.ownerEpoch,
        jobId,
        actionId: released.action!.id,
        resultArtifactHash: e.artifacts.put(canonicalJson({ kind: released.action!.kind, result }))
          .hash,
      });
    const prepare = claim();
    expect(prepare.action!.kind).toBe('PREPARE');
    expect(prepare.descriptor.environment.profile).toBe('docker-offline-v1');
    expect(prepare.descriptor.request.workspaceRevisionHash).toBe(scope.workspaceRevisionHash);
    const handle = {
      requestHash: prepare.descriptor.requestHash,
      containerId: 'a'.repeat(64),
      stagingContainerId: 'b'.repeat(64),
    };
    observe(prepare, { status: 'PREPARED', handle, reason: 'Synthetic immutable input prepared' });
    const start = claim(),
      timestamp = new Date().toISOString();
    expect(start.action!.kind).toBe('START');
    const observation = {
      state: 'EXITED',
      handle,
      exitCode: 0,
      oomKilled: false,
      startedAt: timestamp,
      finishedAt: timestamp,
      observedAt: timestamp,
      reason: 'Synthetic isolation observation',
    };
    observe(start, observation);
    const collect = claim(),
      stdout = e.artifacts.put('scoped stdout evidence\n'),
      stderr = e.artifacts.put('');
    expect(collect.action!.kind).toBe('COLLECT');
    observe(collect, {
      status: 'COLLECTED',
      reason: 'Synthetic recorded output',
      output: {
        stdoutHash: stdout.hash,
        stderrHash: stderr.hash,
        stdoutBytes: stdout.size,
        stderrBytes: stderr.size,
        truncated: false,
        completeness: 'NOT_PROVEN',
        observation,
      },
    });
    const cleanup = claim();
    expect(cleanup.action!.kind).toBe('CLEANUP');
    observe(cleanup, { status: 'CLEANED', reason: 'Synthetic isolation cleanup' });
    settleModel(e, next(e, 'after').execution!, {
      version: 1,
      kind: 'tool',
      message: 'Read the recorded local log.',
      frontier: { summary: 'Inspect output evidence', nextSteps: [], unresolved: [] },
      tool: {
        name: 'workspace.log',
        arguments: { jobId, stream: 'stdout', offsetBytes: 0, maxBytes: 1024 },
      },
    });
    const log = e.store
      .listRecords<{ artifactHash: string; scopeId: string; call?: { name: string } }>(
        'cluster-tool-result',
      )
      .find((result) => result.call?.name === 'workspace.log');
    expect(log).toBeTruthy();
    expect(e.artifacts.read(log!.artifactHash).toString('utf8')).toContain(
      'scoped stdout evidence',
    );
    const current = e.engine.userGet({ taskId: e.taskId })!;
    const commander = e.engine.userNextTurn({
      id: randomUUID(),
      taskId: e.taskId,
      ownerEpoch: current.view.task.ownerEpoch,
      runId: current.run!.id,
    });
    settleModel(e, commander.execution!, runProposal(current.workspace!.revisionHash), false);
    expect(e.engine.userGet({ taskId: e.taskId })!.toolRequests.at(-1)).toMatchObject({
      state: 'FAILED',
      reason: 'TOOL_POLICY_DENIED',
      attempt: 0,
    });
    const beforeRevoke = view(e).plan!;
    e.engine.userRevokeExecution({
      taskId: e.taskId,
      expectedRevision: e.engine.view(e.taskId).task.revision,
      expectedAuthorizationVersion: e.engine.view(e.taskId).task.authorizationVersion,
    });
    expect(view(e).plan!.id).not.toBe(beforeRevoke.id);
    expect(view(e).plan!.state).toBe('PAUSED');
    expect(
      view(e).plan!.roles.some(
        (role) =>
          role.allowedTools.includes('workspace.run') ||
          role.allowedTools.includes('workspace.log'),
      ),
    ).toBe(false);
    expect(e.store.listRecords('execution-job')).toHaveLength(1);
  });
  it('refuses commander workspace edits despite the root granting executor write access', () => {
    const e = setup('ULTRA', false, true),
      current = e.engine.userGet({ taskId: e.taskId })!,
      revision = current.workspace!.revisionHash;
    expect(current.view.task.allowedCapabilities).toContain('workspace.edit');
    expect(view(e).plan!.roles[0]!.allowedTools).toContain('workspace.edit');
    const next = e.engine.userNextTurn({
        id: randomUUID(),
        taskId: e.taskId,
        ownerEpoch: current.view.task.ownerEpoch,
        runId: e.result.runId,
      }),
      execution = next.execution!;
    const lease = e.resources.credential(execution.config.id, execution.config.revision)!;
    e.engine.modelRelease({
      id: randomUUID(),
      taskId: e.taskId,
      ownerEpoch: e.engine.view(e.taskId).task.ownerEpoch,
      operationId: execution.operationId,
      credentialLease: {
        apiConnectionId: lease.apiConnectionId,
        credentialGeneration: lease.credentialGeneration,
        quotaGroupId: lease.quotaGroupId,
      },
    });
    const candidate = e.artifacts.put(
        canonicalJson({
          version: 1,
          kind: 'tool',
          message: 'Attempt root write',
          frontier: { summary: 'Unauthorized write', nextSteps: [], unresolved: [] },
          tool: {
            name: 'workspace.edit',
            arguments: {
              expectedRevisionHash: revision,
              edits: [
                {
                  op: 'create',
                  path: 'intrusion.txt',
                  expectedHash: null,
                  content: 'Must not be created',
                },
              ],
            },
          },
        }),
      ),
      stream = e.artifacts.put('Offline actor settlement');
    e.engine.modelResult(
      {
        id: randomUUID(),
        taskId: e.taskId,
        ownerEpoch: e.engine.view(e.taskId).task.ownerEpoch,
        operationId: execution.operationId,
        candidateArtifactHash: candidate.hash,
        streamArtifactHash: stream.hash,
      },
      {
        terminal: true,
        reason: 'complete',
        hasErrors: false,
        candidateArtifactHash: candidate.hash,
        responseArtifactHash: candidate.hash,
        streamArtifactHash: stream.hash,
        billing: {
          status: 'UNPRICED',
          costMicroUsd: null,
          unit: 'modelCalls',
          reason: 'PRICE_NOT_CONFIGURED',
          profileHash: execution.priceProfileHash,
        },
      },
    );
    const after = e.engine.userGet({ taskId: e.taskId })!;
    expect(after.workspace!.revisionHash).toBe(revision);
    expect(after.toolRequests.at(-1)).toMatchObject({
      state: 'FAILED',
      reason: 'TOOL_POLICY_DENIED',
      attempt: 0,
    });
  });
});

describe('runtime objects in real actor context', () => {
  it('reads a source-bound object through SINGLE and retains its exact receipt in the next model input', () => {
    const e = setup('SINGLE'),
      objects = new ObjectAuthority(e.store, e.artifacts);
    const source = e.artifacts.put('{"value":42}');
    const ref = objects.index(
      e.engine.view(e.taskId).task,
      null,
      'source',
      source.hash,
      'dataset',
      'input.json',
    );
    const before = e.engine.userGet({ taskId: e.taskId })!;
    const issued = e.engine.userNextTurn({
      id: randomUUID(),
      taskId: e.taskId,
      ownerEpoch: before.view.task.ownerEpoch,
      runId: before.run!.id,
    });
    settleModel(
      e,
      issued.execution!,
      {
        version: 1,
        kind: 'tool',
        message: 'Read the exact dataset.',
        frontier: { summary: 'Read data', nextSteps: [], unresolved: [] },
        tool: {
          name: 'objects.read',
          arguments: { objectId: ref.id, version: ref.version, offsetBytes: 0, maxBytes: 4096 },
        },
      },
      false,
    );
    const task = e.engine.view(e.taskId).task;
    const released = e.engine.userToolNext({
      id: randomUUID(),
      taskId: e.taskId,
      ownerEpoch: task.ownerEpoch,
    });
    expect(released.released).toBe(true);
    expect(released.request?.state).toBe('SUCCEEDED');
    const again = e.engine.userGet({ taskId: e.taskId })!;
    const next = e.engine.userNextTurn({
      id: randomUUID(),
      taskId: e.taskId,
      ownerEpoch: again.view.task.ownerEpoch,
      runId: again.run!.id,
    });
    expect(next.execution).toBeTruthy();
    expect(e.artifacts.read(next.turn!.contextArtifactHash).toString('utf8')).toContain(
      ref.version,
    );
    expect(e.engine.userGet({ taskId: e.taskId })!.state.candidate).toBeNull();
    const context = e.store.getRecord<any>('runtime-context-view', next.execution!.operationId);
    expect(context.sources).toContainEqual(
      expect.objectContaining({
        id: released.request!.id,
        artifactHash: released.request!.resultArtifactHash,
        exposure: 'CONTENT',
      }),
    );
    settleModel(
      e,
      next.execution!,
      {
        version: 1,
        kind: 'progress',
        message: 'Remember the inspected value',
        frontier: { summary: 'Read data', nextSteps: [], unresolved: [] },
        memoryUpdates: [
          {
            key: 'value',
            expectedVersion: null,
            content: 'The inspected value is 42',
            sources: [
              { id: released.request!.id, artifactHash: released.request!.resultArtifactHash! },
            ],
            disposition: 'REMEMBER',
          },
        ],
      },
      false,
    );
    expect(e.store.listRecords<any>('task-memory')[0]).toMatchObject({
      key: 'value',
      content: 'The inspected value is 42',
    });
  });
  it('keeps worker objects local, gives the commander a view, and invalidates both after revocation', () => {
    const e = setup('ULTRA'),
      task = e.engine.view(e.taskId).task,
      objects = new ObjectAuthority(e.store, e.artifacts);
    const ref = objects.index(
      task,
      'worker-a',
      'job-a',
      e.artifacts.put('local').hash,
      'execution-file',
      'result.json',
    );
    expect(objects.directory(task, 'worker-b')).toEqual([]);
    expect(() => objects.get(task, 'worker-b', ref.id, ref.version)).toThrow('outside');
    expect(objects.get(task, null, ref.id, ref.version)).toEqual(ref);
    expect(() =>
      objects.get(
        { ...task, authorizationVersion: task.authorizationVersion + 1 },
        null,
        ref.id,
        ref.version,
      ),
    ).toThrow('outside');
  });
  it('pins transform input bytes and rejects duplicate batch identities before creating an execution', () => {
    const e = setup('SINGLE'),
      task = e.engine.view(e.taskId).task,
      objects = new ObjectAuthority(e.store, e.artifacts);
    const ref = objects.index(
      task,
      null,
      'source',
      e.artifacts.put('1,2,3').hash,
      'dataset',
      'values.csv',
    );
    const call = {
      name: 'objects.transform' as const,
      arguments: {
        language: 'python' as const,
        code: 'pass',
        inputs: [{ inputId: 'data', objectId: ref.id, version: ref.version }],
        expectedItemIds: ['row'],
        timeoutMs: 1000,
      },
    };
    const request = {
      id: 'transform-request',
      taskId: e.taskId,
      call,
    } as import('../packages/contracts/src/user-task.js').UserToolRequest;
    const compiled = objects.prepareTransform(task, null, request, call);
    expect(compiled.call.name).toBe('workspace.run');
    expect(compiled.revisionHash).toMatch(/^[a-f0-9]{64}$/);
    expect(e.store.getRecord('object-transform', request.id)).toMatchObject({
      inputRefs: call.arguments.inputs,
      expectedItemIds: ['row'],
    });
    expect(() =>
      objects.prepareTransform(task, null, request, {
        ...call,
        arguments: { ...call.arguments, expectedItemIds: ['row', 'row'] },
      }),
    ).toThrow('unique');
    expect(e.store.listRecords('execution-job')).toEqual([]);
  });
});

describe('artifact transform through the actual task actor', () => {
  it.each([
    'node',
    'node-revoked-before-start',
    'python',
    'procedure-single',
    'procedure-ultra',
    'procedure-ultra-negative',
  ] as const)(
    'exports %s outputs and returns structural and independent procedure checks',
    (variant) => {
      const procedural = variant.startsWith('procedure');
      const language = variant === 'python' ? 'python' : 'node';
      const e = setup(variant.startsWith('procedure-ultra') ? 'ULTRA' : 'SINGLE', false, true),
        profile = {
          id: 'node-offline-artifacts-v2' as const,
          revision: 1 as const,
          profile: 'node-offline-artifacts-v2' as const,
          imageId: 'sha256:' + 'e'.repeat(64),
          imageDigest: 'sha256:' + 'e'.repeat(64),
          controlHash: CONTROL_HASH,
          baseImages: ['node@sha256:' + '1'.repeat(64), 'python@sha256:' + '2'.repeat(64)],
        };
      e.engine.executionEnvironmentRegister({
        status: 'AVAILABLE',
        reasonCode: 'READY',
        reason: 'Synthetic artifact protocol, no Docker call',
        checkedAt: new Date().toISOString(),
        environment: profile,
        engineVersion: 'fixture',
        apiVersion: '1.51',
      });
      e.engine.userEnableExecution({
        taskId: e.taskId,
        expectedRevision: e.engine.view(e.taskId).task.revision,
        environmentId: profile.id,
        environmentRevision: 1,
      });
      e.engine.userApprovalConfigure({
        taskId: e.taskId,
        expectedRevision: e.engine.view(e.taskId).task.revision,
        expectedPolicyRevision: e.engine.userApprovalList({ taskId: e.taskId }).policy.revision,
        mode: language === 'python' ? 'ASK' : 'AUTO',
      });
      e.engine.userStart({
        taskId: e.taskId,
        expectedRevision: e.engine.view(e.taskId).task.revision,
        maxSteps: 10,
      });
      const scopeId = variant.startsWith('procedure-ultra') ? 'stat-worker' : null;
      if (scopeId) spawn(e, scopeId);
      const objects = new ObjectAuthority(e.store, e.artifacts),
        ref = objects.index(
          e.engine.view(e.taskId).task,
          scopeId,
          'input',
          e.artifacts.put(
            procedural
              ? canonicalJson({
                  quantity: 'latency',
                  unit: 'ms',
                  records: [
                    { id: 'a', value: 10 },
                    { id: 'b', value: 20 },
                  ],
                })
              : '[1,2]',
          ).hash,
          'dataset',
          'input.json',
        );
      const current = e.engine.userGet({ taskId: e.taskId })!;
      const issue = () =>
        scopeId
          ? next(e, scopeId)
          : e.engine.userNextTurn({
              id: randomUUID(),
              taskId: e.taskId,
              ownerEpoch: current.view.task.ownerEpoch,
              runId: current.run!.id,
            });
      let issued = issue();
      let procedureVersion: string | null = null;
      let validationCaseHash: string | undefined;
      if (procedural) {
        settleModel(
          e,
          issued.execution!,
          {
            version: 1,
            kind: 'tool',
            message: 'Read the actual numeric input',
            frontier: { summary: 'Read records', nextSteps: [], unresolved: [] },
            tool: {
              name: 'objects.read',
              arguments: {
                objectId: ref.id,
                version: ref.version,
                offsetBytes: 0,
                maxBytes: 8192,
              },
            },
          },
          !!scopeId,
        );
        if (!scopeId)
          e.engine.userToolNext({
            id: randomUUID(),
            taskId: e.taskId,
            ownerEpoch: e.engine.view(e.taskId).task.ownerEpoch,
          });
        issued = issue();
        const loaded = e.store.getRecord<any>(
          'runtime-context-view',
          issued.execution!.operationId,
        );
        const source = loaded.sources.find((s: any) => s.exposure === 'CONTENT');
        expect(source).toBeTruthy();
        const environmentHash = e.store.getRecord<any>(
          'user-execution-grant',
          e.taskId,
        ).environmentHash;
        procedureVersion = new ProcedureAuthority(e.store, e.artifacts).propose(
          e.engine.view(e.taskId).task,
          scopeId,
          issued.execution!.operationId,
          [statisticsProcedure(environmentHash, source.artifactHash)],
        )[0]!.version;
      }
      const procedureCall = {
        name: 'procedures.apply' as const,
        arguments: {
          version: procedureVersion!,
          inputs: [{ inputId: 'records', objectId: ref.id, version: ref.version }],
          parameters: {
            quantity: 'latency',
            unit: variant.endsWith('-negative') ? 's' : 'ms',
            metric: 'MEAN',
          },
          conditions: [{ name: 'format', value: 'numeric-records-v1' }],
          expectedItemIds: ['mean'],
          timeoutMs: 1000,
        },
      };
      if (variant.endsWith('-negative')) {
        validationCaseHash = e.engine.userMemoryControl({
          taskId: e.taskId,
          expectedRevision: e.engine.view(e.taskId).task.revision,
          action: {
            kind: 'REGISTER_PROCEDURE_CASE',
            scopeId,
            validation: { family: 'changed-unit', expected: 'REJECT', call: procedureCall },
          },
        }).procedureCase!.caseHash;
      }
      settleModel(
        e,
        issued.execution!,
        {
          version: 1,
          kind: 'tool',
          message: 'Compute both rows',
          frontier: { summary: 'Batch compute', nextSteps: [], unresolved: [] },
          tool: procedural
            ? {
                ...procedureCall,
                arguments: {
                  ...procedureCall.arguments,
                  ...(validationCaseHash ? { validationCaseHash } : {}),
                },
              }
            : {
                name: 'objects.transform',
                arguments: {
                  language,
                  code: 'fixture code',
                  inputs: [{ inputId: 'data', objectId: ref.id, version: ref.version }],
                  expectedItemIds: ['a', 'b'],
                  timeoutMs: 1000,
                },
              },
        },
        !!scopeId,
      );
      if (variant.endsWith('-negative')) {
        expect(e.store.listRecords('execution-job')).toEqual([]);
        expect(e.store.listRecords('procedure-case-outcome')).toEqual([
          expect.objectContaining({
            caseHash: validationCaseHash,
            outcome: 'REJECT',
            reason: 'PROCEDURE_INPUT_INAPPLICABLE',
          }),
        ]);
        expect(view(e).scopes[0]!.reason).toBe('PROCEDURE_INPUT_INAPPLICABLE');
        return;
      }
      if (language === 'python') {
        /*
         * A transform runs inside the isolated execution environment, so the
         * `workspace-write` preset permits it without asking. This case is about
         * the approval record a *guarded* transform produces, so it runs on the
         * preset that actually asks and then restores the previous one.
         */
        const before = e.engine.userPermissionGet({ taskId: e.taskId });
        e.engine.userSetPermission({
          taskId: e.taskId,
          expectedRevision: before.revision,
          sandbox: 'read-only',
          approval: 'ask',
          confirmed: false,
        });
        expect(
          e.engine.userToolNext({
            id: randomUUID(),
            taskId: e.taskId,
            ownerEpoch: e.engine.view(e.taskId).task.ownerEpoch,
          }).released,
        ).toBe(false);
        expect(e.store.listRecords('execution-job')).toEqual([]);
        const approvals = e.engine.userApprovalList({ taskId: e.taskId });
        expect(approvals.requests[0]!.descriptor.call.name).toBe('objects.transform');
        e.engine.userApprovalDecide({
          taskId: e.taskId,
          approvalId: approvals.requests[0]!.id,
          expectedPolicyRevision: approvals.policy.revision,
          decision: 'APPROVE',
          reason: 'Approve this exact data computation',
        });
        const guarded = e.engine.userPermissionGet({ taskId: e.taskId });
        e.engine.userSetPermission({
          taskId: e.taskId,
          expectedRevision: guarded.revision,
          sandbox: 'workspace-write',
          approval: 'ask',
          confirmed: false,
        });
      }
      const released = scopeId
        ? null
        : e.engine.userToolNext({
            id: randomUUID(),
            taskId: e.taskId,
            ownerEpoch: e.engine.view(e.taskId).task.ownerEpoch,
          });
      if (released) expect(released.request?.state).toBe('DISPATCHED');
      const descriptor = released?.descriptor;
      const jobId = scopeId
        ? next(e, scopeId).executionJobId
        : descriptor && 'executionJobId' in descriptor
          ? descriptor.executionJobId
          : undefined;
      expect(jobId, JSON.stringify(scopeId ? view(e).scopes : released)).toBeTruthy();
      if (!jobId) throw new Error('Expected a dispatched transform');
      if (released) expect(released.request?.executionJobId).toBe(jobId);
      const claim = () =>
        e.engine.executionClaim({
          id: randomUUID(),
          taskId: e.taskId,
          ownerEpoch: e.engine.view(e.taskId).task.ownerEpoch,
          jobId,
        });
      const observe = (release: ReturnType<typeof claim>, result: unknown) =>
        e.engine.executionObserve({
          id: randomUUID(),
          taskId: e.taskId,
          ownerEpoch: e.engine.view(e.taskId).task.ownerEpoch,
          jobId,
          actionId: release.action!.id,
          resultArtifactHash: e.artifacts.put(canonicalJson({ kind: release.action!.kind, result }))
            .hash,
        });
      const prepare = claim(),
        handle = {
          requestHash: prepare.descriptor.requestHash,
          containerId: 'a'.repeat(64),
          stagingContainerId: 'b'.repeat(64),
          userExecId: 'c'.repeat(64),
        };
      expect(prepare.descriptor.request.argv[0]).toBe(language === 'node' ? 'node' : 'python');
      expect(prepare.action?.kind).toBe('PREPARE');
      expect(prepare.job.launchAuthorization?.source).toBe(scopeId ? 'APPROVAL' : 'SANDBOX');
      observe(prepare, { status: 'PREPARED', handle, reason: 'fixture prepared' });
      if (variant === 'node-revoked-before-start') {
        const permission = e.engine.userPermissionGet({ taskId: e.taskId });
        e.engine.userSetPermission({
          taskId: e.taskId,
          expectedRevision: permission.revision,
          ruleEdit: { scope: 'TASK', expectedRevision: 0, text: 'ask objects.transform' },
        });
        const cleanup = claim();
        expect(cleanup.action?.kind).toBe('CLEANUP');
        expect(cleanup.job).toMatchObject({
          startReleased: false,
          reason: 'AUTHORIZATION_CHANGED',
        });
        observe(cleanup, { status: 'CLEANED', reason: 'fixture cleaned before start' });
        return;
      }
      const start = claim(),
        timestamp = new Date().toISOString(),
        observation = {
          state: 'EXITED',
          handle,
          exitCode: 0,
          oomKilled: false,
          startedAt: timestamp,
          finishedAt: timestamp,
          observedAt: timestamp,
          reason: 'fixture real-exit contract',
        };
      expect(start.action?.kind).toBe('START');
      observe(start, observation);
      const collect = claim(),
        bytes = Buffer.from(
          procedural
            ? canonicalJson({
                items: [
                  {
                    id: 'mean',
                    status: 'ok',
                    value: {
                      value: 999,
                      metric: 'MEAN',
                      quantity: 'latency',
                      unit: 's',
                      recordIds: ['a', 'b'],
                      inputVersion: ref.version,
                    },
                  },
                ],
              })
            : '{"items":[{"id":"a","status":"ok","value":1}]}',
        );
      const wire =
        [
          ...['stdout', 'stderr'].map((stream) => ({
            kind: 'log',
            stream,
            size: 0,
            hash: createHash('sha256').update('').digest('hex'),
            data: '',
            truncated: false,
          })),
          {
            kind: 'file',
            path: 'result.json',
            size: bytes.length,
            hash: createHash('sha256').update(bytes).digest('hex'),
            data: bytes.toString('base64'),
          },
          { kind: 'end', totalBytes: bytes.length },
        ]
          .map((v) => JSON.stringify(v))
          .join('\n') + '\n';
      const output = collectArtifactStream(
        e.dir,
        prepare.descriptor,
        { containerId: handle.containerId, userExecId: handle.userExecId, exitCode: 0 },
        Buffer.from(wire),
      );
      observe(collect, {
        status: 'COLLECTED',
        output: { ...output, observation },
        reason: 'fixture collected',
      });
      observe(claim(), { status: 'CLEANED', reason: 'fixture cleanup' });
      const after = e.engine.userGet({ taskId: e.taskId })!,
        result = ExecutionToolResultSchema.parse(
          JSON.parse(
            e.artifacts
              .read(e.store.getRecord<any>('execution-job', jobId).resultArtifactHash)
              .toString('utf8'),
          ),
        );
      expect(result.payload).toMatchObject({
        artifactCompleteness: 'OUTPUTS_VERIFIED',
        objectCount: 1,
        batchValidation: { status: procedural ? 'PASS' : 'FAIL' },
      });
      if (procedural)
        expect(result.payload.procedureValidation).toMatchObject({
          semanticStatus: 'FAIL',
          structureStatus: 'PASS',
          procedureVersion,
        });
      if (scopeId)
        expect(next(e, scopeId).execution!.request.prompt).toContain('"semanticStatus":"FAIL"');
      expect(
        objects.read(after.view.task, null, {
          name: 'objects.read',
          arguments: {
            objectId: result.payload.objects![0]!.id,
            version: result.payload.objects![0]!.version,
            offsetBytes: 0,
            maxBytes: 8192,
          },
        }).payload.text,
      ).toContain(procedural ? '"id":"mean"' : '"id":"a"');
      expect(after.toolBudget.scannedBytesUsed).toBeGreaterThanOrEqual(ref.size);
      expect(after.toolBudget.resultBytesReserved).toBe(0);
      expect(e.engine.executionArtifactReferenced(result.payload.objects![0]!.version)).toBe(true);
      expect(after.state.candidate).toBeNull();
    },
  );
});

describe('typed team dependencies', () => {
  it('admits the critical path first when a provider has one remaining slot', () => {
    const e = setup();
    spawn(e, 'independent');
    spawn(e, 'critical');
    action(e, {
      kind: 'spawn',
      scopeId: 'dependent',
      roleId: 'large-executor',
      packet,
      dependencies: ['critical'],
    });
    const plan = view(e).plan!;
    e.store.putRecord('cluster-plan', plan.id, { ...plan, maxActive: 1 });
    expect(next(e, 'independent').reason).toBe('SCHEDULER_PRIORITY');
    expect(next(e, 'critical').execution).toBeTruthy();
    expect(next(e, 'independent').execution).toBeNull();
  });

  it('waits for verified conditions and transfers only outputs available at the consumed candidate', () => {
    const e = setup(),
      task = e.engine.view(e.taskId).task;
    spawn(e, 'producer');
    action(e, {
      kind: 'spawn',
      scopeId: 'consumer',
      roleId: 'large-executor',
      packet,
      dependencies: [],
      dependencyEdges: [
        {
          producerScopeId: 'producer',
          requiredGate: 'VERIFIED',
          objectType: 'work-proposal',
          requiredConditionIds: ['human-delivery'],
        },
      ],
    });
    expect(next(e, 'consumer').reason).toBe('DEPENDENCIES');
    const objects = new ObjectAuthority(e.store, e.artifacts),
      exported = objects.index(
        task,
        'producer',
        'job',
        e.artifacts.put('exact output').hash,
        'execution-file',
        'result.txt',
      );
    const issued = next(e, 'producer');
    settleModel(e, issued.execution!, {
      version: 1,
      kind: 'candidate',
      message: 'Producer result',
      frontier: { summary: 'Done', nextSteps: [], unresolved: [] },
    });
    expect(next(e, 'consumer').reason).toBe('DEPENDENCIES');
    const authority = new CandidateAuthority(e.store, e.artifacts),
      produced = authority.versions(task.id).find((c) => c.scopeId === 'producer')!;
    e.store.putRecord('evidence', 'verified', {
      id: 'verified',
      taskId: task.id,
      artifactHash: produced.artifactHash,
      inputVersion: task.inputVersion,
      contractVersion: task.contractVersion,
      criterionId: 'human-delivery',
      checkerId: 'fixture',
      checkerVersion: '1',
      status: 'PASS',
      reason: 'fixture exact condition',
    });
    const issuedConsumer = next(e, 'consumer');
    expect(issuedConsumer.execution).toBeTruthy();
    expect(objects.get(task, 'consumer', exported.id, exported.version)).toEqual(exported);
    const later = objects.index(
      task,
      'producer',
      'later-job',
      e.artifacts.put('later output').hash,
      'execution-file',
      'later.txt',
    );
    expect(() => objects.get(task, 'consumer', later.id, later.version)).toThrow('outside');
    const consumer = e.store.getRecord<ClusterScope>('cluster-scope', 'consumer')!;
    expect(consumer.dependencyEdges![0]!.selectedObject?.artifactHash).toBe(produced.artifactHash);
    expect(consumer.contextViewId).toMatch(/^view-/);
    expect(consumer.localPhase).toBe('MODEL_WAIT');
    expect(issuedConsumer.turn!.dependencySelections![0]!.artifactHash).toBe(produced.artifactHash);
  });
});

describe('versioned root work contracts', () => {
  it('returns an unissued reservation when the shared deadline expires at model release', () => {
    const e = setup('SINGLE'),
      before = e.engine.userGet({ taskId: e.taskId })!;
    const learning = e.engine.userMemoryControl({
      taskId: e.taskId,
      expectedRevision: before.view.task.revision,
      action: { kind: 'CREATE_V5_POLICY' },
    });
    e.store.putRecord('runtime-run-policy', before.run!.id, {
      taskId: e.taskId,
      runId: before.run!.id,
      policyHash: learning.policies.find((p) => p.manifest.version === 5)!.hash,
    });
    const current = e.engine.userGet({ taskId: e.taskId })!;
    const issued = e.engine.userNextTurn({
      id: randomUUID(),
      taskId: e.taskId,
      ownerEpoch: current.view.task.ownerEpoch,
      runId: current.run!.id,
    });
    const plans = new WorkPlanAuthority(e.store, e.artifacts);
    plans.put(e.engine.view(e.taskId).task, 'deadline', {
      expectedVersion: null,
      deadlineAt: Date.now() - 1,
      assignments: [{ criterionId: 'human-delivery', owner: 'ROOT', reason: 'single executor' }],
    });
    const execution = issued.execution!,
      lease = e.resources.credential(execution.config.id, execution.config.revision)!;
    expect(
      e.engine.modelRelease({
        id: randomUUID(),
        taskId: e.taskId,
        ownerEpoch: e.engine.view(e.taskId).task.ownerEpoch,
        operationId: execution.operationId,
        credentialLease: {
          apiConnectionId: lease.apiConnectionId,
          credentialGeneration: lease.credentialGeneration,
          quotaGroupId: lease.quotaGroupId,
        },
      }).released,
    ).toBe(false);
    const after = e.engine.userGet({ taskId: e.taskId })!;
    expect(after.view.budget).toEqual(before.view.budget);
    expect(after.run!.stepsAllocated).toBe(0);
    expect(after.run!.reason).toBe('WORK_DEADLINE_REACHED');
    expect(after.view.operations[0]?.status).toBe('CANCELLED');
  });
  it('creates v5 without changing the frozen run, then negotiates and revises a worker at a quiet boundary', () => {
    const e = setup(),
      current = e.engine.userGet({ taskId: e.taskId })!,
      before = e.engine.userRuntimeLearning({ taskId: e.taskId });
    const learning = e.engine.userMemoryControl({
      taskId: e.taskId,
      expectedRevision: current.view.task.revision,
      action: { kind: 'CREATE_V5_POLICY' },
    });
    const policy = learning.policies.find((p) => p.manifest.version === 5)!;
    expect(policy.state).toBe('EXPERIMENTAL');
    expect(learning.currentPolicyHash).toBe(before.currentPolicyHash);
    // Freeze this isolated test run at v5 before it has admitted any operations.
    e.store.putRecord('runtime-run-policy', current.run!.id, {
      taskId: e.taskId,
      runId: current.run!.id,
      policyHash: policy.hash,
    });
    const plans = new WorkPlanAuthority(e.store, e.artifacts),
      task = e.engine.view(e.taskId).task;
    const input = {
      expectedVersion: null,
      assignments: [
        {
          criterionId: 'human-delivery',
          owner: 'WORK',
          workIds: ['work'],
          reason: 'bounded component',
        },
      ],
      works: [
        {
          id: 'work',
          criterionIds: ['human-delivery'],
          purpose: 'DEPENDENCY_IMPLEMENTATION',
          method: 'inspect source',
        },
      ],
    };
    const plan = plans.put(task, 'planning', input);
    const contract = {
      ...packet,
      workId: 'work',
      planVersion: plan.version,
      deliverable: 'checked result',
      purpose: 'DEPENDENCY_IMPLEMENTATION' as const,
      method: 'inspect source',
      inputVersions: [],
      premiseIds: [],
      localChecks: [],
      compositionCheckIds: [],
    };
    action(e, {
      kind: 'spawn',
      scopeId: 'work',
      roleId: 'large-executor',
      packet: contract,
      dependencies: [],
    });
    const issued = next(e, 'work');
    expect(issued.execution).toBeTruthy();
    expect(issued.execution!.attemptHash).toMatch(/^[a-f0-9]{64}$/);
    const scope = e.store.getRecord<ClusterScope>('cluster-scope', 'work')!;
    settleModel(e, issued.execution!, {
      version: 1,
      kind: 'progress',
      message: 'Need input',
      frontier: {
        summary: 'missing denominator',
        nextSteps: ['supply denominator'],
        unresolved: ['denominator'],
      },
      coordination: {
        response: {
          packetHash: packetHash(scope.packet),
          status: 'GAP',
          reason: 'denominator unspecified',
          missingInputs: ['denominator'],
        },
      },
    });
    expect(e.store.getRecord<ClusterScope>('cluster-scope', 'work')!.state).toBe('BLOCKED');
    expect(e.engine.view(e.taskId).operations).toHaveLength(1);
    const revised = plans.put(e.engine.view(e.taskId).task, 'revision', {
      ...input,
      expectedVersion: plan.version,
    });
    action(e, {
      kind: 'revise_work',
      target: 'work',
      expectedPacketHash: packetHash(scope.packet),
      packet: {
        ...contract,
        planVersion: revised.version,
        obligations: [...packet.obligations, 'denominator'],
        facts: [...packet.facts, 'denominator is the union population'],
      },
      reason: 'provide the missing definition',
    });
    const newScope = e.store.getRecord<ClusterScope>('cluster-scope', 'work')!;
    expect(newScope.epoch).toBe(scope.epoch + 1);
    expect(newScope.maxTurns).toBe(scope.maxTurns);
    const retry = next(e, 'work');
    expect(retry.execution).toBeTruthy();
    settleModel(e, retry.execution!, {
      version: 1,
      kind: 'candidate',
      message: 'accepted corrected task',
      frontier: { summary: 'done', nextSteps: [], unresolved: [] },
      coordination: {
        response: {
          packetHash: packetHash(newScope.packet),
          status: 'ACCEPT',
          reason: 'inputs sufficient',
          missingInputs: [],
        },
      },
    });
    expect(e.store.getRecord<ClusterScope>('cluster-scope', 'work')!.state).toBe('CANDIDATE');
    expect(plans.view(e.engine.view(e.taskId).task).conflicts).toEqual([]);
  });
});

describe('same conversation architecture switching', () => {
  function change(e: Env, target: 'SINGLE' | 'ULTRA', modelEntryId: string) {
    const current = e.engine.userGet({ taskId: e.taskId, limit: 1 })!;
    const b = current.runtime!.binding;
    const input = {
      commandId: randomUUID(),
      runtime: {
        taskId: e.taskId,
        architecture: b.architecture,
        implementationVersion: b.implementationVersion,
        generation: b.generation,
      },
      expectedTaskRevision: current.view.task.revision,
      expectedBindingRevision: b.revision,
      action: 'switch_architecture' as const,
      target,
      modelEntryId,
    };
    e.engine.runtimeControl(input);
    return input;
  }
  it('switches both ways without changing the input contract, ledger or conversation', () => {
    const e = setup('SINGLE', false, true);
    const before = e.engine.userGet({ taskId: e.taskId, limit: 1 })!;
    const command = change(e, 'ULTRA', 'commander');
    const ultra = e.engine.userGet({ taskId: e.taskId, limit: 1 })!;
    expect(ultra.runtime!.binding).toMatchObject({ architecture: 'ULTRA', generation: 2 });
    expect(ultra.view.task.contractVersion).toBe(before.view.task.contractVersion);
    expect(ultra.view.task.authorizationVersion).toBe(before.view.task.authorizationVersion);
    expect(ultra.run!.maxSteps).toBe(before.run!.maxSteps);
    expect(ultra.run!.previousRunId).toBe(before.run!.id);
    expect(ultra.view.budget).toEqual(before.view.budget);
    e.engine.runtimeControl(command);
    expect(e.engine.userGet({ taskId: e.taskId })!.runtime!.binding.generation).toBe(2);
    change(e, 'SINGLE', 'large-a');
    const single = e.engine.userGet({ taskId: e.taskId })!;
    expect(single.runtime!.binding).toMatchObject({ architecture: 'SINGLE', generation: 3 });
    expect(single.view.task.contractVersion).toBe(before.view.task.contractVersion);
    const next = e.engine.userNextTurn({
      id: randomUUID(),
      taskId: e.taskId,
      ownerEpoch: single.view.task.ownerEpoch,
      runId: single.run!.id,
    });
    expect(next.execution?.binding.model).toBe('large-a');
  });
  it('returns never-released allocation and preserves a paused state without restoring an old review', () => {
    const e = setup('SINGLE', true);
    const current = e.engine.userGet({ taskId: e.taskId })!;
    e.engine.userNextTurn({
      id: randomUUID(),
      taskId: e.taskId,
      ownerEpoch: current.view.task.ownerEpoch,
      runId: current.run!.id,
    });
    change(e, 'ULTRA', 'commander');
    const after = e.engine.userGet({ taskId: e.taskId })!;
    expect(after.view.operations.every((o) => o.status === 'CANCELLED')).toBe(true);
    expect(after.view.budget.available).toBe(current.view.budget.available);
    expect(after.run!.maxSteps).toBe(current.run!.maxSteps);
    e.engine.userPause({ taskId: e.taskId, expectedRevision: after.view.task.revision });
    change(e, 'SINGLE', 'large-a');
    const paused = e.engine.userGet({ taskId: e.taskId })!;
    expect(paused.run!.state).toBe('PAUSED');
    expect(paused.collaboration).toBeNull();
    expect(paused.view.task.contractVersion).toBe(current.view.task.contractVersion);
  });
  it('does not replace an incompatible explicit model pin implicitly', () => {
    const e = setup('SINGLE', false, false, 'large-a');
    const current = e.engine.userGet({ taskId: e.taskId })!;
    const b = current.runtime!.binding;
    expect(() =>
      e.engine.runtimeControl({
        commandId: randomUUID(),
        runtime: {
          taskId: e.taskId,
          architecture: b.architecture,
          implementationVersion: b.implementationVersion,
          generation: b.generation,
        },
        expectedTaskRevision: current.view.task.revision,
        expectedBindingRevision: b.revision,
        action: 'switch_architecture',
        target: 'ULTRA',
      }),
    ).toThrow('LOCKED_MODEL_UNAVAILABLE');
    expect(e.engine.userGet({ taskId: e.taskId })!.runtime!.binding.architecture).toBe('SINGLE');
  });
  function release(e: Env, execution: ModelExecutionRecord) {
    const lease = e.resources.credential(execution.config.id, execution.config.revision)!;
    e.engine.modelRelease({
      id: randomUUID(),
      taskId: e.taskId,
      ownerEpoch: e.engine.view(e.taskId).task.ownerEpoch,
      operationId: execution.operationId,
      credentialLease: {
        apiConnectionId: lease.apiConnectionId,
        credentialGeneration: lease.credentialGeneration,
        quotaGroupId: lease.quotaGroupId,
      },
    });
  }
  function rootNext(e: Env) {
    const current = e.engine.userGet({ taskId: e.taskId })!;
    return e.engine.userNextTurn({
      id: randomUUID(),
      taskId: e.taskId,
      ownerEpoch: current.view.task.ownerEpoch,
      runId: current.run!.id,
    });
  }
  it('delivers an in-flight root candidate while draining and completes the switch instead of restarting it', () => {
    const e = setup('SINGLE'),
      before = e.engine.userGet({ taskId: e.taskId })!,
      issued = rootNext(e);
    release(e, issued.execution!);
    change(e, 'ULTRA', 'commander');
    expect(e.engine.userGet({ taskId: e.taskId })!.runtime!.architectureSwitch?.state).toBe(
      'DRAINING',
    );
    expect(rootNext(e).execution).toBeNull();
    settleModel(
      e,
      issued.execution!,
      {
        version: 1,
        kind: 'candidate',
        message: 'settled during switch',
        frontier: { summary: 'done', nextSteps: [], unresolved: [] },
      },
      false,
    );
    e.engine.advanceRuntimeSwitches();
    const after = e.engine.userGet({ taskId: e.taskId })!;
    expect(after.runtime!.binding.architecture).toBe('ULTRA');
    // Delivery is complete: no candidate waits for review, and the drain
    // commits without restarting the already delivered turn.
    expect(after.state.candidate).toBeNull();
    expect(after.view.task.status).toBe('READY');
    expect(after.run).toMatchObject({ state: 'ACTIVE', reason: 'RUNTIME_SWITCH' });
    expect(after.allowedActions.review).toBe(false);
    expect(after.run!.maxSteps).toBe(before.run!.maxSteps - 1);
    expect(after.view.operations[0]?.actualCost).toBe(1);
  });
  it('retains worker results and exact branch originals when Ultra drains into Single', () => {
    const e = setup('ULTRA', false, true);
    spawn(e, 'work');
    const issued = next(e, 'work');
    release(e, issued.execution!);
    change(e, 'SINGLE', 'large-a');
    expect(next(e, 'work').reason).toBe('RUNTIME_SWITCH_PENDING');
    settleModel(e, issued.execution!, {
      version: 1,
      kind: 'candidate',
      message: 'retained branch',
      frontier: { summary: 'branch complete', nextSteps: [], unresolved: [] },
    });
    e.engine.advanceRuntimeSwitches();
    const after = e.engine.userGet({ taskId: e.taskId })!;
    expect(after.runtime!.binding.architecture).toBe('SINGLE');
    expect(
      new CandidateAuthority(e.store, e.artifacts)
        .versions(e.taskId)
        .some((c) => c.scopeId === 'work'),
    ).toBe(true);
    const handoff = JSON.parse(
      e.artifacts.read(after.state.architectureHandoffHash!).toString('utf8'),
    );
    expect(handoff.scopes[0].candidate.artifactHash).toBeTruthy();
    expect(
      new ObjectAuthority(e.store, e.artifacts)
        .list(after.view.task, null, { name: 'objects.list', arguments: { limit: 16 } })
        .payload.items.some((o) => o.label === 'retained-worker-candidate.json'),
    ).toBe(true);
    expect(rootNext(e).execution).not.toBeNull();
  });
  it('delivers a candidate before the switch and continues with the selected target alone', () => {
    const e = setup('ULTRA', true),
      issued = rootNext(e);
    settleModel(
      e,
      issued.execution!,
      {
        version: 1,
        kind: 'candidate',
        message: 'ready for delivery',
        frontier: { summary: 'done', nextSteps: [], unresolved: [] },
      },
      false,
    );
    const before = e.engine.userGet({ taskId: e.taskId })!;
    // Delivery ends the turn, so the switch has no review gate to preserve.
    expect(before.state.candidate).toBeNull();
    expect(before.view.task.status).toBe('READY');
    expect(before.run).toMatchObject({ state: 'STOPPED', reason: 'DELIVERED' });
    expect(before.allowedActions.review).toBe(false);
    change(e, 'SINGLE', 'large-a');
    const after = e.engine.userGet({ taskId: e.taskId })!;
    expect(after.state.candidate).toBeNull();
    expect(after.view.task.status).toBe('READY');
    expect(after.run).toMatchObject({ state: 'PAUSED', reason: 'RUNTIME_SWITCH' });
    expect(after.run!.maxSteps - after.run!.stepsAllocated).toBe(
      before.run!.maxSteps - before.run!.stepsAllocated,
    );
    expect(after.allowedActions.review).toBe(false);
    expect(after.collaboration).toBeNull();
    expect(e.store.getRecord('runtime-deferred-review', e.taskId)).toBeUndefined();
    e.engine.userAppend({
      taskId: e.taskId,
      expectedRevision: after.view.task.revision,
      message: 'Continue with a separate refinement.',
    });
    e.engine.userStart({
      taskId: e.taskId,
      expectedRevision: e.engine.view(e.taskId).task.revision,
      maxSteps: 4,
    });
    expect(e.engine.userGet({ taskId: e.taskId })!.collaboration).toBeNull();
    expect(e.store.getRecord('runtime-deferred-review', e.taskId)).toBeUndefined();
  });
  it('cancels a pending switch and allows a different target model without route reuse', () => {
    const e = setup('SINGLE'),
      issued = rootNext(e);
    release(e, issued.execution!);
    change(e, 'ULTRA', 'commander');
    const current = e.engine.userGet({ taskId: e.taskId })!,
      b = current.runtime!.binding;
    e.engine.runtimeControl({
      commandId: randomUUID(),
      runtime: {
        taskId: e.taskId,
        architecture: b.architecture,
        implementationVersion: b.implementationVersion,
        generation: b.generation,
      },
      expectedTaskRevision: current.view.task.revision,
      expectedBindingRevision: b.revision,
      action: 'cancel_architecture_switch',
    });
    expect(e.engine.userGet({ taskId: e.taskId })!.runtime!.architectureSwitch?.state).toBe(
      'CANCELLED',
    );
    change(e, 'ULTRA', 'commander-alt');
    settleModel(
      e,
      issued.execution!,
      {
        version: 1,
        kind: 'progress',
        message: 'finish current action',
        frontier: { summary: 'continue', nextSteps: ['next'], unresolved: [] },
      },
      false,
    );
    e.engine.advanceRuntimeSwitches();
    expect(e.engine.userGet({ taskId: e.taskId })!.root.modelBinding.model).toBe('commander-alt');
  });
  it('settles a released tool exactly once while the switch barrier leaves another task runnable', async () => {
    const e = setup('SINGLE'),
      source = registerKnowledge(e);
    e.engine.userBindKnowledge({
      taskId: e.taskId,
      expectedRevision: e.engine.view(e.taskId).task.revision,
      collectionId: source.collectionId,
      generationHash: source.generationHash,
    });
    e.engine.userStart({
      taskId: e.taskId,
      expectedRevision: e.engine.view(e.taskId).task.revision,
      maxSteps: 8,
    });
    const issued = rootNext(e);
    settleModel(
      e,
      issued.execution!,
      {
        version: 1,
        kind: 'tool',
        message: 'read original',
        frontier: { summary: 'collect evidence', nextSteps: [], unresolved: [] },
        knowledgeTarget: {
          collectionId: source.collectionId,
          generationHash: source.generationHash,
        },
        tool: {
          name: 'knowledge.read',
          arguments: { documentId: source.document.id, offsetBytes: 0, maxBytes: 4096 },
        },
      },
      false,
    );
    const release = e.engine.userToolNext({
      id: randomUUID(),
      taskId: e.taskId,
      ownerEpoch: e.engine.view(e.taskId).task.ownerEpoch,
    });
    expect(release.released).toBe(true);
    const d = release.descriptor!;
    if (!('knowledge' in d)) throw new Error('Expected a knowledge tool descriptor');
    change(e, 'ULTRA', 'commander');
    expect(e.engine.userGet({ taskId: e.taskId })!.runtime!.architectureSwitch?.state).toBe(
      'DRAINING',
    );
    const otherId = randomUUID();
    e.store.transaction(() =>
      createAndStartResourceTask(
        e.engine,
        e.navigation,
        { ...e.input, taskId: otherId, requestId: randomUUID() },
        e.approvals,
        e.resources,
      ),
    );
    const other = e.engine.userGet({ taskId: otherId })!;
    expect(
      e.engine.userNextTurn({
        id: randomUUID(),
        taskId: otherId,
        ownerEpoch: other.view.task.ownerEpoch,
        runId: other.run!.id,
      }).execution,
    ).not.toBeNull();
    const result = await executeKnowledgeTool(e.dir, d.knowledge, d.call),
      resultHash = e.artifacts.put(canonicalJson(result)).hash;
    const receipt = e.artifacts.put(
      canonicalJson(
        KnowledgeToolReceiptSchema.parse({
          version: 1,
          executorVersion: 'builtin-knowledge-mcp-v1',
          requestId: d.requestId,
          attemptId: d.attemptId,
          argsHash: d.argsHash,
          knowledge: d.knowledge,
          resultArtifactHash: resultHash,
        }),
      ),
    ).hash;
    const command = {
      id: randomUUID(),
      taskId: e.taskId,
      ownerEpoch: e.engine.view(e.taskId).task.ownerEpoch,
      requestId: d.requestId,
      receiptArtifactHash: receipt,
    };
    e.engine.userToolResult(command);
    e.engine.userToolResult(command);
    e.engine.advanceRuntimeSwitches();
    const after = e.engine.userGet({ taskId: e.taskId })!;
    expect(after.runtime!.binding.architecture).toBe('ULTRA');
    expect(after.toolRequests.find((r) => r.id === d.requestId)?.resultArtifactHash).toBe(
      resultHash,
    );
    expect(workTiming(e.store, e.taskId).calls[0]).toMatchObject({
      queueMs: expect.any(Number),
      executionMs: expect.any(Number),
    });
    expect(
      workTiming(e.store, e.taskId).tools.find((t) => t.requestId === d.requestId)?.elapsedMs,
    ).toEqual(expect.any(Number));
    expect(
      e.store
        .events(e.taskId)
        .filter(
          (event) =>
            event.type === 'UserKnowledgeToolSettled' &&
            (event.payload as { detail?: { requestId?: string } }).detail?.requestId ===
              d.requestId,
        ),
    ).toHaveLength(1);
    expect(
      JSON.parse(e.artifacts.read(after.state.architectureHandoffHash!).toString('utf8'))
        .settledTools,
    ).toContainEqual(expect.objectContaining({ artifactHash: resultHash }));
  });
  it('restores a draining switch after restart without releasing unknown cost or refreshing allowance', () => {
    const e = setup('SINGLE'),
      before = e.engine.userGet({ taskId: e.taskId })!,
      issued = rootNext(e);
    release(e, issued.execution!);
    change(e, 'ULTRA', 'commander');
    e.engine = new Engine(e.store, e.artifacts, e.owner);
    e.engine.recoverUserRuns();
    e.engine.advanceRuntimeSwitches();
    const blocked = e.engine.userGet({ taskId: e.taskId })!;
    expect(blocked.runtime!.architectureSwitch?.state).toBe('BLOCKED');
    expect(blocked.runtime!.binding.architecture).toBe('SINGLE');
    expect(blocked.view.operations[0]?.status).toBe('UNKNOWN');
    settleModel(
      e,
      issued.execution!,
      {
        version: 1,
        kind: 'progress',
        message: 'recovered result',
        frontier: { summary: 'recover', nextSteps: ['continue'], unresolved: [] },
      },
      false,
    );
    e.engine.advanceRuntimeSwitches();
    const after = e.engine.userGet({ taskId: e.taskId })!;
    expect(after.runtime!.binding.architecture).toBe('ULTRA');
    expect(after.run!.maxSteps).toBe(before.run!.maxSteps - 1);
  });
});
