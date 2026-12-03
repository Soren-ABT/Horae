import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { serialize } from 'node:v8';
import { KernelClient } from '../../dist/packages/kernel/src/index.js';
import { ACTIVE_TASK } from './seed.mjs';

const clock = () => process.hrtime.bigint(),
  milliseconds = (value) => Number(value) / 1e6;
export function percentile(values, fraction) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)] ?? 0;
}
function latency(values) {
  return {
    samplesMs: values,
    medianMs: percentile(values, 0.5),
    p95Ms: percentile(values, 0.95),
    maxMs: Math.max(0, ...values),
  };
}
function jobs(configurationHash, navigationV2 = false) {
  return [
    {
      name: 'desktopBootstrap',
      kind: 'desktop.read',
      input: {
        taskId: null,
        archived: false,
        limit: 20,
        knownConfigurationHash: configurationHash,
      },
    },
    {
      name: 'selectedDesktop',
      kind: 'desktop.read',
      input: {
        taskId: ACTIVE_TASK,
        archived: false,
        limit: 20,
        knownConfigurationHash: configurationHash,
      },
    },
    {
      name: 'userTaskLatest',
      kind: 'control.userTask',
      input: { taskId: ACTIVE_TASK, afterSequence: 0, latest: true, limit: 20 },
    },
    {
      name: 'navigationArchiveSearch',
      kind: 'control.navigationQuery',
      input: { realm: 'conversations', query: 'Scale archive', archived: 'only', limit: 20 },
    },
    { name: 'resourceCatalog', kind: 'resources.command', input: { operation: 'catalog' } },
    { name: 'info', kind: 'info', input: undefined },
    ...(navigationV2
      ? [
          {
            name: 'navigationArchiveSearchV2',
            kind: 'control.navigationQuery',
            input: {
              realm: 'conversations',
              query: 'Scale archive',
              archived: 'only',
              limit: 20,
              cursorVersion: 2,
            },
          },
        ]
      : []),
  ];
}
function assertReply(job, result, seed) {
  if (job.name === 'desktopBootstrap') {
    assert.equal(result.navigation.conversations.length, 1);
    assert.equal(result.view, null);
  }
  if (job.name === 'selectedDesktop') {
    assert.equal(result.view.task.id, ACTIVE_TASK);
    assert.equal(result.view.operations.length, Math.min(20, seed.activeTurns));
    assert.equal(result.view.budget.spent, seed.activeTurns);
  }
  if (job.name === 'userTaskLatest') {
    assert.equal(result.totalMessages, seed.activeMessages);
    assert.equal(result.totalTurns, seed.activeTurns);
    assert.equal(result.messages.length, Math.min(20, seed.activeMessages));
    assert.equal(result.view.operations.length, Math.min(20, seed.activeTurns));
    assert.equal(result.view.budget.spent, seed.activeTurns);
  }
  if (job.name === 'navigationArchiveSearch' || job.name === 'navigationArchiveSearchV2') {
    assert.equal(result.total, seed.archivedTasks);
    assert.equal(result.items.length, Math.min(20, seed.archivedTasks));
  }
  if (job.name === 'resourceCatalog') {
    assert.equal(result.connections.length, seed.activeApiCount);
    assert.equal(result.models.length, seed.activeModelCount);
    assert.ok(result.connections.every((row) => !Object.hasOwn(row, 'credentialRef')));
  }
}
function observer(client, instrumented) {
  const worker = client.worker,
    originalPost = worker.postMessage.bind(worker),
    pending = new Map(),
    diagnostics = new Map(),
    listeners = new Map();
  let capture;
  worker.postMessage = (message, ...args) => {
    if (capture && message.id) {
      capture.id = message.id;
      capture.postedNs = clock();
      pending.set(message.id, capture);
    }
    return originalPost(message, ...args);
  };
  worker.on('message', (message) => {
    if (!message.__lifecycleScaleProbe) return;
    diagnostics.set(message.id, message.metrics);
    listeners.get(message.id)?.(message.metrics);
    listeners.delete(message.id);
  });
  return {
    async call(job) {
      const row = { name: job.name, kind: job.kind, startedNs: clock() };
      capture = row;
      const promise = client.request(job.kind, job.input);
      capture = undefined;
      const result = await promise;
      row.endedNs = clock();
      assert.ok(row.id);
      const jsonUtf8ResponseBytes = Buffer.byteLength(JSON.stringify(result)),
        v8SerializedResponseBytes = serialize(result).byteLength;
      let metrics;
      if (instrumented)
        metrics =
          diagnostics.get(row.id) ??
          (await new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
              listeners.delete(row.id);
              reject(Error('PROBE_REPLY_TIMEOUT'));
            }, 10000);
            listeners.set(row.id, (value) => {
              clearTimeout(timer);
              resolve(value);
            });
          }));
      pending.delete(row.id);
      diagnostics.delete(row.id);
      return {
        result,
        wallMs: milliseconds(row.endedNs - row.startedNs),
        jsonUtf8ResponseBytes,
        v8SerializedResponseBytes,
        ...(metrics
          ? {
              metrics: {
                ...metrics,
                sendToHandlerMs: milliseconds(BigInt(metrics.startedNs) - row.postedNs),
                promiseQueueMs: milliseconds(
                  BigInt(metrics.startedNs) - BigInt(metrics.receivedNs),
                ),
                handlerMs: milliseconds(BigInt(metrics.endedNs) - BigInt(metrics.startedNs)),
              },
            }
          : {}),
      };
    },
  };
}
function metricSummary(samples) {
  const metrics = samples.map((row) => row.metrics);
  return {
    samples: metrics,
    sendToHandler: latency(metrics.map((row) => row.sendToHandlerMs)),
    promiseQueue: latency(metrics.map((row) => row.promiseQueueMs)),
    handler: latency(metrics.map((row) => row.handlerMs)),
    sqlNative: latency(metrics.map((row) => Number(row.sqlNanoseconds) / 1e6)),
    jsonParses: metrics.map((row) => row.jsonParses),
    jsonInputBytes: metrics.map((row) => row.jsonInputBytes),
    nativeRows: metrics.map((row) => row.nativeRows),
    maxNativeBatchRows: metrics.map((row) => row.maxNativeBatchRows),
    observedHeapUsedBeforeAfterMax: Math.max(
      ...metrics.flatMap((row) => [row.beforeMemory.heapUsed, row.afterMemory.heapUsed]),
    ),
  };
}
/** Real KernelClient and real production Worker; the second pass adds a test-only observer. */
export async function measureScale(directory, seed, options, instrumented) {
  const oldProbe = process.env.HORAE_LIFECYCLE_SCALE_PROBE,
    oldDirectory = process.env.HORAE_LIFECYCLE_SCALE_DIRECTORY;
  process.env.HORAE_LIFECYCLE_SCALE_PROBE = instrumented ? '1' : '0';
  process.env.HORAE_LIFECYCLE_SCALE_DIRECTORY = directory;
  let client;
  try {
    if (typeof global.gc === 'function') global.gc();
    const openStart = clock();
    client = await KernelClient.open(directory, { leaseMs: 60000 });
    const openMs = milliseconds(clock() - openStart);
    const observe = observer(client, instrumented),
      configuration = (await client.request('desktop.read', { taskId: null })).configurationHash;
    const before = instrumented
        ? await client.request('__lifecycleScaleProbe.snapshot')
        : process.memoryUsage(),
      cases = [];
    for (const job of jobs(configuration, options.navigationV2)) {
      for (let n = 0; n < options.warmups; n++)
        assertReply(job, (await observe.call(job)).result, seed);
      const count = instrumented ? options.probeSamples : options.samples,
        samples = [];
      for (let n = 0; n < count; n++) {
        const sample = await observe.call(job);
        assertReply(job, sample.result, seed);
        samples.push(sample);
      }
      const bytes = samples.map(({ jsonUtf8ResponseBytes, v8SerializedResponseBytes }) => ({
        jsonUtf8ResponseBytes,
        v8SerializedResponseBytes,
      }));
      const normalized =
        job.name === 'info'
          ? { ...samples[0].result, ownerEpoch: null }
          : job.kind === 'desktop.read'
            ? { ...samples[0].result, configurationHash: 'actor-configuration-epoch' }
            : samples[0].result;
      const replyDigest = createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
      cases.push({
        name: job.name,
        kind: job.kind,
        input: job.input,
        replyDigest,
        ...latency(samples.map((row) => row.wallMs)),
        bytes,
        returnedRows:
          job.name === 'userTaskLatest'
            ? samples[0].result.messages.length
            : job.name === 'navigationArchiveSearch' || job.name === 'navigationArchiveSearchV2'
              ? samples[0].result.items.length
              : undefined,
        ...(instrumented ? { work: metricSummary(samples) } : {}),
      });
    }
    const mixed = [
      jobs(configuration).find((row) => row.name === 'userTaskLatest'),
      ...Array.from({ length: options.burst - 1 }, () => ({
        name: 'infoBehindRead',
        kind: 'info',
      })),
    ];
    const burst = await Promise.all(mixed.map((job) => observe.call(job)));
    const after = instrumented
      ? await client.request('__lifecycleScaleProbe.snapshot')
      : process.memoryUsage();
    return {
      mode: instrumented ? 'instrumented-structure' : 'unmodified-rpc',
      openMs,
      before,
      after,
      cases,
      burst: burst.map(({ result, ...sample }) => sample),
      memoryNote: instrumented
        ? 'Worker isolate heap; RSS is shared by this Node process. Before/after maxima are observations, not allocation peaks.'
        : 'Parent isolate heap and process RSS; no claim of Worker-only heap.',
      runtime: await client.info(),
    };
  } finally {
    await client?.close();
    if (oldProbe === undefined) delete process.env.HORAE_LIFECYCLE_SCALE_PROBE;
    else process.env.HORAE_LIFECYCLE_SCALE_PROBE = oldProbe;
    if (oldDirectory === undefined) delete process.env.HORAE_LIFECYCLE_SCALE_DIRECTORY;
    else process.env.HORAE_LIFECYCLE_SCALE_DIRECTORY = oldDirectory;
  }
}
