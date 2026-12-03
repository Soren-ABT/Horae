import { isDeepStrictEqual } from 'node:util';
import {
  BROWSER_LIMITS,
  BrowserSettleInputSchema,
  type BrowserCommandEnvelope,
  type BrowserToolCall,
  type BrowserToolResult,
} from '../../contracts/src/browser.js';

export interface BrowserExecutionInput {
  taskId: string;
  requestId: string;
  call: BrowserToolCall;
  origins: string[];
  authorizationVersion?: number;
}

/** The kernel-facing port: the runner awaits one result; the desktop host claims it. */
export interface BrowserExecutionPort {
  execute(input: BrowserExecutionInput): Promise<BrowserToolResult>;
}

interface Entry {
  envelope: BrowserCommandEnvelope;
  promise: Promise<BrowserToolResult>;
  resolve(result: BrowserToolResult): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
  state: 'QUEUED' | 'CLAIMED';
}

/**
 * One in-memory hand-off queue between the daemon runner and the desktop host.
 *
 * The kernel releases a browser command, the runner awaits it, and the Electron
 * main process claims it with a long-poll. Keeping the queue in the daemon
 * process (not the state actor) means a slow page never blocks kernel messages.
 * A daemon restart loses the queue; the recovered tool request is marked
 * UNKNOWN by the existing recovery path, which is the honest outcome.
 */
export class BrowserQueue implements BrowserExecutionPort {
  private readonly entries = new Map<string, Entry>();
  private readonly waiters = new Set<() => void>();
  private closed = false;

  execute(input: BrowserExecutionInput): Promise<BrowserToolResult> {
    return this.enqueue(input);
  }

  enqueue(input: BrowserExecutionInput): Promise<BrowserToolResult> {
    if (this.closed) return Promise.reject(new Error('BROWSER_HOST_UNAVAILABLE'));
    const existing = this.entries.get(input.requestId);
    if (existing) {
      const saved = existing.envelope;
      if (
        saved.taskId !== input.taskId ||
        saved.authorizationVersion !== input.authorizationVersion ||
        !isDeepStrictEqual(saved.call, input.call) ||
        !isDeepStrictEqual(saved.origins, input.origins)
      )
        return Promise.reject(new Error('BROWSER_REQUEST_CONFLICT'));
      return existing.promise;
    }
    let resolve!: (result: BrowserToolResult) => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<BrowserToolResult>((accept, decline) => {
      resolve = accept;
      reject = decline;
    });
    const deadline = Date.now() + BROWSER_LIMITS.resultTimeoutMs;
    const timer = setTimeout(() => {
      const entry = this.entries.get(input.requestId);
      if (!entry) return;
      this.entries.delete(input.requestId);
      entry.reject(new Error('BROWSER_HOST_TIMEOUT: the browser window did not answer'));
      this.wake();
    }, BROWSER_LIMITS.resultTimeoutMs);
    const entry: Entry = {
      envelope: {
        id: input.requestId,
        taskId: input.taskId,
        call: structuredClone(input.call),
        origins: [...input.origins],
        ...(input.authorizationVersion !== undefined
          ? { authorizationVersion: input.authorizationVersion }
          : {}),
        deadlineAt: new Date(deadline).toISOString(),
      },
      promise,
      resolve,
      reject,
      timer,
      state: 'QUEUED',
    };
    this.entries.set(input.requestId, entry);
    this.wake();
    return promise;
  }

  /**
   * Claim one queued command, waiting at most waitMs for work to appear.
   *
   * The desktop host keeps exactly one claim in flight. A second host would see
   * a different command or none, never the same command twice.
   */
  async claim(waitMs: number): Promise<BrowserCommandEnvelope | null> {
    if (this.closed) throw new Error('BROWSER_HOST_CLOSED');
    const immediate = this.take();
    if (immediate) return immediate;
    if (waitMs <= 0) return null;
    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.waiters.delete(done);
        resolve();
      };
      const timer = setTimeout(done, waitMs);
      this.waiters.add(done);
    });
    return this.take();
  }

  settle(input: unknown): boolean {
    const parsed = BrowserSettleInputSchema.parse(input);
    const entry = this.entries.get(parsed.id);
    if (
      !entry ||
      entry.state !== 'CLAIMED' ||
      entry.envelope.taskId !== parsed.taskId ||
      entry.envelope.call.arguments.command !== parsed.result.command ||
      Date.parse(entry.envelope.deadlineAt) <= Date.now()
    )
      return false;
    clearTimeout(entry.timer);
    this.entries.delete(parsed.id);
    entry.resolve(parsed.result);
    this.wake();
    return true;
  }

  close(reason = 'BROWSER_HOST_CLOSED'): void {
    this.closed = true;
    for (const entry of this.entries.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
    }
    this.entries.clear();
    this.wake();
  }

  pending(): number {
    return this.entries.size;
  }

  private take(): BrowserCommandEnvelope | null {
    for (const [id, entry] of this.entries) {
      if (entry.state !== 'QUEUED') continue;
      if (Date.parse(entry.envelope.deadlineAt) <= Date.now()) {
        clearTimeout(entry.timer);
        this.entries.delete(id);
        entry.reject(new Error('BROWSER_HOST_TIMEOUT: the browser window did not answer'));
        continue;
      }
      entry.state = 'CLAIMED';
      return structuredClone(entry.envelope);
    }
    return null;
  }

  private wake(): void {
    for (const waiter of [...this.waiters]) waiter();
  }
}
