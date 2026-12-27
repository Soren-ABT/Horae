import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { modelTurnOperationId } from './model-turn-identity.js';
export { modelTurnOperationId } from './model-turn-identity.js';
import { canonicalJson, HoraeError, type ModelExecutionRecord } from '../../contracts/src/index.js';
import { createAdapter } from '../../providers/src/adapter.js';
import {
  createPriceProfile,
  estimateReservation,
  type PriceProfile,
} from '../../providers/src/billing.js';
import { collectModelEvidence, MODEL_STREAM_LIMITS } from '../../providers/src/evidence.js';
import { hasNativeDialogueFunction } from './native-dialogue-control.js';
import { nativeTextCandidate } from './native-text-candidate.js';
import { ModelStreamClock } from './model-stream-timing.js';
import { ModelRateLimit } from './model-rate-limit.js';
import type {
  ConnectionConfig,
  NativeTransport,
  ProviderEvent,
} from '../../providers/src/types.js';
import { StreamSpool, type StreamJson, type StreamManifest } from '../../storage/src/index.js';
import { readVideoForExecution } from './video-input.js';
import { KernelClient, command, type TaskView } from './index.js';
import type { ModelPrepared, ModelReleased } from './engine.js';
import { MODEL_REASONING_CRITERION, reasoningCertificatePrompt } from './model-contract.js';
export { MODEL_REASONING_CRITERION, reasoningCertificatePrompt } from './model-contract.js';

export type ModelRunPhase =
  'after-admission' | 'after-release' | 'after-stream-seal' | 'after-result';
export type ModelStreamObserver = (event: ProviderEvent, sequence: number) => void;

async function prepareProvider(execution: ModelExecutionRecord, options: ModelExecutionOptions) {
  const config = Object.freeze({
    ...execution.config,
    capabilities: Object.freeze({ ...execution.config.capabilities }),
  });
  let credential: Awaited<ReturnType<ModelExecutionOptions['credential']>>;
  try {
    credential = await options.credential(config);
  } catch {
    throw new HoraeError(
      'CREDENTIAL_UNAVAILABLE',
      'Credential broker did not release the selected credential',
    );
  }
  const transport = options.providerTransport?.(execution.config, execution.taskId);
  const adapter = createAdapter(execution.config, {
    apiKey: typeof credential === 'string' ? credential : credential.apiKey,
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(transport ? { transport } : {}),
  });
  return { adapter, lease: typeof credential === 'string' ? undefined : credential.lease };
}

export interface ModelExecutionOptions {
  /** Trusted PDF renderer override for offline integration fixtures. */
  renderPdfPage?: typeof import('../../documents/src/broker.js').renderFrozenPdfPage;
  /** Trusted broker only. Resolve before release; credentials never enter artifacts/SQLite. */
  credential: (config: Readonly<ConnectionConfig>) =>
    | string
    | {
        apiKey: string;
        lease: { apiConnectionId: string; credentialGeneration: number; quotaGroupId: string };
      }
    | Promise<
        | string
        | {
            apiKey: string;
            lease: { apiConnectionId: string; credentialGeneration: number; quotaGroupId: string };
          }
      >;
  /** Trusted offline testing override, never renderer/model input. */
  fetch?: typeof globalThis.fetch;
  providerTransport?: (
    config: Readonly<ConnectionConfig>,
    taskId: string,
  ) => NativeTransport | undefined;
  signal?: AbortSignal;
  /** Control already commits cancel/revise before aborting; do not cancel a newer task revision. */
  cancelTaskOnAbort?: boolean;
  /** Freeze the user-triggered task version across control preflight awaits. */
  expectedInputVersion?: number;
  expectedContractVersion?: number;
  requestTimeoutMs?: number;
  /** Trusted live projection of recorded frames. It has no settlement authority. */
  observeStream?: ModelStreamObserver;
  /** Trusted fault-test hook. Throwing simulates an interrupted executor, never a retry. */
  barrier?: (phase: ModelRunPhase, operationId: string) => Promise<void>;
}
function recordModelEvent(
  writer: StreamSpool | undefined,
  event: ProviderEvent,
  observer: ModelStreamObserver | undefined,
): void {
  // Only the native frames are replay evidence. The derived event is a progress
  // marker, not another copy of a potentially multi-frame file or tool payload.
  const stored =
    event.type === 'tool'
      ? {
          type: 'tool',
          id: event.id,
          name: event.name,
          complete: event.complete,
          arguments: '',
          native: null,
        }
      : event;
  const record = writer?.append(stored as unknown as StreamJson, {
    buffered: isIncrementalText(event),
  });
  if (record && observer) {
    try {
      observer(event, record.sequence);
    } catch {
      // A failed presentation callback cannot change the recorded outcome.
    }
  }
}

async function readProviderStream(
  iterator: AsyncIterator<ProviderEvent>,
  signal: AbortSignal,
  onEvent: (event: ProviderEvent) => void,
) {
  while (!signal.aborted) {
    const next = await iterator.next();
    if (signal.aborted) throw new Error('MODEL_STREAM_ABORTED');
    if (next.done) return;
    onEvent(next.value);
  }
  throw new Error('MODEL_STREAM_ABORTED');
}

function isIncrementalText(event: ProviderEvent): boolean {
  if (event.type === 'text') return true;
  if (event.type !== 'native' || event.raw === null || typeof event.raw !== 'object') return false;
  const raw = event.raw as { type?: string; delta?: { type?: string } };
  return event.provider === 'anthropic'
    ? raw.type === 'content_block_delta' &&
        ['text_delta', 'thinking_delta', 'input_json_delta'].includes(raw.delta?.type ?? '')
    : event.provider === 'openai' &&
        (raw.type === 'response.output_text.delta' ||
          raw.type === 'response.reasoning_summary_text.delta' ||
          raw.type === 'response.function_call_arguments.delta');
}

async function recordedModelEvidence(dataDir: string, execution: ModelExecutionRecord) {
  const { value } = await StreamSpool.consume(
    dataDir,
    execution.operationId,
    (entries) => {
      function* events() {
        for (const entry of entries) yield entry.event;
      }
      return collectModelEvidence(
        execution.config.provider,
        events(),
        execution.binding.adapterProfile,
        !!execution.turnId,
      );
    },
    { ceiling: MODEL_STREAM_LIMITS },
  );
  return value;
}
export interface ModelRunOptions extends ModelExecutionOptions {
  priceProfile: unknown;
  maxOutputTokens: number;
  /** M1 compatibility wrapper retains its finite initial certificate request. */
  turnKey?: 'initial';
}
type BoundOptions = Omit<ModelRunOptions, 'priceProfile'> & {
  priceProfile: PriceProfile;
  requestTimeoutMs: number;
};
const active = new WeakMap<KernelClient, Map<string, Promise<TaskView>>>();
const releaseRetryCodes = new Set([
  'MODEL_ACCOUNT_BUSY',
  'CREDENTIAL_GENERATION_CHANGED',
  'GOAL_CAPACITY_BUSY',
]);

function stopped(view: TaskView): boolean {
  return view.task.status === 'CANCELLED' || view.task.status === 'ACCEPTED';
}
function errorCode(error: unknown): string | undefined {
  return error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined;
}
async function cancel(client: KernelClient, taskId: string): Promise<TaskView> {
  for (let attempt = 0; ; attempt++) {
    const view = await client.view(taskId);
    if (stopped(view)) return view;
    try {
      return await client.command(
        command('task.cancel', {
          taskId,
          ownerEpoch: view.task.ownerEpoch,
          expectedRevision: view.task.revision,
        }),
      );
    } catch (error) {
      if (attempt === 0 && ['STALE_OWNER', 'VERSION_CONFLICT'].includes(errorCode(error) ?? ''))
        continue;
      throw error;
    }
  }
}
async function receipt(
  client: KernelClient,
  taskId: string,
  operationId: string,
  result: { streamArtifactHash: string; candidateArtifactHash?: string } | { reasonCode: string },
): Promise<TaskView> {
  for (let attempt = 0; ; attempt++) {
    const view = await client.view(taskId);
    try {
      return await client.request<TaskView>(
        'streamArtifactHash' in result ? 'model.result' : 'model.unknown',
        {
          id: randomUUID(),
          taskId,
          ownerEpoch: view.task.ownerEpoch,
          operationId,
          ...result,
        },
      );
    } catch (error) {
      // Cancellation may advance the task epoch while a result arrives; only reconcile evidence.
      if (attempt === 0 && errorCode(error) === 'STALE_OWNER') continue;
      throw error;
    }
  }
}
async function adjudicate(
  client: KernelClient,
  view: TaskView,
  operationId: string,
): Promise<TaskView> {
  if (stopped(view) || view.task.status === 'BLOCKED' || view.task.status === 'BUDGET_EXHAUSTED')
    return view;
  const operation = view.operations.find((op) => op.id === operationId);
  if (
    !operation ||
    operation.status !== 'SUCCEEDED' ||
    !operation.artifactHash ||
    operation.inputVersion !== view.task.inputVersion ||
    operation.contractVersion !== view.task.contractVersion ||
    view.operations.some((op) => ['ADMITTED', 'DISPATCHED', 'UNKNOWN'].includes(op.status))
  )
    return view;
  try {
    for (const criterion of view.task.criteria) {
      view = await client.command(
        command('evidence.check', {
          taskId: view.task.id,
          ownerEpoch: view.task.ownerEpoch,
          criterionId: criterion.id,
          artifactHash: operation.artifactHash,
        }),
      );
    }
    const passes = view.task.criteria.every(
      (criterion) =>
        view.evidence
          .filter(
            (evidence) =>
              evidence.criterionId === criterion.id &&
              evidence.artifactHash === operation.artifactHash &&
              evidence.inputVersion === view.task.inputVersion &&
              evidence.contractVersion === view.task.contractVersion,
          )
          .at(-1)?.status === 'PASS',
    );
    if (!passes) return view;
    return await client.command(
      command('task.accept', {
        taskId: view.task.id,
        ownerEpoch: view.task.ownerEpoch,
        expectedRevision: view.task.revision,
      }),
    );
  } catch (error) {
    if (['STALE_OWNER', 'TASK_STOPPED', 'VERSION_CONFLICT'].includes(errorCode(error) ?? '')) {
      const latest = await client.view(view.task.id);
      if (stopped(latest)) return latest;
    }
    throw error;
  }
}

export async function reconcileModelOperation(
  client: KernelClient,
  dataDir: string,
  taskId: string,
  operationId: string,
): Promise<TaskView> {
  const current = await client.view(taskId);
  const operation = current.operations.find((op) => op.id === operationId);
  if (!operation || operation.status === 'ADMITTED' || operation.status === 'CANCELLED')
    return current;
  if (operation.status === 'SUCCEEDED' || operation.status === 'FAILED') return current;
  let manifest: StreamManifest;
  try {
    manifest = StreamSpool.recover(dataDir, operationId);
  } catch {
    return receipt(client, taskId, operationId, { reasonCode: 'STREAM_RECOVERY_UNCONFIRMED' });
  }
  if (!manifest.artifact)
    return receipt(client, taskId, operationId, { reasonCode: 'STREAM_ARTIFACT_UNAVAILABLE' });
  // The actor independently validates the request header, native protocol, bill and candidate.
  const result = await submitEvidence(client, taskId, operationId, manifest.artifact.hash);
  return result;
}

async function reconcile(
  client: KernelClient,
  dataDir: string,
  taskId: string,
  operationId: string,
): Promise<TaskView> {
  return adjudicate(
    client,
    await reconcileModelOperation(client, dataDir, taskId, operationId),
    operationId,
  );
}

async function submitEvidence(
  client: KernelClient,
  taskId: string,
  operationId: string,
  streamArtifactHash: string,
  candidateArtifactHash?: string,
): Promise<TaskView> {
  try {
    return await receipt(client, taskId, operationId, {
      streamArtifactHash,
      ...(candidateArtifactHash ? { candidateArtifactHash } : {}),
    });
  } catch {
    // A durable frame prefix can lack its request binding (e.g. a crash immediately after
    // file creation). Failed signoff is not proof of no effect, and never permits replay.
    return receipt(client, taskId, operationId, { reasonCode: 'STREAM_EVIDENCE_UNCONFIRMED' });
  }
}

/** Local reconciliation only; caller must ensure the prior executor has stopped. Never dispatches. */
export function reconcileModelTask(
  client: KernelClient,
  dataDir: string,
  taskId: string,
  operationId?: string,
): Promise<TaskView> {
  const running = active.get(client)?.get(taskId);
  if (running) return running;
  return (async () => {
    const view = await client.view(taskId);
    return reconcile(client, dataDir, taskId, operationId ?? modelTurnOperationId(view.task));
  })();
}

/** Exactly one release grant. Only a confirmed pre-stream refusal can retry. */
export function runModelTask(
  client: KernelClient,
  dataDir: string,
  taskId: string,
  options: ModelRunOptions,
): Promise<TaskView> {
  let runs = active.get(client);
  if (!runs) {
    runs = new Map();
    active.set(client, runs);
  }
  const existing = runs.get(taskId);
  if (existing) return existing;
  if (options.turnKey !== undefined && options.turnKey !== 'initial')
    throw new Error('UNSUPPORTED_MODEL_TURN');
  const timeout = options.requestTimeoutMs ?? 300_000;
  if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 1_800_000)
    throw new Error('INVALID_MODEL_TIMEOUT');
  if (
    !Number.isSafeInteger(options.maxOutputTokens) ||
    options.maxOutputTokens < 1 ||
    options.maxOutputTokens > 1_000_000
  )
    throw new Error('INVALID_MODEL_OUTPUT_LIMIT');
  const bound: BoundOptions = Object.freeze({
    ...options,
    priceProfile: createPriceProfile(options.priceProfile),
    requestTimeoutMs: timeout,
  });
  const promise = execute(client, dataDir, taskId, bound).finally(() => {
    runs!.delete(taskId);
  });
  runs.set(taskId, promise);
  return promise;
}

async function execute(
  client: KernelClient,
  dataDir: string,
  taskId: string,
  options: BoundOptions,
): Promise<TaskView> {
  let view = await client.view(taskId);
  const requireVersion = (current: TaskView) => {
    if (
      (options.expectedInputVersion !== undefined &&
        current.task.inputVersion !== options.expectedInputVersion) ||
      (options.expectedContractVersion !== undefined &&
        current.task.contractVersion !== options.expectedContractVersion)
    )
      throw new HoraeError('STALE_INPUT', 'The task changed after this run was requested');
  };
  requireVersion(view);
  if (stopped(view)) return view;
  if (options.signal?.aborted)
    return options.cancelTaskOnAbort === false ? client.view(taskId) : cancel(client, taskId);
  if (
    view.task.mode !== 'reasoning' ||
    view.task.modelBinding.provider === 'mock' ||
    view.task.criteria.length !== 1 ||
    view.task.criteria[0]?.checkerId !== MODEL_REASONING_CRITERION.checkerId
  )
    throw new HoraeError(
      'UNSUPPORTED_MODEL_TASK',
      'This runner accepts only the finite reasoning certificate contract',
    );
  view = await client.command(command('task.claim', { taskId }));
  requireVersion(view);
  if (stopped(view)) return view;
  const operationId = modelTurnOperationId(view.task);
  const operation = view.operations.find((op) => op.id === operationId);
  if (operation && operation.status !== 'ADMITTED')
    return reconcile(client, dataDir, taskId, operationId);
  let execution = operation
    ? await client.request<ModelExecutionRecord | null>('model.get', { taskId, operationId })
    : null;
  if (!operation) {
    const binding = view.task.modelBinding;
    if (binding.provider === 'mock') throw new Error('MODEL_BINDING_REQUIRED');
    const priceProfileHash = estimateReservation(options.priceProfile).profileHash;
    const artifact = await client.putArtifact(
      canonicalJson({
        version: 1,
        kind: 'reasoning-certificate-request',
        taskId,
        inputVersion: view.task.inputVersion,
        contractVersion: view.task.contractVersion,
        logicalTurnId: 'initial',
        connectionId: binding.connectionId,
        connectionRevision: binding.connectionRevision,
        priceProfileHash,
        request: { prompt: reasoningCertificatePrompt(), maxOutputTokens: options.maxOutputTokens },
      }),
    );
    const prepared = await client.request<ModelPrepared>('model.prepare', {
      id: randomUUID(),
      taskId,
      ownerEpoch: view.task.ownerEpoch,
      expectedRevision: view.task.revision,
      operationId,
      turnKey: 'initial',
      connectionId: binding.connectionId,
      connectionRevision: binding.connectionRevision,
      requestArtifactHash: artifact.hash,
      priceProfile: options.priceProfile,
      expectedPriceProfileHash: priceProfileHash,
      maxOutputTokens: options.maxOutputTokens,
    });
    view = prepared.view;
    execution = prepared.execution;
    if (!execution) return view;
  }
  if (!execution) throw new Error('MODEL_EXECUTION_UNAVAILABLE');
  return adjudicate(
    client,
    await executePreparedModelTurn(client, dataDir, execution, options),
    operationId,
  );
}

function interruptedStream(
  refused: ModelRateLimit['refusalStatus'],
  timedOut: boolean,
  aborted: boolean,
): ProviderEvent {
  return {
    type: 'error',
    error: refused
      ? {
          code: refused === 429 ? 'RATE_LIMIT' : 'SERVER_ERROR',
          status: refused,
          retryable: false,
          message: 'Request refused before generation',
        }
      : {
          code: timedOut ? 'TIMEOUT' : aborted ? 'CANCELLED' : 'PROTOCOL_ERROR',
          message: 'Execution recording stopped; remote completion and billing may be unknown',
          retryable: false,
          status: null,
        },
  };
}

/** Execute only an actor-issued ADMITTED operation. No turn allocation, task claim or acceptance. */
export async function executePreparedModelTurn(
  client: KernelClient,
  dataDir: string,
  execution: ModelExecutionRecord,
  input: ModelExecutionOptions,
): Promise<TaskView> {
  const requestTimeoutMs = input.requestTimeoutMs ?? 300_000;
  if (
    !Number.isSafeInteger(requestTimeoutMs) ||
    requestTimeoutMs < 1 ||
    requestTimeoutMs > 1_800_000
  )
    throw new Error('INVALID_MODEL_TIMEOUT');
  const throttle = new ModelRateLimit(input.fetch);
  const options = Object.freeze({ ...input, requestTimeoutMs, fetch: throttle.fetch });
  const taskId = execution.taskId;
  const operationId = execution.operationId;
  let view = await client.view(taskId);
  if (stopped(view)) return view;
  if (
    view.task.inputVersion !== execution.inputVersion ||
    view.task.contractVersion !== execution.contractVersion ||
    (options.expectedInputVersion !== undefined &&
      options.expectedInputVersion !== view.task.inputVersion) ||
    (options.expectedContractVersion !== undefined &&
      options.expectedContractVersion !== view.task.contractVersion)
  )
    throw new HoraeError('STALE_INPUT', 'Issued turn no longer matches the task version');
  const operation = view.operations.find((op) => op.id === operationId);
  if (!operation) throw new HoraeError('NOT_FOUND', 'Issued model operation is unavailable');
  if (operation.status !== 'ADMITTED') return view;
  await options.barrier?.('after-admission', operationId);
  if (options.signal?.aborted)
    return options.cancelTaskOnAbort === false ? client.view(taskId) : cancel(client, taskId);
  let adapter!: ReturnType<typeof createAdapter>;
  let released: ModelReleased | undefined;
  const capacityDeadline = Date.now() + options.requestTimeoutMs;
  const videoInput = execution.request.video
    ? readVideoForExecution(dataDir, execution.config, execution.request.video)
    : undefined;
  while (!released) {
    const provider = await prepareProvider(execution, options);
    adapter = provider.adapter;
    if (options.signal?.aborted)
      return options.cancelTaskOnAbort === false ? client.view(taskId) : cancel(client, taskId);
    try {
      released = await client.request<ModelReleased>('model.release', {
        id: randomUUID(),
        taskId,
        ownerEpoch: view.task.ownerEpoch,
        operationId,
        ...(provider.lease ? { credentialLease: provider.lease } : {}),
      });
    } catch (error) {
      if (!releaseRetryCodes.has(errorCode(error) ?? '') || Date.now() >= capacityDeadline)
        throw error;
      // No request was released. Wait for the same binding; never reroute an issued call.
      try {
        await delay(100, undefined, { signal: options.signal });
      } catch (error) {
        if (!options.signal?.aborted) throw error;
        return options.cancelTaskOnAbort === false ? client.view(taskId) : cancel(client, taskId);
      }
    }
  }
  if (!released.released) return released.view;
  execution = released.execution;
  await options.barrier?.('after-release', operationId);

  const controller = new AbortController();
  let writer: StreamSpool | undefined;
  let manifest: StreamManifest | undefined;
  let candidateArtifactHash: string | undefined;
  let recordingError = false;
  let streamEnded = false;
  let timedOut = false;
  let rateLimited = false;
  let clock: ModelStreamClock | undefined;
  const abort = () => controller.abort();
  const unsubscribe = client.onStopped(abort);
  options.signal?.addEventListener('abort', abort, { once: true });
  if (options.signal?.aborted) abort();
  const timer = setTimeout(() => {
    timedOut = true;
    abort();
  }, options.requestTimeoutMs);
  let rejectAbort!: (reason: Error) => void;
  const aborted = new Promise<never>((_done, reject) => {
    rejectAbort = reject;
  });
  // The race observes this rejection even when an SDK's next() ignores AbortSignal.
  void aborted.catch(() => undefined);
  controller.signal.addEventListener(
    'abort',
    () => rejectAbort(new Error('MODEL_STREAM_ABORTED')),
    { once: true },
  );
  if (controller.signal.aborted) rejectAbort(new Error('MODEL_STREAM_ABORTED'));
  let iterator: AsyncIterator<ProviderEvent> | undefined;
  try {
    writer = StreamSpool.create(dataDir, operationId, { limits: MODEL_STREAM_LIMITS });
    writer.append({
      type: 'model-request',
      version: 1,
      operationId,
      taskId,
      requestArtifactHash: execution.requestArtifactHash,
      priceProfileHash: execution.priceProfileHash,
    });
    const streamClock = new ModelStreamClock(
      hasNativeDialogueFunction(execution.request.native),
      !!execution.request.native,
    );
    clock = streamClock;
    throttle.arm(client, released, controller.signal, requestTimeoutMs, (event) =>
      recordModelEvent(writer, event, options.observeStream),
    );
    iterator = adapter
      .stream({ ...execution.request, ...(videoInput ? { videoInput } : {}) }, controller.signal)
      [Symbol.asyncIterator]();
    const stream = readProviderStream(iterator, controller.signal, (event) => {
      rateLimited ||= event.type === 'error' && event.error.code === 'RATE_LIMIT';
      streamClock.observe(event);
      recordModelEvent(writer, event, options.observeStream);
    });
    await Promise.race([stream, aborted]);
    streamEnded = true;
  } catch {
    recordingError = !throttle.refused;
    streamEnded = throttle.refused;
    abort();
    const negative = interruptedStream(throttle.refusalStatus, timedOut, !!options.signal?.aborted);
    try {
      recordModelEvent(writer, negative, options.observeStream);
    } catch {
      /* Prefix remains recoverable. */
    }
  } finally {
    clearTimeout(timer);
    unsubscribe();
    options.signal?.removeEventListener('abort', abort);
    if (iterator?.return) void Promise.resolve(iterator.return()).catch(() => undefined);
  }
  try {
    if (rateLimited)
      await client.request('resources.command', {
        operation: 'quota.cooldown',
        input: { operationId },
      });
    const evidence = await recordedModelEvidence(dataDir, execution);
    const candidate =
      !recordingError &&
      !options.signal?.aborted &&
      evidence.terminal &&
      !evidence.hasErrors &&
      evidence.reason === 'complete'
        ? nativeTextCandidate(execution.request, evidence.candidateJson, evidence.candidateText)
        : null;
    if (candidate !== null) candidateArtifactHash = (await client.putArtifact(candidate)).hash;
    if (throttle.refusalStatus === 529 || throttle.refusalStatus === 503) {
      writer?.append({
        type: 'model-overload-refused',
        version: 1,
        operationId,
        requestArtifactHash: execution.requestArtifactHash,
        status: throttle.refusalStatus,
      });
    }
    if (clock) writer?.append({ type: 'model-timing', version: 1, timing: clock.timing });
    writer?.append({
      type: 'runner-result',
      version: 1,
      operationId,
      requestArtifactHash: execution.requestArtifactHash,
      reason: evidence.reason,
      terminal: evidence.terminal,
      hasErrors: evidence.hasErrors,
      ...(candidateArtifactHash ? { candidateArtifactHash } : {}),
    });
    manifest = writer?.seal({
      state:
        streamEnded && !recordingError && (!options.signal?.aborted || throttle.refused)
          ? 'completed'
          : 'partial',
      ...(recordingError ? { reasonCode: 'EXECUTION_INTERRUPTED' } : {}),
    });
  } catch {
    // If a limit rejected another event, the still-open writer can seal its valid prefix.
    try {
      manifest = writer?.seal({ state: 'error', reasonCode: 'RECORDING_FAILED' });
    } catch {
      /* Recover/unknown path below. */
    }
  } finally {
    writer?.close();
  }
  await options.barrier?.('after-stream-seal', operationId);
  if (options.signal?.aborted && options.cancelTaskOnAbort !== false) await cancel(client, taskId);
  if (!manifest?.artifact) {
    try {
      manifest = StreamSpool.recover(dataDir, operationId);
    } catch {
      /* Do not replay. */
    }
  }
  view = manifest?.artifact
    ? await submitEvidence(
        client,
        taskId,
        operationId,
        manifest.artifact.hash,
        manifest.state === 'completed' ? candidateArtifactHash : undefined,
      )
    : await receipt(client, taskId, operationId, { reasonCode: 'STREAM_RECORDING_UNCONFIRMED' });
  await options.barrier?.('after-result', operationId);
  return view;
}
