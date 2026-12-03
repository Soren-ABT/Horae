import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Engine } from '../packages/kernel/src/engine.js';
import { Store, ArtifactStore } from '../packages/storage/src/index.js';
import { canonicalJson } from '../packages/contracts/src/index.js';
import type {
  ClusterAction,
  ClusterNextResult,
  ClusterTurn,
} from '../packages/contracts/src/cluster.js';
import type { KnowledgeMaterialsPage } from '../packages/contracts/src/attachments.js';
import type { WorkProposal } from '../packages/contracts/src/user-task.js';
import {
  KnowledgeGenerationSchema,
  KnowledgeSummarySchema,
} from '../packages/contracts/src/knowledge.js';
import { KnowledgeToolReceiptSchema } from '../packages/contracts/src/user-knowledge.js';
import { getExpectedKnowledgeCatalog } from '../packages/knowledge/src/catalog.js';
import { estimateReservation } from '../packages/providers/src/billing.js';
import type * as Broker from '../packages/knowledge/src/broker.js';

const { executeKnowledgeTool } = (await import(
  new URL('../dist/packages/knowledge/src/broker.js', import.meta.url).href
)) as typeof Broker;
const fixtures: Array<{ directory: string; store: Store }> = [];
afterEach(() => {
  for (const { directory, store } of fixtures.splice(0)) {
    store.close();
    if (
      dirname(resolve(directory)) !== resolve(tmpdir()) ||
      !basename(directory).startsWith('horae-cluster-recall-')
    )
      throw new Error('UNSAFE_CLEANUP');
    rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

function setup(budgetMicroUsd = 500) {
  const directory = mkdtempSync(join(tmpdir(), 'horae-cluster-recall-')),
    store = new Store(directory),
    artifacts = new ArtifactStore(directory),
    ownerId = randomUUID(),
    epoch = store.claimOwner(ownerId, Date.now(), 60000),
    engine = new Engine(store, artifacts, { id: ownerId, epoch }),
    taskId = 'task';
  const e = { directory, store, artifacts, engine, taskId, ownerId, epoch };
  fixtures.push(e);
  store.putRecord('connection', 'offline', {
    id: 'offline',
    label: 'Offline actor fixture',
    provider: 'openai',
    model: 'offline',
    revision: 1,
    credentialRef: randomUUID(),
    verification: 'UNTESTED',
    deleted: false,
  });
  const rate = { numerator: 0, denominator: 1 },
    priceProfile = {
      id: 'fixed',
      revision: 1,
      provider: 'openai',
      model: 'offline',
      usageProfile: 'openai-responses-text-v1',
      currency: 'USD',
      unit: 'microUSD',
      requestShape: 'text-single-standard-no-tools-v1',
      rates: {
        input: rate,
        cachedInput: rate,
        output: rate,
        cacheWriteShort: rate,
        cacheWriteLong: rate,
      },
      fixedRequestMicroUsd: 10,
      inputTokenCeiling: 100000,
      outputTokenCeiling: 1000,
      provenance: { kind: 'user-configured', reference: 'Offline; no billable provider call' },
    };
  engine.userCreate(taskId, {
    mode: 'research',
    goal: 'Navigate a bounded authorized material catalog and read original evidence.',
    connectionId: 'offline',
    connectionRevision: 1,
    priceProfile,
    maxOutputTokens: 1000,
    budgetMicroUsd,
  });
  const documents = Array.from({ length: 22 }, (_, index) => {
    const bytes = artifacts.put(`original body ${index}; not directory evidence`);
    const path = `source/doc-${String(index).padStart(2, '0')}.txt`;
    return {
      id: createHash('sha256').update(path).digest('hex'),
      path,
      title: `doc-${String(index).padStart(2, '0')}.txt`,
      artifactHash: bytes.hash,
      size: bytes.size,
      mediaType: 'text/plain' as const,
      provenance: 'user-imported-text' as const,
      extractor: 'utf8-identity-v1' as const,
    };
  });
  const generation = KnowledgeGenerationSchema.parse({
    version: 1,
    kind: 'knowledge-generation',
    collectionId: 'collection',
    label: 'Selected sources',
    createdAt: '2026-11-01T00:00:00.000Z',
    previousGenerationHash: null,
    sourceManifestHash: artifacts.put('{}').hash,
    consistency: 'per-file-capture',
    indexVersion: 'unicode-bm25-v1',
    documents,
    totalBytes: documents.reduce((sum, document) => sum + document.size, 0),
    excludedCount: 0,
    partial: false,
  });
  const summary = KnowledgeSummarySchema.parse({
    id: generation.collectionId,
    label: generation.label,
    generationHash: artifacts.put(canonicalJson(generation)).hash,
    previousGenerationHash: null,
    createdAt: generation.createdAt,
    documentCount: documents.length,
    totalBytes: generation.totalBytes,
    excludedCount: 0,
    partial: false,
    profile: getExpectedKnowledgeCatalog().profile,
  });
  engine.knowledgeRegister({ summary, catalog: getExpectedKnowledgeCatalog() });
  for (const offset of [0, 10]) {
    const prepared = engine.attachmentIntakeFromRegistered({
      requestId: randomUUID(),
      documents: documents.slice(offset, offset + 10).map((document) => ({
        collectionId: summary.id,
        generationHash: summary.generationHash,
        documentId: document.id,
      })),
    });
    const selection = {
      requestId: prepared.requestId,
      manifestHash: prepared.manifestHash!,
      selectedItemIds: prepared.manifest!.items.map((item) => item.id).sort(),
    };
    if (offset === 0) engine.userAttachRoot(taskId, [selection]);
    else {
      const user = engine.userGet({ taskId })!;
      engine.userSubmitMessage({
        taskId,
        submissionId: randomUUID(),
        intent: 'SAVE',
        message: 'Include the next ten selected sources.',
        attachments: [selection],
        expectedInputVersion: user.view.task.inputVersion,
        expectedContractVersion: user.view.task.contractVersion,
        expectedAuthorizationVersion: user.view.task.authorizationVersion,
        expectedOwnerEpoch: user.view.task.ownerEpoch,
        expectedRunId: user.state.runId,
      });
    }
  }
  engine.userClusterConfigure({
    taskId,
    expectedRevision: engine.view(taskId).task.revision,
    strategy: 'ULTRA',
    roles: [
      { id: 'reader', tools: ['knowledge.search', 'knowledge.read'] },
      { id: 'no-knowledge', tools: [] },
    ].map(({ id, tools }) => ({
      id,
      label: id,
      model: {
        connectionId: 'offline',
        connectionRevision: 1,
        priceProfile,
        maxOutputTokens: 1000,
      },
      allowedTools: tools,
      writePaths: [],
      canSpawn: true,
    })),
    maxActive: 2,
    maxDepth: 2,
    maxTurnsPerScope: 12,
    reason: 'Offline material recall contract',
  });
  engine.userStart({ taskId, expectedRevision: engine.view(taskId).task.revision, maxSteps: 20 });
  spawn(e, 'worker');
  return { ...e, summary, documents };
}
type Env = ReturnType<typeof setup>;
type Core = Omit<Env, 'summary' | 'documents'>;
function action(e: Core, value: ClusterAction, scopeId = 'root') {
  const q = e.engine.userCluster({ taskId: e.taskId });
  return e.engine.userClusterAction({
    id: randomUUID(),
    taskId: e.taskId,
    planId: q.plan!.id,
    ownerEpoch: e.engine.view(e.taskId).task.ownerEpoch,
    scopeId,
    scopeEpoch:
      scopeId === 'root' ? q.plan!.revision : q.scopes.find((scope) => scope.id === scopeId)!.epoch,
    action: value,
  });
}
function spawn(e: Core, scopeId: string, roleId = 'reader', parent = 'root') {
  return action(
    e,
    {
      kind: 'spawn',
      scopeId,
      roleId,
      packet: {
        goal: 'Find and read a scoped original.',
        criterionIds: ['human-delivery'],
        acceptance: ['Return traceable evidence.'],
        facts: [],
        obligations: [],
        artifactHashes: [],
      },
      dependencies: [],
    },
    parent,
  );
}
function next(e: Core, scopeId = 'worker') {
  const q = e.engine.userCluster({ taskId: e.taskId });
  return e.engine.clusterNext({
    id: randomUUID(),
    taskId: e.taskId,
    planId: q.plan!.id,
    ownerEpoch: e.engine.view(e.taskId).task.ownerEpoch,
    scopeId,
    scopeEpoch: q.scopes.find((scope) => scope.id === scopeId)!.epoch,
  });
}
function packet(e: Core, n: ClusterNextResult) {
  const turn = e.store.getRecord<ClusterTurn>('cluster-operation', n.execution!.operationId)!;
  return JSON.parse(e.artifacts.read(turn.contextArtifactHash).toString('utf8')).packet as {
    knowledgeMaterials?: KnowledgeMaterialsPage;
    knowledgeRecall?: { resetReason: string | null };
    toolResults: Array<{ content: string }>;
  };
}
function proposal(extra: Partial<WorkProposal> = {}): WorkProposal {
  return {
    version: 1,
    kind: 'progress',
    message: 'Navigate only authorized material metadata.',
    frontier: { summary: 'Metadata is not original evidence.', nextSteps: [], unresolved: [] },
    ...extra,
  };
}
function settle(e: Core, n: ClusterNextResult, value: WorkProposal, observe = true) {
  const execution = n.execution!;
  e.engine.modelRelease({
    id: randomUUID(),
    taskId: e.taskId,
    ownerEpoch: e.engine.view(e.taskId).task.ownerEpoch,
    operationId: execution.operationId,
  });
  const candidate = e.artifacts.put(canonicalJson(value)),
    stream = e.artifacts.put('Offline result fixture; no external model call.');
  e.engine.modelResult(
    {
      id: randomUUID(),
      taskId: e.taskId,
      ownerEpoch: e.engine.view(e.taskId).task.ownerEpoch,
      operationId: execution.operationId,
      streamArtifactHash: stream.hash,
      candidateArtifactHash: candidate.hash,
    },
    {
      reason: 'complete',
      terminal: true,
      hasErrors: false,
      candidateArtifactHash: candidate.hash,
      responseArtifactHash: candidate.hash,
      streamArtifactHash: stream.hash,
      billing: {
        status: 'KNOWN',
        costMicroUsd: 10,
        source: 'reported-usage-price-estimate',
        profileHash: estimateReservation(execution.priceProfile).profileHash,
        unit: 'microUSD',
        tokens: {
          input: '1',
          output: '1',
          cachedInput: '0',
          cacheWriteShort: '0',
          cacheWriteLong: '0',
        },
        exceedsDeclaredTokenCeiling: false,
      },
    },
  );
  if (observe) e.engine.clusterObserve({ taskId: e.taskId, operationId: execution.operationId });
}
const recall = (input: WorkProposal['recallKnowledge']) =>
  proposal({ kind: 'recall', recallKnowledge: input });

describe('worker material recall is bounded metadata navigation', () => {
  it('reaches items after 16, queries metadata, then obtains a real scoped MCP read without duplicate model charges', async () => {
    const e = setup(),
      first = next(e),
      initial = packet(e, first).knowledgeMaterials!;
    expect(initial).toMatchObject({
      total: 20,
      nextOffset: 16,
      assurance: 'authorized-metadata-not-read-evidence',
    });
    expect(initial.items).toHaveLength(16);
    expect(JSON.stringify(initial)).not.toContain('original body');
    const beforeTools = e.engine.userGet({ taskId: e.taskId })!.toolBudget;
    settle(
      e,
      first,
      recall({ query: '', offset: 16, limit: 16, expectedCatalogHash: initial.catalogHash }),
    );
    const afterRecall = e.engine.view(e.taskId).budget;
    e.engine.clusterObserve({ taskId: e.taskId, operationId: first.execution!.operationId });
    expect(e.engine.view(e.taskId).budget).toEqual(afterRecall);
    expect(e.engine.userGet({ taskId: e.taskId })!.toolBudget).toEqual(beforeTools);
    const second = next(e),
      page = packet(e, second).knowledgeMaterials!;
    expect(next(e).execution!.operationId).toBe(second.execution!.operationId);
    expect(e.engine.userCluster({ taskId: e.taskId }).scopes[0]!.turnsAllocated).toBe(2);
    expect(page).toMatchObject({ total: 20, offset: 16, nextOffset: null });
    expect(page.items).toHaveLength(4);
    const row = page.items[3]!;
    if (row.kind !== 'ATTACHMENT') throw new Error('Expected attachment');
    settle(e, second, recall({ query: row.fileName, offset: 0, limit: 1 }));
    const queried = next(e),
      matches = packet(e, queried).knowledgeMaterials!;
    expect(matches).toMatchObject({ total: 1, offset: 0 });
    expect(matches.items[0]).toEqual(row);
    settle(
      e,
      queried,
      proposal({
        kind: 'tool',
        knowledgeTarget: row.target,
        tool: {
          name: 'knowledge.read',
          arguments: { documentId: row.documentId, offsetBytes: 0, maxBytes: 4096 },
        },
      }),
    );
    const queued = next(e),
      q = e.engine.userCluster({ taskId: e.taskId });
    const released = e.engine.userToolNext({
      id: randomUUID(),
      taskId: e.taskId,
      ownerEpoch: e.engine.view(e.taskId).task.ownerEpoch,
      scope: {
        planId: q.plan!.id,
        scopeId: 'worker',
        scopeEpoch: q.scopes[0]!.epoch,
        requestId: queued.knowledgeToolRequestId!,
      },
    });
    expect(released.released).toBe(true);
    const descriptor = released.descriptor!;
    if (!('knowledge' in descriptor)) throw new Error('Expected knowledge executor');
    expect(descriptor.knowledge.documentIds).toHaveLength(20);
    for (const hidden of e.documents.slice(20))
      expect(descriptor.knowledge.documentIds).not.toContain(hidden.id);
    const result = await executeKnowledgeTool(e.directory, descriptor.knowledge, descriptor.call),
      body = e.artifacts.put(canonicalJson(result)),
      receipt = e.artifacts.put(
        canonicalJson(
          KnowledgeToolReceiptSchema.parse({
            version: 1,
            executorVersion: 'builtin-knowledge-mcp-v1',
            requestId: descriptor.requestId,
            attemptId: descriptor.attemptId,
            argsHash: descriptor.argsHash,
            knowledge: descriptor.knowledge,
            resultArtifactHash: body.hash,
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
    const observed = packet(e, next(e));
    expect(JSON.stringify(observed.toolResults)).toContain('original body');
    expect(observed.knowledgeMaterials!.offset).toBe(0);
    expect(e.engine.userGet({ taskId: e.taskId })!.toolBudget.callsAllocated).toBe(
      beforeTools.callsAllocated + 1,
    );
  });

  it.each([
    { offset: 16, expectedCatalogHash: '0'.repeat(64), reason: 'KNOWLEDGE_CATALOG_CHANGED' },
    { offset: 16, reason: 'INVALID_KNOWLEDGE_CURSOR' },
    { offset: 21, useCurrentHash: true, reason: 'INVALID_KNOWLEDGE_CURSOR' },
  ])('resets an invalid catalog cursor visibly: $reason / $offset', (input) => {
    const e = setup(),
      first = next(e),
      page = packet(e, first).knowledgeMaterials!;
    settle(
      e,
      first,
      recall({
        query: '',
        offset: input.offset,
        limit: 2,
        ...(input.useCurrentHash
          ? { expectedCatalogHash: page.catalogHash }
          : input.expectedCatalogHash
            ? { expectedCatalogHash: input.expectedCatalogHash }
            : {}),
      }),
    );
    const result = packet(e, next(e));
    expect(result.knowledgeMaterials).toMatchObject({ offset: 0, total: 20, nextOffset: 2 });
    expect(result.knowledgeRecall!.resetReason).toBe(input.reason);
    expect(e.engine.userGet({ taskId: e.taskId })!.toolBudget.callsAllocated).toBe(0);
  });

  it('filters unauthorized metadata before pagination and inherits exactly the parent scope', () => {
    const e = setup();
    spawn(e, 'child', 'reader', 'worker');
    const first = next(e, 'child'),
      initial = packet(e, first).knowledgeMaterials!;
    expect(initial.total).toBe(20);
    for (const hidden of e.documents.slice(20))
      expect(JSON.stringify(initial)).not.toContain(hidden.id);
    settle(e, first, recall({ query: 'doc-21', offset: 0, limit: 16 }));
    expect(packet(e, next(e, 'child')).knowledgeMaterials!.items).toEqual([]);
    const parent = e.store.getRecord<{ bindings: unknown }>('cluster-knowledge-scope', 'worker')!;
    expect(e.store.getRecord('cluster-knowledge-scope', 'child')).toMatchObject({
      bindings: parent.bindings,
    });
  });

  it('rejects a directory request without issued knowledge authority and rejects root recall mixed into a worker request', () => {
    const e = setup();
    spawn(e, 'blind', 'no-knowledge');
    const blind = next(e, 'blind');
    expect(packet(e, blind).knowledgeRecall).toBeUndefined();
    settle(e, blind, recall({ query: '', offset: 0, limit: 16 }));
    expect(
      e.engine.userCluster({ taskId: e.taskId }).scopes.find((s) => s.id === 'blind'),
    ).toMatchObject({ state: 'BLOCKED', reason: 'CLUSTER_TOOL_DENIED' });
    const worker = next(e);
    settle(
      e,
      worker,
      proposal({
        kind: 'recall',
        recallKnowledge: { query: '', offset: 0, limit: 16 },
        recallMessageIds: ['root-message'],
      }),
    );
    expect(
      e.engine.userCluster({ taskId: e.taskId }).scopes.find((s) => s.id === 'worker'),
    ).toMatchObject({ state: 'BLOCKED', reason: 'SCOPE_HISTORY_DENIED', frontier: null });
  });

  it('clears pagination at handoff, and late settled recall cannot survive pause plus revocation', () => {
    const e = setup(),
      first = next(e),
      initial = packet(e, first).knowledgeMaterials!;
    settle(
      e,
      first,
      recall({ query: '', offset: 16, limit: 16, expectedCatalogHash: initial.catalogHash }),
    );
    action(e, {
      kind: 'handoff',
      target: 'worker',
      roleId: 'reader',
      checkpoint: 'Retain task obligations; rebuild current metadata.',
    });
    const fresh = next(e);
    expect(packet(e, fresh).knowledgeMaterials!.offset).toBe(0);
    settle(
      e,
      fresh,
      recall({ query: '', offset: 16, limit: 16, expectedCatalogHash: initial.catalogHash }),
      false,
    );
    e.engine.userPause({
      taskId: e.taskId,
      expectedRevision: e.engine.view(e.taskId).task.revision,
    });
    const association = e.engine.userAttachmentsGet({ taskId: e.taskId }).items[0]!;
    const task = e.engine.view(e.taskId).task;
    e.engine.userRevokeAttachment({
      taskId: e.taskId,
      associationId: association.id,
      expectedRevision: task.revision,
      expectedAuthorizationVersion: task.authorizationVersion,
    });
    const budget = e.engine.view(e.taskId).budget;
    e.engine.clusterObserve({ taskId: e.taskId, operationId: fresh.execution!.operationId });
    expect(e.engine.view(e.taskId).budget).toEqual(budget);
    expect(e.engine.userCluster({ taskId: e.taskId }).scopes[0]).toMatchObject({
      state: 'CANCELLED',
    });
    expect(e.engine.userCluster({ taskId: e.taskId }).scopes[0]!.recallKnowledge).toBeUndefined();
    expect(next(e).execution).toBeNull();
  });

  it('recovery twice keeps paid observations idempotent and revalidates the saved page on resume', () => {
    const e = setup(),
      first = next(e),
      initial = packet(e, first).knowledgeMaterials!;
    settle(
      e,
      first,
      recall({ query: '', offset: 16, limit: 16, expectedCatalogHash: initial.catalogHash }),
    );
    const budget = e.engine.view(e.taskId).budget;
    for (let attempt = 0; attempt < 2; attempt++) {
      e.store.close();
      e.store = new Store(e.directory);
      fixtures.find((entry) => entry.directory === e.directory)!.store = e.store;
      e.engine = new Engine(e.store, e.artifacts, { id: e.ownerId, epoch: e.epoch });
      e.engine.recoverUserRuns();
      e.engine.clusterObserve({ taskId: e.taskId, operationId: first.execution!.operationId });
      expect(e.engine.view(e.taskId).budget).toEqual(budget);
      expect(e.engine.userCluster({ taskId: e.taskId }).scopes[0]!.recallKnowledge).toMatchObject({
        offset: 16,
        expectedCatalogHash: initial.catalogHash,
      });
    }
    const user = e.engine.userGet({ taskId: e.taskId })!;
    e.engine.userResume({
      taskId: e.taskId,
      runId: user.run!.id,
      expectedRevision: user.view.task.revision,
    });
    expect(packet(e, next(e)).knowledgeMaterials!.offset).toBe(16);
    expect(e.engine.userCluster({ taskId: e.taskId }).scopes[0]!.turnsAllocated).toBe(2);
  });

  it('charges each recall model turn against the shared budget and keeps the root integration reserve', () => {
    // One unresolved worker protects two root calls: collection plus final integration.
    const e = setup(40);
    for (let i = 0; i < 2; i++) {
      const issued = next(e);
      expect(issued.execution).not.toBeNull();
      settle(e, issued, recall({ query: '', offset: 0, limit: 1 }));
    }
    expect(next(e)).toMatchObject({ execution: null, reason: 'BUDGET_PROTECTED' });
    expect(e.engine.view(e.taskId).budget).toMatchObject({ spent: 20, reserved: 0, available: 20 });
    expect(e.engine.userGet({ taskId: e.taskId })!.toolBudget.callsAllocated).toBe(0);
  });

  it('rejects non-recall proposals carrying a recall request before applying their frontier or inbox', () => {
    const e = setup(),
      first = next(e),
      before = e.engine.userCluster({ taskId: e.taskId }).scopes[0]!;
    settle(
      e,
      first,
      proposal({ kind: 'progress', recallKnowledge: { query: '', offset: 0, limit: 1 } }),
    );
    const after = e.engine.userCluster({ taskId: e.taskId }).scopes[0]!;
    expect(after).toMatchObject({
      state: 'FAILED',
      reason: 'INVALID_PROPOSAL',
      frontier: before.frontier,
      inboxCursor: before.inboxCursor,
    });
    expect(after.recallKnowledge).toBeUndefined();
  });
});
