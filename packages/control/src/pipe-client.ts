import { spawn } from 'node:child_process';
import { closeSync, constants, existsSync, fstatSync, openSync, readSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { resolve } from 'node:path';
import { z } from 'zod';
import { requestNativePipe, unprotectSecret } from '../../host/src/index.js';
import { authenticatedRequest, type EndpointIdentity } from './pipe-auth.js';
import { dataDirectoryHash, endpointPath } from './pipe-server.js';
import { notifyChangeListeners } from './change-listeners.js';
import { hasUnixControl, requestUnixControl } from './unix-control.js';
import { requestPreviewFrame } from './preview-channel.js';
import { ReadAssistantPreviewSchema } from '../../contracts/src/assistant-preview.js';

const EndpointSchema = z.strictObject({
  protocolVersion: z.literal(1),
  instanceId: z.string().uuid(),
  dataDirHash: z.string().regex(/^[a-f0-9]{64}$/),
  ownerEpoch: z.number().int().positive(),
  pipeName: z.string().regex(/^[A-Za-z0-9._-]{1,120}$/),
});
const WindowsEndpointSchema = EndpointSchema.extend({
  encryptedToken: z.string().min(16).max(16384),
});
const UnixEndpointSchema = EndpointSchema.extend({
  unixToken: z.string().regex(/^[A-Za-z0-9+/]{43}=$/),
});

function readEndpoint(path: string): unknown {
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  let bytes: Buffer | undefined;
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > 20000) throw new Error('INVALID_ENDPOINT_RECORD');
    if (hasUnixControl() && (info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0))
      throw new Error('UNSAFE_LOCAL_CONTROL_ENDPOINT');
    bytes = Buffer.alloc(info.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const read = readSync(fd, bytes, length, bytes.length - length, null);
      if (!read) break;
      length += read;
    }
    if (length !== info.size) throw new Error('INVALID_ENDPOINT_RECORD');
    return JSON.parse(bytes.toString('utf8', 0, length));
  } finally {
    bytes?.fill(0);
    closeSync(fd);
  }
}

export class PipeDaemonClient {
  private readonly listeners = new Set<() => void>();
  private readonly pending = new Set<Promise<unknown>>();
  private timer: NodeJS.Timeout | undefined;
  private polling = false;
  private cursor = -1;
  private closed = false;
  private previewPort?: number;
  private readonly previewAbort = new AbortController();
  private constructor(
    private readonly identity: EndpointIdentity,
    private readonly key: Buffer,
    private readonly transport: (bytes: Uint8Array) => Promise<Uint8Array>,
    readonly dataDir: string,
  ) {}

  static async connect(options: {
    nodePath: string;
    daemonPath: string;
    dataDir: string;
    start?: boolean;
  }): Promise<PipeDaemonClient> {
    const attempt = async (): Promise<PipeDaemonClient | undefined> => {
      const path = endpointPath(options.dataDir);
      if (!existsSync(path)) return undefined;
      let content: unknown;
      try {
        content = readEndpoint(path);
      } catch (error) {
        if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')
          return undefined;
        throw error;
      }
      const endpoint = (hasUnixControl() ? UnixEndpointSchema : WindowsEndpointSchema).parse(
        content,
      );
      if (endpoint.dataDirHash !== dataDirectoryHash(options.dataDir))
        throw new Error('ENDPOINT_DIRECTORY_MISMATCH');
      const { protocolVersion, instanceId, dataDirHash, ownerEpoch, pipeName } = endpoint;
      const key =
        'unixToken' in endpoint
          ? Buffer.from(endpoint.unixToken, 'base64')
          : Buffer.from(await unprotectSecret(Buffer.from(endpoint.encryptedToken, 'base64')));
      if (key.length !== 32) {
        key.fill(0);
        throw new Error('INVALID_ENDPOINT_KEY');
      }
      const transport =
        'unixToken' in endpoint
          ? (bytes: Uint8Array) => requestUnixControl(pipeName, bytes)
          : (bytes: Uint8Array) => requestNativePipe(pipeName, bytes, 15000);
      const client = new PipeDaemonClient(
        { protocolVersion, instanceId, dataDirHash, ownerEpoch },
        key,
        transport,
        resolve(options.dataDir),
      );
      try {
        const ping = await client.request<{ assistantPreviewPort?: number }>('ping');
        const port = ping.assistantPreviewPort;
        if (typeof port === 'number' && Number.isInteger(port) && port > 0 && port <= 65535)
          client.previewPort = port;
        return client;
      } catch (error) {
        key.fill(0);
        const code =
          typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : '';
        // Only authoritative missing/refused endpoints permit starting a replacement.
        if (code === 'ENOENT' || code === 'ECONNREFUSED') return undefined;
        throw error;
      }
    };
    const existing = await attempt();
    if (existing) return existing;
    if (options.start === false) throw new Error('DAEMON_NOT_RUNNING');
    const child = spawn(
      options.nodePath,
      [options.daemonPath, '--pipe', '--data-dir', options.dataDir],
      {
        detached: true,
        windowsHide: true,
        stdio: 'ignore',
      },
    );
    let spawnError: Error | undefined;
    child.once('error', (error) => {
      spawnError = error;
    });
    child.unref();
    const deadline = Date.now() + 15000;
    let processExitedAt: number | undefined;
    while (Date.now() < deadline) {
      if (spawnError) throw new Error('DAEMON_START_FAILED');
      const connected = await attempt();
      if (connected) return connected;
      if (child.exitCode !== null || child.signalCode !== null) {
        processExitedAt ??= Date.now();
        // A concurrent client may own the writer lease and still be publishing discovery.
        if (Date.now() - processExitedAt >= 2000)
          throw new Error('DAEMON_START_FAILED: inspect runtime and active owner');
      }
      await delay(100);
    }
    throw new Error('DAEMON_START_UNCONFIRMED: no restart attempted');
  }

  async request<T>(method: string, params?: unknown, requestId?: string): Promise<T> {
    if (this.closed) throw new Error('DAEMON_CLIENT_CLOSED');
    let transport = this.transport;
    let deferred = true;
    if (
      method === 'desktop.readAssistantPreview' &&
      params &&
      typeof params === 'object' &&
      'readerId' in params
    ) {
      const { readerId, release, waitMs, ...cursor } = ReadAssistantPreviewSchema.parse(params);
      const port = this.previewPort;
      if (port !== undefined) {
        const signal = AbortSignal.any([this.previewAbort.signal, AbortSignal.timeout(12_000)]);
        transport = (bytes) => requestPreviewFrame(port, bytes, signal);
        deferred = false;
      } else {
        if (release) return null as T;
        // Older daemons validate a strict request schema and do not support held reads.
        if (waitMs) await delay(Math.min(120, waitMs));
        params = cursor;
      }
    }
    const reply = authenticatedRequest<T>(
      this.key,
      this.identity,
      transport,
      method,
      params,
      requestId,
      deferred ? { responseMode: 'poll-v1' } : {},
    );
    this.pending.add(reply);
    try {
      return await reply;
    } finally {
      this.pending.delete(reply);
    }
  }

  onChange(callback: () => void): () => void {
    if (this.closed) return () => {};
    this.listeners.add(callback);
    this.timer ??= setInterval(() => {
      if (this.polling || this.closed) return;
      this.polling = true;
      void this.request<{ eventCursor: number }>('ping')
        .then((result) => {
          if (result.eventCursor === this.cursor) return;
          this.cursor = result.eventCursor;
          notifyChangeListeners(this.listeners);
        })
        .catch(() => {
          notifyChangeListeners(this.listeners);
        })
        .finally(() => {
          this.polling = false;
        });
    }, 750);
    return () => {
      this.listeners.delete(callback);
      if (!this.listeners.size && this.timer) {
        clearInterval(this.timer);
        this.timer = undefined;
      }
    };
  }

  async close(): Promise<void> {
    this.closed = true;
    this.previewAbort.abort();
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.listeners.clear();
    await Promise.allSettled(this.pending);
    this.key.fill(0);
  }

  async shutdown(): Promise<void> {
    await this.request('shutdown');
    await this.close();
  }
}
