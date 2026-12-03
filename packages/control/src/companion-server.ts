import { once } from 'node:events';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer as createTlsServer, type ServerOptions as TlsOptions } from 'node:https';
import type { AddressInfo } from 'node:net';
import { z } from 'zod';
import { CompanionSecretSchema, type CompanionDevice } from '../../contracts/src/companion.js';
import {
  body,
  cursor,
  errorResponse,
  HttpFailure,
  HttpServerRequests,
  json,
  rawBody,
} from './control-http.js';
import { companionPage } from './companion-page.js';
import { gatewayHeaders } from './gateway-protocol.js';
import { IdentifierSchema } from '../../contracts/src/index.js';
import type { SessionControl } from './session-commands.js';

const COOKIE = 'horae_companion';
const edit = new Set(['take', 'submit', 'stop', 'resume']);
const pairInput = z.strictObject({
  code: CompanionSecretSchema,
  client: z.enum(['browser', 'api']).default('browser'),
});

function auth(request: IncomingMessage): string {
  const bearer = request.headers.authorization?.match(/^Bearer ([A-Za-z0-9_-]{43})$/u)?.[1];
  const cookies = (request.headers.cookie ?? '')
    .split(';')
    .map((value) => value.trim())
    .filter((value) => value.startsWith(COOKIE + '='));
  const token = bearer ?? (cookies.length === 1 ? cookies[0]!.slice(COOKIE.length + 1) : null);
  const result = CompanionSecretSchema.safeParse(token);
  if (!result.success)
    throw new HttpFailure(401, 'COMPANION_AUTH_REQUIRED', 'Pair this device to continue');
  return result.data;
}

function failure(error: unknown) {
  const result = errorResponse(error);
  if (result.code === 'COMPANION_AUTH_REQUIRED') return { ...result, status: 401 };
  if (result.code === 'GATEWAY_INVALID_SIGNATURE') return { ...result, status: 401 };
  if (result.code === 'GATEWAY_QUEUE_FULL') return { ...result, status: 503 };
  if (result.code === 'INVALID_JSON') return { ...result, status: 400 };
  if (result.code === 'COMPANION_READ_ONLY') return { ...result, status: 403 };
  if (result.code === 'COMPANION_PAIR_UNAVAILABLE') return { ...result, status: 410 };
  return result;
}

async function deviceRoute(
  control: SessionControl,
  request: IncomingMessage,
  response: ServerResponse,
  origin: string,
  secure: boolean,
) {
  if (
    request.headers.host !== new URL(origin).host ||
    !request.url?.startsWith('/') ||
    request.url.startsWith('//')
  )
    throw new HttpFailure(403, 'ORIGIN_DENIED', 'Unexpected companion host');
  const url = new URL(request.url, origin);
  const hook = /^\/hooks\/([^/]+)$/u.exec(url.pathname);
  if (request.method === 'POST' && url.origin === origin && hook) {
    const routeId = IdentifierSchema.parse(decodeURIComponent(hook[1]!));
    const headers = Object.fromEntries(
      Object.entries(request.headers).filter(
        ([name, value]) => gatewayHeaders.has(name) && typeof value === 'string',
      ),
    );
    const raw = await rawBody(request, 65536);
    return json(
      response,
      200,
      await control.request('desktop.gatewayIngress', {
        routeId,
        data: raw.toString('base64'),
        headers,
      }),
    );
  }
  if (
    url.origin !== origin ||
    (request.headers.origin && request.headers.origin !== origin) ||
    request.headers['sec-fetch-site'] === 'cross-site'
  )
    throw new HttpFailure(403, 'ORIGIN_DENIED', 'Unexpected companion origin');
  if (request.method === 'GET' && (url.pathname === '/' || url.pathname === '/attach')) {
    const { html, csp } = companionPage();
    response
      .writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': csp,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
      })
      .end(html);
    return;
  }
  if (request.method === 'GET' && url.pathname === '/device/view')
    return json(
      response,
      200,
      await control.request('desktop.companionDevice', {
        action: 'view',
        token: auth(request),
        after: cursor(url),
      }),
    );
  if (request.method !== 'POST')
    throw new HttpFailure(404, 'ROUTE_NOT_FOUND', 'Unknown companion route');
  if (request.headers.origin !== origin)
    throw new HttpFailure(403, 'ORIGIN_DENIED', 'Companion commands require the matching origin');
  if (url.pathname === '/device/pair') {
    const input = pairInput.parse(await body(request, 4096));
    const paired = await control.request<{ device: CompanionDevice; token: string }>(
      'desktop.companionDevice',
      { action: 'redeem', code: input.code },
    );
    if (input.client === 'api') return json(response, 201, paired);
    const age = Math.floor(Math.max(0, paired.device.expiresAt - Date.now()) / 1000);
    response.setHeader(
      'Set-Cookie',
      `${COOKIE}=${paired.token}; HttpOnly; SameSite=Strict; Path=/device; Max-Age=${age}${secure ? '; Secure' : ''}`,
    );
    return json(response, 201, { device: paired.device });
  }
  const action = url.pathname.slice('/device/'.length);
  if (!url.pathname.startsWith('/device/') || !edit.has(action))
    throw new HttpFailure(404, 'ROUTE_NOT_FOUND', 'Unknown companion route');
  const token = auth(request);
  const input = z.record(z.string(), z.unknown()).parse(await body(request));
  const result = await control.request('desktop.companionDevice', { ...input, action, token });
  json(response, 200, result);
}

export interface CompanionServerOptions {
  origin?: string;
  host?: string;
  port: number;
  tls?: TlsOptions;
}
export async function openCompanionServer(
  control: SessionControl,
  options: CompanionServerOptions,
) {
  const host = options.host ?? '127.0.0.1';
  const secure = !!options.tls;
  const advertised = options.origin ? new URL(options.origin) : null;
  if (secure && !advertised) throw new Error('COMPANION_HTTPS_ORIGIN_REQUIRED');
  if (!secure && host !== '127.0.0.1') throw new Error('COMPANION_TLS_REQUIRED');
  if (
    advertised &&
    (advertised.protocol !== (secure ? 'https:' : 'http:') ||
      advertised.username ||
      advertised.password ||
      advertised.pathname !== '/' ||
      advertised.search ||
      advertised.hash ||
      (!secure && advertised.hostname !== '127.0.0.1'))
  )
    throw new Error('COMPANION_INVALID_ORIGIN');
  const requests = new HttpServerRequests();
  let origin: string;
  const handle = (request: IncomingMessage, response: ServerResponse) => {
    if (requests.closing) {
      request.resume();
      response.setHeader('Connection', 'close');
      return json(response, 503, {
        error: { code: 'SERVER_CLOSING', message: 'The companion server is closing.' },
      });
    }
    if (requests.size >= 32) {
      request.resume();
      return json(response, 503, {
        error: { code: 'BACKPRESSURE', message: 'Companion request capacity exceeded' },
      });
    }
    const work = deviceRoute(control, request, response, origin, secure).catch((error: unknown) => {
      if (response.destroyed || response.writableEnded) return;
      request.resume();
      const { status, code, message } = failure(error);
      json(response, status, { error: { code, message } });
    });
    requests.track(work);
  };
  const limits = { headersTimeout: 8_000, requestTimeout: 15_000, maxHeaderSize: 8192 };
  const server = options.tls
    ? createTlsServer({ ...limits, ...options.tls, minVersion: 'TLSv1.2' }, handle)
    : createServer(limits, handle);
  server.maxConnections = 64;
  server.listen(options.port, host);
  await once(server, 'listening');
  origin = advertised?.origin ?? `http://${host}:${(server.address() as AddressInfo).port}`;
  return { origin, close: () => requests.close(server) };
}
