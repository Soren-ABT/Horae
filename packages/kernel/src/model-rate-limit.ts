import { setTimeout as delay } from 'node:timers/promises';
import type { ModelExecutionRecord, ModelFailure } from '../../contracts/src/model-execution.js';
import { overloadDelay, rateLimitDelay } from '../../providers/src/rate-limit.js';
import type { ProviderKind, ProviderEvent } from '../../providers/src/types.js';
import type { ModelReleased } from './engine.js';
import type { KernelClient } from './index.js';

interface Gate {
  provider: ProviderKind;
  signal: AbortSignal;
  deadline: number;
  notify: (event: ProviderEvent) => void;
  confirm: () => Promise<boolean>;
}

// A 5xx alone provides no evidence that dispatch failed. The recorder can
// close a call-count reservation only after a validated refusal and only if
// its retry never left the process. A new POST clears refusalStatus first.
export class OverloadReceipt {
  private phase: 'start' | 'waiting' | 'error' | 'sealed' | 'invalid' = 'start';
  private status?: 503 | 529;
  constructor(private readonly execution: ModelExecutionRecord) {}
  observe(event: Record<string, unknown>) {
    if (event.type === 'rate-limit-wait') {
      this.phase =
        this.phase === 'start' && event.reason === 'overload' && event.attempt === 1
          ? 'waiting'
          : 'invalid';
    } else if (event.type === 'error') {
      this.phase = this.phase === 'waiting' ? 'error' : 'invalid';
    } else if (event.type === 'model-overload-refused') {
      const valid =
        this.phase === 'error' &&
        event.version === 1 &&
        event.operationId === this.execution.operationId &&
        event.requestArtifactHash === this.execution.requestArtifactHash;
      if (valid && (event.status === 503 || event.status === 529)) {
        this.status = event.status;
        this.phase = 'sealed';
      } else this.phase = 'invalid';
    }
  }
  confirms(failure: ModelFailure | undefined) {
    return (
      this.phase === 'sealed' &&
      this.execution.binding.provider === 'anthropic' &&
      failure?.code === 'SERVER_ERROR' &&
      failure.status === this.status
    );
  }
}

/** Scoped to one actor release. Only immutable POST payloads are replayable.
 * No SDK exception, stream failure, tool result or recovered operation enters
 * this path. A second physical attempt is always final. */
export class ModelRateLimit {
  private gate?: Gate;
  private started = false;
  refusalStatus: 429 | 503 | 529 | undefined;
  get refused() {
    return this.refusalStatus !== undefined;
  }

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
      provider: released.execution.config.provider,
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
    const status = response.status;
    if (signal.aborted || (status !== 429 && status !== 503 && status !== 529)) return response;
    const ms =
      status === 429
        ? await rateLimitDelay(response, Date.now(), signal)
        : await overloadDelay(response, gate.provider, Date.now(), signal);
    if (ms === null || signal.aborted || Date.now() + ms + 1000 >= gate.deadline) return response;
    this.refusalStatus = status;
    gate.notify({
      type: 'rate-limit-wait',
      attempt: 1,
      retryAt: Date.now() + ms,
      ...(status !== 429 && { reason: 'overload' as const }),
    });
    try {
      await delay(ms, undefined, { signal });
      if (signal.aborted || Date.now() >= gate.deadline || (await gate.confirm()) !== true)
        return response;
    } catch {
      return response;
    }
    if (signal.aborted || Date.now() >= gate.deadline) return response;
    void response.body?.cancel().catch(() => {});
    this.refusalStatus = undefined;
    // No await between the final abort check and the second HTTP dispatch.
    return this.send(url, retry);
  };
}
