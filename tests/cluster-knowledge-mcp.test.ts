import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { KernelClient as ClientType, TaskView } from '../packages/kernel/src/index.js';
import type { ClusterScopeRunOptions } from '../packages/kernel/src/cluster-runner.js';
import type { ClusterSupervisor as SupervisorType } from '../packages/control/src/cluster-supervisor.js';
import type { UserClusterView, ClusterAction } from '../packages/contracts/src/cluster.js';
import type {
  UserTaskView,
  UserToolRequest,
  UserToolNextResult,
} from '../packages/contracts/src/user-task.js';
import { canonicalJson } from '../packages/contracts/src/index.js';
import { ArtifactStore, openStore } from '../packages/storage/src/index.js';
import { KnowledgeAuthority } from '../packages/kernel/src/knowledge-state.js';
import { createAttachmentGenerations } from '../packages/knowledge/src/attachment-generation.js';
import { getExpectedKnowledgeCatalog } from '../packages/knowledge/src/catalog.js';
import { KnowledgeGenerationSchema } from '../packages/contracts/src/knowledge.js';

const { KernelClient } = (await import(
  new URL('../dist/packages/kernel/src/index.js', import.meta.url).href
)) as { KernelClient: typeof ClientType };
const { runClusterScope } = (await import(
  new URL('../dist/packages/kernel/src/cluster-runner.js', import.meta.url).href
)) as typeof import('../packages/kernel/src/cluster-runner.js');
const { ClusterSupervisor } = (await import(
  new URL('../dist/packages/control/src/cluster-supervisor.js', import.meta.url).href
)) as { ClusterSupervisor: typeof SupervisorType };
const { reconcileUserTask } = (await import(
  new URL('../dist/packages/kernel/src/user-runner.js', import.meta.url).href
)) as typeof import('../packages/kernel/src/user-runner.js');
const cleanups: Array<{ directory: string; client: ClientType; supervisor?: SupervisorType }> = [];
afterEach(async () => {
  for (const e of cleanups.splice(0)) {
    e.supervisor?.stopAdmitting();
    await e.supervisor?.drain();
    await e.client.close();
    if (
      dirname(resolve(e.directory)) !== resolve(tmpdir()) ||
      !basename(e.directory).startsWith('horae-cluster-mcp-')
    )
      throw new Error('UNSAFE_TEST_CLEANUP');
    rmSync(e.directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
const digest = (v: unknown) => createHash('sha256').update(canonicalJson(v)).digest('hex');
function price() {
  const rate = { numerator: 0, denominator: 1 };
  return {
    id: 'offline-cluster-mcp-fee',
    revision: 1,
    provider: 'openai',
    model: 'offline-cluster-mcp',
    usageProfile: 'openai-responses-text-v1',
    currency: 'USD',
    unit: 'microUSD',
    requestShape: 'text-single-standard-no-tools-v1',
    rates: {
      input: rate,
      output: rate,
      cachedInput: rate,
      cacheWriteShort: rate,
      cacheWriteLong: rate,
    },
    fixedRequestMicroUsd: 10,
    inputTokenCeiling: 100000,
    outputTokenCeiling: 1000,
    provenance: {
      kind: 'user-configured',
      reference: 'Offline fixed fixture fee; no provider billing',
    },
  };
}
function proposal(kind: string, extra: Record<string, unknown> = {}) {
  return {
    version: 1,
    kind,
    message: 'Bounded worker uses the exact frozen source.',
    frontier: { summary: 'Use only the authorized attachment.', nextSteps: [], unresolved: [] },
    ...extra,
  };
}
function response(value: unknown) {
  return new Response(
    [
      { type: 'response.output_text.delta', delta: JSON.stringify(value) },
      {
        type: 'response.completed',
        response: {
          id: randomUUID(),
          status: 'completed',
          model: 'offline-cluster-mcp',
          service_tier: 'default',
          output: [],
          usage: {
            input_tokens: 4,
            output_tokens: 2,
            total_tokens: 6,
            input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
            output_tokens_details: { reasoning_tokens: 0 },
          },
        },
      },
    ]
      .map((event) => `data: ${JSON.stringify(event)}\n\n`)
      .join(''),
    { headers: { 'content-type': 'text/event-stream' } },
  );
}
type Packet = Record<string, any>;
function packet(init: RequestInit | undefined): Packet {
  const body = JSON.parse(String(init?.body));
  return JSON.parse(
    body.input.split('\nBEGIN_CLUSTER_PACKET\n')[1].split('\nEND_CLUSTER_PACKET')[0],
  );
}
async function setup() {
  const directory = mkdtempSync(join(tmpdir(), 'horae-cluster-mcp-')),
    store = openStore(directory),
    artifacts = new ArtifactStore(directory);
  store.putRecord('connection', 'offline', {
    id: 'offline',
    label: 'Offline SDK fixture',
    provider: 'openai',
    model: 'offline-cluster-mcp',
    revision: 1,
    credentialRef: randomUUID(),
    verification: 'UNTESTED',
    deleted: false,
  });
  const sources = [
    { fileName: 'visible.txt', text: 'scope-visible shared-token exact permitted original' },
    { fileName: 'hidden.txt', text: 'scope-hidden shared-token secret must never be disclosed' },
  ];
  const summary = createAttachmentGenerations(
    directory,
    'public-fixture-' + randomUUID(),
    sources.map((s, index) => {
      const bytes = artifacts.put(s.text);
      return {
        index,
        id: `input-${index}`,
        fileName: s.fileName,
        documentPath: `0${index + 1}/${s.fileName}`,
        kind: 'TEXT' as const,
        failed: false,
        originalHash: bytes.hash,
        originalSize: bytes.size,
      };
    }),
  )[0]!;
  new KnowledgeAuthority(store, artifacts).register({
    summary,
    catalog: getExpectedKnowledgeCatalog(),
  });
  const generation = KnowledgeGenerationSchema.parse(
      JSON.parse(artifacts.read(summary.generationHash).toString('utf8')),
    ),
    visible = generation.documents[0]!,
    hidden = generation.documents[1]!;
  store.close();
  const client = await KernelClient.open(directory),
    cleanup = { directory, client } as (typeof cleanups)[number];
  cleanups.push(cleanup);
  const mutate = async <T>(method: string, input: unknown, taskId?: string) =>
    (
      await client.request<{ result: T }>(method, {
        id: randomUUID(),
        hash: digest({ method, input }),
        ...(taskId ? { taskId } : {}),
        input,
      })
    ).result;
  const taskId = randomUUID();
  await mutate<TaskView>(
    'control.userCreate',
    {
      mode: 'research',
      goal: 'Read the explicitly attached evidence with scoped independent work.',
      acceptanceCriteria: [
        { id: 'bounded', text: 'Return a sourced contribution for independent final review.' },
      ],
      connectionId: 'offline',
      connectionRevision: 1,
      priceProfile: price(),
      maxOutputTokens: 1000,
      budgetMicroUsd: 300,
    },
    taskId,
  );
  const prepared = await mutate<
    import('../packages/contracts/src/attachments.js').AttachmentPreparation
  >('control.attachmentIntakeFromRegistered', {
    requestId: randomUUID(),
    documents: [
      { collectionId: summary.id, generationHash: summary.generationHash, documentId: visible.id },
    ],
  });
  let user = await client.request<UserTaskView>('control.userTask', { taskId });
  await mutate('control.userSubmit', {
    taskId,
    submissionId: randomUUID(),
    intent: 'SAVE',
    message: '',
    attachments: [
      {
        requestId: prepared.requestId,
        manifestHash: prepared.manifestHash,
        selectedItemIds: prepared.manifest!.items.map((i) => i.id).sort(),
      },
    ],
    expectedInputVersion: user.view.task.inputVersion,
    expectedContractVersion: user.view.task.contractVersion,
    expectedAuthorizationVersion: user.view.task.authorizationVersion,
    expectedOwnerEpoch: user.view.task.ownerEpoch,
    expectedRunId: user.state.runId,
  });
  user = await client.request<UserTaskView>('control.userTask', { taskId });
  await mutate('control.userClusterConfigure', {
    taskId,
    expectedRevision: user.view.task.revision,
    strategy: 'DELEGATED',
    roles: [
      {
        id: 'reader',
        label: 'Frozen scoped reader',
        model: {
          connectionId: 'offline',
          connectionRevision: 1,
          priceProfile: price(),
          maxOutputTokens: 1000,
        },
        allowedTools: ['knowledge.search', 'knowledge.read'],
        writePaths: [],
        canSpawn: false,
      },
    ],
    maxActive: 2,
    maxDepth: 1,
    maxTurnsPerScope: 5,
    providerConcurrency: { openai: 2, anthropic: 1, google: 1 },
    reason: 'Explicit test-only scoped knowledge authorization',
  });
  user = await client.request<UserTaskView>('control.userTask', { taskId });
  await mutate('control.userStart', {
    taskId,
    expectedRevision: user.view.task.revision,
    maxSteps: 3,
  });
  const cluster = () => client.request<UserClusterView>('control.userCluster', { taskId });
  const action = async (action: ClusterAction) => {
    const q = await cluster(),
      view = await client.view(taskId);
    return mutate<UserClusterView>('control.userClusterAction', {
      id: randomUUID(),
      taskId,
      planId: q.plan!.id,
      ownerEpoch: view.task.ownerEpoch,
      scopeId: 'root',
      scopeEpoch: q.plan!.revision,
      action,
    });
  };
  const scopeId = 'worker-' + randomUUID();
  await action({
    kind: 'spawn',
    scopeId,
    roleId: 'reader',
    packet: {
      goal: 'Search and read only the explicitly attached document.',
      criterionIds: ['bounded'],
      acceptance: ['Return a bounded contribution with actual source.'],
      facts: [],
      obligations: [],
      artifactHashes: [],
    },
    dependencies: [],
  });
  await action({ kind: 'wait', scopeIds: [scopeId], mode: 'all', afterSequence: 0 });
  const q = await cluster();
  const run = (options: ClusterScopeRunOptions) =>
    runClusterScope(client, directory, taskId, q.plan!.id, scopeId, q.scopes[0]!.epoch, options);
  return {
    directory,
    artifacts,
    client,
    taskId,
    summary,
    visible,
    hidden,
    scopeId,
    planId: q.plan!.id,
    scopeEpoch: q.scopes[0]!.epoch,
    cluster,
    action,
    run,
    cleanup,
  };
}
describe('worker knowledge uses the real fixed MCP executor and frozen document scope', () => {
  it('consumes actual MCP search/read observations after official SDK proposals, with one admitted document and shared root quotas', async () => {
    const e = await setup(),
      bodies: Packet[] = [],
      releaseIds: string[] = [],
      releasedRequests: UserToolRequest[] = [];
    const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
      const p = packet(init);
      bodies.push(p);
      expect(p.knowledgeBindings).toHaveLength(1);
      expect(p.knowledgeBindings[0].documentCount).toBe(1);
      expect(
        p.knowledgeMaterials.items
          .filter((row: any) => row.kind === 'ATTACHMENT')
          .map((row: any) => row.documentId),
      ).toEqual([e.visible.id]);
      expect(JSON.stringify(p)).not.toContain('scope-hidden');
      const target = {
        collectionId: p.knowledgeBindings[0].collectionId,
        generationHash: p.knowledgeBindings[0].generationHash,
      };
      if (bodies.length === 1)
        return response(
          proposal('tool', {
            tool: {
              name: 'knowledge.search',
              arguments: { query: 'shared-token', cursor: 0, limit: 20 },
            },
            knowledgeTarget: target,
          }),
        );
      const search = p.toolResults.find((r: any) => r.result.payload.kind === 'search');
      expect(search.result.payload.totalMatches).toBe(1);
      expect(search.result.payload.hits).toHaveLength(1);
      expect(search.result.payload.hits[0].documentId).toBe(e.visible.id);
      if (bodies.length === 2)
        return response(
          proposal('tool', {
            tool: {
              name: 'knowledge.read',
              arguments: {
                documentId: search.result.payload.hits[0].documentId,
                offsetBytes: 0,
                maxBytes: 4096,
              },
            },
            knowledgeTarget: target,
          }),
        );
      const read = p.toolResults.find((r: any) => r.result.payload.kind === 'read');
      expect(read.result.payload.content).toBe(
        'scope-visible shared-token exact permitted original',
      );
      return response(
        proposal('candidate', {
          message: 'Scoped source reading completed; final acceptance remains independent.',
        }),
      );
    });
    await e.run({
      credential: async () => 'OFFLINE-NOT-A-KEY',
      fetch,
      toolBarrier: async (phase, requestId) => {
        if (phase !== 'after-tool-release') return;
        releaseIds.push(requestId);
        const tools = await e.client.request<UserToolRequest[]>('user.toolPending', {
            taskId: e.taskId,
          }),
          request = tools.find((r) => r.id === requestId)!;
        expect(request.state).toBe('DISPATCHED');
        expect(request.knowledge!.documentIds).toEqual([e.visible.id]);
        expect(request.resultArtifactHash).toBeNull();
        releasedRequests.push(request);
        const root = await e.client.view(e.taskId),
          bare = await e.client.request<UserToolNextResult>('user.toolNext', {
            id: randomUUID(),
            taskId: e.taskId,
            ownerEpoch: root.task.ownerEpoch,
          });
        expect(bare.released).toBe(false);
        await reconcileUserTask(e.client, e.directory, e.taskId);
        const afterReconcile = (
          await e.client.request<UserToolRequest[]>('user.toolPending', { taskId: e.taskId })
        ).find((r) => r.id === requestId)!;
        expect(afterReconcile.attempt).toBe(1);
        expect(afterReconcile.resultArtifactHash).toBeNull();
      },
    });
    const final = await e.client.request<UserTaskView>('control.userTask', { taskId: e.taskId });
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(releaseIds).toHaveLength(2);
    expect((await e.cluster()).scopes[0]!.state).toBe('CANDIDATE');
    expect(final.view.task.status).not.toBe('ACCEPTED');
    expect(final.state.candidate).toBeNull();
    expect(final.view.budget).toMatchObject({ spent: 30, reserved: 0, unknown: 0, available: 270 });
    expect(final.toolBudget.callsAllocated).toBe(2);
    expect(final.toolBudget.scannedBytesUsed).toBeGreaterThan(0);
    expect(final.toolBudget.resultBytesUsed).toBeGreaterThan(0);
    expect(final.toolBudget.scannedBytesReserved).toBe(0);
    expect(final.toolBudget.resultBytesReserved).toBe(0);
    const toolMessages = (await e.cluster()).messages
      .filter((m) => m.type === 'TOOL_RESULT')
      .map((m) => JSON.parse(m.message));
    expect(toolMessages).toHaveLength(2);
    for (const request of releasedRequests) {
      expect(request.attempt).toBe(1);
      const registered = toolMessages.find((m) => m.requestId === request.id)!;
      const receipt = JSON.parse(e.artifacts.read(registered.receiptArtifactHash).toString('utf8'));
      expect(receipt).toMatchObject({
        executorVersion: 'builtin-knowledge-mcp-v1',
        requestId: request.id,
        attemptId: request.attemptId,
        argsHash: request.argsHash,
        knowledge: { documentIds: [e.visible.id] },
        resultArtifactHash: registered.artifactHash,
      });
    }
  });
  it('blocks a guessed unselected sibling ID before any MCP release or tool quota allocation', async () => {
    const e = await setup(),
      fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
        const p = packet(init);
        return response(
          proposal('tool', {
            tool: {
              name: 'knowledge.read',
              arguments: { documentId: e.hidden.id, offsetBytes: 0, maxBytes: 4096 },
            },
            knowledgeTarget: {
              collectionId: p.knowledgeBindings[0].collectionId,
              generationHash: p.knowledgeBindings[0].generationHash,
            },
          }),
        );
      }),
      barrier = vi.fn();
    await e.run({ credential: async () => 'OFFLINE', fetch, toolBarrier: barrier });
    const q = await e.cluster(),
      task = await e.client.request<UserTaskView>('control.userTask', { taskId: e.taskId });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(q.scopes[0]!.state).toBe('BLOCKED');
    expect(q.scopes[0]!.reason).toBe('KNOWLEDGE_SCOPE_DENIED');
    expect(barrier).not.toHaveBeenCalled();
    expect(task.toolBudget.callsAllocated).toBe(0);
    expect(task.toolBudget.scannedBytesUsed).toBe(0);
    expect(task.view.budget.spent).toBe(10);
  });
  it('does not automatically replay a released read, then consumes an explicitly recovered real MCP receipt without gifting model quota', async () => {
    const e = await setup(),
      abort = new AbortController();
    const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
      const p = packet(init);
      if (fetch.mock.calls.length === 1)
        return response(
          proposal('tool', {
            tool: {
              name: 'knowledge.search',
              arguments: { query: 'shared-token', cursor: 0, limit: 8 },
            },
            knowledgeTarget: {
              collectionId: p.knowledgeBindings[0].collectionId,
              generationHash: p.knowledgeBindings[0].generationHash,
            },
          }),
        );
      const result = p.toolResults.find((r: any) => r.result.payload.kind === 'search');
      expect(result.result.payload.totalMatches).toBe(1);
      return response(proposal('candidate'));
    });
    await e.run({
      credential: async () => 'OFFLINE',
      fetch,
      signal: abort.signal,
      toolBarrier: async (phase) => {
        if (phase === 'after-tool-release') {
          abort.abort();
          throw new Error('TEST_HOST_YIELD_AFTER_RELEASE');
        }
      },
    });
    const pending = (
      await e.client.request<UserToolRequest[]>('user.toolPending', { taskId: e.taskId })
    )[0]!;
    expect(pending.state).toBe('DISPATCHED');
    expect(pending.attempt).toBe(1);
    const before = await e.client.request<UserTaskView>('control.userTask', { taskId: e.taskId });
    await e.run({ credential: async () => 'OFFLINE', fetch });
    expect(fetch).toHaveBeenCalledTimes(1);
    const resume = vi.fn(),
      supervisor = new ClusterSupervisor(e.client, e.directory, {
        execution: () => ({ credential: async () => 'OFFLINE', fetch }),
        rootRunning: () => false,
        resumeRoot: resume,
        changed: () => {},
      });
    e.cleanup.supervisor = supervisor;
    supervisor.start(e.taskId);
    await supervisor.drain();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(resume).not.toHaveBeenCalled();
    const unresolved = await e.client.request<UserTaskView>('control.userTask', {
      taskId: e.taskId,
    });
    expect(unresolved.toolBudget).toEqual(before.toolBudget);
    expect(unresolved.view.budget).toEqual(before.view.budget);
    expect((await e.cluster()).scopes[0]!.knowledgeToolRunnable).toBe(false);
    const recovering = reconcileUserTask(e.client, e.directory, e.taskId);
    expect(reconcileUserTask(e.client, e.directory, e.taskId)).toBe(recovering);
    await recovering;
    const releases = (
      (await e.client.events(e.taskId)) as Array<{
        type: string;
        payload: { detail?: { requestId?: string } };
      }>
    ).filter(
      (event) =>
        event.type === 'UserKnowledgeToolReleased' &&
        event.payload.detail?.requestId === pending.id,
    );
    expect(releases).toHaveLength(2);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect((await e.cluster()).scopes[0]!.knowledgeToolRunnable).toBe(true);
    supervisor.start(e.taskId);
    await supervisor.drain();
    const final = await e.client.request<UserTaskView>('control.userTask', { taskId: e.taskId });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(final.view.budget).toMatchObject({ spent: 20, reserved: 0, unknown: 0 });
    expect(final.toolBudget.callsAllocated).toBe(2);
    expect(final.toolBudget.scannedBytesReserved).toBe(0);
    expect(final.toolBudget.resultBytesReserved).toBe(0);
    expect((await e.cluster()).scopes[0]!.state).toBe('CANDIDATE');
    expect(resume).toHaveBeenCalledTimes(1);
  });
});
