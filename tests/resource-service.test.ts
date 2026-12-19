import { openStore } from '../packages/storage/src/index.js';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, basename, resolve, join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { KernelClient } from '../dist/packages/kernel/src/index.js';
import { DesktopService } from '../dist/packages/control/src/service.js';
import type { ModelResourceCatalog } from '../packages/contracts/src/model-resources.js';

function response(model: string) {
  const frames = [
    {
      type: 'message_start',
      message: {
        id: 'offline',
        type: 'message',
        role: 'assistant',
        model,
        content: [],
        usage: { input_tokens: 5, output_tokens: 0, cache_read_input_tokens: 0 },
      },
    },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'OK' } },
    { type: 'content_block_stop', index: 0 },
    {
      type: 'message_delta',
      delta: { stop_reason: 'end_turn', stop_sequence: null },
      usage: { input_tokens: 5, output_tokens: 1, cache_read_input_tokens: 0 },
    },
    { type: 'message_stop' },
  ];
  return new Response(
    frames.map((frame) => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join(''),
    { headers: { 'content-type': 'text/event-stream' } },
  );
}
it('runs API/model/pool/probe/rotation through the actor and formal SDK without exposing secrets', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'horae-resource-service-')),
    client = await KernelClient.open(dir),
    mask = randomBytes(1)[0]!;
  const protect = {
    protectSecret: async (data: Uint8Array) => Buffer.from(data.map((b) => b ^ mask)),
    unprotectSecret: async (data: Uint8Array) => Buffer.from(data.map((b) => b ^ mask)),
  };
  const calls: Array<{ path: string; key: string; model: string }> = [];
  const fetcher = vi.fn(async (url: any, init?: any) => {
    const path = String(url),
      headers = new Headers(init?.headers);
    if (path.endsWith('/models'))
      return Response.json({
        data: [{ id: 'offline-a' }, { id: 'offline-b' }, { id: 'offline-c' }],
      });
    const body = JSON.parse(String(init?.body));
    calls.push({ path, key: headers.get('authorization') ?? '', model: body.model });
    return response(body.model);
  });
  const service = new DesktopService(client, dir, () => {}, protect, true, { modelFetch: fetcher });
  const call = async (method: string, args?: unknown) => service.handle('desktop.' + method, args);
  try {
    let catalog = (await call('saveApiConnection', {
      id: 'api',
      label: 'DeepSeek offline',
      provider: 'anthropic',
      endpoint: 'https://offline.invalid/anthropic',
      apiKey: 'fake-key-one',
    })) as ModelResourceCatalog;
    expect(catalog.connections).toHaveLength(1);
    expect(fetcher).not.toHaveBeenCalled();
    catalog = (await call('importModelEntries', {
      apiConnectionId: 'api',
      expectedApiRevision: 1,
      models: ['offline-a', 'offline-b', 'offline-c'],
      roles: ['LARGE_EXECUTOR', 'COMMANDER'],
    })) as ModelResourceCatalog;
    expect(catalog.models).toHaveLength(3);
    expect(readdirSync(join(dir, '.credentials'))).toHaveLength(1);
    expect(fetcher).not.toHaveBeenCalled();
    const a = catalog.models.find((m) => m.model === 'offline-a')!;
    const first = await call('testModelEntry', {
      modelEntryId: a.id,
      expectedRevision: a.revision,
    });
    expect(first).toMatchObject({ status: 'SUCCESS', modelEntryId: a.id });
    expect(calls[0]).toMatchObject({
      path: 'https://offline.invalid/anthropic/v1/messages',
      key: 'Bearer fake-key-one',
      model: 'offline-a',
    });
    expect(await client.list()).toHaveLength(0);
    await call('deleteModelEntry', {
      id: catalog.models.find((m) => m.model === 'offline-b')!.id,
      expectedRevision: 1,
    });
    expect(readdirSync(join(dir, '.credentials'))).toHaveLength(1);
    catalog = (await call('saveApiConnection', {
      id: 'api',
      expectedRevision: 1,
      label: 'DeepSeek offline',
      provider: 'anthropic',
      endpoint: 'https://offline.invalid/anthropic',
      apiKey: 'fake-key-two',
    })) as ModelResourceCatalog;
    expect(catalog.connections[0]?.credentialGeneration).toBe(2);
    expect(await call('testModelEntry', { modelEntryId: a.id, expectedRevision: 1 })).toMatchObject(
      { status: 'SUCCESS' },
    );
    expect(calls[1]?.key).toBe('Bearer fake-key-two');
    const directory = await call('fetchModelCatalog', {
      apiConnectionId: 'api',
      expectedRevision: 2,
    });
    expect(directory).toMatchObject({
      status: 'AVAILABLE',
      models: ['offline-a', 'offline-b', 'offline-c'],
    });
    expect(JSON.stringify(await call('listModelResources'))).not.toMatch(/fake-key|credentialRef/);
    expect(JSON.stringify(await client.events())).not.toContain('fake-key');
    expect(readdirSync(join(dir, '.credentials'))).toHaveLength(1);
    await expect(
      call('saveApiConnection', {
        id: 'api',
        expectedRevision: 2,
        label: 'Changed',
        provider: 'anthropic',
        endpoint: 'https://other.invalid',
        apiKey: 'unused',
      }),
    ).rejects.toThrow('API_IDENTITY_CHANGE');
    expect(calls).toHaveLength(2);
    const legacyApi = {
      id: 'legacy-openai',
      label: 'Existing OpenAI-compatible connection',
      provider: 'openai',
      endpoint: 'https://compat.example/v1',
    };
    await call('saveApiConnection', { ...legacyApi, apiKey: 'existing-compat-key' });
    const imported = (await call('importModelEntries', {
      apiConnectionId: legacyApi.id,
      expectedApiRevision: 1,
      models: ['my-model'],
    })) as ModelResourceCatalog;
    const saved = imported.models.find((entry) => entry.apiConnectionId === legacyApi.id)!;
    for (const [index, protocol] of ['chat-completions', 'responses'].entries()) {
      const updated = (await call('saveApiConnection', {
        ...legacyApi,
        expectedRevision: index + 1,
        openaiProtocol: protocol,
      })) as ModelResourceCatalog;
      const connection = updated.connections.find((entry) => entry.id === legacyApi.id)!;
      expect(connection).toMatchObject({ hasCredential: true, credentialGeneration: 1 });
      expect(connection.backend?.kind).toBe(index === 0 ? 'openai-chat' : undefined);
      expect(updated.models.find((entry) => entry.id === saved.id)).toEqual(saved);
      expect(readdirSync(join(dir, '.credentials'))).toHaveLength(2);
    }
    await expect(
      call('saveApiConnection', {
        ...legacyApi,
        expectedRevision: 3,
        endpoint: 'https://different.example/v1',
        openaiProtocol: 'chat-completions',
      }),
    ).rejects.toThrow('API_IDENTITY_CHANGE');
  } finally {
    await service.drain();
    await client.close();
    if (
      dirname(resolve(dir)) !== resolve(tmpdir()) ||
      !basename(dir).startsWith('horae-resource-service-')
    )
      throw new Error('UNSAFE_CLEANUP');
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}, 20000);

it('persists a resource first-send refusal without creating a partial task', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'horae-resource-service-')),
    client = await KernelClient.open(dir);
  const protect = {
    protectSecret: async (b: Uint8Array) => Buffer.from(b),
    unprotectSecret: async (b: Uint8Array) => Buffer.from(b),
  };
  const service = new DesktopService(client, dir, () => {}, protect, true);
  try {
    const input = {
      requestId: randomUUID(),
      taskId: randomUUID(),
      goal: 'offline',
      mode: 'research',
      strategy: 'ULTRA',
      expectedResourcesRevision: 0,
    };
    const response = await service.handle('desktop.attemptCreateAndStartResourceTask', input);
    expect(response).toMatchObject({ outcome: 'RESOURCE_REJECTED', proof: 'DURABLE_REFUSAL' });
    expect(await service.handle('desktop.attemptCreateAndStartResourceTask', input)).toEqual(
      response,
    );
    expect(await client.list()).toHaveLength(0);
    expect(
      await service.handle('desktop.getTaskModelResources', { taskId: input.taskId }),
    ).toBeNull();
  } finally {
    await service.drain();
    await client.close();
    if (
      dirname(resolve(dir)) !== resolve(tmpdir()) ||
      !basename(dir).startsWith('horae-resource-service-')
    )
      throw new Error('UNSAFE_CLEANUP');
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

it('explicitly initializes historical connections and keeps subsequent catalog reads observational', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'horae-resource-service-'));
  const store = openStore(dir);
  store.putRecord('connection', 'historical', {
    id: 'historical',
    label: 'Historical API',
    provider: 'openai',
    model: 'offline-history',
    revision: 1,
    credentialRef: randomUUID(),
    verification: 'UNTESTED',
    deleted: false,
  });
  store.close();
  let client: KernelClient | undefined;
  try {
    client = await KernelClient.open(dir);
    expect(
      (await client.request<ModelResourceCatalog>('resources.command', { operation: 'catalog' }))
        .models,
    ).toHaveLength(0);
    await client.request('resources.command', { operation: 'initialize' });
    const events = await client.events();
    expect(events.filter((e) => e.type === 'ApiConnectionSaved')).toHaveLength(1);
    expect(events.filter((e) => e.type === 'ModelEntrySaved')).toHaveLength(1);
    const first = await client.request<ModelResourceCatalog>('resources.command', {
      operation: 'catalog',
    });
    expect(first.connections).toHaveLength(1);
    expect(first.models).toHaveLength(1);
    expect(first.pools.every((p) => p.members.length === 0)).toBe(true);
    expect(await client.request('resources.command', { operation: 'catalog' })).toEqual(first);
    expect(await client.events()).toEqual(events);
    await client.close();
    client = await KernelClient.open(dir);
    await client.request('resources.command', { operation: 'initialize' });
    expect(await client.request('resources.command', { operation: 'catalog' })).toEqual(first);
    expect(await client.events()).toEqual(events);
    expect(await client.list()).toEqual([]);
  } finally {
    await client?.close();
    if (
      dirname(resolve(dir)) !== resolve(tmpdir()) ||
      !basename(dir).startsWith('horae-resource-service-')
    )
      throw new Error('UNSAFE_CLEANUP');
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
