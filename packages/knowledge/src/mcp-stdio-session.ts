import type { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

export type McpStdioLaunch = ConstructorParameters<typeof StdioClientTransport>[0];

/** SDK v2 negotiates through this instance. Capture its pid even when close races start. */
class ObservedStdioTransport extends StdioClientTransport {
  startedPid: number | null = null;
  override async start(): Promise<void> {
    const starting = super.start();
    this.startedPid = this.pid;
    await starting;
  }
}

async function deadline<T>(promise: Promise<T>, ms: number, error: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(error)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function waitForExit(pid: number | null, error: string): Promise<void> {
  if (pid === null) return;
  const until = Date.now() + 1_500;
  for (;;) {
    try {
      process.kill(pid, 0);
    } catch (failure) {
      if ((failure as NodeJS.ErrnoException).code === 'ESRCH') return;
      throw new Error(error);
    }
    if (Date.now() >= until) throw new Error(error);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** Runs one bounded stdio session. The caller supplies the grant and its protocol profile. */
export async function withMcpStdioSession<T>(
  client: Client,
  launch: McpStdioLaunch,
  options: {
    signal?: AbortSignal;
    requestMs: number;
    lifetimeMs: number;
    domain: 'KNOWLEDGE' | 'MCP';
  },
  action: (client: Client, signal: AbortSignal) => Promise<T>,
): Promise<T> {
  options.signal?.throwIfAborted();
  const transport = new ObservedStdioTransport(launch);
  transport.stderr?.on('data', () => {});
  const lifetime = new AbortController();
  const expired = options.domain + '_SERVICE_TIMEOUT';
  const closeTimeout = options.domain + '_PROCESS_CLOSE_TIMEOUT';
  const timer = setTimeout(() => lifetime.abort(new Error(expired)), options.lifetimeMs);
  const signal = options.signal
    ? AbortSignal.any([options.signal, lifetime.signal])
    : lifetime.signal;
  let stopping: Promise<void> | undefined;
  const stop = () => (stopping ??= transport.close());
  // Closing this transport also stops a negotiation probe that has not attached its request signal.
  const abort = () => {
    void stop().catch(() => {});
  };
  signal.addEventListener('abort', abort, { once: true });
  try {
    signal.throwIfAborted();
    await deadline(
      client.connect(transport, {
        signal,
        timeout: options.requestMs,
        maxTotalTimeout: options.requestMs,
      }),
      options.requestMs + 1_000,
      options.domain + '_SERVICE_CONNECT_TIMEOUT',
    );
    signal.throwIfAborted();
    return await deadline(action(client, signal), options.lifetimeMs, expired);
  } catch (error) {
    signal.throwIfAborted();
    throw error;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', abort);
    lifetime.abort();
    try {
      await deadline(stop(), 6_000, closeTimeout);
      await deadline(client.close(), 6_000, closeTimeout);
      await waitForExit(
        transport.startedPid ?? transport.pid,
        options.domain + '_PROCESS_CLOSE_UNCONFIRMED',
      );
    } finally {
      transport.stderr?.removeAllListeners('data');
    }
  }
}
