import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { z } from 'zod';
import { HoraeError } from '../../contracts/src/index.js';

export const MAX_BODY_BYTES = 96 * 1024;

/** A closed socket can still own an admitted controller request. Let that work finish before disposal. */
export class HttpServerRequests {
  private readonly pending = new Set<Promise<void>>();
  private shutdown?: Promise<void>;

  get size() {
    return this.pending.size;
  }
  get closing() {
    return this.shutdown !== undefined;
  }

  track(work: Promise<void>): void {
    this.pending.add(work);
    const finished = () => {
      this.pending.delete(work);
    };
    void work.then(finished, finished);
  }

  close(server: Pick<Server, 'close' | 'closeAllConnections'>): Promise<void> {
    if (!this.shutdown) {
      const disconnected = new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      this.shutdown = disconnected.finally(async () => {
        await Promise.allSettled(this.pending);
      });
      server.closeAllConnections();
    }
    return this.shutdown;
  }
}

export class HttpFailure extends HoraeError {
  constructor(
    readonly status: number,
    code: string,
    message: string,
  ) {
    super(code, message);
  }
}

export function json(response: ServerResponse, status: number, body: unknown) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  response.end(JSON.stringify(body));
}

export async function rawBody(request: IncomingMessage, limit = MAX_BODY_BYTES): Promise<Buffer> {
  if (request.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/json')
    throw new HttpFailure(415, 'CONTENT_TYPE_REQUIRED', 'Send an application/json body.');
  const tooLarge = () =>
    new HttpFailure(413, 'REQUEST_TOO_LARGE', `The request exceeds ${limit} bytes.`);
  if (Number(request.headers['content-length']) > limit) throw tooLarge();
  const chunks: Buffer[] = [];
  let size = 0;
  // Keep the socket open to deliver a 413 when a chunked request crosses the bound.
  for await (const chunk of request.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > limit) throw tooLarge();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

export async function body(request: IncomingMessage, limit = MAX_BODY_BYTES): Promise<unknown> {
  const raw = await rawBody(request, limit);
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw));
  } catch {
    throw new HttpFailure(400, 'INVALID_JSON', 'The request body is not valid JSON.');
  }
}

export function errorResponse(error: unknown): { status: number; code: string; message: string } {
  if (error instanceof HttpFailure) return error;
  if (error instanceof z.ZodError) {
    const issue = error.issues[0];
    const field = issue?.path.join('.');
    return {
      status: 400,
      code: 'INVALID_REQUEST',
      message: field ? `Invalid request field ${field}.` : 'Invalid request parameters.',
    };
  }
  const value =
    error instanceof Error
      ? 'code' in error && typeof error.code === 'string' && error.code !== 'HARNESS_ERROR'
        ? error.code
        : error.message
      : '';
  const code = /^[A-Z][A-Z0-9_]{1,80}$/.test(value) ? value : 'CONTROL_ERROR';
  if (code === 'NOT_FOUND' || code.endsWith('_NOT_FOUND'))
    return { status: 404, code, message: 'The requested resource is unavailable.' };
  if (code === 'INVALID_SESSION_CURSOR' || code === 'INVALID_NAVIGATION_CURSOR')
    return { status: 400, code, message: 'The supplied page cursor is invalid.' };
  if (code === 'AMBIGUOUS_SESSION_NAME')
    return {
      status: 409,
      code,
      message: 'Several conversations have this title. Choose a session ID.',
    };
  if (code === 'ACTOR_STOPPED' || code === 'BACKPRESSURE' || code === 'DAEMON_STOPPING')
    return { status: 503, code, message: 'The controller is temporarily unavailable.' };
  // The private transport may carry paths, provider errors or credentials. Only allow stable codes out.
  if (code === 'CONTROL_ERROR' || code === 'HARNESS_ERROR')
    return { status: 500, code, message: 'The controller could not complete the request.' };
  return { status: 409, code, message: 'The controller declined the requested operation.' };
}

export function cursor(url: URL, parameter = 'after'): number {
  const values = url.searchParams.getAll(parameter);
  const value = values[0] ?? '0';
  if (values.length > 1 || !/^\d{1,16}$/.test(value) || !Number.isSafeInteger(Number(value)))
    throw new HttpFailure(400, 'INVALID_CURSOR', 'Provide one non-negative integer cursor.');
  return Number(value);
}
