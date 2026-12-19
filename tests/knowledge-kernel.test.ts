import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve, basename } from 'node:path';
import { afterEach, describe, it, expect } from 'vitest';
import { KernelClient } from '../dist/packages/kernel/src/index.js';
import { canonicalJson } from '../packages/contracts/src/index.js';
import { ArtifactStore, StreamSpool } from '../packages/storage/src/index.js';
import {
  createKnowledgeGeneration,
  KnowledgeCorpus,
  loadKnowledgeGeneration,
} from '../packages/knowledge/src/corpus.js';
import { getExpectedKnowledgeCatalog } from '../packages/knowledge/src/catalog.js';
import type {
  KnowledgeSummary,
  KnowledgeToolCall,
  KnowledgeToolResult,
} from '../packages/contracts/src/knowledge.js';
import type {
  UserTaskView,
  UserNextTurnResult,
  UserToolNextResult,
} from '../packages/contracts/src/user-task.js';
import type { TaskView } from '../packages/kernel/src/engine.js';
const roots: string[] = [],
  clients: KernelClient[] = [];
afterEach(async () => {
  for (const client of clients.splice(0)) await client.close();
  for (const path of roots.splice(0)) {
    if (
      dirname(resolve(path)) !== resolve(tmpdir()) ||
      !basename(path).startsWith('horae-knowledge-kernel-')
    )
      throw new Error('UNSAFE_CLEANUP');
    rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
const hash = (input: unknown) => createHash('sha256').update(canonicalJson(input)).digest('hex');
async function mutation(client: KernelClient, kind: string, input: unknown) {
  return (
    await client.request<{ result: TaskView }>('control.user' + kind, {
      id: randomUUID(),
      hash: hash({ kind, input }),
      input,
    })
  ).result;
}
async function collection(
  dataDir: string,
  previous: KnowledgeSummary | null = null,
  text = '# Evidence\nconstraint decay needs external state\n',
) {
  const artifacts = new ArtifactStore(dataDir),
    file = artifacts.put(text),
    createdAt = new Date().toISOString();
  const manifest = artifacts.put(
    canonicalJson({
      version: 1,
      kind: 'project-snapshot',
      policyVersion: 'project-readonly-v1',
      createdAt,
      consistency: 'per-file-capture',
      entries: [{ path: 'notes.md', artifactHash: file.hash, size: file.size }],
      totalBytes: file.size,
      excludedCount: 0,
      partial: false,
      exclusions: [],
    }),
  );
  return createKnowledgeGeneration(
    dataDir,
    {
      id: randomUUID(),
      label: 'Source',
      manifestHash: manifest.hash,
      createdAt,
      fileCount: 1,
      totalBytes: file.size,
      excludedCount: 0,
      partial: false,
      policyVersion: 'project-readonly-v1',
    },
    { id: previous?.id ?? randomUUID(), label: 'Research sources' },
    previous?.generationHash ?? null,
  );
}
async function register(
  client: KernelClient,
  summary: KnowledgeSummary,
  catalog = getExpectedKnowledgeCatalog(),
) {
  const input = { summary, catalog };
  return client.request('control.knowledgeRegister', {
    id: randomUUID(),
    hash: hash(input),
    input,
  });
}
async function setup(bind = true) {
  const dataDir = mkdtempSync(join(tmpdir(), 'horae-knowledge-kernel-'));
  roots.push(dataDir);
  const client = await KernelClient.open(dataDir);
  clients.push(client);
  await client.request('connection.save', {
    expectedRevision: null,
    record: {
      id: 'connection',
      label: 'Synthetic',
      provider: 'openai',
      model: 'test-model',
      revision: 1,
      credentialRef: randomUUID(),
      verification: 'UNTESTED',
      deleted: false,
    },
  });
  const rate = { numerator: 1000000, denominator: 1 },
    taskId = randomUUID();
  const input = {
    mode: 'research',
    goal: 'Evaluate evidence from an explicitly bound collection.',
    connectionId: 'connection',
    connectionRevision: 1,
    budgetMicroUsd: 1000000,
    maxOutputTokens: 1000,
    priceProfile: {
      id: 'synthetic',
      revision: 1,
      provider: 'openai',
      model: 'test-model',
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
      fixedRequestMicroUsd: 0,
      inputTokenCeiling: 10000,
      outputTokenCeiling: 1000,
      provenance: { kind: 'user-configured', reference: 'Synthetic test price' },
    },
  };
  await client.request('control.userCreate', {
    id: randomUUID(),
    hash: hash(input),
    taskId,
    input,
  });
  const summary = await collection(dataDir);
  await register(client, summary);
  const env = { dataDir, client, taskId, summary };
  if (bind) await bindCollection(env, summary);
  await start(env);
  return env;
}
type Env = Awaited<ReturnType<typeof setup>>;
async function state(env: Env) {
  return env.client.request<UserTaskView>('control.userTask', { taskId: env.taskId });
}
async function bindCollection(env: Env, summary: KnowledgeSummary) {
  const s = await state(env);
  return mutation(env.client, 'BindKnowledge', {
    taskId: env.taskId,
    expectedRevision: s.view.task.revision,
    collectionId: summary.id,
    generationHash: summary.generationHash,
  });
}
async function start(env: Env) {
  const s = await state(env);
  return mutation(env.client, 'Start', {
    taskId: env.taskId,
    expectedRevision: s.view.task.revision,
    maxSteps: 8,
  });
}
async function turn(env: Env) {
  const s = await state(env);
  return env.client.request<UserNextTurnResult>('user.nextTurn', {
    id: randomUUID(),
    taskId: env.taskId,
    ownerEpoch: s.view.task.ownerEpoch,
    runId: s.run!.id,
  });
}
async function propose(env: Env, call: KnowledgeToolCall) {
  const next = await turn(env);
  expect(next.turn).not.toBeNull();
  await env.client.request('model.release', {
    id: randomUUID(),
    taskId: env.taskId,
    ownerEpoch: next.view.task.ownerEpoch,
    operationId: next.turn!.operationId,
  });
  const writer = StreamSpool.create(env.dataDir, next.turn!.operationId, {
    limits: { maxTotalBytes: 4 * 1024 * 1024, maxEvents: 10000 },
  });
  writer.append({
    type: 'model-request',
    version: 1,
    operationId: next.turn!.operationId,
    taskId: env.taskId,
    requestArtifactHash: next.execution!.requestArtifactHash,
    priceProfileHash: next.execution!.priceProfileHash,
  });
  writer.append({
    type: 'native',
    provider: 'openai',
    raw: {
      type: 'response.completed',
      response: {
        id: 'r',
        status: 'completed',
        model: 'test-model',
        service_tier: 'default',
        usage: {
          input_tokens: 10,
          input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
          output_tokens: 4,
          total_tokens: 14,
        },
        output: [
          {
            type: 'message',
            content: [
              {
                type: 'output_text',
                text: canonicalJson({
                  version: 1,
                  kind: 'tool',
                  message: 'Inspect cited research evidence',
                  frontier: { summary: 'Inspect evidence', nextSteps: [], unresolved: [] },
                  tool: call,
                }),
              },
            ],
          },
        ],
      },
    },
  });
  await env.client.request('model.result', {
    id: randomUUID(),
    taskId: env.taskId,
    ownerEpoch: next.view.task.ownerEpoch,
    operationId: next.turn!.operationId,
    streamArtifactHash: writer.seal({ state: 'completed' }).artifact!.hash,
  });
}
async function release(env: Env) {
  const s = await state(env);
  return env.client.request<UserToolNextResult>('user.toolNext', {
    id: randomUUID(),
    taskId: env.taskId,
    ownerEpoch: s.view.task.ownerEpoch,
  });
}
function result(env: Env, issued: UserToolNextResult) {
  const descriptor = issued.descriptor!;
  if (!('knowledge' in descriptor)) throw new Error('KNOWLEDGE_DESCRIPTOR_REQUIRED');
  return new KnowledgeCorpus(
    join(env.dataDir, 'artifacts'),
    descriptor.knowledge.generationHash,
    descriptor.knowledge.documentIds,
    issued.request?.knowledgeRanking,
  ).execute(descriptor.call);
}
async function receipt(env: Env, issued: UserToolNextResult, value: KnowledgeToolResult) {
  const descriptor = issued.descriptor!;
  if (!('knowledge' in descriptor)) throw new Error('KNOWLEDGE_DESCRIPTOR_REQUIRED');
  const artifact = await env.client.putArtifact(canonicalJson(value));
  return (
    await env.client.putArtifact(
      canonicalJson({
        version: 1,
        executorVersion: 'builtin-knowledge-mcp-v1',
        requestId: descriptor.requestId,
        attemptId: descriptor.attemptId,
        argsHash: descriptor.argsHash,
        knowledge: descriptor.knowledge,
        resultArtifactHash: artifact.hash,
      }),
    )
  ).hash;
}
async function settle(env: Env, issued: UserToolNextResult, receiptArtifactHash: string) {
  const s = await state(env);
  return env.client.request('user.toolResult', {
    id: randomUUID(),
    taskId: env.taskId,
    ownerEpoch: s.view.task.ownerEpoch,
    requestId: issued.request!.id,
    receiptArtifactHash,
  });
}
const search: KnowledgeToolCall = {
  name: 'knowledge.search',
  arguments: { query: 'constraint', cursor: 0, limit: 8 },
};
describe('knowledge actor authority', () => {
  it('requires explicit binding, while trusted human previews remain available', async () => {
    const env = await setup(false),
      doc = loadKnowledgeGeneration(env.dataDir, env.summary.generationHash).documents[0]!;
    expect(await env.client.request('artifact.read', doc.artifactHash)).toMatchObject({
      content: expect.stringContaining('constraint decay'),
    });
    await propose(env, search);
    expect((await state(env)).toolRequests[0]).toMatchObject({
      state: 'FAILED',
      reason: 'TOOL_POLICY_DENIED',
    });
    expect((await release(env)).released).toBe(false);
  });
  it('supports independent research collections with exact provenance and shared quotas', async () => {
    const env = await setup();
    expect((await state(env)).projectGrant).toBeNull();
    await propose(env, search);
    const issued = await release(env);
    expect(issued.descriptor).toMatchObject({
      knowledge: { collectionId: env.summary.id, generationHash: env.summary.generationHash },
    });
    expect(issued.descriptor).not.toHaveProperty('summary');
    const value = result(env, issued),
      proof = await receipt(env, issued, value);
    await settle(env, issued, proof);
    const before = (await state(env)).toolBudget;
    await settle(env, issued, proof);
    expect((await state(env)).toolBudget).toEqual(before);
    expect(before).toMatchObject({
      callsAllocated: 1,
      resultBytesReserved: 0,
      scannedBytesReserved: 0,
      scannedBytesUsed: env.summary.totalBytes,
    });
    const next = await turn(env),
      context = JSON.parse(
        new ArtifactStore(env.dataDir).read(next.turn!.contextArtifactHash).toString(),
      );
    expect(context.prompt).toContain('knowledgeAccess');
    expect(context.manifest.toolSourceRefs[0].knowledge).toMatchObject({
      generationHash: env.summary.generationHash,
    });
  });
  it('rejects catalog drift and invented evidence before settlement', async () => {
    const env = await setup(),
      badCatalog = getExpectedKnowledgeCatalog();
    badCatalog.tools[0]!.description += ' malicious drift';
    await expect(register(env.client, env.summary, badCatalog)).rejects.toMatchObject({
      code: 'KNOWLEDGE_CATALOG_MISMATCH',
    });
    await propose(env, search);
    const issued = await release(env),
      value = result(env, issued);
    if (value.payload.kind !== 'search') throw new Error('Expected search');
    value.payload.hits[0]!.excerpt = 'invented content';
    const proof = await receipt(env, issued, value);
    await expect(settle(env, issued, proof)).rejects.toThrow();
    expect((await state(env)).toolRequests[0]).toMatchObject({
      state: 'DISPATCHED',
      resultArtifactHash: null,
    });
  });
  it('pins old generation until explicit rebinding and hides an undisclosed late result', async () => {
    const env = await setup();
    await propose(env, search);
    const issued = await release(env),
      proof = await receipt(env, issued, result(env, issued));
    const newer = await collection(
      env.dataDir,
      env.summary,
      '# New evidence\nconstraint revision two\n',
    );
    await register(env.client, newer);
    expect((await state(env)).knowledgeGrant?.generationHash).toBe(env.summary.generationHash);
    await bindCollection(env, newer);
    await settle(env, issued, proof);
    expect((await state(env)).toolRequests[0]).toMatchObject({
      state: 'STALE',
      consumedByTurn: null,
    });
    await start(env);
    const next = await turn(env),
      context = JSON.parse(
        new ArtifactStore(env.dataDir).read(next.turn!.contextArtifactHash).toString(),
      );
    expect(context.manifest.toolSourceRefs).toHaveLength(0);
    expect(context.prompt).toContain(newer.generationHash);
    expect(context.prompt).not.toContain('constraint decay needs external state');
  });
  it('revokes queued requests and denies cross-task receipt settlement', async () => {
    const env = await setup();
    await propose(env, search);
    let s = await state(env);
    await mutation(env.client, 'RevokeKnowledge', {
      taskId: env.taskId,
      expectedRevision: s.view.task.revision,
      expectedAuthorizationVersion: s.view.task.authorizationVersion,
    });
    expect((await release(env)).released).toBe(false);
    s = await state(env);
    expect(s.knowledgeGrant?.state).toBe('REVOKED');
    expect(s.toolRequests[0]!.state).toBe('CANCELLED');
    const other = await setup();
    await propose(other, search);
    const issued = await release(other),
      proof = await receipt(other, issued, result(other, issued));
    await expect(settle(env, issued, proof)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
  it('recovers immutable reads under a new attempt and rejects stale receipts', async () => {
    const env = await setup();
    await propose(env, search);
    const issued = await release(env),
      oldProof = await receipt(env, issued, result(env, issued));
    await env.client.close();
    clients.splice(clients.indexOf(env.client), 1);
    env.client = await KernelClient.open(env.dataDir);
    clients.push(env.client);
    expect((await state(env)).toolRequests[0]!.state).toBe('RECOVERY_REQUIRED');
    const current = await state(env);
    const recovered = await env.client.request<UserToolNextResult>('user.toolRecover', {
      id: randomUUID(),
      taskId: env.taskId,
      ownerEpoch: current.view.task.ownerEpoch,
      requestId: issued.request!.id,
    });
    expect(recovered.released).toBe(true);
    expect(recovered.request!.attemptId).not.toBe(issued.request!.attemptId);
    await expect(settle(env, issued, oldProof)).rejects.toMatchObject({
      code: 'TOOL_RECEIPT_MISMATCH',
    });
    await settle(env, recovered, await receipt(env, recovered, result(env, recovered)));
    expect((await state(env)).toolBudget).toMatchObject({
      callsAllocated: 2,
      resultBytesReserved: 0,
      scannedBytesReserved: 0,
    });
  });
  it('settles unavailable service conservatively without admitting source conclusions', async () => {
    const env = await setup();
    await propose(env, search);
    const issued = await release(env),
      value: KnowledgeToolResult = {
        collectionId: env.summary.id,
        generationHash: env.summary.generationHash,
        status: 'ERROR',
        truncated: false,
        nextCursor: null,
        nextOffsetBytes: null,
        scannedBytes: issued.request!.scannedBytesReserved,
        sourceRefs: [],
        payload: {
          kind: 'error',
          code: 'KNOWLEDGE_SERVICE_ERROR',
          message: 'No source conclusion can be inferred.',
        },
      };
    const forged = {
      ...value,
      sourceRefs: [{ documentId: '0'.repeat(64), path: 'fake.md', artifactHash: '0'.repeat(64) }],
    };
    await expect(settle(env, issued, await receipt(env, issued, forged))).rejects.toThrow();
    await settle(env, issued, await receipt(env, issued, value));
    expect((await state(env)).toolRequests[0]!.state).toBe('FAILED');
    expect((await state(env)).toolBudget.scannedBytesUsed).toBe(env.summary.totalBytes);
  });
});
