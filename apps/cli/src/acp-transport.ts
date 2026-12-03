import { randomUUID } from 'node:crypto';
import type { Readable, Writable } from 'node:stream';
import { VIDEO_UPLOAD_LIMIT } from '../../../packages/contracts/src/video.js';

const MAX_FRAME_BYTES = VIDEO_UPLOAD_LIMIT + 192 * 1024;
const MAX_IN_FLIGHT = 32;
const decoder = new TextDecoder('utf-8', { fatal: true });
type Id = string | number;
type Handler = (method: string, params: unknown, signal: AbortSignal) => Promise<unknown>;

export class AcpError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

export function invalidParams(message: string): never {
  throw new AcpError(-32602, message);
}

function record(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === 'object' && value !== null && !Array.isArray(value))
    return value as Record<string, unknown>;
}

export function acpParams(value: unknown): Record<string, unknown> {
  return record(value) ?? invalidParams('Expected an object in params.');
}

function rpcId(value: unknown): value is Id {
  return (
    (typeof value === 'string' && value.length <= 128) ||
    (typeof value === 'number' && Number.isSafeInteger(value))
  );
}

export class AcpTransport {
  private readonly lifetime = new AbortController();
  private readonly inbound = new Set<Id>();
  private readonly outbound = new Map<Id, (response: Record<string, unknown>) => void>();

  constructor(private readonly output: Writable) {}

  async serve(input: Readable, dispatch: Handler): Promise<void> {
    let line = Buffer.alloc(0);
    let discard = false;
    const disconnect = () => {
      this.lifetime.abort();
      input.destroy();
    };
    this.output.once('error', disconnect);
    this.output.once('close', disconnect);
    try {
      for await (const chunk of input) {
        const bytes: Buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
        let start = 0;
        while (start < bytes.length) {
          const end = bytes.indexOf(10, start);
          const part = bytes.subarray(start, end < 0 ? bytes.length : end);
          if (!discard && line.length + part.length > MAX_FRAME_BYTES) {
            discard = true;
            line = Buffer.alloc(0);
            await this.error(null, new AcpError(-32700, 'ACP frame exceeds its byte limit.'));
          }
          if (!discard) line = Buffer.concat([line, part]);
          if (end < 0) break;
          if (line.length) this.receive(line, dispatch);
          line = Buffer.alloc(0);
          discard = false;
          start = end + 1;
        }
      }
    } finally {
      this.lifetime.abort();
    }
  }

  notify(method: string, params: unknown): Promise<void> {
    return this.write({ method, params });
  }

  async request(method: string, params: unknown, signal: AbortSignal): Promise<unknown> {
    const combined = AbortSignal.any([signal, this.lifetime.signal]);
    combined.throwIfAborted();
    const id = randomUUID();
    let abort: () => void = () => {};
    return new Promise((resolve, reject) => {
      abort = () => reject(combined.reason);
      combined.addEventListener('abort', abort, { once: true });
      this.outbound.set(id, (message) => {
        if ('error' in message) reject(new AcpError(-32000, 'ACP client declined the request.'));
        else resolve(message.result);
      });
      void this.write({ id, method, params }).catch(reject);
    }).finally(() => {
      combined.removeEventListener('abort', abort);
      this.outbound.delete(id);
    });
  }

  private receive(line: Buffer, dispatch: Handler): void {
    let message;
    try {
      message = record(JSON.parse(decoder.decode(line)));
    } catch {
      void this.error(null, new AcpError(-32700, 'Invalid ACP JSON.')).catch(() => {});
      return;
    }
    if (!message || message.jsonrpc !== '2.0') {
      void this.error(null, new AcpError(-32600, 'Invalid JSON-RPC request.')).catch(() => {});
      return;
    }
    const { id, method, params } = message;
    if (typeof method !== 'string') {
      if (rpcId(id)) this.outbound.get(id)?.(message);
      return;
    }
    if (id === undefined) {
      void Promise.resolve(dispatch(method, params, this.lifetime.signal)).catch(() => {});
      return;
    }
    if (!rpcId(id) || this.inbound.has(id) || this.inbound.size >= MAX_IN_FLIGHT) {
      void this.error(
        rpcId(id) ? id : null,
        new AcpError(-32600, 'Invalid or busy request ID.'),
      ).catch(() => {});
      return;
    }
    this.inbound.add(id);
    void dispatch(method, params, this.lifetime.signal)
      .then((result) => this.write({ id, result }))
      .catch((error: unknown) => this.error(id, error))
      .catch(() => {})
      .finally(() => this.inbound.delete(id));
  }

  private error(id: Id | null, error: unknown): Promise<void> {
    const visible =
      error instanceof AcpError ? error : new AcpError(-32000, 'Horae runtime error.');
    const detail = record(error)?.code;
    return this.write({
      id,
      error: {
        code: visible.code,
        message: visible.message,
        ...(typeof detail === 'string' &&
          /^[A-Z][A-Z0-9_]{2,95}$/u.test(detail) && {
            data: { horaeCode: detail },
          }),
      },
    });
  }

  private write(message: Record<string, unknown>): Promise<void> {
    return new Promise((resolve, reject) => {
      this.lifetime.signal.throwIfAborted();
      this.output.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n', (error) =>
        error ? reject(error) : resolve(),
      );
    });
  }
}
