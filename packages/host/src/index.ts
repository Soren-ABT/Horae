import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync } from 'node:fs';
import { connect } from 'node:net';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
export * from './documents.js';

export const MAX_NATIVE_FRAME_BYTES = 4_194_304;
const MAX_SECRET_BYTES = 65_536;
export interface HostOptions {
  helperPath?: string;
}

function helperPath(options: HostOptions): string {
  if (options.helperPath) return resolve(options.helperPath);
  const candidates = [
    fileURLToPath(
      new URL('../../../../native/host/target/release/horae-host.exe', import.meta.url),
    ),
    fileURLToPath(new URL('../../../native/host/target/release/horae-host.exe', import.meta.url)),
  ];
  return candidates.find(existsSync) ?? candidates[0]!;
}

export function hostCapabilities(options: HostOptions = {}) {
  const path = helperPath(options);
  const available = process.platform === 'win32' && existsSync(path);
  return {
    platform: process.platform,
    available,
    helperPath: path,
    dpapi: available,
    namedPipe: available,
    projectImport: available,
    ...(available ? {} : { error: 'WINDOWS_HOST_UNAVAILABLE' }),
  };
}

export interface NativeProjectEntry {
  name: string;
  attributes: number;
  size: number;
}
export interface NativeProjectFile {
  bytes: Uint8Array;
  volume: number;
  fileId: string;
}
export class NativeProjectError extends Error {
  readonly code = 'PROJECT_NATIVE_ERROR';
  constructor(readonly nativeCode: number) {
    super(`PROJECT_NATIVE_ERROR:${nativeCode}`);
  }
}

/** Trusted importer only. A persistent native process pins the root; models never receive it. */
export class NativeProjectSession {
  private pending:
    | {
        resolve: (bytes: Buffer) => void;
        reject: (error: Error) => void;
        timer: ReturnType<typeof setTimeout>;
      }
    | undefined;
  private buffer = Buffer.alloc(0);
  private closed = false;
  private readonly exited: Promise<void>;
  private constructor(private readonly child: ChildProcessWithoutNullStreams) {
    this.exited = new Promise((resolve) => child.once('close', () => resolve()));
    child.stdin.on('error', () => {});
    child.on('error', (error) => this.fail(error));
    child.on('close', (code) =>
      this.fail(
        this.buffer.length === 5 && this.buffer[0] === 1
          ? new NativeProjectError(this.buffer.readUInt32LE(1))
          : new Error(`PROJECT_HOST_EXIT:${code}`),
      ),
    );
    child.stdout.on('data', (bytes: Buffer) => {
      this.buffer = Buffer.concat([this.buffer, bytes]);
      if (this.buffer.length > MAX_NATIVE_FRAME_BYTES + 4) {
        this.fail(new Error('PROJECT_HOST_FRAME_LIMIT'));
        return;
      }
      if (this.buffer.length < 4) return;
      const size = this.buffer.readUInt32LE(0);
      if (size < 1 || size > MAX_NATIVE_FRAME_BYTES) {
        this.fail(new Error('PROJECT_HOST_PROTOCOL'));
        return;
      }
      if (this.buffer.length < size + 4) return;
      if (this.buffer.length !== size + 4 || !this.pending) {
        this.fail(new Error('PROJECT_HOST_PROTOCOL'));
        return;
      }
      const value = this.buffer.subarray(4);
      this.buffer = Buffer.alloc(0);
      const pending = this.pending;
      this.pending = undefined;
      clearTimeout(pending.timer);
      if (value[0] === 1 && value.length === 5)
        pending.reject(new NativeProjectError(value.readUInt32LE(1)));
      else if (value[0] !== 0) {
        pending.reject(new Error('PROJECT_HOST_PROTOCOL'));
        this.fail(new Error('PROJECT_HOST_PROTOCOL'));
      } else pending.resolve(value);
    });
  }
  private fail(error: Error) {
    if (this.pending) {
      clearTimeout(this.pending.timer);
      this.pending.reject(error);
      this.pending = undefined;
    }
    this.close();
  }
  private wait(): Promise<Buffer> {
    if (this.closed) return Promise.reject(new Error('PROJECT_HOST_CLOSED'));
    if (this.pending) return Promise.reject(new Error('PROJECT_HOST_CONCURRENT_REQUEST'));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.fail(new Error('PROJECT_HOST_TIMEOUT')), 30000);
      this.pending = { resolve, reject, timer };
    });
  }
  static async open(rootPath: string, options: HostOptions = {}): Promise<NativeProjectSession> {
    if (
      !/^[a-z]:\\/i.test(rootPath) ||
      rootPath.length < 4 ||
      rootPath.length >= 4096 ||
      rootPath.includes('\0')
    )
      throw new Error('INVALID_PROJECT_ROOT');
    const session = new NativeProjectSession(launch(options));
    const ready = session.wait();
    const path = Buffer.from(rootPath, 'utf16le');
    const header = Buffer.alloc(5);
    header[0] = 73;
    header.writeUInt32LE(path.length / 2, 1);
    session.child.stdin.write(Buffer.concat([header, path]));
    try {
      const value = await ready;
      if (value.length !== 2 || value[1] !== 1) throw new Error('PROJECT_HOST_PROTOCOL');
      return session;
    } catch (error) {
      await session.closeAndWait();
      throw error;
    }
  }
  private async request(opcode: number, path: string): Promise<Buffer> {
    if (this.closed) throw new Error('PROJECT_HOST_CLOSED');
    if (this.pending) throw new Error('PROJECT_HOST_CONCURRENT_REQUEST');
    if (path.length > 1024) throw new Error('INVALID_PROJECT_PATH');
    const bytes = Buffer.from(path, 'utf16le');
    const body = Buffer.alloc(3 + bytes.length);
    body[0] = opcode;
    body.writeUInt16LE(bytes.length / 2, 1);
    bytes.copy(body, 3);
    const result = this.wait();
    this.child.stdin.write(frame(body));
    return result;
  }
  async list(path = ''): Promise<NativeProjectEntry[]> {
    const result = await this.request(76, path);
    if (result.length < 5) throw new Error('PROJECT_HOST_PROTOCOL');
    const count = result.readUInt32LE(1);
    if (count > 20000) throw new Error('PROJECT_ENTRY_LIMIT');
    const entries: NativeProjectEntry[] = [];
    let offset = 5;
    for (let i = 0; i < count; i++) {
      if (offset + 2 > result.length) throw new Error('PROJECT_HOST_PROTOCOL');
      const size = result.readUInt16LE(offset) * 2;
      offset += 2;
      if (size < 2 || size > 510 || offset + size + 12 > result.length)
        throw new Error('PROJECT_HOST_PROTOCOL');
      const name = result.subarray(offset, offset + size).toString('utf16le');
      offset += size;
      const fileSize = result.readBigUInt64LE(offset + 4);
      entries.push({
        name,
        attributes: result.readUInt32LE(offset),
        size:
          fileSize > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(fileSize),
      });
      offset += 12;
    }
    if (offset !== result.length) throw new Error('PROJECT_HOST_PROTOCOL');
    return entries;
  }
  async read(path: string): Promise<NativeProjectFile> {
    const result = await this.request(82, path);
    if (result.length < 17 || result.readUInt32LE(1) !== result.length - 17)
      throw new Error('PROJECT_HOST_PROTOCOL');
    return {
      bytes: Uint8Array.from(result.subarray(17)),
      volume: result.readUInt32LE(5),
      fileId:
        result.readUInt32LE(9).toString(16).padStart(8, '0') +
        result.readUInt32LE(13).toString(16).padStart(8, '0'),
    };
  }
  close(): Promise<void> {
    if (this.closed) return this.exited;
    this.closed = true;
    if (this.pending) {
      clearTimeout(this.pending.timer);
      this.pending.reject(new Error('PROJECT_HOST_CLOSED'));
      this.pending = undefined;
    }
    this.child.stdin.destroy();
    this.child.kill();
    return this.exited;
  }
  /** Surface a shutdown deadline if release of the project root cannot be confirmed. */
  async closeAndWait(timeoutMs = 5000): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.close(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('PROJECT_HOST_CLOSE_TIMEOUT')), timeoutMs);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
}

function launch(options: HostOptions): ChildProcessWithoutNullStreams {
  const capabilities = hostCapabilities(options);
  if (!capabilities.available) throw new Error('WINDOWS_HOST_UNAVAILABLE: build native/host first');
  return spawn(capabilities.helperPath, [], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
}

function crypt(opcode: 'P' | 'U', bytes: Uint8Array, options: HostOptions): Promise<Uint8Array> {
  if (bytes.byteLength === 0 || bytes.byteLength >= MAX_SECRET_BYTES)
    return Promise.reject(new Error('INVALID_SECRET_LENGTH'));
  return new Promise((resolveResult, reject) => {
    const child = launch(options);
    const chunks: Buffer[] = [];
    let total = 0;
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('HOST_TIMEOUT'));
    }, 10_000);
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.stdin.on('error', () => {}); // Exit supplies the bounded native error, never secret input.
    child.stdout.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_SECRET_BYTES + 1024) {
        child.kill();
        reject(new Error('HOST_RESPONSE_TOO_LARGE'));
        return;
      }
      chunks.push(chunk);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      const response = Buffer.concat(chunks);
      if (code !== 0 || response[0] !== 0 || response.length < 5) {
        const status = response.length >= 5 && response[0] === 1 ? response.readUInt32LE(1) : code;
        response.fill(0);
        reject(new Error(`WINDOWS_CREDENTIAL_ERROR:${status}`));
        return;
      }
      if (response.readUInt32LE(1) !== response.length - 5) {
        response.fill(0);
        reject(new Error('INVALID_HOST_RESPONSE'));
        return;
      }
      const result = Uint8Array.from(response.subarray(5));
      response.fill(0);
      for (const chunk of chunks) chunk.fill(0);
      resolveResult(result);
    });
    child.stdin.write(opcode);
    child.stdin.end(bytes);
  });
}

/** DPAPI CurrentUser, noninteractive. Same-user malicious processes remain outside this boundary. */
export function protectSecret(bytes: Uint8Array, options: HostOptions = {}): Promise<Uint8Array> {
  return crypt('P', bytes, options);
}
export function unprotectSecret(bytes: Uint8Array, options: HostOptions = {}): Promise<Uint8Array> {
  return crypt('U', bytes, options);
}

function validateName(name: string): void {
  if (!/^[A-Za-z0-9._-]{1,120}$/.test(name)) throw new Error('INVALID_PIPE_NAME');
}
function frame(bytes: Uint8Array): Buffer {
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_NATIVE_FRAME_BYTES)
    throw new Error('INVALID_FRAME_LENGTH');
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32LE(bytes.byteLength);
  return Buffer.concat([header, bytes]);
}

export interface NativePipeOptions extends HostOptions {
  name: string;
  onRequest: (request: Uint8Array) => Promise<Uint8Array>;
  onError?: (error: Error) => void;
}

/** OS boundary only. Callers MUST authenticate requests and replies in the handler. */
export class NativePipeServer {
  private closed = false;
  private constructor(private readonly child: ChildProcessWithoutNullStreams) {}

  static open(options: NativePipeOptions): Promise<NativePipeServer> {
    validateName(options.name);
    return new Promise((resolveServer, reject) => {
      const child = launch(options);
      const server = new NativePipeServer(child);
      let ready = false;
      let pending = Buffer.alloc(0);
      let handling = false;
      const timeout = setTimeout(() => {
        child.kill();
        reject(new Error('HOST_START_TIMEOUT'));
      }, 10_000);
      const fail = (error: Error) => {
        clearTimeout(timeout);
        if (!ready) reject(error);
        else if (!server.closed) options.onError?.(error);
      };
      child.once('error', fail);
      child.stdin.on('error', (error) => {
        if (!server.closed) fail(error);
      });
      child.once('close', (code) => {
        const status = pending.length === 5 && pending[0] === 1 ? pending.readUInt32LE(1) : code;
        fail(new Error(`NATIVE_PIPE_EXIT:${status}`));
      });
      child.stdout.on('data', (chunk: Buffer) => {
        pending = Buffer.concat([pending, chunk]);
        if (pending.length > MAX_NATIVE_FRAME_BYTES + 4) {
          child.kill();
          fail(new Error('HOST_FRAME_TOO_LARGE'));
          return;
        }
        while (pending.length >= 4) {
          const size = pending.readUInt32LE(0);
          if (size === 0 || size > MAX_NATIVE_FRAME_BYTES) {
            child.kill();
            fail(new Error('INVALID_HOST_FRAME'));
            return;
          }
          if (pending.length < size + 4) break;
          const payload = Uint8Array.from(pending.subarray(4, size + 4));
          pending = pending.subarray(size + 4);
          if (!ready) {
            if (Buffer.from(payload).toString() !== 'READY') {
              child.kill();
              fail(new Error('INVALID_HOST_READY'));
              return;
            }
            ready = true;
            clearTimeout(timeout);
            resolveServer(server);
          } else {
            if (handling) {
              child.kill();
              fail(new Error('HOST_CONCURRENT_FRAME'));
              return;
            }
            handling = true;
            options
              .onRequest(payload)
              .then((response) => {
                if (!server.closed) child.stdin.write(frame(response));
              })
              .catch((error: unknown) => {
                child.kill();
                fail(error instanceof Error ? error : new Error('HOST_HANDLER_FAILED'));
              })
              .finally(() => {
                handling = false;
              });
          }
        }
      });
      const name = Buffer.from(options.name, 'ascii');
      const header = Buffer.alloc(7);
      header[0] = 'S'.charCodeAt(0);
      header.writeUInt32LE(process.pid, 1);
      header.writeUInt16LE(name.length, 5);
      child.stdin.write(Buffer.concat([header, name]));
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.child.exitCode !== null || this.child.signalCode !== null) return;
    await new Promise<void>((resolveClosed) => {
      this.child.once('close', () => resolveClosed());
      this.child.kill();
    });
  }
}

/** One framed RPC per connection; both directions remain unauthenticated bytes at this layer. */
export function requestNativePipe(
  name: string,
  payload: Uint8Array,
  timeoutMs = 10_000,
): Promise<Uint8Array> {
  validateName(name);
  const request = frame(payload);
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000)
    throw new Error('INVALID_PIPE_TIMEOUT');
  const deadline = Date.now() + timeoutMs;
  return (async () => {
    while (true) {
      try {
        return await pipeAttempt(name, request, Math.max(1, deadline - Date.now()));
      } catch (error) {
        const code = error as { code?: string; beforeConnect?: boolean };
        // Retry only a refused connection: no request bytes have been released.
        if (!code.beforeConnect || code.code !== 'EBUSY' || Date.now() + 15 >= deadline)
          throw error;
        await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, 15));
      }
    }
  })();
}

function pipeAttempt(name: string, request: Buffer, timeoutMs: number): Promise<Uint8Array> {
  return new Promise((resolveResponse, reject) => {
    const socket = connect(`\\\\.\\pipe\\${name}`);
    const header = Buffer.allocUnsafe(4);
    let headerBytes = 0,
      received = 0;
    let payload: Uint8Array | undefined;
    let complete = false;
    let connected = false;
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error('PIPE_TIMEOUT'));
    }, timeoutMs);
    socket.once('connect', () => {
      connected = true;
      socket.write(request);
    });
    socket.on('data', (chunk: Buffer) => {
      let offset = 0;
      if (!payload) {
        offset = chunk.copy(header, headerBytes, 0, Math.min(chunk.length, 4 - headerBytes));
        headerBytes += offset;
        if (headerBytes < 4) return;
        const size = header.readUInt32LE(0);
        if (size === 0 || size > MAX_NATIVE_FRAME_BYTES) {
          socket.destroy();
          reject(new Error('INVALID_PIPE_FRAME'));
          return;
        }
        payload = new Uint8Array(size);
      }
      if (chunk.length - offset > payload.length - received) {
        socket.destroy();
        reject(new Error('INVALID_PIPE_FRAME'));
        return;
      }
      payload.set(chunk.subarray(offset), received);
      received += chunk.length - offset;
      if (received === payload.length) {
        complete = true;
        clearTimeout(timer);
        socket.end(Buffer.from([0]));
        resolveResponse(payload);
      }
    });
    socket.once('error', (error) => {
      Object.assign(error, { beforeConnect: !connected });
      reject(error);
    });
    socket.once('close', () => {
      clearTimeout(timer);
      if (!complete) reject(new Error('PIPE_CLOSED_WITHOUT_RESULT'));
    });
  });
}
