import { randomBytes, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { UnauthorizedError } from '@modelcontextprotocol/client';
import { HoraeError } from '../../contracts/src/index.js';
import type { ExternalMcpHttpConfig } from '../../contracts/src/external-mcp.js';
import type { McpAuthorizationView } from '../../contracts/src/mcp-registry.js';
import { createExternalMcpClient } from './external-mcp.js';
import { createMcpHttpTransport } from './mcp-http-session.js';
import { McpOAuthProvider, type McpOAuthCredential } from './mcp-oauth-provider.js';

const CALLBACK = '/oauth/callback';
const LOGIN_MS = 5 * 60_000;
const LOOPBACK = '127.0.0.1';
interface Attempt {
  view: McpAuthorizationView;
  close?: (state: McpAuthorizationView['state']) => void;
}

function listen(server: Server, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, LOOPBACK, () => {
      server.off('error', reject);
      const address = server.address();
      if (!address || typeof address === 'string')
        return reject(new Error('MCP_CALLBACK_LISTEN_FAILED'));
      resolve(address.port);
    });
  });
}

function reply(response: ServerResponse, status: number, message: string): void {
  response.writeHead(status, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    Connection: 'close',
  });
  response.end(message);
}

function callbackParams(request: IncomingMessage, redirect: URL, nonce: string) {
  if (
    request.method !== 'GET' ||
    request.headers.host !== redirect.host ||
    !request.url?.startsWith(CALLBACK + '?')
  )
    return null;
  const url = new URL(request.url, redirect);
  const values = url.searchParams;
  return url.pathname === CALLBACK &&
    values.getAll('state').length === 1 &&
    values.get('state') === nonce
    ? values
    : null;
}

export class McpOAuthLogin {
  private readonly attempts = new Map<string, Attempt>();
  private readonly running = new Set<Promise<unknown>>();

  read(serverId: string): McpAuthorizationView | null {
    const attempt = this.attempts.get(serverId);
    return attempt ? { ...attempt.view } : null;
  }

  cancel(serverId: string, attemptId: string): McpAuthorizationView {
    const attempt = this.attempts.get(serverId);
    if (!attempt || attempt.view.attemptId !== attemptId)
      throw new HoraeError(
        'MCP_AUTH_ATTEMPT_NOT_FOUND',
        'The MCP authorization attempt is unavailable',
      );
    attempt.close?.('CANCELLED');
    return { ...attempt.view };
  }

  invalidate(serverId: string, revision: number): void {
    const attempt = this.attempts.get(serverId);
    if (attempt && attempt.view.serverRevision < revision) attempt.close?.('CANCELLED');
  }

  begin(
    config: ExternalMcpHttpConfig,
    revision: number,
    save: (credential: McpOAuthCredential, signal: AbortSignal) => Promise<number>,
  ): Promise<McpAuthorizationView> {
    const current = this.attempts.get(config.id);
    if (current?.close)
      throw new HoraeError('MCP_AUTH_PENDING', 'An MCP authorization is already in progress');
    return this.track(this.start(config, revision, save));
  }

  private async start(
    config: ExternalMcpHttpConfig,
    revision: number,
    save: (credential: McpOAuthCredential, signal: AbortSignal) => Promise<number>,
  ): Promise<McpAuthorizationView> {
    const abort = new AbortController();
    const nonce = randomBytes(32).toString('base64url');
    const server = createServer({
      requestTimeout: 10_000,
      headersTimeout: 5_000,
      maxHeaderSize: 8_192,
    });
    server.unref();
    const view: McpAuthorizationView = {
      serverId: config.id,
      attemptId: randomUUID(),
      state: 'PENDING',
      authorizationUrl: null,
      expiresAt: new Date(Date.now() + LOGIN_MS).toISOString(),
      serverRevision: revision,
    };
    const attempt: Attempt = { view };
    const finish = (state: McpAuthorizationView['state']) => {
      if (!attempt.close) return;
      delete attempt.close;
      view.state = state;
      view.authorizationUrl = null;
      clearTimeout(expiry);
      abort.abort();
      server.close();
    };
    const expiry = setTimeout(() => finish('EXPIRED'), LOGIN_MS).unref();
    attempt.close = finish;
    this.attempts.set(config.id, attempt);
    try {
      const port = await listen(
        server,
        config.oauthClient?.kind === 'registered' ? (config.oauthClient.redirectPort ?? 0) : 0,
      );
      abort.signal.throwIfAborted();
      const redirect = new URL('http://' + LOOPBACK + ':' + port + CALLBACK);
      const provider = new McpOAuthProvider(redirect.href, config.oauthClient, {
        state: nonce,
        authorize: (url) => {
          const expectedProtocol = new URL(config.endpoint).protocol;
          if (
            url.username ||
            url.password ||
            url.hash ||
            (url.protocol !== 'https:' &&
              !(
                expectedProtocol === 'http:' &&
                url.protocol === 'http:' &&
                ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
              ))
          )
            throw new HoraeError(
              'MCP_AUTH_LOCATION_INVALID',
              'The authorization server must use HTTPS',
            );
          view.authorizationUrl = url.href;
        },
      });
      const transport = createMcpHttpTransport(
        config,
        {
          authentication: { kind: 'oauth', identity: config.id, provider },
        },
        abort.signal,
      );
      server.on('request', (request, response) => {
        const values = callbackParams(request, redirect, nonce);
        if (!values || view.state !== 'PENDING')
          return reply(response, 400, 'Invalid or expired Horae authorization.');
        view.state = 'EXCHANGING';
        view.authorizationUrl = null;
        void this.track(
          this.exchange(
            view,
            values,
            response,
            async () => {
              await transport.finishAuth(values);
              abort.signal.throwIfAborted();
              return save(provider.credential(), abort.signal);
            },
            finish,
          ),
        ).catch(() => finish('FAILED'));
      });
      const client = createExternalMcpClient(config);
      try {
        await client.connect(transport, {
          signal: abort.signal,
          timeout: config.timeoutMs,
          maxTotalTimeout: config.timeoutMs,
        });
        if (transport.sessionId) await transport.terminateSession().catch(() => {});
      } catch (error) {
        if (!(error instanceof UnauthorizedError) || !view.authorizationUrl) throw error;
        return { ...view };
      } finally {
        await client.close().catch(() => {});
      }
      throw new HoraeError(
        'MCP_AUTH_NOT_REQUESTED',
        'The selected server did not request OAuth authorization',
      );
    } catch (error) {
      const cancelled = abort.signal.aborted;
      finish('FAILED');
      if (cancelled) return { ...view };
      if (error instanceof HoraeError) throw error;
      throw new HoraeError(
        'MCP_AUTH_START_FAILED',
        'Could not start OAuth authorization with this MCP server',
      );
    }
  }

  private async exchange(
    view: McpAuthorizationView,
    values: URLSearchParams,
    response: ServerResponse,
    save: () => Promise<number>,
    finish: (state: McpAuthorizationView['state']) => void,
  ): Promise<void> {
    if (values.has('error')) {
      reply(response, 400, 'MCP authorization was declined.');
      return finish('DENIED');
    }
    try {
      if (values.getAll('code').length !== 1 || values.getAll('iss').length > 1)
        throw new Error('INVALID_CALLBACK');
      view.serverRevision = await save();
      reply(response, 200, 'MCP authorization completed. You can return to Horae.');
      finish('AUTHORIZED');
    } catch {
      reply(response, 400, 'MCP authorization did not complete. Return to Horae to try again.');
      finish('FAILED');
    }
  }

  private track<T>(work: Promise<T>): Promise<T> {
    const tracked = work.finally(() => this.running.delete(tracked));
    this.running.add(tracked);
    return tracked;
  }

  stop(): void {
    for (const attempt of this.attempts.values()) attempt.close?.('CANCELLED');
  }

  async drain(): Promise<void> {
    while (this.running.size) await Promise.allSettled([...this.running]);
  }
}
