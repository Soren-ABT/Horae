import {
  TestConnectionInputSchema,
  type ConnectionProbeCode,
  type ConnectionProbeResult,
  type ConnectionRecord,
  type TestConnectionInput,
} from '../../contracts/src/connections.js';
import { createAdapter } from '../../providers/src/adapter.js';
import { embeddingUsage } from '../../providers/src/embedding.js';
import { collectModelEvidence } from '../../providers/src/evidence.js';
import { responseScopeMatches } from '../../providers/src/response-scope.js';
import type {
  ConnectionConfig,
  ProviderEvent,
  ProviderRequest,
} from '../../providers/src/types.js';
import type { NativeTransport } from '../../providers/src/types.js';
import { endpointProfileFor } from '../../providers/src/types.js';
import { hasModelCredentials } from '../../contracts/src/model-backend.js';
import { supportsEmbedding } from '../../contracts/src/resource-eligibility.js';
import type { ModelEntry } from '../../contracts/src/model-resources.js';

interface Probe {
  input: TestConnectionInput;
  request: ProviderRequest;
  controller: AbortController;
  abortCode: ConnectionProbeCode;
  result: Promise<ConnectionProbeResult>;
  work: Promise<ConnectionProbeResult>;
}
interface Options {
  read: (id: string) => Promise<ConnectionRecord | undefined>;
  credential: (record: ConnectionRecord) => Promise<string>;
  available: () => boolean;
  fetch?: typeof globalThis.fetch;
  transport?: (config: Readonly<ConnectionConfig>) => NativeTransport | undefined;
  timeoutMs?: number;
  begin?: (
    record: ConnectionRecord,
    request: ProviderRequest,
  ) => Promise<{ apiKey: string; finish: (rateLimited: boolean) => Promise<void> } | null>;
}

/** One explicit, bounded request per saved connection. Nothing is written to task or cost ledgers. */
export class ConnectionProbeCoordinator {
  private readonly active = new Map<string, Probe>();
  private stopped = false;
  private readonly timeoutMs: number;
  constructor(private readonly options: Options) {
    this.timeoutMs = options.timeoutMs ?? 10000;
    if (!Number.isSafeInteger(this.timeoutMs) || this.timeoutMs < 1 || this.timeoutMs > 10000)
      throw new Error('INVALID_CONNECTION_PROBE_TIMEOUT');
  }
  // The actor supplies dimensions from a saved resource. IPC callers cannot supply probe content.
  test(
    raw: unknown,
    embedding?: ModelEntry['capabilities']['embedding'],
  ): Promise<ConnectionProbeResult> {
    const input = TestConnectionInputSchema.parse(raw);
    const request: ProviderRequest =
      embedding === undefined
        ? { prompt: 'Connection check. Reply with OK only.', maxOutputTokens: 512 }
        : {
            prompt: 'Embedding check',
            maxOutputTokens: 1,
            embedding: {
              input: ['Embedding check'],
              dimensions: embedding.dimensions,
              ...(embedding.sendInputType ? { inputType: 'document' } : {}),
            },
          };
    const start = Date.now();
    const result = (code: ConnectionProbeCode): ConnectionProbeResult => ({
      connectionId: input.connectionId,
      revision: input.expectedRevision,
      profile: request.embedding ? 'embedding-v1' : 'short-text-connectivity-v1',
      status: code === 'CANCELLED' ? 'CANCELLED' : 'FAILED',
      code,
      elapsedMs: Math.max(0, Date.now() - start),
      inputTokens: null,
      outputTokens: null,
    });
    const pending = this.active.get(input.connectionId);
    if (pending)
      return pending.input.expectedRevision === input.expectedRevision &&
        pending.request.embedding?.dimensions === request.embedding?.dimensions &&
        pending.request.embedding?.inputType === request.embedding?.inputType
        ? pending.result
        : Promise.resolve(result('CONNECTION_CHANGED'));
    if (this.stopped || !this.options.available()) return Promise.resolve(result('UNAVAILABLE'));
    const controller = new AbortController();
    const probe: Probe = {
      input,
      request,
      controller,
      abortCode: 'CANCELLED',
      result: undefined!,
      work: undefined!,
    };
    let onAbort!: () => void;
    const aborted = new Promise<ConnectionProbeResult>((resolve) => {
      onAbort = () => resolve(result(probe.abortCode));
      controller.signal.addEventListener('abort', onAbort, { once: true });
    });
    const timer = setTimeout(() => {
      probe.abortCode = 'TIMEOUT';
      controller.abort();
    }, this.timeoutMs);
    // Register before any lookup, credential decryption or SDK request can yield.
    this.active.set(input.connectionId, probe);
    probe.work = Promise.resolve()
      .then(() => this.perform(probe, result))
      .catch((error) => {
        const code =
          error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
        return result(
          controller.signal.aborted
            ? probe.abortCode
            : code === 'MODEL_ACCOUNT_BUSY'
              ? 'ACCOUNT_BUSY'
              : code === 'CREDENTIAL_GENERATION_CHANGED'
                ? 'CONNECTION_CHANGED'
                : code === 'RESOURCE_REVOKED'
                  ? 'CREDENTIAL_UNAVAILABLE'
                  : 'UNAVAILABLE',
        );
      })
      .finally(() => {
        if (this.active.get(input.connectionId) === probe) this.active.delete(input.connectionId);
      });
    probe.result = Promise.race([probe.work, aborted]).finally(() => {
      clearTimeout(timer);
      controller.signal.removeEventListener('abort', onAbort);
    });
    return probe.result;
  }
  cancel(raw: unknown, code: ConnectionProbeCode = 'CANCELLED'): void {
    const input = TestConnectionInputSchema.parse(raw);
    const probe = this.active.get(input.connectionId);
    if (probe?.input.expectedRevision !== input.expectedRevision) return;
    probe.abortCode = code;
    probe.controller.abort();
  }
  stop(): void {
    this.stopped = true;
    for (const probe of this.active.values()) this.cancel(probe.input);
  }
  async drain(): Promise<void> {
    // Keep a non-cooperating transport singleflight even after the UI timeout.
    await Promise.allSettled([...this.active.values()].map((probe) => probe.work));
  }
  private async perform(
    probe: Probe,
    result: (code: ConnectionProbeCode) => ConnectionProbeResult,
  ): Promise<ConnectionProbeResult> {
    if (!this.options.begin) return this.performRequest(probe, result);
    const record = await this.options.read(probe.input.connectionId);
    if (!record || record.deleted || record.revision !== probe.input.expectedRevision)
      return result('CONNECTION_CHANGED');
    if (probe.controller.signal.aborted) return result(probe.abortCode);
    if (probe.request.embedding && !supportsEmbedding(record, !!probe.request.embedding.inputType))
      return result('INVALID_REQUEST');
    const lease = await this.options.begin(record, probe.request);
    let rateLimited = false;
    try {
      const response = await this.performRequest(probe, result, lease?.apiKey, record);
      rateLimited = response.code === 'RATE_LIMIT';
      return response;
    } finally {
      await lease?.finish(rateLimited);
    }
  }
  private async performRequest(
    probe: Probe,
    result: (code: ConnectionProbeCode) => ConnectionProbeResult,
    providedKey?: string,
    reserved?: ConnectionRecord,
  ): Promise<ConnectionProbeResult> {
    const { input, controller } = probe;
    const record = await this.options.read(input.connectionId);
    if (controller.signal.aborted) return result(probe.abortCode);
    if (!record || record.deleted || record.revision !== input.expectedRevision)
      return result('CONNECTION_CHANGED');
    if (reserved && reserved.credentialRef !== record.credentialRef)
      return result('CONNECTION_CHANGED');
    if (probe.request.embedding && !supportsEmbedding(record, !!probe.request.embedding.inputType))
      return result('INVALID_REQUEST');
    if (!hasModelCredentials(record)) return result('CREDENTIAL_UNAVAILABLE');
    let key: string;
    try {
      key = providedKey ?? (await this.options.credential(record));
    } catch {
      return result(controller.signal.aborted ? probe.abortCode : 'CREDENTIAL_UNAVAILABLE');
    }
    const current = await this.options.read(input.connectionId);
    if (controller.signal.aborted) return result(probe.abortCode);
    if (
      current?.deleted ||
      current?.revision !== record.revision ||
      current.credentialRef !== record.credentialRef
    )
      return result('CONNECTION_CHANGED');
    // This tests transport/model identity with a short reply, not the saved reasoning setup.
    const {
      thinking: _thinking,
      thinkingBudgetTokens: _budget,
      reasoningEffort: _effort,
      requestReasoningSummary: _summary,
      ...sampling
    } = record.parameters ?? {};
    const config: ConnectionConfig = {
      id: record.id,
      revision: record.revision,
      label: record.label,
      provider: record.provider,
      model: record.model,
      ...(record.baseUrl ? { baseUrl: record.baseUrl } : {}),
      ...(record.backend ? { backend: record.backend } : {}),
      endpointProfile: record.baseUrl
        ? endpointProfileFor(record.provider, record.baseUrl)
        : 'official',
      capabilities: { streaming: true, nativeContinuation: false, tools: false, reasoning: false },
      parameters: {
        ...sampling,
        ...(record.provider === 'openai' ? {} : { thinking: 'disabled' as const }),
      },
    };
    const transport = probe.request.embedding ? undefined : this.options.transport?.(config);
    const adapter = createAdapter(config, {
      apiKey: key,
      ...(this.options.fetch ? { fetch: this.options.fetch } : {}),
      ...(transport ? { transport } : {}),
    });
    const events: ProviderEvent[] = [];
    let bytes = 0;
    let failure: ConnectionProbeCode | undefined;
    for await (const event of adapter.stream(probe.request, controller.signal)) {
      if (controller.signal.aborted) return result(probe.abortCode);
      bytes += Buffer.byteLength(JSON.stringify(event));
      if (bytes > 512 * 1024 || events.length >= 4096) {
        probe.abortCode = 'RESPONSE_TOO_LARGE';
        controller.abort();
        return result(probe.abortCode);
      }
      if (event.type === 'error')
        failure = event.error.code === 'PROTOCOL_ERROR' ? 'INCOMPLETE_RESPONSE' : event.error.code;
      if (probe.request.embedding && event.type === 'finish' && event.reason === 'error') {
        if (event.nativeReason === 'EMBEDDING_MODEL_MISMATCH') failure = 'MODEL_MISMATCH';
        if (event.nativeReason === 'EMBEDDING_RESPONSE_TOO_LARGE') failure = 'RESPONSE_TOO_LARGE';
      }
      events.push(event);
    }
    const latest = await this.options.read(input.connectionId);
    if (controller.signal.aborted) return result(probe.abortCode);
    if (
      latest?.deleted ||
      latest?.revision !== record.revision ||
      latest.credentialRef !== record.credentialRef
    )
      return result('CONNECTION_CHANGED');
    if (failure) return result(failure);
    const shape = probe.request.embedding ? 'embedding-v1' : undefined;
    const evidence = await collectModelEvidence(record.provider, events, shape);
    if (!evidence.terminal || evidence.hasErrors) return result('INCOMPLETE_RESPONSE');
    if (!responseScopeMatches(record.provider, record.model, events, 'modelCalls', shape))
      return result('MODEL_MISMATCH');
    if (probe.request.embedding) {
      const usage = embeddingUsage(evidence.nativeUsage);
      return {
        ...result('CONNECTED'),
        status: 'SUCCESS',
        inputTokens: usage?.prompt_tokens ?? null,
        outputTokens: 0,
      };
    }
    if (evidence.contextWindowExceeded) return result('CONTEXT_WINDOW_EXCEEDED');
    const truncated = evidence.reason === 'truncated';
    if (!truncated && (evidence.reason !== 'complete' || !evidence.candidateText.trim()))
      return result('EMPTY_RESPONSE');
    const usage = [...events].reverse().find((event) => event.type === 'usage');
    return {
      ...result(truncated ? 'OUTPUT_LIMIT' : 'CONNECTED'),
      status: truncated ? 'REACHABLE' : 'SUCCESS',
      inputTokens: usage?.type === 'usage' ? usage.usage.inputTokens : null,
      outputTokens: usage?.type === 'usage' ? usage.usage.outputTokens : null,
    };
  }
}
