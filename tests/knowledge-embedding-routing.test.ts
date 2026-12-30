import { randomUUID } from 'node:crypto';
import { mkdtempDisposableSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ResourceRole } from '../packages/contracts/src/model-resources.js';
import type { ModelReleased } from '../packages/kernel/src/model-lifecycle-types.js';
import { ModelRateLimit } from '../packages/kernel/src/model-rate-limit.js';
import { ModelResourceAuthority } from '../packages/kernel/src/model-resources.js';
import { ResourceQuotaAuthority } from '../packages/kernel/src/resource-quota.js';
import { createAdapter } from '../packages/providers/src/adapter.js';
import { collectEmbeddingEvidence } from '../packages/providers/src/embedding.js';
import { ConnectionConfigSchema, endpointProfileFor } from '../packages/providers/src/types.js';
import { ArtifactStore, openStore } from '../packages/storage/src/index.js';

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const close of cleanup.splice(0)) close();
});

const endpoints = {
  local: 'http://127.0.0.1:8791/v1',
  official: 'https://api.openai.com/v1',
};
type Id = keyof typeof endpoints;
const both: Id[] = ['local', 'official'];
const request = {
  prompt: 'Context control text',
  maxOutputTokens: 1,
  embedding: { input: ['Synthetic document'], dimensions: 2 },
};
const route = {
  taskId: 'task',
  scopeId: 'embedding:root:run',
  epoch: 1,
  role: 'EMBEDDING',
} as const;

function fixture() {
  const temp = mkdtempDisposableSync(join(tmpdir(), 'horae-embedding-routing-'));
  const store = openStore(temp.path);
  const artifacts = new ArtifactStore(temp.path);
  cleanup.push(() => {
    artifacts.close();
    store.close();
    temp.remove();
  });
  const resources = new ModelResourceAuthority(store, artifacts);
  const quota = new ResourceQuotaAuthority(store, resources);
  const model = (id: Id, version = 'v1') => ({
    id,
    apiConnectionId: 'api-' + id,
    model: id === 'local' ? 'local-model' : 'text-embedding-3-small',
    capabilities: {
      structuredText: true,
      vision: true,
      embedding: { dimensions: 2, version, normalization: 'L2' },
    },
  });
  for (const id of both) {
    resources.saveApi(
      {
        version: 2,
        id: 'api-' + id,
        revision: 1,
        label: id,
        provider: 'openai',
        endpoint: endpoints[id],
        ...(id === 'local' && { backend: { kind: 'openai-chat' as const } }),
        credentialRef: randomUUID(),
        credentialGeneration: 1,
        quotaGroupId: 'group-' + id,
        quota: { concurrency: 1 },
        enabled: true,
        deleted: false,
      },
      null,
    );
    resources.saveModel(model(id));
  }
  const pool = (
    ids: Id[],
    defaultModelEntryId: Id | null,
    strategy?: 'FIXED' | 'RANDOM',
    role: ResourceRole = 'EMBEDDING',
  ) =>
    resources.savePool({
      role,
      expectedRevision: resources.pool(role).revision,
      members: ids.map((modelEntryId) => ({ modelEntryId })),
      defaultModelEntryId,
      ...(strategy && { strategy }),
    });
  pool(both, 'local', 'FIXED', 'LARGE_EXECUTOR');
  const config = (id: Id) => {
    const binding = resources.materialize(id, undefined, 'EMBEDDING').slot.modelBinding;
    const c = resources.connection(binding.connectionId, binding.connectionRevision)!;
    const parsed = ConnectionConfigSchema.parse({
      id: c.id,
      revision: c.revision,
      provider: c.provider,
      label: c.label,
      model: c.model,
      baseUrl: c.baseUrl,
      backend: c.backend,
      endpointProfile: endpointProfileFor(c.provider, c.baseUrl!),
    });
    return { ...parsed, baseUrl: c.baseUrl! };
  };
  const occupy = (id: Id) => {
    const c = config(id);
    const operationId = randomUUID();
    quota.acquire(
      { taskId: 'other-task', operationId, config: c, request },
      resources.credential(c.id, c.revision)!,
      true,
    );
    return (limited = false) => quota.settleExternal(operationId, limited);
  };
  return { resources, store, model, pool, occupy, config, quota };
}

describe('embedding recipients', () => {
  it('never inherits an embedding-capable chat or catalog model without explicit role membership', () => {
    const { resources, pool, store } = fixture();
    expect(resources.pool('EMBEDDING')).toMatchObject({ strategy: 'FIXED', members: [] });
    const frozen = resources.freezeTask('task');
    expect(frozen.pools.find((p) => p.role === 'EMBEDDING')).toMatchObject({
      strategy: 'FIXED',
      members: [],
    });
    expect(
      resources.route({ ...route, role: 'LARGE_EXECUTOR' }).candidate.capabilities?.embedding,
    ).toBeDefined();
    pool(['official'], null);
    expect(() => resources.route(route)).toThrow('ROLE_POOL_UNAVAILABLE');
    expect(store.listRecords('resource-release')).toEqual([]);
    resources.freezeTask('updated');
    expect(resources.route({ ...route, taskId: 'updated' }).candidate.apiConnectionId).toBe(
      'api-official',
    );
  });

  it.each(both)('keeps FIXED %s exclusive across contention and cooldown', (id) => {
    const { resources, pool, occupy, store } = fixture();
    pool(both, id);
    resources.freezeTask('task');
    expect(resources.pool('EMBEDDING').strategy).toBe('FIXED');
    const release = occupy(id);
    expect(() => resources.route(route)).toThrow('MODEL_ACCOUNT_BUSY');
    expect(store.listRecords('resource-route')).toHaveLength(0);
    release();
    const first = resources.route(route);
    expect(first.modelEntryId).toBe(id);
    occupy(id)(true);
    expect(resources.route(route)).toEqual(first);
    expect(() => resources.route({ ...route, epoch: 2 })).toThrow('MODEL_ACCOUNT_BUSY');
    expect(store.listRecords('resource-route')).toHaveLength(1);
  });

  it.each(['disable', 'delete', 'version', 'api'] as const)(
    'does not replace a default after %s',
    (action) => {
      const { resources, pool, model, store } = fixture();
      pool(both, 'local');
      resources.freezeTask('task');
      if (action === 'delete') resources.deleteModel({ id: 'local', expectedRevision: 1 });
      else if (action === 'api')
        resources.saveApi({ ...resources.api('api-local')!, revision: 2, enabled: false }, 1);
      else
        resources.saveModel({
          ...model('local', action === 'version' ? 'v2' : 'v1'),
          expectedRevision: 1,
          enabled: action !== 'disable',
        });
      expect(() => resources.route(route)).toThrow('ROLE_POOL_UNAVAILABLE');
      expect(store.listRecords('resource-route')).toEqual([]);
      resources.freezeTask('new');
      const next = () => resources.route({ ...route, taskId: 'new' });
      if (action === 'version')
        expect(next().candidate.capabilities?.embedding?.version).toBe('v2');
      else expect(next).toThrow('ROLE_POOL_UNAVAILABLE');
    },
  );

  it('requires a default for an ambiguous FIXED pool even when only one original member is eligible', () => {
    const { resources, pool, store } = fixture();
    pool(both, null);
    resources.freezeTask('task');
    expect(() => resources.route(route)).toThrow('ROLE_POOL_UNAVAILABLE');
    resources.deleteModel({ id: 'local', expectedRevision: 1 });
    resources.freezeTask('new');
    expect(() => resources.route({ ...route, taskId: 'new' })).toThrow('ROLE_POOL_UNAVAILABLE');
    expect(store.listRecords('resource-route')).toEqual([]);
  });

  it('does not reuse a removed route or silently switch an old task to the remaining endpoint', () => {
    const { resources, pool } = fixture();
    pool(both, 'local');
    resources.freezeTask('task');
    expect(resources.route(route).modelEntryId).toBe('local');
    pool(['official'], null);
    expect(() => resources.route(route)).toThrow('RESOURCE_REVOKED');
    expect(() => resources.route({ ...route, epoch: 2 })).toThrow('ROLE_POOL_UNAVAILABLE');
    resources.freezeTask('new');
    expect(resources.route({ ...route, taskId: 'new' }).modelEntryId).toBe('official');
  });

  it('retains explicit RANDOM selection and existing non-embedding fallback policies', () => {
    const { resources, pool, occupy } = fixture();
    pool(both, 'local', 'RANDOM');
    pool(both, 'local', 'FIXED', 'VISION');
    resources.freezeTask('task');
    const release = occupy('local');
    expect(resources.route(route)).toMatchObject({ modelEntryId: 'official', reason: 'RANDOM' });
    for (const role of ['LARGE_EXECUTOR', 'VISION'] as const)
      expect(resources.route({ ...route, role })).toMatchObject({
        modelEntryId: 'official',
        reason: 'DEFAULT',
      });
    release();
    expect(resources.route(route).modelEntryId).toBe('official');
  });

  it.each(both)(
    'revalidates the selected %s recipient before release and leaves an explicit probe usable',
    (id) => {
      const { resources, quota, pool, store, config } = fixture();
      pool(both, id);
      resources.freezeTask('task');
      const candidate = resources.route(route).candidate;
      const c = config(id);
      const execution = { taskId: 'task', operationId: randomUUID(), config: c, request };
      expect(candidate.slot.modelBinding.connectionId).toBe(c.id);
      const credential = resources.credential(c.id, c.revision)!;
      const denied = expect.objectContaining({
        code: 'RESOURCE_REVOKED',
        details: 'EMBEDDING_RECIPIENT_CHANGED',
      });
      expect(() => quota.acquire({ ...execution, taskId: 'not-frozen' }, credential)).toThrow(
        denied,
      );
      expect(() =>
        quota.acquire(
          {
            ...execution,
            config: { ...c, baseUrl: endpoints[id === 'official' ? 'local' : 'official'] },
          },
          credential,
        ),
      ).toThrow(denied);
      expect(() =>
        quota.acquire(
          {
            ...execution,
            request: { ...request, embedding: { ...request.embedding, dimensions: 3 } },
          },
          credential,
        ),
      ).toThrow(denied);
      pool(both, id === 'official' ? 'local' : 'official');
      expect(() => resources.route(route)).toThrow('RESOURCE_REVOKED');
      expect(() => quota.acquire(execution, credential)).toThrow(denied);
      expect(store.listRecords('resource-release')).toEqual([]);
      pool([], null);
      const probe = { ...execution, taskId: 'probe', operationId: randomUUID() };
      quota.acquire(probe, credential, true);
      quota.settleExternal(probe.operationId, false);
      expect(store.listRecords('resource-release')).toMatchObject([
        { external: true, settled: true, taskId: 'probe' },
      ]);
    },
  );

  it.each(['retry', 'removed', 'changed', 'permanent', 'server-error'] as const)(
    'applies the actor retry gate to a simulated official embedding response (%s)',
    async (scenario) => {
      const { resources, quota, pool, store, config } = fixture();
      pool(both, 'official');
      resources.freezeTask('task');
      const candidate = resources.route(route).candidate;
      const c = config('official');
      const execution = {
        taskId: 'task',
        operationId: randomUUID(),
        config: c,
        request,
        requestArtifactHash: 'a'.repeat(64),
      };
      const versions = {
        inputVersion: 1,
        contractVersion: 1,
        authorizationVersion: 1,
        ownerEpoch: 1,
      };
      const task = {
        id: 'task',
        revision: 1,
        status: 'RUNNING',
        budgetUnit: 'modelCalls',
        budgetLimit: 5,
        spent: 0,
        ...versions,
      };
      store.putRecord('task', task.id, task);
      store.putRecord('model-execution', execution.operationId, execution);
      store.putRecord('operation', execution.operationId, {
        id: execution.operationId,
        taskId: task.id,
        status: 'DISPATCHED',
        reserve: 1,
        ...versions,
      });
      expect(candidate.slot.modelBinding.connectionId).toBe(c.id);
      quota.acquire(execution, resources.credential(c.id, c.revision)!);
      const attempts: Array<{ url: string; body: string }> = [];
      const gate = new ModelRateLimit(async (url, init) => {
        attempts.push({ url: String(url), body: String(init?.body) });
        if (attempts.length === 1)
          return Response.json(
            {
              error: {
                type: scenario === 'permanent' ? 'insufficient_quota' : 'rate_limit_exceeded',
              },
            },
            {
              status: scenario === 'server-error' ? 503 : 429,
              headers: { 'retry-after-ms': '500' },
            },
          );
        return Response.json({
          object: 'list',
          model: c.model,
          data: [{ object: 'embedding', index: 0, embedding: [1, 0] }],
          usage: { prompt_tokens: 2, total_tokens: 2 },
        });
      });
      const calls: unknown[] = [];
      const waits: string[] = [];
      const released = { released: true, execution, view: { task } } as unknown as ModelReleased;
      gate.arm(
        {
          request: async <T>(kind: string, payload?: unknown) => {
            calls.push({ kind, payload });
            const command = payload as { input: Parameters<ResourceQuotaAuthority['retry']>[0] };
            return quota.retry(command.input, 1) as T;
          },
        },
        released,
        new AbortController().signal,
        10_000,
        (event) => {
          waits.push(event.type);
          if (scenario === 'removed') pool(['local'], null);
          if (scenario === 'changed') pool(both, 'local');
        },
      );
      const adapter = createAdapter(c, { apiKey: 'OFFLINE-OFFICIAL-FIXTURE', fetch: gate.fetch });
      const evidence = await collectEmbeddingEvidence('openai', adapter.stream(request));
      const retry = scenario === 'retry';
      const refusal = scenario !== 'permanent' && scenario !== 'server-error';
      expect(evidence.terminal).toBe(retry);
      expect(attempts).toHaveLength(retry ? 2 : 1);
      expect(attempts[0]?.url).toBe(endpoints.official + '/embeddings');
      if (retry) expect(attempts[1]).toEqual(attempts[0]);
      expect(waits).toEqual(refusal ? ['rate-limit-wait'] : []);
      expect(calls).toEqual(
        refusal
          ? [
              {
                kind: 'resources.command',
                payload: {
                  operation: 'quota.retry',
                  input: {
                    operationId: execution.operationId,
                    requestArtifactHash: execution.requestArtifactHash,
                    revision: 1,
                  },
                },
              },
            ]
          : [],
      );
      const records = store.listRecords<{ retriedAt?: number }>('resource-release');
      expect(records).toHaveLength(1);
      expect(!!records[0]!.retriedAt).toBe(retry);
      expect(store.getRecord('task', task.id)).toEqual(task);
    },
  );

  it.each(both)(
    'a failed %s request has no implicit SDK retry or alternate recipient',
    async (id) => {
      const { resources, pool, config } = fixture();
      pool(both, id);
      resources.freezeTask('task');
      const selected = resources.route(route);
      const attempts: string[] = [];
      const adapter = createAdapter(config(selected.modelEntryId as Id), {
        apiKey: 'OFFLINE-' + id,
        fetch: async (url) => {
          attempts.push(String(url));
          throw new TypeError('Offline test');
        },
      });
      const evidence = await collectEmbeddingEvidence('openai', adapter.stream(request));
      expect(evidence).toMatchObject({ terminal: false, hasErrors: true });
      expect(attempts).toEqual([endpoints[id] + '/embeddings']);
      expect(resources.route(route)).toEqual(selected);
    },
  );
});
