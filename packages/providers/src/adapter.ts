import { MAX_MODEL_CONTEXT_TOKENS } from '../../contracts/src/limits.js';
import { normalizeStream } from './normalize.js';
import { closeSseTail } from './sse-response.js';
import { addVideoInput } from './video-input.js';
import { streamEmbedding } from './embedding.js';
import { ProviderImageSchema } from '../../contracts/src/model-execution.js';
import { canonicalJson } from '../../contracts/src/index.js';
import {
  ConnectionConfigSchema,
  OFFICIAL_ENDPOINTS,
  classifyProviderError,
  type AdapterOptions,
  type ConnectionConfig,
  type NativeTransport,
  type ProviderAdapter,
  type ProviderEvent,
  type ProviderRequest,
} from './types.js';

function record(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Expected native configuration object');
  return value as Record<string, unknown>;
}

function appendNativeImage(
  native: Record<string, unknown>,
  provider: ConnectionConfig['provider'],
  prompt: string,
  image: NonNullable<ProviderRequest['images']>[number],
) {
  const append = (prior: unknown, role: string, part: unknown, key: string) => {
    if (!Array.isArray(prior))
      throw Error('Image continuation requires a structured native transcript');
    return [...prior, { role, [key]: [part] }];
  };
  if (provider === 'openai') {
    const prior = native.input ?? prompt;
    native.input = append(
      typeof prior === 'string' ? [{ role: 'user', content: prior }] : prior,
      'user',
      { type: 'input_image', image_url: 'data:image/jpeg;base64,' + image.data, detail: 'high' },
      'content',
    );
  } else if (provider === 'anthropic') {
    native.messages = append(
      native.messages ?? [{ role: 'user', content: prompt }],
      'user',
      { type: 'image', source: { type: 'base64', media_type: image.mimeType, data: image.data } },
      'content',
    );
  } else {
    const prior = native.contents ?? prompt;
    native.contents = append(
      typeof prior === 'string' ? [{ role: 'user', parts: [{ text: prior }] }] : prior,
      'user',
      { inlineData: { mimeType: image.mimeType, data: image.data } },
      'parts',
    );
  }
}

const reservedNativeFields = [
  'model',
  'stream',
  'max_output_tokens',
  'max_tokens',
  'maxOutputTokens',
  'apiKey',
  'baseURL',
  'baseUrl',
  'headers',
  'httpOptions',
  'fetch',
  'signal',
  'maxRetries',
  'background',
  'service_tier',
  'serviceTier',
  'speed',
];

/** Stable model/budget/transport controls belong to the binding, not native request extensions. */
export function buildRequest(
  config: ConnectionConfig,
  request: ProviderRequest,
): Record<string, unknown> {
  if (typeof request.prompt !== 'string' || request.prompt.length > MAX_MODEL_CONTEXT_TOKENS)
    throw new Error('Prompt exceeds the adapter input bound');
  if (
    !Number.isSafeInteger(request.maxOutputTokens) ||
    request.maxOutputTokens < 1 ||
    request.maxOutputTokens > 1_000_000
  )
    throw new Error('Invalid output token cap');
  if (request.native && request.native.provider !== config.provider)
    throw new Error('Native continuation cannot cross providers');
  const native = request.native
    ? (JSON.parse(canonicalJson(request.native.body)) as Record<string, unknown>)
    : {};
  if (request.native && !config.capabilities.nativeContinuation)
    throw new Error('Native request profile has not been enabled');
  if (reservedNativeFields.some((key) => key in native))
    throw new Error('Native body cannot override binding, budget or transport controls');
  const parameters = config.parameters ?? {};
  const images = request.images?.map((image) => ProviderImageSchema.parse(image)) ?? [];
  if (images[0] && request.native)
    appendNativeImage(native, config.provider, request.prompt, images[0]);
  const sampling = {
    ...(parameters.temperature === undefined ? {} : { temperature: parameters.temperature }),
    ...(parameters.topP === undefined ? {} : { top_p: parameters.topP }),
    ...(parameters.topK === undefined ? {} : { top_k: parameters.topK }),
  };
  if (config.provider === 'openai') {
    // Only plain Responses accepts this opt-in. Other transports can still
    // publish their own summaries, without adding a field to their requests.
    const summary = !config.backend && parameters.requestReasoningSummary === true;
    if (native.reasoning && !config.capabilities.reasoning)
      throw new Error('Reasoning profile has not been enabled');
    if (
      native.tools &&
      (!config.capabilities.tools ||
        !Array.isArray(native.tools) ||
        native.tools.some((tool) => record(tool).type !== 'function'))
    )
      throw new Error('Only enabled client function tools are supported');
    return {
      ...native,
      ...sampling,
      ...(parameters.reasoningEffort || summary
        ? {
            reasoning: {
              ...(native.reasoning ? record(native.reasoning) : {}),
              ...(parameters.reasoningEffort ? { effort: parameters.reasoningEffort } : {}),
              ...(summary ? { summary: 'auto' } : {}),
            },
          }
        : {}),
      input:
        images.length && !request.native
          ? [
              {
                role: 'user',
                content: [
                  { type: 'input_text', text: request.prompt },
                  ...images.map((image) => ({
                    type: 'input_image',
                    image_url: `data:${image.mimeType};base64,${image.data}`,
                    detail: 'high',
                  })),
                ],
              },
            ]
          : (native.input ?? request.prompt),
      model: config.model,
      stream: true,
      max_output_tokens: request.maxOutputTokens,
      store: false,
      truncation: 'disabled',
      service_tier: 'default',
    };
  }
  if (config.provider === 'anthropic') {
    const thinkingBudget = parameters.thinkingBudgetTokens ?? 2048;
    if (parameters.thinking === 'enabled' && thinkingBudget >= request.maxOutputTokens)
      throw new Error('Thinking token budget must be smaller than the output limit.');
    if (native.thinking && !config.capabilities.reasoning)
      throw new Error('Reasoning profile has not been enabled');
    if (
      native.tools &&
      (!config.capabilities.tools ||
        !Array.isArray(native.tools) ||
        native.tools.some(
          (tool) => record(tool).type !== undefined && record(tool).type !== 'custom',
        ))
    )
      throw new Error('Only enabled client function tools are supported');
    return {
      ...native,
      ...sampling,
      ...(parameters.thinking
        ? {
            thinking:
              parameters.thinking === 'enabled'
                ? { type: 'enabled', budget_tokens: thinkingBudget }
                : { type: parameters.thinking },
          }
        : {}),
      ...(parameters.reasoningEffort
        ? { output_config: { effort: parameters.reasoningEffort } }
        : {}),
      messages: native.messages ?? [
        {
          role: 'user',
          content: images.length
            ? [
                ...images.map((image) => ({
                  type: 'image',
                  source: { type: 'base64', media_type: image.mimeType, data: image.data },
                })),
                { type: 'text', text: request.prompt },
              ]
            : request.prompt,
        },
      ],
      model: config.model,
      stream: true,
      max_tokens: request.maxOutputTokens,
      service_tier: 'standard_only',
    };
  }
  const options = native.config === undefined ? {} : record(native.config);
  if (
    [
      'httpOptions',
      'abortSignal',
      'maxOutputTokens',
      'candidateCount',
      'automaticContinuation',
      'automaticFunctionCalling',
      'routingConfig',
      'modelSelectionConfig',
      'serviceTier',
    ].some((key) => key in options)
  )
    throw new Error('Native config cannot override request scope or transport controls');
  if (options.thinkingConfig && !config.capabilities.reasoning)
    throw new Error('Reasoning profile has not been enabled');
  if (
    options.tools &&
    (!config.capabilities.tools ||
      !Array.isArray(options.tools) ||
      options.tools.some((tool) =>
        Object.keys(record(tool)).some((key) => key !== 'functionDeclarations'),
      ))
  )
    throw new Error('Only enabled client function tools are supported');
  return {
    ...native,
    model: config.model,
    contents:
      images.length && !request.native
        ? [
            {
              role: 'user',
              parts: [
                { text: request.prompt },
                ...images.map((image) => ({
                  inlineData: { mimeType: image.mimeType, data: image.data },
                })),
              ],
            },
          ]
        : (native.contents ?? request.prompt),
    config: {
      ...options,
      ...(parameters.temperature === undefined ? {} : { temperature: parameters.temperature }),
      ...(parameters.topP === undefined ? {} : { topP: parameters.topP }),
      ...(parameters.topK === undefined ? {} : { topK: parameters.topK }),
      ...(parameters.thinking
        ? {
            thinkingConfig: {
              thinkingBudget:
                parameters.thinking === 'disabled' ? 0 : (parameters.thinkingBudgetTokens ?? -1),
            },
          }
        : {}),
      maxOutputTokens: request.maxOutputTokens,
      candidateCount: 1,
      automaticContinuation: false,
      automaticFunctionCalling: { disable: true },
      serviceTier: 'standard',
    },
  };
}

function scopedFetch(
  config: ConnectionConfig,
  fetchImpl: typeof globalThis.fetch,
): typeof globalThis.fetch {
  const endpoint = new URL(config.baseUrl ?? OFFICIAL_ENDPOINTS[config.provider]);
  return async (input, init) => {
    const address = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    if (address.origin !== endpoint.origin)
      throw new Error('Provider request attempted to leave its configured origin');
    // Redirects cannot forward the credential to a new destination behind the user's binding.
    const response = await fetchImpl(input, { ...init, redirect: 'error' });
    return config.provider === 'openai' ? response : closeSseTail(response);
  };
}

async function sdkTransport(
  config: ConnectionConfig,
  options: AdapterOptions,
): Promise<NativeTransport> {
  const fetch = scopedFetch(config, options.fetch ?? globalThis.fetch);
  const backend = config.backend;
  if (backend?.kind === 'bedrock')
    return (await import('./bedrock.js')).bedrockTransport(
      backend,
      config.baseUrl!,
      options.apiKey,
      fetch,
    );
  if (backend?.kind === 'copilot')
    return (await import('./copilot.js')).copilotTransport(backend, options.apiKey);
  if (backend?.kind === 'plugin') throw new Error('PLUGIN_PROVIDER_HOST_REQUIRED');
  if (config.provider === 'openai') {
    const { default: OpenAI } = await import('openai');
    const sdk = new OpenAI({
      apiKey: options.apiKey,
      organization: null,
      project: null,
      baseURL:
        backend?.kind === 'ollama'
          ? config.baseUrl!.replace(/\/+$/u, '') + '/v1'
          : (config.baseUrl ?? OFFICIAL_ENDPOINTS.openai),
      maxRetries: 0,
      fetch:
        backend?.kind === 'ollama'
          ? async (input, init) => {
              const headers = new Headers(
                init?.headers ?? (input instanceof Request ? input.headers : undefined),
              );
              headers.delete('authorization');
              headers.delete('OpenAI-Organization');
              headers.delete('OpenAI-Project');
              return fetch(input, { ...init, headers });
            }
          : fetch,
    });
    if (backend?.kind === 'openai-chat')
      return (await import('./openai-chat.js')).chatTransport(
        sdk,
        new URL(sdk.baseURL).hostname === 'api.openai.com',
      );
    return async (body, signal) =>
      sdk.responses.create(
        (backend?.kind === 'ollama'
          ? ollamaResponsesBody(body)
          : body) as unknown as import('openai/resources/responses/responses.js').ResponseCreateParamsStreaming,
        { ...(signal ? { signal } : {}), maxRetries: 0 },
      );
  }
  if (config.provider === 'anthropic') {
    const { default: Anthropic } = await import('@anthropic-ai/sdk');
    const sdk = new Anthropic({
      apiKey: options.apiKey,
      authToken: null,
      baseURL: (config.baseUrl ?? OFFICIAL_ENDPOINTS.anthropic).replace(/\/v1\/?$/u, ''),
      maxRetries: 0,
      fetch,
    });
    return async (body, signal) =>
      sdk.messages.create(
        body as unknown as import('@anthropic-ai/sdk/resources/messages/messages.js').MessageCreateParamsStreaming,
        { ...(signal ? { signal } : {}), maxRetries: 0 },
      );
  }
  const { GoogleGenAI } = await import('@google/genai');
  const vertex = backend?.kind === 'vertex' ? backend : null;
  const googleEndpoint = config.baseUrl ?? OFFICIAL_ENDPOINTS.google;
  const googleVersion = googleEndpoint.match(/\/(v1(?:beta)?)\/?$/u)?.[1];
  const googleAuthOptions =
    vertex?.auth === 'access-token' ? { authClient: await googleAccessToken(options.apiKey) } : {};
  const sdk = new GoogleGenAI({
    ...(vertex
      ? {
          vertexai: true,
          project: vertex.project,
          location: vertex.location,
          apiVersion: 'v1',
          googleAuthOptions,
        }
      : {
          apiKey: options.apiKey,
          vertexai: false,
          ...(googleVersion && { apiVersion: googleVersion }),
        }),
    httpOptions: {
      ...(vertex ? {} : { baseUrl: googleEndpoint.replace(/\/v1(?:beta)?\/?$/u, '') }),
      retryOptions: { attempts: 1 },
      fetch,
    },
  });
  return async (body, signal) =>
    sdk.models.generateContentStream({
      ...body,
      config: {
        ...record(body.config),
        ...(signal ? { abortSignal: signal } : {}),
        httpOptions: { retryOptions: { attempts: 1 } },
      },
    } as unknown as import('@google/genai').GenerateContentParameters);
}

async function googleAccessToken(accessToken: string) {
  const { UserRefreshClient } = await import('google-auth-library');
  const client = new UserRefreshClient();
  client.setCredentials({ access_token: accessToken });
  return client as NonNullable<
    NonNullable<import('@google/genai').GoogleGenAIOptions['googleAuthOptions']>['authClient']
  >;
}

function ollamaResponsesBody(body: Record<string, unknown>) {
  const { service_tier: _tier, truncation: _truncate, ...portable } = body;
  return portable;
}

export function createAdapter(input: unknown, options: AdapterOptions): ProviderAdapter {
  const config = ConnectionConfigSchema.parse(input);
  // Freeze the credential and transport together before lazy SDK initialization.
  // A caller mutation must not change the recipient transport or the redaction key.
  const boundOptions = Object.freeze({ ...options });
  if (
    typeof boundOptions.apiKey !== 'string' ||
    boundOptions.apiKey.trim().length === 0 ||
    boundOptions.apiKey.length > 16384
  )
    throw new Error('A non-empty in-memory credential is required');
  // Parsed binding is detached from caller mutations; no environment key or endpoint fallbacks.
  Object.freeze(config.capabilities);
  if (config.parameters) Object.freeze(config.parameters);
  Object.freeze(config);
  let transport: Promise<NativeTransport> | undefined;
  return {
    config,
    async *stream(request: ProviderRequest, signal?: AbortSignal): AsyncGenerator<ProviderEvent> {
      if (request.embedding) {
        try {
          yield* streamEmbedding(config, request, boundOptions, signal);
        } catch (error) {
          const classified = classifyProviderError(error, signal?.aborted);
          yield { type: 'error', error: classified };
          yield {
            type: 'finish',
            reason: classified.code === 'CANCELLED' ? 'cancelled' : 'error',
            nativeReason: null,
            usage: null,
          };
        }
        return;
      }
      let body: Record<string, unknown>;
      try {
        body = buildRequest(config, request);
        if (request.videoInput) body = addVideoInput(config.provider, body, request.videoInput);
      } catch {
        yield {
          type: 'error',
          error: {
            code: 'INVALID_REQUEST',
            message: 'Request violates its fixed provider profile',
            retryable: false,
            status: null,
          },
        };
        yield { type: 'finish', reason: 'error', nativeReason: null, usage: null };
        return;
      }
      try {
        if (signal?.aborted) throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
        transport ??= boundOptions.transport
          ? Promise.resolve(boundOptions.transport)
          : sdkTransport(config, boundOptions);
        const source = await (await transport)(body, signal);
        async function* protocolFrames(): AsyncGenerator<unknown> {
          for await (const raw of source) {
            if (
              config.provider === 'google' &&
              raw &&
              typeof raw === 'object' &&
              !Array.isArray(raw)
            ) {
              // SDK HTTP headers are transport metadata, not native model state.
              const { sdkHttpResponse: _transport, ...protocol } = raw as Record<string, unknown>;
              yield protocol;
            } else yield raw;
          }
        }
        for await (const event of normalizeStream(config.provider, protocolFrames(), signal)) {
          // A custom server can echo authentication material in an error or output frame.
          // Preserve the JSON-native envelope, except exact active credential occurrences.
          yield JSON.parse(
            JSON.stringify(event, (_key, value: unknown) =>
              typeof value === 'string'
                ? value.split(boundOptions.apiKey).join('[REDACTED]')
                : value,
            ),
          ) as ProviderEvent;
        }
      } catch (error) {
        const classified = classifyProviderError(error, signal?.aborted);
        yield { type: 'error', error: classified };
        yield {
          type: 'finish',
          reason: classified.code === 'CANCELLED' ? 'cancelled' : 'error',
          nativeReason: null,
          usage: null,
        };
      }
    },
  };
}
