import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConnectionProbeCoordinator } from '../packages/control/src/connection-probe.js';
import {
  ConnectionInputSchema,
  type ConnectionRecord,
} from '../packages/contracts/src/connections.js';
import { DesktopCallSchema } from '../apps/desktop/src/shared/security.js';
import { KernelClient } from '../dist/packages/kernel/src/index.js';
import { DesktopService } from '../dist/packages/control/src/service.js';

const secret = 'probe-offline-secret';
const input = { connectionId: 'deepseek', expectedRevision: 1 };
const record: ConnectionRecord = {
  id: input.connectionId,
  revision: 1,
  provider: 'anthropic',
  label: 'DeepSeek test',
  model: 'deepseek-flash',
  baseUrl: 'https://api.deepseek.com/anthropic',
  parameters: { thinking: 'enabled', thinkingBudgetTokens: 20000, topK: 20 },
  credentialRef: '00000000-0000-4000-8000-000000000001',
  verification: 'UNTESTED',
  deleted: false,
};
function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((yes) => {
    resolve = yes;
  });
  return { promise, resolve };
}
function response(
  text = 'OK',
  stop = 'end_turn',
  terminal = true,
  model: string | null = record.model,
) {
  const frames = [
    {
      type: 'message_start',
      message: {
        id: 'message',
        type: 'message',
        role: 'assistant',
        ...(model === null ? {} : { model }),
        content: [],
        usage: { input_tokens: 5, output_tokens: 0, cache_read_input_tokens: 0 },
      },
    },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
    { type: 'content_block_stop', index: 0 },
    {
      type: 'message_delta',
      delta: { stop_reason: stop, stop_sequence: null },
      usage: { input_tokens: 7, output_tokens: 2, cache_read_input_tokens: 3 },
    },
    ...(terminal ? [{ type: 'message_stop' }] : []),
  ];
  return new Response(
    frames.map((frame) => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join(''),
    { headers: { 'content-type': 'text/event-stream' } },
  );
}
function providerResponse(provider: ConnectionRecord['provider'], model: string | null) {
  if (provider === 'anthropic') return response('OK', 'end_turn', true, model);
  const frames =
    provider === 'openai'
      ? [
          { type: 'response.output_text.delta', delta: 'OK' },
          {
            type: 'response.completed',
            response: {
              status: 'completed',
              ...(model === null ? {} : { model }),
              output: [],
              usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
            },
          },
        ]
      : [
          {
            ...(model === null ? {} : { modelVersion: model }),
            candidates: [
              {
                index: 0,
                content: { role: 'model', parts: [{ text: 'OK' }] },
                finishReason: 'STOP',
              },
            ],
            usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
          },
        ];
  return new Response(frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join(''), {
    headers: { 'content-type': 'text/event-stream' },
  });
}
const coordinators: ConnectionProbeCoordinator[] = [];
function setup(fetch: typeof globalThis.fetch = async () => response(), timeoutMs = 1000) {
  let saved = structuredClone(record);
  const credential = vi.fn(async () => secret);
  const coordinator = new ConnectionProbeCoordinator({
    read: async () => saved,
    credential,
    available: () => true,
    fetch,
    timeoutMs,
  });
  coordinators.push(coordinator);
  return {
    coordinator,
    credential,
    get saved() {
      return saved;
    },
    set saved(value: ConnectionRecord) {
      saved = value;
    },
  };
}
afterEach(async () => {
  for (const coordinator of coordinators.splice(0)) {
    coordinator.stop();
    await coordinator.drain();
  }
});

describe('bounded connection probe', () => {
  it('distinguishes an occupied local account from a provider rate limit before making a request', async () => {
    const fetch = vi.fn();
    const coordinator = new ConnectionProbeCoordinator({
      read: async () => record,
      credential: async () => 'fixture',
      available: () => true,
      fetch,
      begin: async () => {
        throw Object.assign(new Error('Occupied'), { code: 'MODEL_ACCOUNT_BUSY' });
      },
    });
    const result = await coordinator.test({
      connectionId: record.id,
      expectedRevision: record.revision,
    });
    expect(result.code).toBe('ACCOUNT_BUSY');
    expect(fetch).not.toHaveBeenCalled();
  });
  it.each(['openai', 'anthropic', 'google'] as const)(
    'requires matching native model identity for %s even when the reply is complete',
    async (provider) => {
      for (const model of [record.model, 'different-model', null]) {
        const fetch = vi.fn(async () => providerResponse(provider, model));
        const s = setup(fetch);
        const { baseUrl: _endpoint, parameters: _parameters, ...saved } = s.saved;
        s.saved = { ...saved, provider };
        const result = await s.coordinator.test(input);
        expect(result).toMatchObject(
          model === record.model
            ? { status: 'SUCCESS', code: 'CONNECTED' }
            : { status: 'FAILED', code: 'MODEL_MISMATCH', inputTokens: null, outputTokens: null },
        );
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(JSON.stringify(result)).not.toMatch(/different-model|probe-offline-secret/);
      }
    },
  );
  it('uses the actual Anthropic SDK endpoint, fixed short text and cumulative usage without exposing any text or key', async () => {
    let captured: { url: string; body: Record<string, unknown>; key: string | null } | undefined;
    const fetch = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      captured = {
        url: String(url),
        body: JSON.parse(String(init?.body)),
        key: new Headers(init?.headers).get('authorization'),
      };
      return response('OK ' + secret + ' private server text');
    });
    const s = setup(fetch);
    const result = await s.coordinator.test(input);
    expect(captured?.url).toBe('https://api.deepseek.com/anthropic/v1/messages');
    expect(captured?.body).toMatchObject({
      model: 'deepseek-flash',
      max_tokens: 512,
      stream: true,
      thinking: { type: 'disabled' },
      top_k: 20,
    });
    expect(captured?.body).not.toHaveProperty('tools');
    expect(captured?.body.thinking).not.toHaveProperty('budget_tokens');
    expect(captured?.key).toBe('Bearer ' + secret);
    expect(result).toMatchObject({
      connectionId: 'deepseek',
      revision: 1,
      status: 'SUCCESS',
      code: 'CONNECTED',
      profile: 'short-text-connectivity-v1',
      inputTokens: 7,
      outputTokens: 2,
    });
    expect(JSON.stringify(result)).not.toMatch(/private server|probe-offline-secret/);
    expect(s.saved.parameters?.thinking).toBe('enabled');
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it.each([
    ['max_tokens', true, '', 'REACHABLE', 'OUTPUT_LIMIT'],
    ['model_context_window_exceeded', true, '', 'FAILED', 'CONTEXT_WINDOW_EXCEEDED'],
    ['end_turn', false, 'OK', 'FAILED', 'INCOMPLETE_RESPONSE'],
    ['end_turn', true, '', 'FAILED', 'EMPTY_RESPONSE'],
  ])(
    'distinguishes native truncation and incomplete/empty replies (%s, %s)',
    async (stop, terminal, text, status, code) => {
      const s = setup(async () => response(String(text), String(stop), Boolean(terminal)));
      expect(await s.coordinator.test(input)).toMatchObject({ status, code });
    },
  );
  it('distinguishes an explicit context rejection from a generic HTTP body size limit', async () => {
    for (const code of ['context_length_exceeded', 'payload_too_large']) {
      const fetch = vi.fn(async () =>
        Response.json(
          { type: 'error', error: { code, message: secret + ' private body' } },
          { status: 413 },
        ),
      );
      const result = await setup(fetch).coordinator.test(input);
      expect(result).toMatchObject({
        status: 'FAILED',
        code: code === 'context_length_exceeded' ? 'CONTEXT_WINDOW_EXCEEDED' : 'INVALID_REQUEST',
      });
      expect(JSON.stringify(result)).not.toMatch(/private body|probe-offline-secret/);
      expect(fetch).toHaveBeenCalledTimes(1);
    }
  });
  it.each([
    [401, 'AUTHENTICATION'],
    [429, 'RATE_LIMIT'],
    [400, 'INVALID_REQUEST'],
    [503, 'SERVER_ERROR'],
  ])('classifies HTTP %s without returning the remote error or retrying', async (status, code) => {
    const fetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ error: { message: secret + ' private body' } }), {
          status: Number(status),
        }),
    );
    const s = setup(fetch);
    const result = await s.coordinator.test(input);
    expect(result).toMatchObject({ status: 'FAILED', code });
    expect(JSON.stringify(result)).not.toMatch(/private body|probe-offline-secret/);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it('deduplicates concurrent clicks and rejects changed revisions without another call', async () => {
    const entered = deferred();
    const release = deferred<Response>();
    const fetch = vi.fn(async () => {
      entered.resolve();
      return release.promise;
    });
    const s = setup(fetch);
    const first = s.coordinator.test(input);
    const second = s.coordinator.test(input);
    expect(second).toBe(first);
    await entered.promise;
    expect(await s.coordinator.test({ ...input, expectedRevision: 2 })).toMatchObject({
      code: 'CONNECTION_CHANGED',
    });
    release.resolve(response());
    expect(await first).toMatchObject({ status: 'SUCCESS' });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it.each(['cancel', 'timeout', 'stop'] as const)(
    'bounds %s and keeps a transport that ignores cancellation singleflight until it exits',
    async (action) => {
      const entered = deferred();
      const release = deferred<Response>();
      const fetch = vi.fn(async () => {
        entered.resolve();
        return release.promise;
      });
      const s = setup(fetch, action === 'timeout' ? 150 : 1000);
      const first = s.coordinator.test(input);
      await entered.promise;
      if (action === 'cancel') s.coordinator.cancel(input);
      if (action === 'stop') s.coordinator.stop();
      expect(await first).toMatchObject({ code: action === 'timeout' ? 'TIMEOUT' : 'CANCELLED' });
      await s.coordinator.test(input);
      expect(fetch).toHaveBeenCalledTimes(1);
      release.resolve(response());
      await s.coordinator.drain();
    },
  );
  it('refuses a stale or credential-less identity before HTTP and invalidates a successful reply after replacement', async () => {
    const entered = deferred();
    const release = deferred<Response>();
    const fetch = vi.fn(async () => {
      entered.resolve();
      return release.promise;
    });
    const s = setup(fetch);
    expect(await s.coordinator.test({ ...input, expectedRevision: 2 })).toMatchObject({
      code: 'CONNECTION_CHANGED',
    });
    s.saved = { ...s.saved, credentialRef: null };
    expect(await s.coordinator.test(input)).toMatchObject({ code: 'CREDENTIAL_UNAVAILABLE' });
    expect(fetch).not.toHaveBeenCalled();
    s.saved = { ...s.saved, credentialRef: record.credentialRef };
    const first = s.coordinator.test(input);
    await entered.promise;
    s.saved = { ...s.saved, revision: 2 };
    release.resolve(response());
    expect(await first).toMatchObject({ status: 'FAILED', code: 'CONNECTION_CHANGED' });
  });
  it('rejects extra renderer fields and protocol-incompatible model parameters', () => {
    expect(() =>
      DesktopCallSchema.parse({ method: 'testConnection', args: { ...input, apiKey: secret } }),
    ).toThrow();
    expect(DesktopCallSchema.parse({ method: 'cancelConnectionTest', args: input })).toMatchObject({
      args: input,
    });
    expect(() =>
      ConnectionInputSchema.parse({
        label: 'bad',
        provider: 'openai',
        model: 'm',
        parameters: { topK: 4 },
      }),
    ).toThrow();
  });
});

it('saved connection testing persists parameters but creates no task, event transcript or verification claim', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'horae-connection-probe-'));
  const client = await KernelClient.open(directory);
  const mask = randomBytes(1)[0]!;
  const protect = {
    protectSecret: async (data: Uint8Array) => Buffer.from(data.map((value) => value ^ mask)),
    unprotectSecret: async (data: Uint8Array) => Buffer.from(data.map((value) => value ^ mask)),
  };
  const fetch = vi.fn(async () => response());
  const service = new DesktopService(client, directory, () => {}, protect, true, {
    modelFetch: fetch,
  });
  try {
    await service.handle('desktop.saveConnection', {
      id: record.id,
      label: record.label,
      model: record.model,
      provider: record.provider,
      baseUrl: record.baseUrl,
      parameters: record.parameters,
      apiKey: secret,
    });
    expect(fetch).not.toHaveBeenCalled();
    const result = await service.handle('desktop.testConnection', input);
    expect(result).toMatchObject({ status: 'SUCCESS', revision: 1 });
    expect(await client.list()).toEqual([]);
    const connections = await service.handle('desktop.connections', undefined);
    expect(connections).toMatchObject([
      { parameters: record.parameters, verification: 'UNTESTED', hasCredential: true },
    ]);
    expect(JSON.stringify(await client.events())).not.toContain(secret);
    await service.handle('desktop.cancelConnectionTest', input);
  } finally {
    await service.drain();
    await client.close();
    if (
      dirname(resolve(directory)) !== resolve(tmpdir()) ||
      !basename(directory).startsWith('horae-connection-probe-')
    )
      throw new Error('UNSAFE_CLEANUP');
    rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
