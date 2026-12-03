import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { Engine } from '../packages/kernel/src/engine.js';
import { Store, ArtifactStore } from '../packages/storage/src/index.js';
import { canonicalJson } from '../packages/contracts/src/index.js';
import {
  KnowledgeGenerationSchema,
  KnowledgeSummarySchema,
  type KnowledgeBinding,
} from '../packages/contracts/src/knowledge.js';
import { expectedKnowledgeCatalog } from '../packages/knowledge/src/catalog.js';
import type { ClusterAction } from '../packages/contracts/src/cluster.js';
import { KnowledgeToolReceiptSchema } from '../packages/contracts/src/user-knowledge.js';
import { estimateReservation } from '../packages/providers/src/billing.js';
import type * as Broker from '../packages/knowledge/src/broker.js';
const brokerUrl = new URL('../dist/packages/knowledge/src/broker.js', import.meta.url).href;
const { executeKnowledgeTool } = (await import(brokerUrl)) as typeof Broker;
const fixtures: Array<{ root: string; store: Store }> = [];
afterEach(() => {
  for (const { root, store } of fixtures.splice(0)) {
    store.close();
    if (
      dirname(resolve(root)) !== resolve(tmpdir()) ||
      !basename(root).startsWith('horae-cluster-attachment-')
    )
      throw new Error('UNSAFE_CLEANUP');
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
async function scopedScenario(pause = false) {
  const root = mkdtempSync(join(tmpdir(), 'horae-cluster-attachment-')),
    store = new Store(root),
    artifacts = new ArtifactStore(root),
    ownerId = randomUUID(),
    epoch = store.claimOwner(ownerId, Date.now(), 60000),
    engine = new Engine(store, artifacts, { id: ownerId, epoch }),
    taskId = 'task';
  fixtures.push({ root, store });
  store.putRecord('connection', 'model', {
    id: 'model',
    label: 'Offline',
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
      provenance: { kind: 'user-configured', reference: 'Offline actor fixture, no network' },
    };
  engine.userCreate(taskId, {
    mode: 'research',
    goal: 'Read only explicitly selected materials.',
    connectionId: 'model',
    connectionRevision: 1,
    budgetMicroUsd: 200,
    maxOutputTokens: 1000,
    priceProfile,
  });
  const documents = ['a.md', 'b.md'].map((path) => {
    const body = artifacts.put('# ' + path + '\nselected evidence');
    return {
      id: createHash('sha256').update(path).digest('hex'),
      path,
      title: path,
      artifactHash: body.hash,
      size: body.size,
      mediaType: 'text/markdown' as const,
      provenance: 'user-imported-text' as const,
      extractor: 'utf8-identity-v1' as const,
    };
  });
  const generation = KnowledgeGenerationSchema.parse({
      version: 1,
      kind: 'knowledge-generation',
      collectionId: 'collection',
      label: 'Collection',
      createdAt: '2026-11-01T00:00:00.000Z',
      previousGenerationHash: null,
      sourceManifestHash: artifacts.put('{}').hash,
      consistency: 'per-file-capture',
      indexVersion: 'unicode-bm25-v1',
      documents,
      totalBytes: documents.reduce((n, d) => n + d.size, 0),
      excludedCount: 0,
      partial: false,
    }),
    generationHash = artifacts.put(canonicalJson(generation)).hash,
    catalog = expectedKnowledgeCatalog();
  const summary = KnowledgeSummarySchema.parse({
    id: 'collection',
    label: 'Collection',
    generationHash,
    previousGenerationHash: null,
    createdAt: generation.createdAt,
    documentCount: 2,
    totalBytes: generation.totalBytes,
    excludedCount: 0,
    partial: false,
    profile: catalog.profile,
  });
  engine.knowledgeRegister({ summary, catalog });
  const binding = { collectionId: 'collection', generationHash, catalogHash: catalog.catalogHash };
  const selection = (index: number) => {
    const requestId = 'prepare-' + index,
      document = documents[index]!,
      manifestHash = artifacts.put(
        canonicalJson({
          version: 1,
          kind: 'message-attachment-manifest',
          requestId,
          createdAt: generation.createdAt,
          items: [
            {
              id: 'item',
              fileName: document.path,
              originalHash: document.artifactHash,
              originalSize: document.size,
              binding,
              document,
            },
          ],
          failedItems: [],
        }),
      ).hash;
    store.putRecord('prepared-attachment', requestId, { requestId, manifestHash });
    return { requestId, manifestHash, selectedItemIds: ['item'] };
  };
  engine.userAttachRoot(taskId, [selection(0)]);
  engine.userClusterConfigure({
    taskId,
    expectedRevision: engine.view(taskId).task.revision,
    strategy: 'ULTRA',
    roles: [
      {
        id: 'reader',
        label: 'Read selected source',
        model: {
          connectionId: 'model',
          connectionRevision: 1,
          priceProfile,
          maxOutputTokens: 1000,
        },
        allowedTools: ['knowledge.read', 'knowledge.search'],
        writePaths: [],
        canSpawn: true,
      },
    ],
    maxActive: 2,
    maxDepth: 2,
    maxTurnsPerScope: 4,
    reason: 'Offline scope test',
  });
  engine.userStart({ taskId, expectedRevision: engine.view(taskId).task.revision, maxSteps: 20 });
  const action = (value: ClusterAction, scopeId = 'root') => {
    const view = engine.userCluster({ taskId });
    return engine.userClusterAction({
      id: randomUUID(),
      taskId,
      planId: view.plan!.id,
      ownerEpoch: engine.view(taskId).task.ownerEpoch,
      scopeId,
      scopeEpoch:
        scopeId === 'root'
          ? view.plan!.revision
          : view.scopes.find((scope) => scope.id === scopeId)!.epoch,
      action: value,
    });
  };
  const spawn = (scopeId: string, parent = 'root') =>
    action(
      {
        kind: 'spawn',
        scopeId,
        roleId: 'reader',
        packet: {
          goal: 'Read the selected file.',
          criterionIds: ['human-delivery'],
          acceptance: ['Return source references.'],
          facts: [],
          obligations: [],
          artifactHashes: [],
        },
        dependencies: [],
      },
      parent,
    );
  spawn('parent');
  spawn('child', 'parent');
  const scope = (id: string) =>
    store.getRecord<{ bindings: KnowledgeBinding[]; artifactHash: string }>(
      'cluster-knowledge-scope',
      id,
    )!;
  expect(scope('parent').bindings).toEqual([{ ...binding, documentIds: [documents[0]!.id] }]);
  expect(scope('child').bindings).toEqual(scope('parent').bindings);
  expect(artifacts.read(scope('child').artifactHash).toString('utf8')).toContain(documents[0]!.id);
  const cluster = engine.userCluster({ taskId }),
    planId = cluster.plan!.id,
    scopeEpoch = cluster.scopes.find((entry) => entry.id === 'parent')!.epoch;
  const next = () =>
    engine.clusterNext({
      id: randomUUID(),
      taskId,
      planId,
      ownerEpoch: engine.view(taskId).task.ownerEpoch,
      scopeId: 'parent',
      scopeEpoch,
    });
  const model = next(),
    execution = model.execution!;
  expect(execution).not.toBeNull();
  engine.modelRelease({
    id: randomUUID(),
    taskId,
    ownerEpoch: engine.view(taskId).task.ownerEpoch,
    operationId: execution.operationId,
  });
  const proposal = artifacts.put(
      canonicalJson({
        version: 1,
        kind: 'tool',
        message: 'Read the scoped selected source.',
        frontier: { summary: 'Read selected evidence', nextSteps: [], unresolved: [] },
        knowledgeTarget: {
          collectionId: binding.collectionId,
          generationHash: binding.generationHash,
        },
        tool: {
          name: 'knowledge.read',
          arguments: { documentId: documents[0]!.id, offsetBytes: 0, maxBytes: 4096 },
        },
      }),
    ),
    stream = artifacts.put('Trusted offline model-result metadata fixture; no API request.');
  engine.modelResult(
    {
      id: randomUUID(),
      taskId,
      ownerEpoch: engine.view(taskId).task.ownerEpoch,
      operationId: execution.operationId,
      streamArtifactHash: stream.hash,
      candidateArtifactHash: proposal.hash,
    },
    {
      reason: 'complete',
      terminal: true,
      hasErrors: false,
      candidateArtifactHash: proposal.hash,
      responseArtifactHash: proposal.hash,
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
  // The final available tool call/result slot remains valid after its reservation consumes fresh-admission headroom.
  store.putRecord('user-tool-budget', taskId, {
    callsAllocated: 999,
    resultBytesUsed: 32 * 1048576 - 32768,
    resultBytesReserved: 0,
    scannedBytesUsed: 0,
    scannedBytesReserved: 0,
  });
  engine.clusterObserve({ taskId, operationId: execution.operationId });
  const pending = next();
  expect(pending.execution).toBeNull();
  expect(pending.knowledgeToolRequestId).toBeTruthy();
  const runtimeScope = {
    planId,
    scopeId: 'parent',
    scopeEpoch,
    requestId: pending.knowledgeToolRequestId!,
  };
  expect(() =>
    engine.userToolNext({
      id: randomUUID(),
      taskId,
      ownerEpoch: engine.view(taskId).task.ownerEpoch,
      scope: { ...runtimeScope, scopeId: 'child' },
    }),
  ).toThrow(/exact scoped/);
  const released = engine.userToolNext({
    id: randomUUID(),
    taskId,
    ownerEpoch: engine.view(taskId).task.ownerEpoch,
    scope: runtimeScope,
  });
  expect(released.released).toBe(true);
  const dispatched = next();
  expect(dispatched.knowledgeToolRequestId).toBeUndefined();
  expect(dispatched.reason).toBe('KNOWLEDGE_TOOL_DISPATCHED');
  expect(
    engine.userCluster({ taskId }).scopes.find((entry) => entry.id === 'parent')!
      .knowledgeToolRunnable,
  ).toBe(false);
  const descriptor = released.descriptor!;
  if (!('knowledge' in descriptor)) throw new Error('Wrong executor');
  expect(descriptor.knowledge.documentIds).toEqual([documents[0]!.id]);
  const inFlight = executeKnowledgeTool(root, descriptor.knowledge, descriptor.call);
  if (pause) {
    engine.userPause({ taskId, expectedRevision: engine.view(taskId).task.revision });
    const stopped = engine.userGet({ taskId })!;
    expect(stopped.run!.state).toBe('PAUSED');
    expect(stopped.toolBudget).toMatchObject({
      callsAllocated: 1000,
      scannedBytesUsed: documents[0]!.size,
      scannedBytesReserved: 0,
      resultBytesReserved: 0,
      resultBytesUsed: 32 * 1048576,
    });
    expect(engine.userToolPending({ taskId })).toEqual([]);
    const original = store.getRecord<{
      state: string;
      attemptId: string;
      receiptArtifactHash: string | null;
    }>('user-tool-request', descriptor.requestId)!;
    expect(original.state).toBe('STALE');
    expect(original.attemptId).toBe(descriptor.attemptId);
    const late = await inFlight,
      lateResult = artifacts.put(canonicalJson(late)),
      lateReceipt = artifacts.put(
        canonicalJson(
          KnowledgeToolReceiptSchema.parse({
            version: 1,
            executorVersion: 'builtin-knowledge-mcp-v1',
            requestId: descriptor.requestId,
            attemptId: descriptor.attemptId,
            argsHash: descriptor.argsHash,
            knowledge: descriptor.knowledge,
            resultArtifactHash: lateResult.hash,
          }),
        ),
      );
    const before = engine.userGet({ taskId })!.toolBudget;
    engine.userToolResult({
      id: randomUUID(),
      taskId,
      ownerEpoch: engine.view(taskId).task.ownerEpoch,
      requestId: descriptor.requestId,
      receiptArtifactHash: lateReceipt.hash,
    });
    expect(engine.userGet({ taskId })!.toolBudget).toEqual(before);
    expect(store.getRecord('cluster-tool-result', descriptor.requestId)).toBeUndefined();
    expect(store.getRecord('user-tool-request', descriptor.requestId)).toMatchObject({
      state: 'STALE',
      attemptId: descriptor.attemptId,
      receiptArtifactHash: lateReceipt.hash,
    });
    engine.userResume({
      taskId,
      runId: stopped.run!.id,
      expectedRevision: engine.view(taskId).task.revision,
    });
    const fresh = engine.userCluster({ taskId }),
      freshParent = fresh.scopes.find((entry) => entry.id === 'parent')!;
    const after = engine.clusterNext({
      id: randomUUID(),
      taskId,
      planId: fresh.plan!.id,
      ownerEpoch: engine.view(taskId).task.ownerEpoch,
      scopeId: 'parent',
      scopeEpoch: freshParent.epoch,
    });
    expect(after.knowledgeToolRequestId).toBeUndefined();
    expect(after.execution).not.toBeNull();
    expect(after.turn!.id).not.toBe(model.turn!.id);
    const packet = JSON.parse(artifacts.read(after.turn!.contextArtifactHash).toString('utf8')) as {
      packet: { toolResults: unknown[] };
    };
    expect(packet.packet.toolResults).toEqual([]);
    action({ kind: 'close', target: 'parent', reason: 'No replay of the interrupted read.' });
    return;
  }
  const result = await inFlight,
    resultArtifact = artifacts.put(canonicalJson(result));
  const receipt = artifacts.put(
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
  engine.userToolResult({
    id: randomUUID(),
    taskId,
    ownerEpoch: engine.view(taskId).task.ownerEpoch,
    requestId: descriptor.requestId,
    receiptArtifactHash: receipt.hash,
  });
  expect(
    engine.userCluster({ taskId }).scopes.find((entry) => entry.id === 'parent')!
      .knowledgeToolRunnable,
  ).toBe(true);
  const continued = next();
  expect(continued.execution).not.toBeNull();
  const context = JSON.parse(
    artifacts.read(continued.turn!.contextArtifactHash).toString('utf8'),
  ) as {
    packet: {
      toolResults: Array<{ requestId?: string; receiptArtifactHash?: string; result: unknown }>;
    };
  };
  expect(context.packet.toolResults).toContainEqual(
    expect.objectContaining({
      requestId: descriptor.requestId,
      receiptArtifactHash: receipt.hash,
      result,
    }),
  );
  expect(engine.userGet({ taskId })!.toolBudget).toMatchObject({
    callsAllocated: 1000,
    scannedBytesUsed: documents[0]!.size,
    scannedBytesReserved: 0,
    resultBytesReserved: 0,
  });
  engine.modelRelease({
    id: randomUUID(),
    taskId,
    ownerEpoch: engine.view(taskId).task.ownerEpoch,
    operationId: continued.execution!.operationId,
  });
  const progress = artifacts.put(
    canonicalJson({
      version: 1,
      kind: 'progress',
      message: 'The last admitted read is available; no further tools are authorized by quota.',
      frontier: { summary: 'Read complete', nextSteps: [], unresolved: [] },
    }),
  );
  engine.modelResult(
    {
      id: randomUUID(),
      taskId,
      ownerEpoch: engine.view(taskId).task.ownerEpoch,
      operationId: continued.execution!.operationId,
      streamArtifactHash: stream.hash,
      candidateArtifactHash: progress.hash,
    },
    {
      reason: 'complete',
      terminal: true,
      hasErrors: false,
      candidateArtifactHash: progress.hash,
      responseArtifactHash: progress.hash,
      streamArtifactHash: stream.hash,
      billing: {
        status: 'KNOWN',
        costMicroUsd: 10,
        source: 'reported-usage-price-estimate',
        profileHash: estimateReservation(continued.execution!.priceProfile).profileHash,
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
  engine.clusterObserve({ taskId, operationId: continued.execution!.operationId });
  action({ kind: 'close', target: 'parent', reason: 'Completed the bounded source-read fixture.' });
  const old = engine.userCluster({ taskId }),
    current = engine.userGet({ taskId })!,
    runId = current.run!.id;
  const queued = engine.userSubmitMessage({
    submissionId: 'next-material',
    taskId,
    message: 'Also consider the second selected file.',
    attachments: [selection(1)],
    intent: 'QUEUE',
    expectedInputVersion: current.view.task.inputVersion,
    expectedContractVersion: current.view.task.contractVersion,
    expectedAuthorizationVersion: current.view.task.authorizationVersion,
    expectedOwnerEpoch: current.view.task.ownerEpoch,
    expectedRunId: runId,
  });
  expect(queued.receipt.status).toBe('QUEUED');
  expect(scope('parent').bindings[0]!.documentIds).toEqual([documents[0]!.id]);
  engine.userInboxYield({ taskId, expectedRunId: runId });
  expect(engine.userInboxApply({ taskId })?.receipt.status).toBe('APPLIED');
  expect(scope('parent').bindings[0]!.documentIds).toEqual([documents[0]!.id]);
  expect(scope('child').bindings[0]!.documentIds).toEqual([documents[0]!.id]);
  const budget = engine.view(taskId).budget;
  expect(() =>
    engine.clusterNext({
      id: randomUUID(),
      taskId,
      planId: old.plan!.id,
      ownerEpoch: engine.view(taskId).task.ownerEpoch,
      scopeId: 'parent',
      scopeEpoch: old.scopes.find((entry) => entry.id === 'parent')!.epoch,
    }),
  ).toThrow(/Cluster changed/);
  expect(engine.view(taskId).budget).toEqual(budget);
}
it('freezes masks through a real scoped MCP receipt, intersects grandchildren, and never revives old scopes after queued materials change', () =>
  scopedScenario());
it('conservatively releases a paused scoped read reservation once and retains late MCP receipt only as historical evidence', () =>
  scopedScenario(true));
