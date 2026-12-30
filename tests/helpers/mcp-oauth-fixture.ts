import { listenHttpFixture } from './loopback-http.js';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

function send(response: ServerResponse, value: unknown, status = 200) {
  response.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
}

export async function mcpOAuthFixture() {
  let origin: string;
  let challenge: string | null = null;
  let redirectUri: string | null = null;
  let accessToken: string | null = null;
  let tokenVersion = 0;
  let expireOnCall = false;
  const exchanges: string[] = [];
  const toolCalls: unknown[] = [];
  const server = createServer((request, response) => {
    void serve(request, response).catch(() => send(response, { error: 'fixture_error' }, 500));
  });

  const unauthorized = (response: ServerResponse) =>
    response
      .writeHead(401, {
        'WWW-Authenticate':
          'Bearer resource_metadata="' +
          origin +
          '/.well-known/oauth-protected-resource/mcp", scope="tools"',
      })
      .end();

  async function tokenResponse(request: IncomingMessage, response: ServerResponse) {
    const fields = new URLSearchParams(await readBody(request));
    const type = fields.get('grant_type');
    if (
      fields.get('client_id') !== 'fixture-public-client' ||
      fields.get('resource') !== origin + '/mcp'
    )
      return send(response, { error: 'invalid_client' }, 400);
    if (type === 'authorization_code') {
      const verifier = fields.get('code_verifier');
      if (
        !verifier ||
        createHash('sha256').update(verifier).digest('base64url') !== challenge ||
        fields.get('redirect_uri') !== redirectUri ||
        fields.get('code') !== 'fixture-authorization-code'
      )
        return send(response, { error: 'invalid_grant' }, 400);
    } else if (
      type !== 'refresh_token' ||
      fields.get('refresh_token') !== 'fixture-mcp-refresh-token'
    ) {
      return send(response, { error: 'invalid_grant' }, 400);
    }
    exchanges.push(type);
    accessToken = 'fixture-mcp-oauth-token-' + ++tokenVersion;
    send(response, {
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: 3600,
      ...(type === 'authorization_code' ? { refresh_token: 'fixture-mcp-refresh-token' } : {}),
      scope: 'tools',
    });
  }

  async function mcp(request: IncomingMessage, response: ServerResponse) {
    if (!accessToken || request.headers.authorization !== 'Bearer ' + accessToken)
      return unauthorized(response);
    if (request.method !== 'POST') return response.writeHead(405).end();
    const message = JSON.parse(await readBody(request));
    if (message.id === undefined) return response.writeHead(202).end();
    const results: Record<string, unknown> = {
      initialize: {
        protocolVersion: '2025-11-25',
        capabilities: { tools: {} },
        serverInfo: { name: 'horae-oauth-fixture', version: '1.0.0' },
      },
      'tools/list': {
        tools: [
          {
            name: 'echo',
            description: 'Echoes fixture text',
            inputSchema: {
              type: 'object',
              properties: { text: { type: 'string' } },
              required: ['text'],
            },
          },
        ],
      },
    };
    if (message.method === 'tools/call') {
      toolCalls.push(message.params);
      if (expireOnCall) {
        expireOnCall = false;
        accessToken = null;
        return unauthorized(response);
      }
      results[message.method] = {
        content: [{ type: 'text', text: message.params.arguments.text }],
      };
    }
    send(response, { jsonrpc: '2.0', id: message.id, result: results[message.method] });
  }

  async function serve(request: IncomingMessage, response: ServerResponse) {
    const url = new URL(request.url!, origin);
    if (url.pathname === '/mcp') return mcp(request, response);
    if (url.pathname === '/.well-known/oauth-protected-resource/mcp')
      return send(response, {
        resource: origin + '/mcp',
        authorization_servers: [origin],
        scopes_supported: ['tools'],
      });
    if (url.pathname === '/.well-known/oauth-authorization-server')
      return send(response, {
        issuer: origin,
        authorization_endpoint: origin + '/authorize',
        token_endpoint: origin + '/token',
        registration_endpoint: origin + '/register',
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        scopes_supported: ['tools'],
        token_endpoint_auth_methods_supported: ['none'],
        authorization_response_iss_parameter_supported: true,
      });
    if (url.pathname === '/register') {
      const input = JSON.parse(await readBody(request));
      return send(response, { ...input, client_id: 'fixture-public-client' }, 201);
    }
    if (url.pathname === '/authorize') {
      challenge = url.searchParams.get('code_challenge');
      redirectUri = url.searchParams.get('redirect_uri');
      if (!challenge || !redirectUri || url.searchParams.get('code_challenge_method') !== 'S256')
        return send(response, { error: 'invalid_request' }, 400);
      const redirect = new URL(redirectUri);
      redirect.searchParams.set('state', url.searchParams.get('state')!);
      redirect.searchParams.set('iss', origin);
      redirect.searchParams.set('code', 'fixture-authorization-code');
      return response.writeHead(302, { Location: redirect.href }).end();
    }
    if (url.pathname === '/token') return tokenResponse(request, response);
    response.writeHead(404).end();
  }

  await listenHttpFixture(server);
  origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  return {
    endpoint: origin + '/mcp',
    exchanges,
    toolCalls,
    expire() {
      accessToken = null;
    },
    rejectNextEffect() {
      expireOnCall = true;
    },
    async close() {
      const closed = once(server, 'close');
      server.close();
      server.closeAllConnections();
      await closed;
    },
  };
}
