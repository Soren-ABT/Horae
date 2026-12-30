import { canonicalJson } from '../../contracts/src/index.js';
import { modelEndpointAllowed } from '../../contracts/src/endpoints.js';
import { EmbeddingRequestSchema } from '../../contracts/src/model-execution.js';
import { supportsEmbedding } from '../../contracts/src/resource-eligibility.js';
import type { AdapterOptions, ConnectionConfig, ProviderEvent, ProviderRequest } from './types.js';
import { classifyProviderError, OFFICIAL_ENDPOINTS } from './types.js';
import type { ModelEvidence } from './evidence.js';

const maxResponseBytes = 1024 * 1024;

class EmbeddingProtocolError extends Error {
  override name = 'ProviderProtocolError';
}

/** Never persist arbitrary provider fields, including error or debug bodies, as usage evidence. */
export function embeddingUsage(raw: unknown) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const { prompt_tokens, total_tokens } = raw as Record<string, unknown>;
  if (
    Object.keys(raw).some((key) => key !== 'prompt_tokens' && key !== 'total_tokens') ||
    typeof prompt_tokens !== 'number' ||
    !Number.isSafeInteger(prompt_tokens) ||
    prompt_tokens < 0 ||
    total_tokens !== prompt_tokens
  )
    return null;
  return { prompt_tokens, total_tokens };
}

export function parseEmbeddingResponse(
  raw: unknown,
  dimensions?: number,
  count?: number,
  model?: string,
) {
  const response = raw as {
    object?: string;
    model?: string;
    data?: Array<{ object?: string; index?: number; embedding?: number[] }>;
    usage?: unknown;
  };
  if (
    response?.object !== 'list' ||
    typeof response.model !== 'string' ||
    !response.model.trim() ||
    response.model.length > 200 ||
    !Array.isArray(response.data) ||
    !response.data.length ||
    response.data.length > 8 ||
    response.data.some((row) => !row || typeof row !== 'object' || !Number.isSafeInteger(row.index))
  )
    throw new EmbeddingProtocolError('EMBEDDING_RESPONSE_INVALID');
  if (model !== undefined && response.model !== model)
    throw new EmbeddingProtocolError('EMBEDDING_MODEL_MISMATCH');
  const rows = [...response.data].sort((a, b) => (a.index ?? -1) - (b.index ?? -1));
  if (
    (count !== undefined && count !== rows.length) ||
    rows.some(
      (r, i) =>
        r.index !== i ||
        r.object !== 'embedding' ||
        !Array.isArray(r.embedding) ||
        !r.embedding.length ||
        r.embedding.length > 3072 ||
        (dimensions !== undefined && r.embedding.length !== dimensions) ||
        r.embedding.some((v) => !Number.isFinite(v) || !Number.isFinite(Math.fround(v))) ||
        !r.embedding.some((v) => Math.fround(v) !== 0),
    )
  )
    throw new EmbeddingProtocolError('EMBEDDING_VECTOR_INVALID');
  if (new Set(rows.map((r) => r.embedding!.length)).size !== 1)
    throw new EmbeddingProtocolError('EMBEDDING_DIMENSION_MISMATCH');
  return {
    vectors: rows.map((r) => r.embedding!),
    model: response.model,
    usage: embeddingUsage(response.usage),
  };
}

/** Limit decoded bytes before JSON parsing, including chunked/compressed responses. */
async function readBody(response: Response, limit: number, signal?: AbortSignal | null) {
  const reader = response.body?.getReader();
  if (!reader) throw new EmbeddingProtocolError('EMBEDDING_RESPONSE_INVALID');
  const cancel = () => void reader.cancel().catch(() => {});
  signal?.addEventListener('abort', cancel, { once: true });
  // Keep a single bounded buffer even if the server produces one-byte chunks.
  let data = Buffer.alloc(Math.min(limit, 32 * 1024));
  let bytes = 0;
  try {
    signal?.throwIfAborted();
    if (Number(response.headers.get('content-length')) > limit)
      throw new EmbeddingProtocolError('EMBEDDING_RESPONSE_TOO_LARGE');
    for (;;) {
      const part = await reader.read();
      signal?.throwIfAborted();
      if (part.done) break;
      const next = bytes + part.value.byteLength;
      if (next > limit) throw new EmbeddingProtocolError('EMBEDDING_RESPONSE_TOO_LARGE');
      if (next > data.length) {
        const larger = Buffer.alloc(Math.min(limit, Math.max(next, data.length * 2)));
        data.copy(larger, 0, 0, bytes);
        data = larger;
      }
      data.set(part.value, bytes);
      bytes = next;
    }
    return data.subarray(0, bytes);
  } finally {
    signal?.removeEventListener('abort', cancel);
    cancel();
  }
}

async function requestEmbedding(
  config: ConnectionConfig,
  request: ProviderRequest,
  options: AdapterOptions,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const endpoint = config.baseUrl ?? OFFICIAL_ENDPOINTS.openai;
  const input = EmbeddingRequestSchema.safeParse(request.embedding);
  if (
    !input.success ||
    !supportsEmbedding(config, input.data.inputType !== undefined) ||
    !modelEndpointAllowed(endpoint, config.backend) ||
    request.native ||
    request.images ||
    request.video ||
    request.videoInput ||
    input.data.input.some((text) => /[\ud800-\udfff]/u.test(text))
  )
    throw Object.assign(new Error('INVALID_EMBEDDING_REQUEST'), { status: 400 });
  const { dimensions, input: texts } = input.data;
  const ollama = config.backend?.kind === 'ollama';
  const base = new URL(endpoint).href.replace(/\/+$/u, '');
  const baseURL = ollama && !base.endsWith('/v1') ? base + '/v1' : base;
  const ada = config.model === 'text-embedding-ada-002';
  if (
    baseURL === OFFICIAL_ENDPOINTS.openai &&
    ((ada && dimensions !== 1536) ||
      (config.model === 'text-embedding-3-small' && dimensions > 1536))
  )
    throw Object.assign(new Error('INVALID_EMBEDDING_DIMENSION'), { status: 400 });
  const { default: OpenAI } = await import('openai');
  const sdk = new OpenAI({
    apiKey: options.apiKey,
    adminAPIKey: null,
    webhookSecret: null,
    organization: null,
    project: null,
    logLevel: 'off',
    baseURL,
    maxRetries: 0,
    fetch: async (url, init) => {
      const target = new URL(typeof url === 'string' || url instanceof URL ? url : url.url);
      if (target.href !== baseURL + '/embeddings' || init?.method !== 'POST')
        throw Error('EMBEDDING_ENDPOINT_CHANGED');
      const headers = new Headers(init.headers);
      if (ollama) headers.delete('authorization');
      const response = await (options.fetch ?? globalThis.fetch)(url, {
        ...init,
        headers,
        redirect: 'error',
      });
      if (response.ok) return response;
      // Preserve the status even when the remote error body exceeds our limit.
      const body = await readBody(response, 32 * 1024, init.signal).catch(() => null);
      return new Response(body, { status: response.status });
    },
  });
  const response = await sdk.embeddings
    .create(
      {
        model: config.model,
        input: texts,
        // Local servers commonly expose fixed-width vectors and reject this optional field.
        ...(!ada && config.endpointProfile !== 'local' ? { dimensions } : {}),
        ...(input.data.inputType ? { input_type: input.data.inputType } : {}),
        encoding_format: 'float',
      },
      { signal, maxRetries: 0 },
    )
    .asResponse();
  const bytes = await readBody(
    response,
    texts.length === 1 ? 512 * 1024 : maxResponseBytes,
    signal,
  );
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new EmbeddingProtocolError('EMBEDDING_RESPONSE_INVALID');
  }
  const result = parseEmbeddingResponse(parsed, dimensions, texts.length, config.model);
  // Persist only the validated protocol fields. Other server fields can contain source text.
  return {
    object: 'list',
    model: result.model,
    data: result.vectors.map((embedding, index) => ({ object: 'embedding', index, embedding })),
    usage: result.usage,
  };
}

export async function* streamEmbedding(
  config: ConnectionConfig,
  request: ProviderRequest,
  options: AdapterOptions,
  signal?: AbortSignal,
): AsyncGenerator<ProviderEvent> {
  let raw;
  try {
    raw = await requestEmbedding(config, request, options, signal);
  } catch (error) {
    if (!(error instanceof EmbeddingProtocolError)) throw error;
    yield { type: 'error', error: classifyProviderError(error) };
    yield { type: 'finish', reason: 'error', nativeReason: error.message, usage: null };
    return;
  }
  signal?.throwIfAborted();
  yield { type: 'native', provider: config.provider, raw };
  yield { type: 'finish', reason: 'complete', nativeReason: 'embedding_response', usage: null };
}
export async function collectEmbeddingEvidence(
  provider: string,
  events: Iterable<unknown> | AsyncIterable<unknown>,
): Promise<ModelEvidence> {
  let raw: unknown,
    count = 0,
    bytes = 0,
    seen = false;
  try {
    if (provider !== 'openai') throw Error('EMBEDDING_PROTOCOL_INVALID');
    for await (const event of events) {
      const encoded = canonicalJson(event);
      bytes += Buffer.byteLength(encoded);
      if (++count > 32 || bytes > maxResponseBytes) throw Error('EMBEDDING_PROTOCOL_INVALID');
      const e = JSON.parse(encoded) as {
        type?: string;
        provider?: string;
        raw?: unknown;
        reason?: string;
      };
      if (e.type === 'native') {
        if (seen || e.provider !== provider) throw Error('EMBEDDING_PROTOCOL_INVALID');
        seen = true;
        raw = e.raw;
      }
      if (e.type === 'error' || (e.type === 'finish' && e.reason !== 'complete'))
        throw Error('EMBEDDING_PROTOCOL_INVALID');
    }
    const parsed = parseEmbeddingResponse(raw);
    const json = canonicalJson({ vectors: parsed.vectors });
    return {
      terminal: true,
      reason: 'complete',
      nativeUsage: parsed.usage ?? null,
      candidateText: json,
      candidateJson: json,
      hasErrors: false,
      responseShapeSupported: true,
    };
  } catch {
    return {
      terminal: false,
      reason: 'error',
      nativeUsage: null,
      candidateText: '',
      candidateJson: null,
      hasErrors: true,
      responseShapeSupported: false,
    };
  }
}
