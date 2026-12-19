import { setTimeout as delay } from 'node:timers/promises';
import { rateLimitDelay } from '../../providers/src/rate-limit.js';
import type { ProviderEvent } from '../../providers/src/types.js';
import type { ModelReleased } from './engine.js';
import type { KernelClient } from './index.js';

interface Gate {
  signal: AbortSignal;
  deadline: number;
  notify: (event: ProviderEvent) => void;
  confirm: () => Promise<boolean>;
}

/** Scoped to one actor release. Only immutable POST payloads are replayable.
 * No SDK exception, stream failure, tool result or recovered operation enters
 * this path. A second physical attempt is always final. */
export class ModelRateLimit {
  private gate?: Gate;
  private started = false;
  refused = false;

  constructor(private readonly send: typeof fetch = globalThis.fetch) {}

  arm(
    client: Pick<KernelClient, 'request'>,
    released: ModelReleased,
    signal: AbortSignal,
    timeout: number,
    notify: Gate['notify'],
  ) {
    const { operationId, requestArtifactHash } = released.execution;
    const { revision, budgetUnit } = released.view.task;
    // A monetary profile needs authoritative usage to settle even a refusal.
    if (!released.released || budgetUnit !== 'modelCalls') return;
    this.gate = {
      signal,
      deadline: Date.now() + timeout,
      notify,
      confirm: () =>
        client.request<boolean>('resources.command', {
          operation: 'quota.retry',
          input: { operationId, requestArtifactHash, revision },
        }),
    };
  }

  fetch: typeof globalThis.fetch = async (input, init) => {
    const gate = this.gate;
    if (this.started || !gate) return this.send(input, init);
    this.started = true;
    const body = init?.body;
    if (
      init?.method?.toUpperCase() !== 'POST' ||
      input instanceof Request ||
      (typeof body !== 'string' && !(body instanceof Uint8Array))
    )
      return this.send(input, init);
    const url = String(input);
    const signal = init.signal ? AbortSignal.any([init.signal, gate.signal]) : gate.signal;
    const retry = {
      ...init,
      signal,
      headers: new Headers(init.headers),
      body: typeof body === 'string' ? body : Buffer.from(body),
    };
    const response = await this.send(input, init);
    if (signal.aborted || response.status !== 429) return response;
    const ms = await rateLimitDelay(response);
    if (ms === null || signal.aborted || Date.now() + ms + 1000 >= gate.deadline) return response;
    this.refused = true;
    gate.notify({ type: 'rate-limit-wait', attempt: 1, retryAt: Date.now() + ms });
    try {
      await delay(ms, undefined, { signal });
      if (signal.aborted || Date.now() >= gate.deadline || (await gate.confirm()) !== true)
        return response;
    } catch {
      return response;
    }
    if (signal.aborted || Date.now() >= gate.deadline) return response;
    void response.body?.cancel().catch(() => {});
    this.refused = false;
    // No await between the final abort check and the second HTTP dispatch.
    return this.send(url, retry);
  };
}
