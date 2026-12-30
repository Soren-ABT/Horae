import { listenHttpFixture } from './helpers/loopback-http.js';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import type { KernelClient } from '../packages/kernel/src/index.js';
import { canonicalJson } from '../packages/contracts/src/index.js';
import { ModelResourceAuthority } from '../packages/kernel/src/model-resources.js';
import { recordRetentionPolicy } from '../packages/kernel/src/artifact-retention-policy.js';
import { ResourceQuotaAuthority } from '../packages/kernel/src/resource-quota.js';
import { ArtifactStore, openStore } from '../packages/storage/src/index.js';
import type { ConnectionRecord } from '../packages/contracts/src/connections.js';
import type {
  FrozenResourceCandidate,
  ModelEntryProbeResult,
  ModelResourceCatalog,
} from '../packages/contracts/src/model-resources.js';
import { supportsEmbedding } from '../packages/contracts/src/resource-eligibility.js';
import { ConnectionProbeCoordinator } from '../packages/control/src/connection-probe.js';
import { DesktopService } from '../packages/control/src/service.js';
import { createAdapter } from '../packages/providers/src/adapter.js';
import {
  collectEmbeddingEvidence,
  parseEmbeddingResponse,
} from '../packages/providers/src/embedding.js';
import { estimateModelInput } from '../packages/providers/src/input-meter.js';
import type {
  ConnectionConfig,
  ProviderEvent,
  ProviderRequest,
} from '../packages/providers/src/types.js';

const secret = 'OFFLINE-EMBEDDING-FIXTURE';
const embedding = { dimensions: 2, version: 'v1', normalization: 'L2' } as const;
const model = 'fixture-vectors';
const official = {
  id: 'embedding',
  provider: 'openai',
  model,
  revision: 1,
  label: 'Embedding',
} as const;
const local = {
  ...official,
  backend: { kind: 'openai-chat' },
  endpointProfile: 'local',
  baseUrl: 'http://127.0.0.1:8791/v1',
} as const;
const row = (index: number, vector = [0.6, 0.8]) => ({
  object: 'embedding',
  index,
  embedding: vector,
});
const reply = {
  model,
  object: 'list',
  data: [row(0)],
  usage: { prompt_tokens: 5, total_tokens: 5 },
};
const request: ProviderRequest = {
  prompt: 'Private control text',
  maxOutputTokens: 1,
  embedding: { input: ['中文😀 and English'], dimensions: 2 },
};
const testInput = { connectionId: official.id, expectedRevision: 1 };
const record: ConnectionRecord = {
  ...official,
  credentialRef: '00000000-0000-4000-8000-000000000001',
  deleted: false,
  verification: 'UNTESTED',
};

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((ready) => (resolve = ready));
  return { promise, resolve };
}

async function run(
  fetch: typeof globalThis.fetch,
  config: Partial<ConnectionConfig> = {},
  payload = request,
) {
  const events: ProviderEvent[] = [];
  const adapter = createAdapter({ ...official, ...config }, { apiKey: secret, fetch });
  for await (const event of adapter.stream(payload)) events.push(event);
  return events;
}

it.each(['connection', 'connection-history'])(
  'retains a strict loopback backend and old records without a backend in %s',
  (kind) => {
    const key = kind === 'connection' ? record.id : record.id + ':1';
    const saved = { ...record, baseUrl: local.baseUrl, backend: local.backend };
    for (const item of [record, saved]) {
      expect(recordRetentionPolicy(kind, key, item)).toMatchObject({ blockers: [], edges: [] });
    }
    for (const backend of [
      'openai-chat',
      { kind: 'unrecognized' },
      { kind: 'openai-chat', apiKey: secret },
      { kind: 'openai-chat', artifactHash: 'a'.repeat(64) },
    ]) {
      expect(() => recordRetentionPolicy(kind, key, { ...saved, backend })).toThrow();
    }
    expect(() => recordRetentionPolicy(kind, key, { ...saved, backend: undefined })).toThrow();
  },
);

describe('embedding-v1 transport', () => {
  it('sends only the requested embedding fields and restores the input order by index', async () => {
    const response = {
      ...reply,
      model: 'text-embedding-3-small',
      debug: 'private server text ' + secret,
      data: [{ ...row(1), echo: 'private input' }, row(0, [1, 0])],
    };
    const fetch = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) =>
      Response.json(response),
    );
    const input = ['中文😀 and English', 'other'];
    const events = await run(
      fetch,
      { model: response.model },
      {
        ...request,
        embedding: { input, dimensions: 2 },
      },
    );
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0]!;
    expect(String(url)).toBe('https://api.openai.com/v1/embeddings');
    expect(init).toMatchObject({ method: 'POST', redirect: 'error' });
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer ' + secret);
    expect(JSON.parse(String(init?.body))).toEqual({
      model: response.model,
      input,
      encoding_format: 'float',
      dimensions: 2,
    });
    expect(JSON.stringify(events)).not.toMatch(/private|OFFLINE-EMBEDDING-FIXTURE/i);
    const result = await collectEmbeddingEvidence('openai', events);
    expect(result).toMatchObject({ terminal: true, nativeUsage: response.usage });
    expect(JSON.parse(result.candidateJson!)).toEqual({
      vectors: [
        [1, 0],
        [0.6, 0.8],
      ],
    });
  });

  it('omits unsupported ada-002 dimensions and rejects impossible official widths before dispatch', async () => {
    const ada = 'text-embedding-ada-002';
    const fetch = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) =>
      Response.json({ ...reply, model: ada, data: [row(0, Array(1536).fill(0.2))] }),
    );
    const events = await run(
      fetch,
      { model: ada },
      {
        ...request,
        embedding: { ...request.embedding!, dimensions: 1536 },
      },
    );
    expect(events.at(-1)).toMatchObject({ type: 'finish', reason: 'complete' });
    expect(JSON.parse(String(fetch.mock.calls[0]![1]?.body))).not.toHaveProperty('dimensions');
    for (const [id, dimensions] of [
      [ada, 2],
      ['text-embedding-3-small', 1537],
    ] as const) {
      expect(
        (
          await run(
            fetch,
            { model: id },
            {
              ...request,
              embedding: { ...request.embedding!, dimensions },
            },
          )
        )[0],
      ).toMatchObject({ type: 'error', error: { code: 'INVALID_REQUEST' } });
    }
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([undefined, 'query', 'document'] as const)(
    'sends a local input type only on opt-in and never requests a shorter vector (%s)',
    async (inputType) => {
      const fetch = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) =>
        Response.json(reply),
      );
      const events = await run(fetch, local, {
        ...request,
        embedding: { ...request.embedding!, inputType },
      });
      expect(events.at(-1)).toMatchObject({ type: 'finish', reason: 'complete' });
      const [url, init] = fetch.mock.calls[0]!;
      expect(String(url)).toBe(local.baseUrl + '/embeddings');
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer ' + secret);
      expect(JSON.parse(String(init?.body))).toEqual({
        model,
        input: request.embedding!.input,
        encoding_format: 'float',
        ...(inputType ? { input_type: inputType } : {}),
      });
    },
  );

  it('supports an existing unkeyed local backend without transmitting a bearer credential', async () => {
    const fetch = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) =>
      Response.json(reply),
    );
    const events = await run(fetch, {
      ...local,
      baseUrl: 'http://127.0.0.1:11434',
      backend: { kind: 'ollama' },
    });
    expect(events.at(-1)).toMatchObject({ type: 'finish', reason: 'complete' });
    const [url, init] = fetch.mock.calls[0]!;
    expect(String(url)).toBe('http://127.0.0.1:11434/v1/embeddings');
    expect(new Headers(init?.headers).has('authorization')).toBe(false);
    expect(JSON.parse(String(init?.body))).not.toHaveProperty('dimensions');
  });

  it('never follows a redirect carrying the source text or token, even on the same loopback host', async () => {
    const paths: Array<string | undefined> = [];
    const server = createServer((req, res) => {
      paths.push(req.url);
      req.resume();
      if (req.url === '/v1/embeddings') res.writeHead(307, { location: '/redirected' });
      res.end(JSON.stringify(reply));
    });
    try {
      await listenHttpFixture(server);
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Expected loopback HTTP');
      const baseUrl = 'http://127.0.0.1:' + address.port + '/v1';
      const events = await run(globalThis.fetch, { ...local, baseUrl });
      expect(paths).toEqual(['/v1/embeddings']);
      expect(events[0]).toMatchObject({ type: 'error' });
      expect(JSON.stringify(events)).not.toContain(secret);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('rejects unbound input types, bad requests and unsupported backends before HTTP', async () => {
    const fetch = vi.fn(async () => Response.json(reply));
    for (const config of [
      official,
      {
        ...official,
        endpointProfile: 'custom-https',
        baseUrl: 'https://offline.example/v1',
        backend: local.backend,
      },
      { ...local, backend: { kind: 'ollama' } },
    ] as const) {
      expect(
        (
          await run(fetch, config, {
            ...request,
            embedding: { ...request.embedding!, inputType: 'query' },
          })
        )[0],
      ).toMatchObject({ type: 'error', error: { code: 'INVALID_REQUEST' } });
    }
    for (const input of [[], [''], ['\ud800'], ['字'.repeat(3000)], Array(9).fill('a')]) {
      const events = await run(fetch, official, {
        ...request,
        embedding: { ...request.embedding!, input },
      });
      expect(events[0]).toMatchObject({ type: 'error', error: { code: 'INVALID_REQUEST' } });
    }
    expect(
      supportsEmbedding({ provider: 'openai', backend: { kind: 'copilot', auth: 'cli-login' } }),
    ).toBe(false);
    expect((await run(fetch, { provider: 'anthropic' }))[0]).toMatchObject({
      type: 'error',
      error: { code: 'INVALID_REQUEST' },
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('refuses wrong model, missing or repeated rows, wrong dimensions and invalid numbers', async () => {
    const malformed = [
      { ...reply, model: 'wrong' },
      { ...reply, data: [null] },
      { ...reply, data: [{ ...row(0), index: { toString: 'bad' } }, row(1)] },
      { ...reply, data: [row(1)] },
      { ...reply, data: [row(0), row(0)] },
      { ...reply, data: [row(0, [0, 0])] },
      { ...reply, data: [row(0, [1, 0, 0])] },
      { ...reply, data: [row(0, [1e100, 0])] },
      { ...reply, data: [row(0, [1e-100, 0])] },
    ];
    for (const candidate of malformed) {
      const events = await run(async () => Response.json(candidate), local);
      expect(events[0]).toMatchObject({ type: 'error', error: { code: 'PROTOCOL_ERROR' } });
      expect((await collectEmbeddingEvidence('openai', events)).terminal).toBe(false);
      expect(JSON.stringify(events)).not.toContain('wrong');
    }
    expect(() => parseEmbeddingResponse({ ...reply, data: [row(0), row(0)] }, 2, 2)).toThrow();
    expect(() => parseEmbeddingResponse({ ...reply, data: [row(0)] }, 2, 2)).toThrow();
    expect(() => parseEmbeddingResponse({ ...reply, data: [row(0, [NaN, 0])] })).toThrow();
    expect(() => parseEmbeddingResponse({ ...reply, data: [row(0, [Infinity, 0])] })).toThrow();
  });

  it('keeps malformed usage unknown and rejects malformed or duplicate native evidence', async () => {
    for (const usage of [
      { ...reply.usage, debug: secret },
      { ...reply.usage, total_tokens: 6 },
      null,
    ]) {
      const events = await run(async () => Response.json({ ...reply, usage }));
      expect(JSON.stringify(events)).not.toContain(secret);
      expect(await collectEmbeddingEvidence('openai', events)).toMatchObject({
        terminal: true,
        nativeUsage: null,
      });
    }
    const native = { type: 'native', provider: 'openai', raw: reply };
    for (const events of [
      [native, native],
      [{ ...native, raw: null }, native],
      [null],
      [native, NaN],
    ]) {
      expect(await collectEmbeddingEvidence('openai', events)).toMatchObject({
        terminal: false,
        hasErrors: true,
      });
    }
  });
});

describe('embedding-v1 probe lifecycle', () => {
  it.each([
    ['invalid HTTP credentials', () => new Response(secret, { status: 401 }), 'AUTHENTICATION'],
    ['rate limit', () => new Response(secret.repeat(3000), { status: 429 }), 'RATE_LIMIT'],
    ['server failure', () => new Response(secret, { status: 503 }), 'SERVER_ERROR'],
    ['wrong response model', () => Response.json({ ...reply, model: secret }), 'MODEL_MISMATCH'],
    ['wrong width', () => Response.json({ ...reply, data: [row(0, [1])] }), 'INCOMPLETE_RESPONSE'],
    ['malformed JSON', () => new Response(secret), 'INCOMPLETE_RESPONSE'],
    ['unbounded payload', () => new Response('X'.repeat(512 * 1024 + 1)), 'RESPONSE_TOO_LARGE'],
  ] as const)(
    'classifies %s without retries or secret disclosure',
    async (_name, response, expected) => {
      const fetch = vi.fn(async () => response());
      const finish = vi.fn(async (_rateLimited: boolean) => {});
      const coordinator = new ConnectionProbeCoordinator({
        read: async () => record,
        credential: vi.fn(),
        begin: async () => ({ apiKey: secret, finish }),
        available: () => true,
        fetch,
      });
      const result = await coordinator.test(testInput, embedding);
      expect(result).toMatchObject({
        profile: 'embedding-v1',
        status: 'FAILED',
        code: expected,
        inputTokens: null,
        outputTokens: null,
      });
      expect(JSON.stringify(result)).not.toContain(secret);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(finish).toHaveBeenCalledExactlyOnceWith(expected === 'RATE_LIMIT');
      await coordinator.drain();
    },
  );

  it('deduplicates identical tests and cancels an unfinished body before releasing its quota', async () => {
    const start = gate();
    const cancel = vi.fn();
    const finish = vi.fn(async (_rateLimited: boolean) => {});
    const fetch = vi.fn(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              controller.enqueue(new Uint8Array([123]));
              start.resolve();
              return new Promise<void>(() => {});
            },
            cancel,
          }),
        ),
    );
    const coordinator = new ConnectionProbeCoordinator({
      read: async () => record,
      credential: vi.fn(),
      available: () => true,
      fetch,
      begin: async () => ({ apiKey: secret, finish }),
    });
    try {
      const pending = coordinator.test(testInput, embedding);
      expect(coordinator.test(testInput, embedding)).toBe(pending);
      expect(await coordinator.test(testInput)).toMatchObject({ code: 'CONNECTION_CHANGED' });
      expect(await coordinator.test(testInput, { ...embedding, dimensions: 4 })).toMatchObject({
        code: 'CONNECTION_CHANGED',
      });
      await start.promise;
      coordinator.cancel(testInput);
      expect(await pending).toMatchObject({ status: 'CANCELLED', profile: 'embedding-v1' });
    } finally {
      coordinator.stop();
      await coordinator.drain();
    }
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(finish).toHaveBeenCalledExactlyOnceWith(false);
  });
});

it('uses a real loopback embedding service through the desktop resource actor and shared quota', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'horae-embedding-probe-'));
  const started = gate();
  const release = gate();
  const calls: { path: string | undefined; authorization: string | undefined; body: unknown }[] =
    [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    calls.push({
      path: req.url,
      authorization: req.headers.authorization,
      body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
    });
    started.resolve();
    await release.promise;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ...reply, debug: 'private server metadata ' + secret }));
  });
  let client: KernelClient | undefined;
  let service: DesktopService | undefined;
  try {
    await listenHttpFixture(server);
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected loopback HTTP');
    const endpoint = 'http://127.0.0.1:' + address.port + '/v1';
    const mask = randomBytes(1)[0] || 1;
    const protect = async (data: Uint8Array) => Buffer.from(data.map((v) => v ^ mask));
    // The worker runs outside Vitest, so it needs the compiled JS entry point.
    const entry = new URL('../dist/packages/kernel/src/index.js', import.meta.url);
    const runtime: typeof import('../packages/kernel/src/index.js') = await import(entry.href);
    client = await runtime.KernelClient.open(directory);
    service = new DesktopService(
      client,
      directory,
      () => {},
      {
        protectSecret: protect,
        unprotectSecret: protect,
      },
      true,
      {
        modelFetch: async (url, init) => {
          if (String(url) !== endpoint + '/embeddings') throw new Error('Unexpected endpoint');
          return fetch(url, init);
        },
      },
    );
    const localApi = {
      id: 'local',
      label: 'Local vectors',
      provider: 'openai',
      endpoint,
      openaiProtocol: 'chat-completions',
      apiKey: secret,
      quota: { concurrency: 1, tokensPerMinute: 150 },
    };
    const keyed = {
      id: 'cloud',
      label: 'Remote fixture',
      provider: 'openai',
      endpoint: 'https://offline.example/v1',
      apiKey: 'OFFLINE-FIXTURE-REMOTE',
    };
    await service.handle('desktop.saveApiConnection', keyed);
    await expect(
      service.handle('desktop.saveApiConnection', {
        id: keyed.id,
        provider: keyed.provider,
        label: keyed.label,
        expectedRevision: 1,
        endpoint,
        openaiProtocol: 'chat-completions',
      }),
    ).rejects.toThrow('API_IDENTITY_CHANGE_REQUIRES_NEW_CONNECTION');
    const spec = { ...embedding, sendInputType: true } as const;
    const modelEntry = {
      id: 'vectors',
      apiConnectionId: 'local',
      model,
      capabilities: { structuredText: false, embedding: spec },
    };
    await expect(
      service.handle('desktop.saveModelEntry', {
        ...modelEntry,
        id: 'bad-cloud',
        apiConnectionId: 'cloud',
      }),
    ).rejects.toThrow('EMBEDDING_PROVIDER_UNSUPPORTED');
    await service.handle('desktop.saveApiConnection', localApi);
    await service.handle('desktop.saveModelEntry', modelEntry);
    await service.handle('desktop.saveModelEntry', {
      ...modelEntry,
      id: 'second',
      model: 'another-model',
    });
    await service.handle('desktop.saveRolePool', {
      role: 'EMBEDDING',
      expectedRevision: 0,
      members: [{ modelEntryId: 'vectors' }],
      defaultModelEntryId: 'vectors',
    });
    expect(calls).toHaveLength(0);
    const probe = { modelEntryId: 'vectors', expectedRevision: 1 };
    const candidate = await client.request<FrozenResourceCandidate>('resources.command', {
      operation: 'materialize',
      input: probe,
    });
    expect(candidate.slot).toMatchObject({
      modelBinding: { adapterProfile: 'embedding-v1' },
      priceProfile: { usageProfile: 'openai-embeddings-v1', outputTokenCeiling: 1 },
      maxOutputTokens: 1,
    });
    await expect(
      client.request('resources.command', {
        operation: 'materialize',
        input: { ...probe, expectedRevision: 2 },
      }),
    ).rejects.toThrow('RESOURCE_VERSION_CONFLICT');
    const first = service.handle('desktop.testModelEntry', probe) as Promise<ModelEntryProbeResult>;
    await Promise.race([
      started.promise,
      first.then((r) => {
        throw new Error('Expected local HTTP, received ' + r.code);
      }),
    ]);
    expect(
      await service.handle('desktop.testModelEntry', {
        ...probe,
        modelEntryId: 'second',
      }),
    ).toMatchObject({ status: 'FAILED', code: 'ACCOUNT_BUSY', profile: 'embedding-v1' });
    release.resolve();
    const result = await first;
    expect(result).toMatchObject({
      status: 'SUCCESS',
      code: 'CONNECTED',
      profile: 'embedding-v1',
      inputTokens: 5,
      outputTokens: 0,
    });
    expect(calls).toEqual([
      {
        path: '/v1/embeddings',
        authorization: 'Bearer ' + secret,
        body: {
          model,
          input: ['Embedding check'],
          input_type: 'document',
          encoding_format: 'float',
        },
      },
    ]);
    const catalog = (await service.handle(
      'desktop.listModelResources',
      {},
    )) as ModelResourceCatalog;
    expect(catalog.models.find((m) => m.id === 'vectors')?.verification).toBe('VERIFIED');
    expect(catalog.models.find((m) => m.id === 'second')?.verification).toBe('UNTESTED');
    expect(await client.list()).toEqual([]);
    expect(JSON.stringify([result, catalog, await client.events()])).not.toMatch(
      /private server|OFFLINE-EMBEDDING-FIXTURE|OFFLINE-FIXTURE-REMOTE|0\.6,0\.8/,
    );
    const db = new Database(join(directory, 'horae.db'), { readonly: true, fileMustExist: true });
    try {
      const rows = db.prepare("SELECT json FROM records WHERE kind = 'resource-release'").all() as {
        json: string;
      }[];
      expect(rows).toHaveLength(1);
      const metering = estimateModelInput({
        prompt: 'Embedding check',
        maxOutputTokens: 1,
        embedding: { dimensions: 2, input: ['Embedding check'], inputType: 'document' },
      });
      expect(JSON.parse(rows[0]!.json)).toMatchObject({
        taskId: 'probe',
        external: true,
        settled: true,
        reservedTokens: metering.inputTokens + metering.outputReserve,
      });
    } finally {
      db.close();
    }
  } finally {
    release.resolve();
    server.closeAllConnections();
    if (server.listening) await new Promise<void>((done) => server.close(() => done()));
    await service?.drain();
    await client?.close();
    if (
      dirname(resolve(directory)) !== resolve(tmpdir()) ||
      !basename(directory).startsWith('horae-embedding-probe-')
    )
      throw new Error('UNSAFE_TEST_CLEANUP');
    rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

it.each([
  { dimensions: 3, version: 'v1', normalization: 'L2' },
  { ...embedding, version: 'v2' },
  { ...embedding, sendInputType: true },
  null,
] as const)(
  'rejects a changed embedding space at routing and release, preserving mixed-model chat (%j)',
  (next) => {
    const directory = mkdtempSync(join(tmpdir(), 'horae-embedding-freeze-'));
    const store = openStore(directory);
    const artifacts = new ArtifactStore(directory);
    try {
      const resources = new ModelResourceAuthority(store, artifacts);
      const api = {
        version: 2,
        id: 'api',
        label: 'Offline',
        provider: 'openai',
        revision: 1,
        endpoint: local.baseUrl,
        backend: local.backend,
        credentialRef: randomUUID(),
        credentialGeneration: 1,
        quotaGroupId: 'test',
        quota: { concurrency: 1 },
        enabled: true,
        deleted: false,
      } as const;
      const entry = {
        id: 'mixed',
        model,
        apiConnectionId: api.id,
        capabilities: { structuredText: true, embedding },
      };
      resources.saveApi(api, null);
      resources.saveModel(entry);
      for (const role of ['LARGE_EXECUTOR', 'EMBEDDING'] as const)
        resources.savePool({ role, expectedRevision: 0, members: [{ modelEntryId: 'mixed' }] });
      resources.freezeTask('frozen');
      const input = { taskId: 'frozen', scopeId: 'doc', role: 'EMBEDDING', epoch: 1 } as const;
      const candidate = resources.route(input).candidate;
      const vector = candidate.slot.modelBinding;
      const chat = resources.materialize('mixed').slot.modelBinding;
      expect(chat.connectionId).not.toBe(vector.connectionId);
      // Historical virtual connection IDs must remain readable, with no new binding fields.
      const oldHash = createHash('sha256')
        .update(
          canonicalJson({
            api: 'api',
            apiRevision: 1,
            model: 'mixed',
            revision: 1,
            parameters: {},
            consumerProfile: 'embedding-v1',
          }),
        )
        .digest('hex');
      expect(vector.connectionId).toBe('resource-' + oldHash.slice(0, 48));
      expect(resources.binding(vector.connectionId, 1)).toEqual({
        modelEntryId: 'mixed',
        modelRevision: 1,
        apiConnectionId: 'api',
        apiRevision: 1,
        quotaGroupId: 'test',
        connectionId: vector.connectionId,
        connectionRevision: 1,
      });
      resources.saveApi(
        { ...api, revision: 2, credentialGeneration: 2, credentialRef: randomUUID() },
        1,
      );
      resources.saveModel({ ...entry, expectedRevision: 1, label: 'New label' });
      const granted = resources.credential(vector.connectionId, vector.connectionRevision)!;
      expect(granted.credentialGeneration).toBe(2);
      expect(resources.route(input).candidate).toEqual(candidate);
      resources.saveModel({
        ...entry,
        expectedRevision: 2,
        capabilities: { structuredText: true, ...(next ? { embedding: next } : {}) },
      });
      expect(resources.available(candidate)).toBe(false);
      expect(() => resources.route(input)).toThrow('RESOURCE_REVOKED');
      expect(() => resources.credential(vector.connectionId, 1)).toThrow('RESOURCE_REVOKED');
      const quota = new ResourceQuotaAuthority(store, resources);
      expect(() =>
        quota.acquire(
          {
            taskId: 'frozen',
            operationId: 'pending-embedding',
            config: {
              ...local,
              id: vector.connectionId,
              capabilities: {
                streaming: true,
                nativeContinuation: false,
                tools: false,
                reasoning: false,
              },
            },
            request,
          },
          granted,
        ),
      ).toThrow('RESOURCE_REVOKED');
      expect(store.listRecords('resource-release')).toEqual([]);
      expect(resources.credential(chat.connectionId, 1)?.credentialGeneration).toBe(2);
      expect(
        resources.snapshot('frozen')?.pools.find((p) => p.role === 'EMBEDDING')?.members[0],
      ).toEqual(candidate);
      const refreshed = resources.freezeTask('new-task').pools.find((p) => p.role === 'EMBEDDING')!;
      if (next) {
        expect(refreshed.members[0]?.capabilities?.embedding).toEqual(next);
        expect(resources.available(refreshed.members[0]!)).toBe(true);
        expect(refreshed.members[0]?.slot.modelBinding.connectionId).not.toBe(vector.connectionId);
      } else expect(refreshed.members).toHaveLength(0);
    } finally {
      artifacts.close();
      store.close();
      if (
        dirname(resolve(directory)) !== resolve(tmpdir()) ||
        !basename(directory).startsWith('horae-embedding-freeze-')
      )
        throw new Error('UNSAFE_TEST_CLEANUP');
      rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  },
);
