import { canonicalJson } from '../../contracts/src/index.js';
import { EmbeddingRequestSchema } from '../../contracts/src/model-execution.js';
import type { AdapterOptions, ConnectionConfig, ProviderEvent, ProviderRequest } from './types.js';
import { OFFICIAL_ENDPOINTS } from './types.js';
import type { ModelEvidence } from './evidence.js';

export function parseEmbeddingResponse(raw: unknown, dimensions?: number, count?: number) {
  const response = raw as {
    object?: string;
    model?: string;
    data?: Array<{ object?: string; index?: number; embedding?: number[] }>;
    usage?: unknown;
  };
  if (
    response?.object !== 'list' ||
    typeof response.model !== 'string' ||
    !Array.isArray(response.data) ||
    !response.data.length ||
    response.data.length > 8
  )
    throw Error('EMBEDDING_RESPONSE_INVALID');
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
        r.embedding.some((v) => !Number.isFinite(v)) ||
        !r.embedding.some((v) => v !== 0),
    )
  )
    throw Error('EMBEDDING_VECTOR_INVALID');
  if (new Set(rows.map((r) => r.embedding!.length)).size !== 1)
    throw Error('EMBEDDING_DIMENSION_MISMATCH');
  return { vectors: rows.map((r) => r.embedding!), model: response.model, usage: response.usage };
}
export async function* streamEmbedding(
  config: ConnectionConfig,
  request: ProviderRequest,
  options: AdapterOptions,
  signal?: AbortSignal,
): AsyncGenerator<ProviderEvent> {
  if (config.provider !== 'openai' || request.native || request.images)
    throw Error('EMBEDDING_PROVIDER_UNSUPPORTED');
  const input = EmbeddingRequestSchema.parse(request.embedding);
  const endpoint = new URL(config.baseUrl ?? OFFICIAL_ENDPOINTS.openai);
  const { default: OpenAI } = await import('openai');
  const sdk = new OpenAI({
    apiKey: options.apiKey,
    organization: null,
    project: null,
    baseURL: endpoint.href,
    maxRetries: 0,
    fetch: async (url, init) => {
      const target = new URL(typeof url === 'string' || url instanceof URL ? url : url.url);
      if (target.origin !== endpoint.origin) throw Error('EMBEDDING_ORIGIN_CHANGED');
      return (options.fetch ?? globalThis.fetch)(url, { ...init, redirect: 'error' });
    },
  });
  const response = await sdk.embeddings.create(
    {
      model: config.model,
      input: input.input,
      dimensions: input.dimensions,
      encoding_format: 'float',
    },
    { signal, maxRetries: 0 },
  );
  parseEmbeddingResponse(response, input.dimensions, input.input.length);
  const raw = JSON.parse(
    JSON.stringify(response, (_k, value) =>
      typeof value === 'string' ? value.split(options.apiKey).join('[REDACTED]') : value,
    ),
  );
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
    failed = false;
  for await (const event of events) {
    bytes += Buffer.byteLength(canonicalJson(event));
    if (++count > 32 || bytes > 1024 * 1024) {
      failed = true;
      break;
    }
    const e = event as { type?: string; provider?: string; raw?: unknown; reason?: string };
    if (e.type === 'native') {
      if (raw || e.provider !== provider) failed = true;
      raw = e.raw;
    }
    if (e.type === 'error' || (e.type === 'finish' && e.reason !== 'complete')) failed = true;
  }
  try {
    if (provider !== 'openai' || failed) throw Error('EMBEDDING_PROTOCOL_INVALID');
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
