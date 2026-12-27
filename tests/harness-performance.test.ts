import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { cpus, platform } from 'node:os';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { expect, test, vi } from 'vitest';
import { HoraeClient, type RunRef, type SessionStreamEvent } from '../packages/sdk/src/index.js';
import { completion, replayHarness, sse, sseHeaders } from './helpers/harness-replay.js';

const DELTAS = 100_000;
const dedicated = process.env.HORAE_BATCH6_PERFORMANCE === '1';
const clock = () => performance.timeOrigin + performance.now();
const textFrame = (delta: string) => sse({ type: 'response.output_text.delta', delta });
const answer = (text: string) =>
  completion([{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }]);

function summary(values: number[]) {
  const sorted = values.toSorted((a, b) => a - b);
  const at = (p: number) => sorted[Math.ceil(p * sorted.length) - 1];
  return { samples: values.length, p50: at(0.5), p95: at(0.95) };
}

function benchmarkGC(): (() => void) | undefined {
  if (!dedicated) return undefined;
  if (globalThis.gc) return globalThis.gc;
  // Some Vitest worker pools filter Node flags. A fresh V8 context sees the flag.
  setFlagsFromString('--expose-gc');
  return runInNewContext('gc') as () => void;
}

async function reportBenchmark(name: string, report: unknown) {
  const label = process.env.HORAE_BENCH_LABEL ?? 'batch6';
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(label)) throw new Error('INVALID_BENCH_LABEL');
  await mkdir('.cache', { recursive: true });
  await writeFile(`.cache/${label}-${name}.json`, JSON.stringify(report, null, 2) + '\n');
}

function gatedStream(gate: Promise<void>, finish: Promise<void>) {
  const delta = sse({ type: 'response.reasoning_summary_text.delta', delta: 'token ' });
  const encoder = new TextEncoder();
  let sent = 0;
  return new Response(
    new ReadableStream({
      async pull(controller) {
        if (sent < DELTAS) {
          const count = Math.min(256, DELTAS - sent);
          controller.enqueue(encoder.encode(delta.repeat(count)));
          sent += count;
        } else if (sent === DELTAS) {
          sent++;
          controller.enqueue(encoder.encode(textFrame('Public prefix ')));
        } else if (sent === DELTAS + 1) {
          sent++;
          await gate;
          controller.enqueue(encoder.encode(textFrame('next frame')));
        } else {
          await finish;
          controller.enqueue(encoder.encode(sse(answer('Public prefix next frame'))));
          controller.close();
        }
      },
    }),
    { headers: sseHeaders },
  );
}

type Preview = Extract<SessionStreamEvent, { type: 'output.preview' }>;
async function readPreview(events: AsyncGenerator<SessionStreamEvent>): Promise<Preview> {
  for await (const event of events) if (event.type === 'output.preview' && event.text) return event;
  throw new Error('Live preview was lost before the client received it');
}

test('reconnects to an active 100,000-delta provider stream and advances the same preview cursor', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'horae-stream-reconnect-'));
  const gate = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  let harness: Awaited<ReturnType<typeof replayHarness>> | undefined;
  try {
    let calls = 0;
    harness = await replayHarness(dataDir, async () => {
      calls++;
      return gatedStream(gate.promise, finish.promise);
    });
    const client = harness.client;
    const ref = await client.start({
      requestId: 'hundred-thousand',
      prompt: 'Answer from the frozen local stream.',
    });
    const base = await readPreview(client.events(ref, { signal: AbortSignal.timeout(60_000) }));
    expect(base).toMatchObject({ text: 'Public prefix ', reset: true, truncated: false });
    expect(base.nextSequence).toBeGreaterThan(DELTAS);

    const clientReplayMs: number[] = [],
      reconnectMs: number[] = [],
      retainedMiB: number[] = [],
      clientRetainedMiB: number[] = [];
    const wire =
      [base, { type: 'run.status', cursor: 1, run: { outcome: 'DELIVERED' } }]
        .map((frame) => JSON.stringify(frame))
        .join('\n') + '\n';
    const decoder = new HoraeClient({
      server: 'http://127.0.0.1:1',
      token: harness.token,
      fetch: async () => new Response(wire),
    });
    const gc = benchmarkGC();
    for (let sample = 0; sample < (dedicated ? 100 : 3); sample++) {
      const measureHeap = gc && (sample < 3 || sample % 10 === 0);
      if (measureHeap) gc();
      const beforeClient = process.memoryUsage().heapUsed;
      const started = performance.now();
      expect(await readPreview(decoder.events(ref))).toEqual(base);
      clientReplayMs.push(performance.now() - started);
      if (measureHeap) {
        gc();
        clientRetainedMiB.push(
          Math.max(0, process.memoryUsage().heapUsed - beforeClient) / 2 ** 20,
        );
      }
      const before = process.memoryUsage().heapUsed;
      const reconnect = performance.now();
      const restored = await readPreview(
        client.events(ref, { signal: AbortSignal.timeout(5_000) }),
      );
      reconnectMs.push(performance.now() - reconnect);
      if (measureHeap) {
        gc();
        retainedMiB.push(Math.max(0, process.memoryUsage().heapUsed - before) / 2 ** 20);
      }
      expect(restored).toEqual(base);
    }

    const resume = readPreview(
      client.events(ref, { preview: base, signal: AbortSignal.timeout(5_000) }),
    );
    gate.resolve();
    const next = await resume;
    expect(next).toMatchObject({ operationId: base.operationId, text: 'next frame', reset: false });
    expect(next.nextSequence).toBeGreaterThan(base.nextSequence);
    finish.resolve();
    const terminal = await Array.fromAsync(
      client.events(ref, { signal: AbortSignal.timeout(60_000) }),
    );
    expect(terminal.at(-1)).toMatchObject({ type: 'run.status', run: { outcome: 'DELIVERED' } });
    const result = await client.result(ref);
    expect(result.lastMessage?.text).toBe('Public prefix next frame');
    expect(result.timing).toMatchObject({
      acceptedAt: expect.any(Number),
      runAuthorizedAt: expect.any(Number),
      firstTurnAdmittedAt: expect.any(Number),
      requestStartedAt: expect.any(Number),
      providerFirstEventAt: expect.any(Number),
      firstEffectiveOutputAt: expect.any(Number),
      firstAnswerTextAt: expect.any(Number),
    });
    expect(result.timing!.firstAnswerTextAt).toBeGreaterThan(result.timing!.providerFirstEventAt!);
    expect(calls).toBe(1);
    if (dedicated) {
      const report = {
        platform: platform(),
        node: process.version,
        cpu: cpus()[0]?.model,
        rawReasoningDeltas: DELTAS,
        previewBytes: Buffer.byteLength(base.text),
        clientReplayMs: summary(clientReplayMs),
        clientRetainedMiB: summary(clientRetainedMiB),
        reconnectMs: summary(reconnectMs),
        retainedMiB: retainedMiB.length ? summary(retainedMiB) : null,
      };
      await reportBenchmark('reconnect', report);
      expect(report.clientReplayMs.p50).toBeLessThanOrEqual(125);
      expect(report.clientRetainedMiB?.p50).toBeLessThanOrEqual(30);
      expect(report.retainedMiB?.p50).toBeLessThanOrEqual(30);
    }
  } finally {
    gate.resolve();
    finish.resolve();
    await harness?.close();
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5 });
  }
}, 140_000);

test.runIf(dedicated)(
  'measures cold and warm host milestones and client receipt using fixed model output',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'horae-latency-'));
    const fetchModel: typeof fetch = async () =>
      new Response(textFrame('Measured delivery.') + sse(answer('Measured delivery.')), {
        headers: sseHeaders,
      });
    async function sample(client: HoraeClient, begin: number, id: string) {
      const submitted = clock();
      const ref: RunRef = await client.start({
        requestId: id,
        prompt: 'Measure a fixed response.',
      });
      let received: number | undefined;
      await Array.fromAsync(
        client.events(ref, {
          onReceive(event, at) {
            if (event.type === 'message' || (event.type === 'output.preview' && event.text))
              received ??= at;
          },
        }),
      );
      const { timing, run } = await client.result(ref);
      expect(run.outcome).toBe('DELIVERED');
      const {
        acceptedAt,
        runAuthorizedAt,
        firstTurnAdmittedAt,
        requestStartedAt,
        providerFirstEventAt,
        firstEffectiveOutputAt,
        firstAnswerTextAt,
      } = timing!;
      expect([
        acceptedAt,
        runAuthorizedAt,
        firstTurnAdmittedAt,
        requestStartedAt,
        providerFirstEventAt,
        firstEffectiveOutputAt,
        firstAnswerTextAt,
        received,
      ]).toEqual(Array(8).fill(expect.any(Number)));
      expect(received).toBeGreaterThanOrEqual(submitted);
      return {
        startup: submitted - begin,
        admission: acceptedAt! - submitted,
        queue: runAuthorizedAt! - acceptedAt!,
        turnAdmission: firstTurnAdmittedAt! - runAuthorizedAt!,
        dispatch: requestStartedAt! - firstTurnAdmittedAt!,
        providerFirst: providerFirstEventAt! - requestStartedAt!,
        effective: firstEffectiveOutputAt! - submitted,
        answer: firstAnswerTextAt! - submitted,
        client: received! - submitted,
      };
    }
    const cold: Awaited<ReturnType<typeof sample>>[] = [],
      warm: typeof cold = [];
    try {
      for (let sequence = 0; sequence < 100; sequence++) {
        const begin = clock();
        const harness = await replayHarness(join(root, String(sequence)), fetchModel);
        try {
          cold.push(await sample(harness.client, begin, 'cold'));
          warm.push(await sample(harness.client, clock(), 'warm'));
        } finally {
          await harness.close();
        }
      }
      const aggregate = (samples: typeof cold) =>
        Object.fromEntries(
          Object.keys(samples[0]!).map((key) => [
            key,
            summary(samples.map((row) => row[key as keyof typeof row])),
          ]),
        );
      await reportBenchmark('latency', { cold: aggregate(cold), warm: aggregate(warm) });
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 5 });
    }
  },
  15 * 60_000,
);

test('retains the original acceptance time when a queued submission receives its own run', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'horae-measured-queue-'));
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let harness: Awaited<ReturnType<typeof replayHarness>> | undefined;
  try {
    let calls = 0;
    harness = await replayHarness(dataDir, async () => {
      if (++calls === 1) {
        entered.resolve();
        await release.promise;
      }
      const text = 'Fixed recorded answer.';
      return new Response(textFrame(text) + sse(answer(text)), { headers: sseHeaders });
    });
    const { client } = harness;
    const first = await client.start({
      requestId: 'active-timing',
      prompt: 'Keep this run active.',
    });
    await entered.promise;
    const accepted = clock();
    const waiting = await client.submit(first.sessionId, {
      requestId: 'queued-timing',
      prompt: 'Report after the active provider settles.',
      intent: 'QUEUE',
      fence: (await client.session(first.sessionId)).fence,
    });
    expect(waiting.status).toBe('QUEUED');
    await delay(30);
    release.resolve();
    const next = await vi.waitFor(
      async () => {
        const current = await client.submission(first.sessionId, waiting.requestId);
        expect(current).toMatchObject({ status: 'APPLIED', runId: expect.any(String) });
        return { sessionId: first.sessionId, runId: current.runId! };
      },
      { timeout: 12_000 },
    );
    await Array.fromAsync(client.events(next));
    const { timing, run } = await client.result(next);
    expect(run.outcome).toBe('DELIVERED');
    expect(timing!.acceptedAt).toBeGreaterThanOrEqual(accepted - 1);
    expect(timing!.runAuthorizedAt! - timing!.acceptedAt!).toBeGreaterThanOrEqual(30);
    expect(timing!.providerFirstEventAt).toBeGreaterThanOrEqual(timing!.requestStartedAt!);
    expect(calls).toBe(2);
  } finally {
    release.resolve();
    await harness?.close();
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5 });
  }
}, 25_000);
