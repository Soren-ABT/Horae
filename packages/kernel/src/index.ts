import { randomUUID } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { reapExitedThreadProducerPins } from '../../storage/src/index.js';
import { reapExitedThreadPublicationClaims } from '../../workspaces/src/publication.js';
import { HoraeError } from '../../contracts/src/index.js';
import type { TaskView } from './engine.js';
export type { TaskView } from './engine.js';

type Pending = { resolve: (value: unknown) => void; reject: (reason: Error) => void };

function notifyStopped(listener: (reason: Error) => void, reason: Error) {
  try {
    listener(reason);
  } catch {
    /* One observer cannot prevent the others from completing teardown. */
  }
}

export class KernelClient {
  private pending = new Map<string, Pending>();
  private closed = false;
  private closePromise: Promise<void> | undefined;
  private stopped: Error | undefined;
  private terminalFailure: Error | undefined;
  private producerCleanupError: Error | undefined;
  private stopListeners = new Set<(reason: Error) => void>();
  private eventListeners = new Set<(sequence: number) => void>();
  private constructor(
    private readonly worker: Worker,
    dataDir: string,
  ) {
    const producerThreadId = worker.threadId;
    worker.on(
      'message',
      (message: {
        id?: string;
        eventSequence?: number;
        result?: unknown;
        error?: { code: string; message: string };
      }) => {
        if (message.eventSequence !== undefined) {
          for (const listener of this.eventListeners) {
            try {
              listener(message.eventSequence);
            } catch {
              /* A scheduling observer cannot affect the actor. */
            }
          }
          return;
        }
        if (!message.id) return;
        const pending = this.pending.get(message.id);
        if (!pending) return;
        this.pending.delete(message.id);
        if (message.error)
          pending.reject(new HoraeError(message.error.code, message.error.message));
        else pending.resolve(message.result);
      },
    );
    const fail = (error: Error) => {
      this.closed = true;
      for (const request of this.pending.values()) request.reject(error);
      this.pending.clear();
    };
    worker.on('error', (error) => {
      this.terminalFailure = error;
      fail(error);
    });
    worker.on('exit', (code) => {
      try {
        reapExitedThreadProducerPins(dataDir, producerThreadId);
        reapExitedThreadPublicationClaims(producerThreadId);
      } catch (error) {
        this.producerCleanupError = error instanceof Error ? error : new Error(String(error));
        this.terminalFailure ??= this.producerCleanupError;
      }
      const reason =
        this.terminalFailure ?? new HoraeError('ACTOR_STOPPED', `State actor exited (${code})`);
      if (!this.closePromise) this.terminalFailure ??= reason;
      fail(reason);
      this.stopped = reason;
      for (const listener of this.stopListeners) notifyStopped(listener, reason);
      this.stopListeners.clear();
      this.eventListeners.clear();
    });
  }

  /** Observe new durable event sequences while the worker is running. */
  onEvents(callback: (sequence: number) => void): () => void {
    if (this.closed || this.closePromise) return () => {};
    this.eventListeners.add(callback);
    return () => this.eventListeners.delete(callback);
  }

  /** Signals an observed Worker exit, never a timeout or a failed business command. */
  onStopped(callback: (reason: Error) => void): () => void {
    const stopped = this.stopped;
    if (stopped) {
      let subscribed = true;
      queueMicrotask(() => {
        if (subscribed) notifyStopped(callback, stopped);
      });
      return () => {
        subscribed = false;
      };
    }
    this.stopListeners.add(callback);
    return () => {
      this.stopListeners.delete(callback);
    };
  }

  static async open(dataDir: string, options: { leaseMs?: number } = {}): Promise<KernelClient> {
    const worker = new Worker(new URL('./worker.js', import.meta.url), {
      workerData: { dataDir, leaseMs: options.leaseMs ?? 10000 },
    });
    const client = new KernelClient(worker, dataDir);
    try {
      await client.request('ready');
      return client;
    } catch (error) {
      await worker.terminate();
      throw error;
    }
  }

  request<T = unknown>(kind: string, payload?: unknown): Promise<T> {
    if (this.closed || this.closePromise)
      return Promise.reject(
        new HoraeError(
          'ACTOR_STOPPED',
          'State actor is closed',
          undefined,
          this.terminalFailure ? { cause: this.terminalFailure } : undefined,
        ),
      );
    if (this.pending.size >= 256)
      return Promise.reject(new HoraeError('BACKPRESSURE', 'State actor queue is full'));
    return this.post<T>(kind, payload);
  }

  private post<T>(kind: string, payload?: unknown): Promise<T> {
    const id = randomUUID();
    return new Promise<T>((resolve, reject) => {
      // A non-cloneable payload throws synchronously. Only delivered requests own a slot.
      this.worker.postMessage({ id, kind, payload });
      this.pending.set(id, { resolve: (value) => resolve(value as T), reject });
    });
  }

  command(command: unknown): Promise<TaskView> {
    return this.request('command', command);
  }
  view(taskId: string): Promise<TaskView> {
    return this.request('view', taskId);
  }
  list(): Promise<TaskView[]> {
    return this.request('list');
  }
  putArtifact(content: string): Promise<{ hash: string; size: number }> {
    return this.request('artifact.put', content);
  }
  events(taskId?: string, after = 0): Promise<unknown[]> {
    return this.request('events', { taskId, after });
  }
  info(): Promise<{ node: string; sqlite: string; ownerEpoch: number; protocolVersion: number }> {
    return this.request('info');
  }
  backup(destination: string): Promise<unknown> {
    return this.request('backup', destination);
  }
  close(): Promise<void> {
    return (this.closePromise ??= this.closeWorker());
  }

  private async closeWorker(): Promise<void> {
    try {
      // The worker processes messages in order. The close barrier has its own slot.
      if (!this.closed) await this.post('close');
    } finally {
      this.closed = true;
      await this.worker.terminate();
    }
    if (this.producerCleanupError) throw this.producerCleanupError;
  }
}

export function command(type: string, payload: unknown, id = randomUUID()): unknown {
  return { id, protocolVersion: 1, type, payload };
}
