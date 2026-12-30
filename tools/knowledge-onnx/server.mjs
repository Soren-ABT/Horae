import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { MAX_BATCH, validInput } from './engine.mjs';

const HOST = '127.0.0.1';
const MAX_BODY = 400 * 1024;
// For slightly oversized requests, drain a bounded tail before closing the
// socket. Closing during a local upload can discard the HTTP 413 on Windows.
const MAX_DRAIN = MAX_BODY + 64 * 1024;
const ALLOWED_FIELDS = new Set(['model', 'input', 'encoding_format', 'dimensions', 'input_type']);

export function generateLocalToken() {
  return 'horae-local-' + randomBytes(32).toString('base64url');
}

export function validLocalToken(token) {
  return typeof token === 'string' && /^horae-local-[A-Za-z0-9_-]{43}$/.test(token);
}

function reply(response, status, body) {
  if (response.destroyed || response.writableEnded) return;
  const data = JSON.stringify(body);
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(data),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...(status === 401 ? { 'WWW-Authenticate': 'Bearer' } : {}),
    ...(status === 429 ? { 'Retry-After': '1' } : {}),
    ...(status >= 400 ? { Connection: 'close' } : {}),
  });
  response.end(data);
}

function reject(response, status, code) {
  const type = status >= 500 ? 'server_error' : 'invalid_request_error';
  reply(response, status, { error: { message: code, type, code, param: null } });
}

function localRequest(request, port) {
  const headers = request.headersDistinct;
  return (
    request.socket.remoteAddress === HOST &&
    request.socket.localAddress === HOST &&
    headers.host?.length === 1 &&
    headers.host[0] === HOST + ':' + port &&
    // Node fetch itself adds Sec-Fetch-Mode. A browser origin, site or
    // referrer is never part of the native client contract.
    !Object.keys(headers).some(
      (key) =>
        ['origin', 'referer', 'forwarded', 'sec-fetch-site'].includes(key) ||
        key.startsWith('x-forwarded-'),
    )
  );
}

function authenticated(request, expected) {
  const authorization = request.headersDistinct.authorization;
  if (authorization?.length !== 1) return false;
  const actual = Buffer.from(authorization[0]);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

async function parseInput(request, engine) {
  if (
    request.headersDistinct['content-type']?.length !== 1 ||
    !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(request.headers['content-type']) ||
    request.headers['content-encoding'] !== undefined
  ) {
    return { error: 'JSON_REQUIRED', status: 415 };
  }
  const tooLarge = { error: 'BODY_TOO_LARGE', status: 413 };
  const declared = Number(request.headers['content-length'] ?? 0);
  if (declared > MAX_DRAIN) return tooLarge;
  const chunks = [];
  let size = 0;
  let body;
  try {
    for await (const chunk of request.iterator({ destroyOnReturn: false })) {
      size += chunk.length;
      if (size > MAX_DRAIN) return tooLarge;
      if (declared <= MAX_BODY && size <= MAX_BODY) chunks.push(chunk);
    }
    if (declared > MAX_BODY || size > MAX_BODY) return tooLarge;
    body = JSON.parse(
      new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size)),
    );
  } catch {
    return { error: 'INVALID_JSON' };
  }
  if (
    !body ||
    typeof body !== 'object' ||
    Array.isArray(body) ||
    Object.keys(body).some((name) => !ALLOWED_FIELDS.has(name))
  )
    return { error: 'INVALID_REQUEST' };
  if (body.model !== engine.modelId) return { error: 'UNKNOWN_MODEL', status: 404 };
  if (body.dimensions !== undefined && body.dimensions !== engine.dimensions)
    return { error: 'DIMENSIONS_MISMATCH' };
  if (body.encoding_format !== undefined && body.encoding_format !== 'float')
    return { error: 'FLOAT_REQUIRED' };
  if (body.input_type !== undefined && !['query', 'document'].includes(body.input_type))
    return { error: 'INVALID_INPUT_TYPE' };
  const texts = Array.isArray(body.input) ? body.input : [body.input];
  if (!texts.length || texts.length > MAX_BATCH || !texts.every(validInput))
    return { error: 'INVALID_INPUT' };
  return { texts, inputType: body.input_type ?? 'document' };
}

export async function startEmbeddingServer({ engine, token, port = 8791 }) {
  if (!validLocalToken(token)) throw Error('LOCAL_TOKEN_REQUIRED');
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw Error('INVALID_PORT');
  const expected = Buffer.from('Bearer ' + token);
  const created = Math.floor(Date.now() / 1000);
  const pending = new Set();
  let stopping;
  const handle = async (request, response) => {
    if (!localRequest(request, request.socket.localPort))
      return reject(response, 403, 'LOCAL_ONLY');
    if (!authenticated(request, expected)) return reject(response, 401, 'UNAUTHORIZED');
    if (request.method === 'GET' && request.url === '/v1/models') {
      if (request.headers['transfer-encoding'] || Number(request.headers['content-length']) > 0)
        return reject(response, 400, 'INVALID_REQUEST');
      return reply(response, 200, {
        object: 'list',
        data: [
          {
            object: 'model',
            id: engine.modelId,
            created,
            owned_by: 'horae-local',
            dimensions: engine.dimensions,
            revision: engine.revision,
          },
        ],
      });
    }
    if (request.method !== 'POST' || request.url !== '/v1/embeddings')
      return reject(response, 404, 'NOT_FOUND');
    // Include requests still uploading in this bound. The engine serializes native runs.
    if (stopping || pending.size >= 2) return reject(response, 429, 'BUSY');
    const controller = new AbortController();
    pending.add(controller);
    const abort = () => controller.abort();
    response.once('close', abort);
    try {
      const body = await parseInput(request, engine);
      if (body.error) return reject(response, body.status ?? 400, body.error);
      const { vectors, usage } = await engine.embed(body.texts, {
        inputType: body.inputType,
        signal: controller.signal,
      });
      reply(response, 200, {
        object: 'list',
        model: engine.modelId,
        data: vectors.map((embedding, index) => ({ object: 'embedding', index, embedding })),
        usage,
      });
    } finally {
      response.off('close', abort);
      pending.delete(controller);
    }
  };
  const server = createServer(
    {
      maxHeaderSize: 8192,
      headersTimeout: 5000,
      requestTimeout: 15000,
      keepAliveTimeout: 2000,
      connectionsCheckingInterval: 1000,
    },
    (request, response) => {
      handle(request, response).catch((error) => {
        if (error?.message === 'TOO_MANY_WINDOWS') reject(response, 413, 'TOO_MANY_WINDOWS');
        else reject(response, 500, 'EMBEDDING_FAILED');
      });
    },
  );
  server.maxConnections = 16;
  server.maxRequestsPerSocket = 200;
  server.setTimeout(120000, (socket) => socket.destroy());
  server.on('clientError', (_error, socket) => socket.destroy());
  server.on('checkContinue', (_request, response) => reject(response, 417, 'EXPECTATION_FAILED'));
  server.listen({ port, host: HOST, exclusive: true });
  await once(server, 'listening');
  const address = server.address();
  const close = () =>
    (stopping ??= new Promise((resolveClose) => {
      for (const controller of pending) controller.abort();
      server.close(resolveClose);
      server.closeAllConnections();
    }));
  return { port: address.port, url: 'http://' + HOST + ':' + address.port + '/v1', close };
}
