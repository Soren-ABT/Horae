import { describe, expect, it } from 'vitest';
import {
  buildRequest,
  classifyProviderError,
  ConnectionConfigSchema,
  createAdapter,
  normalizeStream,
  type ConnectionConfig,
  type AdapterOptions,
  type ProviderEvent,
  type ProviderKind,
} from '../packages/providers/src/index.js';

function config(provider: ProviderKind, extra: Record<string, unknown> = {}): ConnectionConfig {
  return ConnectionConfigSchema.parse({
    id: `${provider}-one`,
    label: 'Protocol fixture',
    provider,
    model: 'configured-model',
    revision: 1,
    ...extra,
  });
}
async function* chunks(events: unknown[]): AsyncGenerator<unknown> {
  yield* events;
}
async function collect(events: AsyncIterable<ProviderEvent>): Promise<ProviderEvent[]> {
  const values: ProviderEvent[] = [];
  for await (const value of events) values.push(value);
  return values;
}
const complete = (provider: ProviderKind): unknown[] =>
  provider === 'openai'
    ? [
        { type: 'response.output_text.delta', delta: 'Hello' },
        {
          type: 'response.completed',
          response: {
            status: 'completed',
            output: [],
            usage: { input_tokens: 4, output_tokens: 2, total_tokens: 6 },
          },
        },
      ]
    : provider === 'anthropic'
      ? [
          {
            type: 'message_start',
            message: { id: 'm1', usage: { input_tokens: 4, output_tokens: 0 } },
          },
          { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hello' } },
          {
            type: 'message_delta',
            delta: { stop_reason: 'end_turn' },
            usage: { output_tokens: 2 },
          },
          { type: 'message_stop' },
        ]
      : [
          {
            candidates: [
              { index: 0, content: { parts: [{ text: 'Hello' }] }, finishReason: 'STOP' },
            ],
            usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 2, totalTokenCount: 6 },
          },
        ];

describe('provider binding and request boundaries', () => {
  it.each(['openai', 'anthropic', 'google'] as const)(
    'preserves split UTF-8, CRLF and a clean EOF without an SSE blank line on %s',
    async (provider) => {
      const text = '你好🙂';
      const frames = complete(provider).map(
        (raw) => JSON.parse(JSON.stringify(raw).replace('Hello', text)) as Record<string, unknown>,
      );
      const raw = frames
        .map(
          (frame) =>
            (provider === 'anthropic' ? 'event: ' + frame.type + '\r\n' : '') +
            'data: ' +
            JSON.stringify(frame),
        )
        .join('\r\n\r\n');
      const bytes = new TextEncoder().encode(raw);
      const adapter = createAdapter(config(provider), {
        apiKey: 'offline',
        fetch: async () =>
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
                controller.close();
              },
            }),
            { headers: { 'content-type': 'text/event-stream; charset=utf-8' } },
          ),
      });
      const events = await collect(adapter.stream({ prompt: 'test', maxOutputTokens: 32 }));
      expect(
        events
          .filter((e) => e.type === 'text')
          .map((e) => e.delta)
          .join(''),
      ).toBe(text);
      expect(events.at(-1)).toMatchObject({
        type: 'finish',
        reason: 'complete',
        usage: { inputTokens: 4, outputTokens: 2 },
      });
    },
  );
  it('separates official, custom HTTPS and explicit local endpoint profiles', () => {
    expect(() => config('openai', { baseUrl: 'https://example.org/v1' })).toThrow();
    expect(
      config('openai', { endpointProfile: 'custom-https', baseUrl: 'https://example.org/v1' })
        .baseUrl,
    ).toBe('https://example.org/v1');
    for (const address of [
      'http://example.org',
      'https://localhost',
      'https://127.0.0.1',
      'https://192.168.1.2',
      'https://user:password@example.org',
      'https://example.org?api_key=secret',
    ]) {
      expect(() =>
        config('openai', { endpointProfile: 'custom-https', baseUrl: address }),
      ).toThrow();
    }
    expect(
      config('openai', { endpointProfile: 'local', baseUrl: 'http://127.0.0.1:1234/v1' })
        .endpointProfile,
    ).toBe('local');
    expect(() => config('openai', { apiKey: 'never-persist-me' })).toThrow();
  });

  it('freezes a detached model binding and does not read environment credentials', () => {
    const input = config('openai');
    const adapter = createAdapter(input, {
      apiKey: 'fixture-secret',
      transport: async () => chunks([]),
    });
    input.model = 'changed-later';
    expect(adapter.config.model).toBe('configured-model');
    expect(Object.isFrozen(adapter.config)).toBe(true);
    expect(() => createAdapter(config('openai'), { apiKey: '' })).toThrow();
  });

  it.each(['openai', 'anthropic', 'google'] as const)(
    'pins model and output cap for %s',
    (provider) => {
      const body = buildRequest(config(provider), { prompt: 'Question', maxOutputTokens: 17 });
      expect(body.model).toBe('configured-model');
      if (provider === 'google')
        expect(body.config).toMatchObject({
          maxOutputTokens: 17,
          candidateCount: 1,
          automaticContinuation: false,
          automaticFunctionCalling: { disable: true },
          serviceTier: 'standard',
        });
      else {
        expect(body[provider === 'openai' ? 'max_output_tokens' : 'max_tokens']).toBe(17);
        expect(body.service_tier).toBe(provider === 'openai' ? 'default' : 'standard_only');
      }
    },
  );

  it('does not let native extensions opt into premium routing', () => {
    for (const provider of ['openai', 'anthropic', 'google'] as const) {
      const configured = config(provider, {
        capabilities: { streaming: true, nativeContinuation: true, tools: false, reasoning: false },
      });
      const body =
        provider === 'google'
          ? { config: { serviceTier: 'priority' } }
          : { service_tier: 'priority' };
      expect(() =>
        buildRequest(configured, { prompt: 'x', maxOutputTokens: 4, native: { provider, body } }),
      ).toThrow();
    }
  });

  it('keeps native input and signatures without allowing native overrides or cross-provider replay', () => {
    const configured = config('google', {
      capabilities: { streaming: true, nativeContinuation: true, tools: true, reasoning: true },
    });
    const native = {
      provider: 'google' as const,
      body: {
        contents: [
          {
            role: 'model',
            parts: [
              {
                functionCall: { id: 'f1', name: 'lookup', args: {} },
                thoughtSignature: 'opaque-signature',
              },
            ],
          },
        ],
      },
    };
    expect(buildRequest(configured, { prompt: '', maxOutputTokens: 20, native }).contents).toEqual(
      native.body.contents,
    );
    expect(() =>
      buildRequest(configured, {
        prompt: '',
        maxOutputTokens: 20,
        native: { provider: 'openai', body: {} },
      }),
    ).toThrow();
    expect(() =>
      buildRequest(configured, {
        prompt: '',
        maxOutputTokens: 20,
        native: {
          provider: 'google',
          body: { config: { httpOptions: { baseUrl: 'https://attacker.test' } } },
        },
      }),
    ).toThrow();
    expect(() =>
      buildRequest(configured, {
        prompt: '',
        maxOutputTokens: 20,
        native: { provider: 'google', body: { model: 'other' } },
      }),
    ).toThrow();
  });

  it('does not enable hosted tools through the client-function profile', () => {
    const configured = config('openai', {
      capabilities: { streaming: true, nativeContinuation: true, tools: true, reasoning: false },
    });
    expect(() =>
      buildRequest(configured, {
        prompt: '',
        maxOutputTokens: 20,
        native: { provider: 'openai', body: { tools: [{ type: 'web_search' }] } },
      }),
    ).toThrow();
  });
});

describe('native stream projections', () => {
  it.each(['openai', 'anthropic', 'google'] as const)(
    'retains raw %s events and known usage',
    async (provider) => {
      const source = complete(provider);
      const result = await collect(normalizeStream(provider, chunks(source)));
      expect(result.filter((e) => e.type === 'native').map((e) => e.raw)).toEqual(source);
      expect(
        result
          .filter((e) => e.type === 'text')
          .map((e) => e.delta)
          .join(''),
      ).toBe('Hello');
      expect(result.at(-1)).toMatchObject({
        type: 'finish',
        reason: 'complete',
        usage: { inputTokens: 4, outputTokens: 2 },
      });
    },
  );

  it('assembles OpenAI tool arguments by item ID while retaining call IDs', async () => {
    const result = await collect(
      normalizeStream(
        'openai',
        chunks([
          {
            type: 'response.output_item.added',
            item: {
              type: 'function_call',
              id: 'item-1',
              call_id: 'call-7',
              name: 'lookup',
              arguments: '',
            },
            output_index: 0,
          },
          { type: 'response.function_call_arguments.delta', item_id: 'item-1', delta: '{"x":' },
          { type: 'response.function_call_arguments.delta', item_id: 'item-1', delta: '2}' },
          {
            type: 'response.function_call_arguments.done',
            item_id: 'item-1',
            arguments: '{"x":2}',
          },
          {
            type: 'response.completed',
            response: { status: 'completed', output: [], usage: null },
          },
        ]),
      ),
    );
    expect(result.filter((e) => e.type === 'tool').at(-1)).toMatchObject({
      id: 'call-7',
      name: 'lookup',
      arguments: '{"x":2}',
      complete: true,
    });
    expect(result.at(-1)).toMatchObject({ type: 'finish', reason: 'tool_calls', usage: null });
  });

  it('preserves Anthropic signature deltas and accumulates split tool JSON', async () => {
    const signature = {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'signature_delta', signature: 'opaque-sig' },
    };
    const result = await collect(
      normalizeStream(
        'anthropic',
        chunks([
          {
            type: 'message_start',
            message: { usage: { input_tokens: 8, cache_read_input_tokens: 3 } },
          },
          signature,
          {
            type: 'content_block_start',
            index: 1,
            content_block: { type: 'tool_use', id: 'tool-9', name: 'inspect', input: {} },
          },
          {
            type: 'content_block_delta',
            index: 1,
            delta: { type: 'input_json_delta', partial_json: '{"a":' },
          },
          {
            type: 'content_block_delta',
            index: 1,
            delta: { type: 'input_json_delta', partial_json: 'true}' },
          },
          { type: 'content_block_stop', index: 1 },
          {
            type: 'message_delta',
            delta: { stop_reason: 'tool_use' },
            usage: { output_tokens: 5 },
          },
          { type: 'message_stop' },
        ]),
      ),
    );
    expect(result.filter((e) => e.type === 'native').map((e) => e.raw)).toContainEqual(signature);
    expect(result.filter((e) => e.type === 'tool').at(-1)).toMatchObject({
      id: 'tool-9',
      arguments: '{"a":true}',
      complete: true,
    });
    expect(result.at(-1)).toMatchObject({
      reason: 'tool_calls',
      usage: { inputTokens: 8, outputTokens: 5, cachedInputTokens: 3, totalTokens: null },
    });
  });

  it('preserves Google function IDs and thought signatures without exposing thought text as answer', async () => {
    const raw = {
      candidates: [
        {
          index: 0,
          content: {
            parts: [
              { text: 'thought', thought: true },
              {
                functionCall: { id: 'g1', name: 'inspect', args: { a: 1 } },
                thoughtSignature: 'opaque',
              },
            ],
          },
          finishReason: 'STOP',
        },
      ],
    };
    const result = await collect(normalizeStream('google', chunks([raw])));
    expect(result[0]).toEqual({ type: 'native', provider: 'google', raw });
    expect(result.some((e) => e.type === 'text')).toBe(false);
    expect(result.find((e) => e.type === 'tool')).toMatchObject({
      id: 'g1',
      arguments: '{"a":1}',
      native: { thoughtSignature: 'opaque' },
    });
    expect(result.at(-1)).toMatchObject({ reason: 'tool_calls', usage: null });
  });

  it.each(['openai', 'anthropic', 'google'] as const)(
    'does not label an unterminated %s stream complete',
    async (provider) => {
      expect((await collect(normalizeStream(provider, chunks([])))).at(-1)).toEqual({
        type: 'finish',
        reason: 'missing_terminal',
        nativeReason: null,
        usage: null,
      });
    },
  );

  it.each([
    [
      'openai',
      [
        {
          type: 'response.incomplete',
          response: { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } },
        },
      ],
    ],
    [
      'anthropic',
      [{ type: 'message_delta', delta: { stop_reason: 'max_tokens' } }, { type: 'message_stop' }],
    ],
    ['google', [{ candidates: [{ finishReason: 'MAX_TOKENS' }] }]],
  ] as const)('distinguishes %s truncation from completion', async (provider, source) => {
    expect((await collect(normalizeStream(provider, chunks([...source])))).at(-1)).toMatchObject({
      reason: 'truncated',
      usage: null,
    });
  });

  it('marks safety refusal separately and does not infer free usage', async () => {
    const result = await collect(
      normalizeStream('google', chunks([{ promptFeedback: { blockReason: 'SAFETY' } }])),
    );
    expect(result.at(-1)).toMatchObject({ reason: 'refusal', usage: null });
  });

  it('preserves a stream error even if a later frame claims completion', async () => {
    const result = await collect(
      normalizeStream(
        'openai',
        chunks([
          { type: 'error', code: 'server_error', message: 'do not expose diagnostics' },
          ...complete('openai'),
        ]),
      ),
    );
    expect(result.at(-1)).toMatchObject({ reason: 'error' });
  });

  it('keeps late wire frames for diagnosis while publishing no late tool or text after failure', async () => {
    const item = {
      type: 'function_call',
      id: 'i',
      call_id: 'c',
      name: 'workspace_edit',
      arguments: '{}',
    };
    const events = await collect(
      normalizeStream(
        'openai',
        chunks([
          { type: 'response.output_text.delta', delta: '已开始。' },
          { type: 'error', code: 'server_error' },
          { type: 'response.output_item.done', item },
          { type: 'response.output_text.delta', delta: '不应显示' },
          {
            type: 'response.completed',
            response: {
              status: 'completed',
              output: [item],
              usage: { input_tokens: 2, output_tokens: 1 },
            },
          },
        ]),
      ),
    );
    expect(events.filter((e) => e.type === 'native')).toHaveLength(5);
    expect(events.filter((e) => e.type === 'text').map((e) => e.delta)).toEqual(['已开始。']);
    expect(events.filter((e) => e.type === 'tool')).toEqual([]);
    expect(events.at(-1)).toMatchObject({
      type: 'finish',
      reason: 'error',
      usage: { inputTokens: 2, outputTokens: 1 },
    });
  });

  it.each(['openai', 'anthropic', 'google'] as const)(
    'never completes a pending SSE data line after a network error on %s',
    async (provider) => {
      const frame = complete(provider).at(-1)!;
      const bytes = new TextEncoder().encode('data: ' + JSON.stringify(frame));
      let sent = false;
      const adapter = createAdapter(config(provider), {
        apiKey: 'offline',
        fetch: async () =>
          new Response(
            new ReadableStream<Uint8Array>({
              pull(controller) {
                if (sent) controller.error(new TypeError('connection lost'));
                else {
                  sent = true;
                  controller.enqueue(bytes);
                }
              },
            }),
            { headers: { 'content-type': 'text/event-stream' } },
          ),
      });
      const events = await collect(adapter.stream({ prompt: 'test', maxOutputTokens: 32 }));
      expect(events.some((e) => e.type === 'tool' && e.complete)).toBe(false);
      expect(events.at(-1)).toMatchObject({ type: 'finish', reason: 'error' });
    },
  );

  it('requires explicit continuation and rejects unsupported partial Google function protocol', async () => {
    const paused = await collect(
      normalizeStream('google', chunks([{ candidates: [{ finishReason: 'CONTINUATION' }] }])),
    );
    expect(paused.at(-1)).toMatchObject({ reason: 'continuation' });
    const partial = await collect(
      normalizeStream(
        'google',
        chunks([
          {
            candidates: [
              {
                content: {
                  parts: [
                    { functionCall: { name: 'lookup', willContinue: true, partialArgs: [] } },
                  ],
                },
              },
            ],
          },
        ]),
      ),
    );
    expect(partial.find((event) => event.type === 'error')).toMatchObject({
      error: { code: 'PROTOCOL_ERROR' },
    });
    expect(partial.some((event) => event.type === 'tool' && event.complete)).toBe(false);
  });

  it('returns client cancellation with unknown billing instead of completion', async () => {
    const abort = new AbortController();
    let called = false;
    abort.abort();
    const adapter = createAdapter(config('openai'), {
      apiKey: 'fixture-secret',
      transport: async () => {
        called = true;
        return chunks([]);
      },
    });
    const result = await collect(adapter.stream({ prompt: 'x', maxOutputTokens: 2 }, abort.signal));
    expect(called).toBe(false);
    expect(result.at(-1)).toMatchObject({ reason: 'cancelled', usage: null });
  });

  it('redacts the active credential if an untrusted endpoint echoes it in a native frame', async () => {
    const adapter = createAdapter(config('openai'), {
      apiKey: 'secret-active-key',
      transport: async () =>
        chunks([
          {
            type: 'response.failed',
            response: { status: 'failed', error: { message: 'bad secret-active-key' } },
          },
        ]),
    });
    const result = await collect(adapter.stream({ prompt: 'x', maxOutputTokens: 4 }));
    expect(JSON.stringify(result)).not.toContain('secret-active-key');
    expect(JSON.stringify(result)).toContain('[REDACTED]');
    expect(result.at(-1)).toMatchObject({ reason: 'error' });
  });

  it('excludes Google SDK transport headers while retaining actual protocol text', async () => {
    const adapter = createAdapter(config('google'), {
      apiKey: 'fake-google-key',
      transport: async () =>
        chunks([
          {
            sdkHttpResponse: {
              headers: { 'set-cookie': 'private-transport-cookie', 'x-account': 'transport-only' },
            },
            candidates: [
              {
                index: 0,
                content: { parts: [{ text: '{"headers":"user-data"}' }] },
                finishReason: 'STOP',
              },
            ],
          },
        ]),
    });
    const result = await collect(adapter.stream({ prompt: 'x', maxOutputTokens: 10 }));
    const encoded = JSON.stringify(result);
    expect(encoded).not.toContain('sdkHttpResponse');
    expect(encoded).not.toContain('private-transport-cookie');
    expect(result.find((event) => event.type === 'text')).toMatchObject({
      delta: '{"headers":"user-data"}',
    });
    expect(result.at(-1)).toMatchObject({ reason: 'complete' });
  });
});

describe('provider context limits', () => {
  it('requires exact machine codes and gives cancellation and transport failures priority', () => {
    const error = { code: 'context_length_exceeded', message: 'sensitive' };
    for (const status of [400, 413]) {
      expect(classifyProviderError({ status, error })).toMatchObject({
        code: 'CONTEXT_WINDOW_EXCEEDED',
        status,
        retryable: false,
      });
      expect(classifyProviderError({ status, message: error.code }).code).toBe('INVALID_REQUEST');
      expect(classifyProviderError({ status, code: 'not_' + error.code }).code).toBe(
        'INVALID_REQUEST',
      );
      expect(classifyProviderError({ status, error }, true).code).toBe('CANCELLED');
    }
    expect(classifyProviderError({ status: 503, error }).code).toBe('SERVER_ERROR');
    expect(classifyProviderError({ status: 429, error }).code).toBe('RATE_LIMIT');
    expect(classifyProviderError({ status: 403, error }).code).toBe('AUTHENTICATION');
    expect(classifyProviderError({ status: 400, name: 'AbortError', error }).code).toBe(
      'CANCELLED',
    );
  });

  it('preserves a stream error across a later success and never invents an HTTP status', async () => {
    const events = await collect(
      normalizeStream(
        'openai',
        chunks([
          {
            type: 'error',
            error: {
              code: 'context_length_exceeded',
              type: 'invalid_request_error',
              message: 'sensitive',
            },
          },
          ...complete('openai'),
        ]),
      ),
    );
    const failure = events.find((e) => e.type === 'error');
    expect(failure).toMatchObject({
      error: { code: 'CONTEXT_WINDOW_EXCEEDED', status: null, retryable: false },
    });
    expect(JSON.stringify(failure)).not.toContain('sensitive');
    expect(events.at(-1)).toMatchObject({ reason: 'error' });
    expect(events.some((e) => e.type === 'text')).toBe(false);
  });
});

describe('real official SDKs over injected HTTP responses', () => {
  it('pins lazy SDK credentials, transport and redaction across caller mutations', async () => {
    const credential = 'fake-original-key-for-snapshot-test';
    let requests = 0;
    const options: AdapterOptions = {
      apiKey: credential,
      fetch: async (input, init) => {
        requests++;
        const headers = new Headers(
          init?.headers ?? (input instanceof Request ? input.headers : undefined),
        );
        expect(headers.get('authorization')).toBe(`Bearer ${credential}`);
        options.apiKey = 'changed-while-streaming';
        const event = {
          type: 'response.failed',
          response: { status: 'failed', error: { message: `echo ${credential}` } },
        };
        return new Response(`data: ${JSON.stringify(event)}\n\n`, {
          headers: { 'Content-Type': 'text/event-stream' },
        });
      },
    };
    const adapter = createAdapter(config('openai'), options);
    options.apiKey = 'changed-before-lazy-sdk';
    options.fetch = async () => {
      throw new Error('Replacement transport must not run');
    };
    const result = await collect(adapter.stream({ prompt: 'x', maxOutputTokens: 4 }));
    expect(requests).toBe(1);
    expect(JSON.stringify(result)).not.toContain(credential);
    expect(JSON.stringify(result)).toContain('[REDACTED]');
    expect(result.at(-1)).toMatchObject({ reason: 'error' });
  });

  it.each(['openai', 'anthropic', 'google'] as const)(
    'streams %s without contacting a network',
    async (provider) => {
      const requests: {
        url: string;
        body: Record<string, unknown>;
        redirect: string | undefined;
      }[] = [];
      const events = complete(provider);
      const sdkFetch: typeof fetch = async (input, init) => {
        const url = typeof input === 'string' || input instanceof URL ? String(input) : input.url;
        requests.push({ url, body: JSON.parse(String(init?.body)), redirect: init?.redirect });
        const sse = events
          .map(
            (event) =>
              `${provider === 'anthropic' ? `event: ${(event as { type: string }).type}\n` : ''}data: ${JSON.stringify(event)}\n\n`,
          )
          .join('');
        return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      };
      const adapter = createAdapter(config(provider), {
        apiKey: 'offline-test-key',
        fetch: sdkFetch,
      });
      const result = await collect(adapter.stream({ prompt: 'Hello', maxOutputTokens: 17 }));
      expect(requests).toHaveLength(1);
      expect(requests[0]?.redirect).toBe('error');
      expect(result.at(-1)).toMatchObject({
        type: 'finish',
        reason: 'complete',
        usage: { inputTokens: 4, outputTokens: 2 },
      });
      if (provider === 'google')
        expect(requests[0]?.body.generationConfig).toMatchObject({
          maxOutputTokens: 17,
          candidateCount: 1,
        });
      else expect(requests[0]?.body.model).toBe('configured-model');
    },
  );

  it.each(['openai', 'anthropic', 'google'] as const)(
    'does not retry %s rate limits and redacts SDK error text',
    async (provider) => {
      let attempts = 0;
      const adapter = createAdapter(config(provider), {
        apiKey: 'never-leak-this-key',
        fetch: async () => {
          attempts += 1;
          return new Response(
            JSON.stringify({
              type: 'error',
              error: {
                message: 'never-leak-this-key',
                type: 'rate_limit_error',
                code: 429,
                status: 'RESOURCE_EXHAUSTED',
              },
            }),
            { status: 429, headers: { 'content-type': 'application/json' } },
          );
        },
      });
      const result = await collect(adapter.stream({ prompt: 'x', maxOutputTokens: 1 }));
      expect(attempts).toBe(1);
      expect(result.find((e) => e.type === 'error')).toMatchObject({
        error: { code: 'RATE_LIMIT', retryable: true },
      });
      expect(JSON.stringify(result)).not.toContain('never-leak-this-key');
      expect(result.at(-1)).toMatchObject({ reason: 'error', usage: null });
    },
  );
});
