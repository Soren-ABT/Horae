import { crc32 } from 'node:zlib';
import { resolve } from 'node:path';
import { expect, test } from 'vitest';
import { createAdapter } from '../packages/providers/src/adapter.js';
import { completedNativeItems } from '../packages/providers/src/native-conversation.js';
import { backendModels } from '../packages/control/src/backend-catalog.js';
import type { ModelBackend } from '../packages/contracts/src/model-backend.js';
import type { ApiConnectionRecord } from '../packages/contracts/src/model-resources.js';
import { backendProvider, fixedBackendEndpoint } from '../packages/contracts/src/model-backend.js';
import { copilotModels, copilotTransport } from '../packages/providers/src/copilot.js';

function input(backend: ModelBackend, model: string, url?: string) {
  const baseUrl = url ?? fixedBackendEndpoint(backend)!;
  return {
    id: 'fixture',
    label: 'Provider fixture',
    provider: backendProvider(backend),
    backend,
    model,
    revision: 1,
    baseUrl,
    endpointProfile: baseUrl.startsWith('http:') ? 'local' : 'custom-https',
  };
}

const nativeSse = (frames: unknown[]) =>
  new Response(frames.map((frame) => 'data: ' + JSON.stringify(frame) + '\n\n').join(''), {
    headers: { 'content-type': 'text/event-stream' },
  });

test('Chat Completions rejoins tool fragments, reports trailing usage and sends the result back to the same API', async () => {
  const config = input({ kind: 'openai-chat' }, 'gateway-model', 'https://gateway.example/v1');
  const requests: Record<string, unknown>[] = [];
  const chunk = (delta: unknown, finish: string | null = null) => ({
    model: config.model,
    choices: [{ index: 0, delta, finish_reason: finish }],
  });
  const adapter = createAdapter(
    {
      ...config,
      capabilities: { streaming: true, nativeContinuation: true, tools: true, reasoning: false },
    },
    {
      apiKey: 'fixture-key',
      fetch: async (url, init) => {
        expect(String(url)).toBe('https://gateway.example/v1/chat/completions');
        expect(new Headers(init?.headers).get('authorization')).toBe('Bearer fixture-key');
        requests.push(JSON.parse(String(init?.body)));
        if (requests.length > 1) return nativeSse([chunk({ content: 'Done' }, 'stop')]);
        return nativeSse([
          chunk({ content: 'Reading' }),
          chunk({
            tool_calls: [
              {
                index: 0,
                id: 'call-1',
                type: 'function',
                function: { name: 'read_note', arguments: '{"id":' },
              },
            ],
          }),
          chunk({ tool_calls: [{ index: 0, function: { arguments: '4}' } }] }, 'tool_calls'),
          {
            model: config.model,
            choices: [],
            usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 },
          },
        ]);
      },
    },
  );
  const user = { role: 'user', content: 'Read my note' };
  const tool = { type: 'function', name: 'read_note', parameters: { type: 'object' } };
  const send = (items: unknown[]) =>
    Array.fromAsync(
      adapter.stream({
        prompt: '',
        maxOutputTokens: 32,
        native: {
          provider: 'openai',
          body: {
            input: items,
            tools: [tool],
            instructions: 'Answer briefly',
          },
        },
      }),
    );
  const events = await send([user]);
  const preparing = events.findIndex((e) => e.type === 'tool' && !e.complete && e.id === 'call-1');
  expect(preparing).toBeGreaterThan(-1);
  expect(events.findIndex((e) => e.type === 'tool' && e.complete)).toBeGreaterThan(preparing);
  expect(requests[0]).toMatchObject({
    model: config.model,
    max_tokens: 32,
    messages: [{ role: 'system', content: 'Answer briefly' }, user],
    tools: [{ type: 'function', function: { name: 'read_note', parameters: tool.parameters } }],
  });
  expect(events.at(-1)).toMatchObject({
    type: 'finish',
    reason: 'tool_calls',
    usage: { totalTokens: 10 },
  });
  const completion = completedNativeItems('openai', events);
  expect(completion.calls).toEqual([
    { id: 'call-1', providerId: 'call-1', name: 'read_note', arguments: { id: 4 } },
  ]);
  const next = await send([
    user,
    ...completion.items,
    { type: 'function_call_output', call_id: 'call-1', output: 'Saved content' },
  ]);
  expect(requests[1]).toMatchObject({
    messages: [
      { role: 'system', content: 'Answer briefly' },
      user,
      {
        role: 'assistant',
        content: 'Reading',
        tool_calls: [{ id: 'call-1', function: { name: 'read_note', arguments: '{"id":4}' } }],
      },
      { role: 'tool', tool_call_id: 'call-1', content: 'Saved content' },
    ],
  });
  expect(next.at(-1)).toMatchObject({ type: 'finish', reason: 'complete' });
});

test.each([
  [null, 'missing_terminal'],
  ['length', 'truncated'],
  ['content_filter', 'refusal'],
])('Chat Completions preserves unfinished or declined replies (%s)', async (finish, reason) => {
  const config = input({ kind: 'openai-chat' }, 'gateway-model', 'https://gateway.example/v1');
  const adapter = createAdapter(config, {
    apiKey: 'fixture-key',
    fetch: async () =>
      nativeSse([
        {
          model: config.model,
          choices: [{ index: 0, delta: { content: 'Partial reply' }, finish_reason: finish }],
        },
      ]),
  });
  const events = await Array.fromAsync(adapter.stream({ prompt: 'Hello', maxOutputTokens: 8 }));
  expect(events.at(-1)).toMatchObject({ type: 'finish', reason });
});

test.each(['stop-with-call', 'changed-id', 'after-finish', 'empty-call-finish'] as const)(
  'rejects ambiguous Chat tool completion while retaining trailing usage (%s)',
  async (scenario) => {
    const config = input({ kind: 'openai-chat' }, 'gateway-model', 'https://gateway.example/v1');
    const first = { index: 0, id: 'c', function: { name: 'workspace_edit', arguments: '{}' } };
    const chunk = (delta: unknown, finish_reason: string | null) => ({
      model: config.model,
      choices: [{ index: 0, delta, finish_reason }],
    });
    const frames: unknown[] =
      scenario === 'empty-call-finish'
        ? [chunk({}, 'tool_calls')]
        : [
            chunk({ tool_calls: [first] }, null),
            ...(scenario === 'changed-id'
              ? [chunk({ tool_calls: [{ index: 0, id: 'other' }] }, null)]
              : []),
            chunk({}, scenario === 'stop-with-call' ? 'stop' : 'tool_calls'),
            ...(scenario === 'after-finish'
              ? [chunk({ tool_calls: [{ index: 0, function: { arguments: 'extra' } }] }, null)]
              : []),
          ];
    frames.push({
      model: config.model,
      choices: [],
      usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
    });
    const adapter = createAdapter(config, { apiKey: 'test', fetch: async () => nativeSse(frames) });
    const events = await Array.fromAsync(adapter.stream({ prompt: 'test', maxOutputTokens: 8 }));
    expect(events.at(-1)).toMatchObject({ type: 'finish', usage: { totalTokens: 6 } });
    expect(() => completedNativeItems('openai', events)).toThrow('NATIVE_TOOL_INCOMPLETE');
    expect(JSON.stringify(events).includes('"chatToolFinishMismatch":true')).toBe(
      scenario === 'stop-with-call',
    );
  },
);

function eventStreamFrame(frame: unknown): Buffer {
  const header = (name: string, text: string) => {
    const prefix = Buffer.alloc(name.length + 4);
    prefix[0] = name.length;
    prefix.write(name, 1);
    prefix[name.length + 1] = 7;
    prefix.writeUInt16BE(text.length, name.length + 2);
    return Buffer.concat([prefix, Buffer.from(text)]);
  };
  const metadata = Buffer.concat([
    header(':message-type', 'event'),
    header(':event-type', 'chunk'),
    header(':content-type', 'application/json'),
  ]);
  const body = Buffer.from(
    JSON.stringify({ bytes: Buffer.from(JSON.stringify(frame)).toString('base64') }),
  );
  const prelude = Buffer.alloc(12);
  prelude.writeUInt32BE(prelude.length + metadata.length + body.length + 4, 0);
  prelude.writeUInt32BE(metadata.length, 4);
  prelude.writeUInt32BE(crc32(prelude.subarray(0, 8)), 8);
  const event = Buffer.concat([prelude, metadata, body, Buffer.alloc(4)]);
  event.writeUInt32BE(crc32(event.subarray(0, -4)), event.length - 4);
  return event;
}

test('uses the Bedrock signed service protocol with explicit API key auth and AWS event frames', async () => {
  const config = input(
    { kind: 'bedrock', region: 'us-east-1', auth: 'api-key' },
    'anthropic.claude-fixture',
  );
  let called = 0;
  const adapter = createAdapter(config, {
    apiKey: 'bedrock-fixture-token',
    fetch: async (raw, init) => {
      called++;
      const url = new URL(String(raw));
      expect(url.href).toBe(
        config.baseUrl + '/model/anthropic.claude-fixture/invoke-with-response-stream',
      );
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer bedrock-fixture-token');
      expect(init?.redirect).toBe('error');
      expect(JSON.parse(String(init?.body))).toMatchObject({
        anthropic_version: 'bedrock-2023-05-31',
        max_tokens: 128,
      });
      const frames = [
        {
          type: 'message_start',
          message: {
            id: 'msg-fixture',
            type: 'message',
            model: config.model,
            role: 'assistant',
            content: [],
            stop_reason: null,
            usage: { input_tokens: 5, output_tokens: 0 },
          },
        },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: 'Bedrock ready' },
        },
        { type: 'content_block_stop', index: 0 },
        {
          type: 'message_delta',
          delta: { stop_reason: 'end_turn', stop_sequence: null },
          usage: { output_tokens: 3 },
        },
        { type: 'message_stop' },
      ];
      return new Response(Buffer.concat(frames.map(eventStreamFrame)), {
        headers: { 'content-type': 'application/vnd.amazon.eventstream' },
      });
    },
  });
  const events = await Array.fromAsync(
    adapter.stream({ prompt: 'Check Bedrock', maxOutputTokens: 128 }),
  );
  expect(called).toBe(1);
  expect(events).toContainEqual({ type: 'text', delta: 'Bedrock ready' });
  expect(events.at(-1)).toMatchObject({ type: 'finish', reason: 'complete' });
});

test('routes Vertex to the requested project and region using a Google access token', async () => {
  const config = input(
    { kind: 'vertex', project: 'horae-vertex-test', location: 'us-central1', auth: 'access-token' },
    'gemini-fixture',
  );
  let called = 0;
  const adapter = createAdapter(config, {
    apiKey: 'vertex-fixture-token',
    fetch: async (raw, init) => {
      called++;
      const url = new URL(String(raw));
      expect(url.origin).toBe(config.baseUrl);
      expect(url.pathname).toBe(
        '/v1/projects/horae-vertex-test/locations/us-central1/publishers/google/models/gemini-fixture:streamGenerateContent',
      );
      expect(url.searchParams.get('alt')).toBe('sse');
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer vertex-fixture-token');
      expect(new Headers(init?.headers).has('x-goog-api-key')).toBe(false);
      return nativeSse([
        {
          candidates: [
            { content: { role: 'model', parts: [{ text: 'Vertex ready' }] }, finishReason: 'STOP' },
          ],
          modelVersion: config.model,
          usageMetadata: { promptTokenCount: 6, candidatesTokenCount: 3, totalTokenCount: 9 },
        },
      ]);
    },
  });
  const events = await Array.fromAsync(
    adapter.stream({ prompt: 'Check Vertex', maxOutputTokens: 128 }),
  );
  expect(called).toBe(1);
  expect(events).toContainEqual({ type: 'text', delta: 'Vertex ready' });
  expect(events.at(-1)).toMatchObject({ type: 'finish', reason: 'complete' });
});

test('enumerates Ollama local tags and streams a request without sending a dummy credential', async () => {
  const backend = { kind: 'ollama' } as const;
  const catalog = { endpoint: 'http://127.0.0.1:11434', backend } as ApiConnectionRecord & {
    backend: typeof backend;
  };
  const seen: string[] = [];
  const fetcher: typeof fetch = async (raw, init) => {
    const url = new URL(String(raw));
    seen.push(url.pathname);
    expect(new Headers(init?.headers).has('authorization')).toBe(false);
    if (url.pathname === '/api/tags') return Response.json({ models: [{ name: 'fixture:local' }] });
    return nativeSse([
      { type: 'response.output_text.delta', delta: 'Ollama ready' },
      {
        type: 'response.completed',
        response: {
          status: 'completed',
          model: 'fixture:local',
          output: [],
          usage: { input_tokens: 5, output_tokens: 2 },
        },
      },
    ]);
  };
  expect(
    await backendModels(
      catalog,
      '',
      {
        request: async () => {
          throw new Error('unexpected');
        },
      },
      fetcher,
      AbortSignal.timeout(2000),
    ),
  ).toEqual(['fixture:local']);
  const adapter = createAdapter(input(backend, 'fixture:local', catalog.endpoint), {
    apiKey: 'not-transmitted',
    fetch: fetcher,
  });
  const events = await Array.fromAsync(
    adapter.stream({ prompt: 'Check Ollama', maxOutputTokens: 64 }),
  );
  expect(seen).toEqual(['/api/tags', '/v1/responses']);
  expect(events).toContainEqual({ type: 'text', delta: 'Ollama ready' });
  expect(events.at(-1)).toMatchObject({ type: 'finish', reason: 'complete' });
});

test('negotiates Copilot model discovery, isolated session and stream through the official SDK protocol', async () => {
  const backend = { kind: 'copilot', auth: 'github-token' } as const;
  const key = 'copilot-fixture-token';
  const launch = {
    path: process.execPath,
    args: [resolve('tests/helpers/copilot-runtime-fixture.mjs')],
  };
  expect(await copilotModels(backend, key, AbortSignal.timeout(6000), launch)).toEqual([
    'copilot-fixture',
  ]);
  const adapter = createAdapter(input(backend, 'copilot-fixture'), {
    apiKey: key,
    transport: copilotTransport(backend, key, launch),
  });
  const events = await Array.fromAsync(
    adapter.stream({ prompt: 'Check Copilot', maxOutputTokens: 64 }, AbortSignal.timeout(6000)),
  );
  expect(events).toContainEqual({ type: 'text', delta: 'Copilot ready' });
  expect(events.at(-1)).toMatchObject({ type: 'finish', reason: 'complete' });
}, 15000);
