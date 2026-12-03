import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { HoraeError } from '../../contracts/src/index.js';
import { notifyChangeListeners } from './change-listeners.js';

type Reply = {
  id?: string;
  attemptId?: string;
  supportsAttemptId?: boolean;
  event?: string;
  result?: unknown;
  error?: { code: string; message: string };
};

export interface StdioDaemonOptions {
  nodePath: string;
  daemonPath: string;
  dataDir: string;
  startupTimeoutMs?: number;
  requestTimeoutMs?: number;
  closeTimeoutMs?: number;
  terminationTimeoutMs?: number;
}

/** Trusted inherited stdio transport. It does not claim independent background persistence. */
export class StdioDaemonClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<
    string,
    {
      attemptId: string | undefined;
      resolve(value: unknown): void;
      reject(error: Error): void;
      timer: NodeJS.Timeout;
    }
  >();
  private readonly legacyUnconfirmed = new Set<string>();
  private readonly listeners = new Set<() => void>();
  private alive = true;
  private isReady = false;
  private supportsAttemptId = false;
  private closing = false;
  private hasExited = false;
  private closePromise: Promise<void> | undefined;
  private cleanupPromise: Promise<void> | undefined;
  private readonly requestTimeoutMs: number;
  private readonly closeTimeoutMs: number;
  private readonly terminationTimeoutMs: number;
  private readyResolve!: () => void;
  private readyReject!: (error: Error) => void;
  readonly ready: Promise<void>;
  private readonly exited: Promise<void>;

  constructor(options: StdioDaemonOptions) {
    const timeout = (value: number | undefined, fallback: number) => {
      const result = value ?? fallback;
      if (!Number.isSafeInteger(result) || result < 1 || result > 60_000)
        throw new Error('INVALID_DAEMON_TIMEOUT');
      return result;
    };
    const startupTimeoutMs = timeout(options.startupTimeoutMs, 15_000);
    this.requestTimeoutMs = timeout(options.requestTimeoutMs, 30_000);
    this.closeTimeoutMs = timeout(options.closeTimeoutMs, 5_000);
    this.terminationTimeoutMs = timeout(options.terminationTimeoutMs, 2_000);
    this.ready = new Promise((resolve, reject) => {
      this.readyResolve = resolve;
      this.readyReject = reject;
    });
    this.child = spawn(
      options.nodePath,
      [options.daemonPath, '--stdio', '--data-dir', options.dataDir],
      {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
    const startupTimeout = setTimeout(
      () => this.fail(new HoraeError('DAEMON_TIMEOUT', 'Daemon startup timed out')),
      startupTimeoutMs,
    );
    void this.ready.then(
      () => clearTimeout(startupTimeout),
      () => clearTimeout(startupTimeout),
    );
    const lines = createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    lines.on('line', (line) => {
      try {
        if (Buffer.byteLength(line) > 8 * 1024 * 1024) throw new Error('Oversized daemon message');
        const reply = JSON.parse(line) as Reply;
        if (!this.alive) return;
        if (reply.event === 'ready' && !this.isReady) {
          this.supportsAttemptId = reply.supportsAttemptId === true;
          this.isReady = true;
          this.readyResolve();
        }
        if (reply.event === 'changed') notifyChangeListeners(this.listeners);
        if (!reply.id) return;
        if (this.legacyUnconfirmed.delete(reply.id)) return;
        const waiting = this.pending.get(reply.id);
        if (!waiting || waiting.attemptId !== reply.attemptId) return;
        this.pending.delete(reply.id);
        clearTimeout(waiting.timer);
        if (reply.error) waiting.reject(new HoraeError(reply.error.code, reply.error.message));
        else waiting.resolve(reply.result);
      } catch {
        this.fail(new HoraeError('DAEMON_PROTOCOL_ERROR', 'Invalid response from local daemon'));
      }
    });
    // Never forward raw stderr to renderer; a provider error could contain request data.
    this.child.stderr.resume();
    this.child.stdin.on('error', () =>
      this.fail(
        new HoraeError(
          'RESULT_UNKNOWN',
          'Local request channel failed; released operation results may be unknown',
        ),
      ),
    );
    this.child.on('error', () =>
      this.fail(new HoraeError('DAEMON_UNAVAILABLE', 'Could not start local daemon')),
    );
    this.exited = new Promise((resolve) =>
      this.child.on('close', () => {
        this.hasExited = true;
        this.fail(new HoraeError('DAEMON_STOPPED', 'Local daemon stopped'));
        resolve();
      }),
    );
  }

  private fail(error: Error): void {
    this.alive = false;
    this.readyReject(error);
    for (const request of this.pending.values()) {
      clearTimeout(request.timer);
      request.reject(error);
    }
    this.pending.clear();
    this.legacyUnconfirmed.clear();
    this.listeners.clear();
    if (!this.hasExited) {
      // Startup/protocol failure owns this particular child; never leave it orphaned.
      void this.terminateOwned().catch(() => {});
    }
  }

  async request<T>(method: string, params?: unknown, requestId: string = randomUUID()): Promise<T> {
    if (this.closing) throw new HoraeError('DAEMON_CLOSING', 'Local daemon client is closing');
    await this.ready;
    if (this.closing) throw new HoraeError('DAEMON_CLOSING', 'Local daemon client is closing');
    return this.send<T>(method, params, requestId, this.requestTimeoutMs);
  }

  private send<T>(method: string, params: unknown, id: string, timeoutMs: number): Promise<T> {
    if (!this.alive) throw new HoraeError('DAEMON_STOPPED', 'Local daemon is unavailable');
    if (!this.closing && this.pending.size + this.legacyUnconfirmed.size >= 64)
      throw new HoraeError('BACKPRESSURE', 'Too many pending desktop requests');
    if (!id || id.length > 128)
      throw new HoraeError('INVALID_REQUEST_ID', 'Invalid local request identity');
    if (this.pending.has(id) || this.legacyUnconfirmed.has(id))
      throw new HoraeError(
        'REQUEST_IN_FLIGHT',
        'This request identity is still awaiting confirmation',
      );
    // Serialize before creating a pending entry so cyclic/oversized inputs cannot leak timers.
    const attemptId = this.supportsAttemptId ? randomUUID() : undefined;
    const line = `${JSON.stringify({ id, attemptId, method, params })}\n`;
    if (Buffer.byteLength(line) > 1024 * 1024)
      throw new HoraeError('REQUEST_TOO_LARGE', 'Local request exceeds the daemon envelope limit');
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        // A legacy peer only echoes the durable ID. Hold it until that reply arrives.
        if (!this.supportsAttemptId) this.legacyUnconfirmed.add(id);
        reject(
          new HoraeError(
            'RESULT_UNKNOWN',
            'Request confirmation timed out; refresh state before retrying',
          ),
        );
      }, timeoutMs);
      const waiting = {
        attemptId,
        resolve: (value: unknown) => resolve(value as T),
        reject,
        timer,
      };
      this.pending.set(id, waiting);
      this.child.stdin.write(line, (error) => {
        if (!error || this.pending.get(id) !== waiting) return;
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new HoraeError('RESULT_UNKNOWN', 'Request delivery could not be confirmed'));
      });
    });
  }

  onChange(callback: () => void): () => void {
    if (!this.alive || this.closing) return () => {};
    this.listeners.add(callback);
    return () => {
      this.listeners.delete(callback);
    };
  }

  async close(): Promise<void> {
    this.closePromise ??= this.closeOnce();
    return this.closePromise;
  }

  private waitForExit(timeoutMs: number): Promise<boolean> {
    if (this.hasExited) return Promise.resolve(true);
    return new Promise((resolveExit) => {
      const timer = setTimeout(() => resolveExit(false), Math.max(1, timeoutMs));
      void this.exited.then(() => {
        clearTimeout(timer);
        resolveExit(true);
      });
    });
  }

  private terminateOwned(): Promise<void> {
    this.cleanupPromise ??= (async () => {
      if (this.hasExited) return;
      this.child.stdin.destroy();
      // ChildProcess retains the spawned process handle. No PID search or unrelated tree kill.
      this.child.kill('SIGKILL');
      if (!(await this.waitForExit(this.terminationTimeoutMs))) {
        throw new HoraeError(
          'DAEMON_CLEANUP_UNCONFIRMED',
          'Owned daemon termination could not be confirmed',
        );
      }
    })();
    return this.cleanupPromise;
  }

  private async closeOnce(): Promise<void> {
    this.closing = true;
    this.listeners.clear();
    if (this.hasExited) return;
    if (!this.alive || !this.isReady) {
      this.fail(new HoraeError('DAEMON_CLIENT_CLOSED', 'Daemon startup or client was cancelled'));
      await this.terminateOwned();
      return;
    }
    const deadline = Date.now() + this.closeTimeoutMs;
    try {
      await this.send('close', undefined, randomUUID(), this.closeTimeoutMs);
      this.child.stdin.end();
      if (!(await this.waitForExit(deadline - Date.now())))
        throw new Error('Daemon acknowledged close but did not exit');
    } catch {
      const failure = new HoraeError(
        'DAEMON_CLOSE_UNCONFIRMED',
        'Graceful daemon close was not confirmed; owned process terminated, external effects require reconciliation',
      );
      this.fail(failure);
      await this.terminateOwned();
      throw failure;
    }
  }
}
