import { isIP } from 'node:net';
import { z } from 'zod';
import {
  backendProvider,
  fixedBackendEndpoint,
  ModelBackendSchema,
} from '../../contracts/src/model-backend.js';
import {
  ModelParametersSchema,
  modelParameterIssue,
} from '../../contracts/src/model-parameters.js';

export const ProviderKindSchema = z.enum(['openai', 'anthropic', 'google']);
export type ProviderKind = z.infer<typeof ProviderKindSchema>;
export const OFFICIAL_ENDPOINTS: Record<ProviderKind, string> = {
  openai: 'https://api.openai.com/v1',
  anthropic: 'https://api.anthropic.com',
  google: 'https://generativelanguage.googleapis.com',
};

function localHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return (
    host === 'localhost' || host.endsWith('.localhost') || host === '::1' || /^127\./.test(host)
  );
}

export function endpointProfileFor(provider: ProviderKind, endpoint: string) {
  if (endpoint === OFFICIAL_ENDPOINTS[provider]) return 'official';
  return localHost(new URL(endpoint).hostname) ? 'local' : 'custom-https';
}

function privateLiteral(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (localHost(host)) return true;
  if (isIP(host) === 4) {
    const [a, b] = host.split('.').map(Number);
    return (
      a === 0 ||
      a === 10 ||
      (a === 169 && b === 254) ||
      (a === 172 && b! >= 16 && b! <= 31) ||
      (a === 192 && b === 168)
    );
  }
  return (
    isIP(host) === 6 &&
    (/^(fc|fd|fe[89ab])/.test(host) || host === '::' || host.startsWith('::ffff:'))
  );
}

export const ConnectionConfigSchema = z
  .strictObject({
    id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/),
    label: z.string().trim().min(1).max(200),
    provider: ProviderKindSchema,
    model: z.string().trim().min(1).max(200),
    revision: z.number().int().positive(),
    baseUrl: z.string().url().optional(),
    backend: ModelBackendSchema.optional(),
    parameters: ModelParametersSchema.optional(),
    endpointProfile: z.enum(['official', 'custom-https', 'local']).default('official'),
    capabilities: z
      .strictObject({
        streaming: z.literal(true),
        nativeContinuation: z.boolean(),
        tools: z.boolean(),
        reasoning: z.boolean(),
      })
      .default({ streaming: true, nativeContinuation: false, tools: false, reasoning: false }),
  })
  .superRefine((value, context) => {
    if (value.backend && backendProvider(value.backend) !== value.provider)
      context.addIssue({
        code: 'custom',
        path: ['backend'],
        message: 'Provider protocol disagrees with the backend',
      });
    const parameterIssue = modelParameterIssue(value.provider, value.parameters);
    if (parameterIssue)
      context.addIssue({ code: 'custom', path: ['parameters'], message: parameterIssue });
    let address: URL;
    try {
      address = new URL(value.baseUrl ?? OFFICIAL_ENDPOINTS[value.provider]);
    } catch {
      return; // Invalid URLs retain the structured issue from baseUrl's schema.
    }
    const fail = (message: string) =>
      context.addIssue({ code: 'custom', path: ['baseUrl'], message });
    if (address.username || address.password || address.search || address.hash)
      fail('Endpoint cannot contain credentials, query or fragment');
    const fixed = value.backend && fixedBackendEndpoint(value.backend);
    if (fixed && address.href.replace(/\/$/u, '') !== fixed) fail('Backend endpoint is invalid');
    if (value.endpointProfile === 'official') {
      if (address.href.replace(/\/$/, '') !== OFFICIAL_ENDPOINTS[value.provider])
        fail('Official profile requires the official endpoint');
    } else if (value.endpointProfile === 'local') {
      if (!localHost(address.hostname) || !['http:', 'https:'].includes(address.protocol))
        fail('Local profile must explicitly target loopback');
    } else if (address.protocol !== 'https:' || privateLiteral(address.hostname)) {
      fail('Custom endpoint requires HTTPS and cannot directly target private/loopback addresses');
    }
  });
export type ConnectionConfig = z.infer<typeof ConnectionConfigSchema>;

export interface ProviderRequest {
  prompt: string;
  maxOutputTokens: number;
  video?: import('../../contracts/src/video.js').VideoManifest | undefined;
  videoInput?: import('../../contracts/src/video.js').MaterializedVideo | undefined;
  embedding?:
    | import('zod').infer<
        typeof import('../../contracts/src/model-execution.js').EmbeddingRequestSchema
      >
    | undefined;
  images?:
    | Array<
        import('zod').infer<
          typeof import('../../contracts/src/model-execution.js').ProviderImageSchema
        >
      >
    | undefined;
  /** Provider-native request fields; trusted orchestrator only. Never translate between providers. */
  native?: { provider: ProviderKind; body: Record<string, unknown> } | undefined;
}
export type StopReason =
  | 'complete'
  | 'tool_calls'
  | 'continuation'
  | 'truncated'
  | 'refusal'
  | 'error'
  | 'cancelled'
  | 'missing_terminal';
export interface Usage {
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  cachedInputTokens: number | null;
  reasoningTokens: number | null;
  raw: unknown;
}
export interface ProviderError {
  code:
    | 'AUTHENTICATION'
    | 'RATE_LIMIT'
    | 'TIMEOUT'
    | 'NETWORK'
    | 'INVALID_REQUEST'
    | 'CONTEXT_WINDOW_EXCEEDED'
    | 'SERVER_ERROR'
    | 'CANCELLED'
    | 'PROTOCOL_ERROR';
  message: string;
  retryable: boolean;
  status: number | null;
}
export type ProviderEvent =
  | { type: 'rate-limit-wait'; attempt: number; retryAt: number; reason?: 'overload' }
  | { type: 'native'; provider: ProviderKind; raw: unknown }
  | { type: 'text'; delta: string }
  | {
      type: 'tool';
      id: string;
      name: string | null;
      arguments: string;
      complete: boolean;
      native: unknown;
    }
  | { type: 'usage'; usage: Usage }
  | { type: 'error'; error: ProviderError; toolProtocolError?: true }
  | { type: 'finish'; reason: StopReason; nativeReason: string | null; usage: Usage | null };
export type NativeTransport = (
  body: Record<string, unknown>,
  signal?: AbortSignal,
) => Promise<AsyncIterable<unknown>>;
export interface AdapterOptions {
  apiKey: string;
  /** Trusted test/integration override. It is not accepted from renderer or model inputs. */
  transport?: NativeTransport;
  fetch?: typeof globalThis.fetch;
}
export interface ProviderAdapter {
  readonly config: ConnectionConfig;
  stream(request: ProviderRequest, signal?: AbortSignal): AsyncIterable<ProviderEvent>;
}

// The SDK can throw the same structured error before the stream (HTTP status)
// or while parsing an SSE frame (no HTTP status). Never inspect message text.
export function contextWindowError(
  error: unknown,
  status: number | null = null,
): ProviderError | undefined {
  if (status !== null && status !== 400 && status !== 413) return;
  const codes = [
    'context_length_exceeded',
    'context_window_exceeded',
    'model_context_window_exceeded',
  ];
  let current = error;
  // Some SDKs expose the error itself, others wrap the entire response body.
  for (let level = 0; level < 3; level++) {
    if (!current || typeof current !== 'object' || Array.isArray(current)) return;
    const { code, type, error: nested } = current as Record<string, unknown>;
    if (
      (typeof code === 'string' && codes.includes(code)) ||
      (typeof type === 'string' && codes.includes(type))
    )
      return {
        code: 'CONTEXT_WINDOW_EXCEEDED',
        message: 'The model context window was exceeded',
        retryable: false,
        status,
      };
    current = nested;
  }
}

export function classifyProviderError(error: unknown, cancelled = false): ProviderError {
  const value =
    error !== null && typeof error === 'object' ? (error as Record<string, unknown>) : {};
  const status = typeof value.status === 'number' ? value.status : null;
  const name = typeof value.name === 'string' ? value.name : '';
  // Never propagate SDK messages, headers, request bodies, endpoint paths or secret-bearing stack traces.
  if (cancelled || name === 'AbortError' || name === 'APIUserAbortError')
    return {
      code: 'CANCELLED',
      message: 'Request cancelled; remote effects and usage may remain unknown',
      retryable: false,
      status,
    };
  if (name === 'ProviderProtocolError')
    return {
      code: 'PROTOCOL_ERROR',
      message: 'Provider stream violates the selected protocol profile',
      retryable: false,
      status,
    };
  if (status === 401 || status === 403)
    return {
      code: 'AUTHENTICATION',
      message: 'Provider authentication or authorization failed',
      retryable: false,
      status,
    };
  if (status === 429)
    return { code: 'RATE_LIMIT', message: 'Provider rate limit reached', retryable: true, status };
  if (status === 408 || name.includes('Timeout'))
    return {
      code: 'TIMEOUT',
      message: 'Provider request timed out; completion is unknown',
      retryable: true,
      status,
    };
  if (status !== null && status >= 500)
    return { code: 'SERVER_ERROR', message: 'Provider server failed', retryable: true, status };
  const context = contextWindowError(value, status);
  if (context) return context;
  if (status !== null && status >= 400)
    return {
      code: 'INVALID_REQUEST',
      message: 'Provider rejected the request',
      retryable: false,
      status,
    };
  return {
    code: 'NETWORK',
    message: 'Provider transport failed; completion and usage may be unknown',
    retryable: true,
    status,
  };
}
