import {
  StreamableHTTPClientTransport,
  type Client,
  type FetchLike,
  type OAuthClientProvider,
  type StreamableHTTPClientTransportOptions,
} from '@modelcontextprotocol/client';
import { HoraeError } from '../../contracts/src/index.js';
import type { ExternalMcpHttpConfig } from '../../contracts/src/external-mcp.js';

export type McpHttpAuthentication =
  | { kind: 'bearer'; identity: string; token(): Promise<string> }
  | { kind: 'oauth'; identity: string; provider: OAuthClientProvider };

export interface McpHttpOptions {
  authentication?: McpHttpAuthentication;
  fetch?: FetchLike;
}

const MAX_RESPONSE_BYTES = 256 * 1024;

function effectFetch(config: ExternalMcpHttpConfig, fetcher: FetchLike): FetchLike {
  const service = new URL(config.endpoint);
  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (
      url.username ||
      url.password ||
      url.hash ||
      (url.protocol !== 'https:' &&
        !(
          service.protocol === 'http:' &&
          url.protocol === 'http:' &&
          ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
        ))
    )
      throw new HoraeError(
        'MCP_HTTP_LOCATION_INVALID',
        'MCP must use HTTPS outside the loopback interface',
      );
    const response = await fetcher(input, { redirect: 'error', ...init });
    // The SDK can repeat requests on redirects and authorization challenges. An
    // effect may already have happened even when the response reports an error.
    const call = typeof init?.body === 'string' && init.body.includes('"method":"tools/call"');
    if (call && (response.status === 401 || (response.status >= 300 && response.status < 400))) {
      void response.body?.cancel().catch(() => {});
      throw new HoraeError(
        response.status === 401 ? 'MCP_AUTH_REQUIRED' : 'MCP_CALL_REDIRECTED',
        'The MCP tool request needs a fresh connection before another attempt',
      );
    }
    return response;
  };
}

function cappedFetch(scope: AbortSignal, transportFetch: FetchLike): FetchLike {
  return async (input, init) => {
    const signal = init?.signal ? AbortSignal.any([scope, init.signal]) : scope;
    const response = await transportFetch(input, { ...init, signal });
    if (!response.body) return response;
    const declared = Number(response.headers.get('content-length'));
    if (declared > MAX_RESPONSE_BYTES) {
      void response.body.cancel().catch(() => {});
      throw new HoraeError('MCP_RESPONSE_TOO_LARGE', 'MCP response exceeds its byte limit');
    }
    let bytes = 0;
    const bounded = response.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          bytes += chunk.byteLength;
          if (bytes > MAX_RESPONSE_BYTES)
            throw new HoraeError('MCP_RESPONSE_TOO_LARGE', 'MCP response exceeds its byte limit');
          controller.enqueue(chunk);
        },
      }),
    );
    const projected = new Response(bounded, response);
    Object.defineProperties(projected, {
      url: { value: response.url },
      redirected: { value: response.redirected },
      type: { value: response.type },
    });
    return projected;
  };
}

function authProvider(
  config: ExternalMcpHttpConfig,
  authentication?: McpHttpAuthentication,
): StreamableHTTPClientTransportOptions['authProvider'] {
  if (config.authentication === 'none') return undefined;
  if (authentication?.kind !== config.authentication || !authentication.identity)
    throw new HoraeError('MCP_AUTH_REQUIRED', 'The selected MCP server requires authentication');
  return authentication.kind === 'bearer'
    ? {
        async token() {
          const token = await authentication.token();
          if (!token) throw new HoraeError('MCP_AUTH_REQUIRED', 'The MCP token is unavailable');
          return token;
        },
      }
    : authentication.provider;
}

export function createMcpHttpTransport(
  config: ExternalMcpHttpConfig,
  options: McpHttpOptions,
  signal: AbortSignal,
): StreamableHTTPClientTransport {
  const provider = authProvider(config, options.authentication);
  return new StreamableHTTPClientTransport(new URL(config.endpoint), {
    ...(provider ? { authProvider: provider } : {}),
    fetch: cappedFetch(signal, effectFetch(config, options.fetch ?? fetch)),
    redirectPolicy: 'same-origin',
    onInsufficientScope: 'throw',
    reconnectionOptions: {
      initialReconnectionDelay: 500,
      maxReconnectionDelay: 500,
      reconnectionDelayGrowFactor: 1,
      maxRetries: 0,
    },
  });
}

export async function withMcpHttpSession<T>(
  client: Client,
  config: ExternalMcpHttpConfig,
  options: McpHttpOptions,
  cancellation: AbortSignal | undefined,
  action: (client: Client, signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const deadline = AbortSignal.timeout(Math.min(120_000, config.timeoutMs * 3));
  const signal = cancellation ? AbortSignal.any([deadline, cancellation]) : deadline;
  signal.throwIfAborted();
  const transport = createMcpHttpTransport(config, options, signal);
  try {
    await client.connect(transport, {
      signal,
      timeout: config.timeoutMs,
      maxTotalTimeout: config.timeoutMs,
    });
    return await action(client, signal);
  } finally {
    try {
      if (transport.sessionId && !signal.aborted)
        await transport.terminateSession().catch(() => {});
    } finally {
      await client.close();
    }
  }
}
