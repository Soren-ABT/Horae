// Run after pnpm build. Both readers sample the same generated stream and clock.
import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { AssistantPreview } from '../dist/packages/control/src/assistant-preview.js';
import {
  openPreviewChannel,
  requestPreviewFrame,
} from '../dist/packages/control/src/preview-channel.js';
import { PreviewReaders } from '../dist/packages/control/src/preview-readers.js';
import { authenticatedRequest, PipeAuthenticator } from '../dist/packages/control/src/pipe-auth.js';
import {
  hasUnixControl,
  openUnixControl,
  requestUnixControl,
} from '../dist/packages/control/src/unix-control.js';
import { NativePipeServer, requestNativePipe } from '../dist/packages/host/src/index.js';

const session = { taskId: 'bench-task', runId: 'bench-run' };
const method = 'desktop.readAssistantPreview';
const key = randomBytes(32);
const identity = {
  protocolVersion: 1,
  instanceId: randomUUID(),
  dataDirHash: 'a'.repeat(64),
  ownerEpoch: 1,
};
const name = 'horae-preview-bench-' + identity.instanceId;
const total = 96;
const operationId = 'bench-op';
const preview = new AssistantPreview(operationId);
const readers = new PreviewReaders();
const times = [];
const newServer = await openPreviewChannel(key, identity, async (input) =>
  readers.read(input, () => preview.read(input)),
);
const oldAuth = new PipeAuthenticator(key, identity, async (_method, input) => preview.read(input));
const options = { name, onRequest: (bytes) => oldAuth.handle(bytes), onError() {} };
const unix = hasUnixControl();
const oldServer = await (unix ? openUnixControl(options) : NativePipeServer.open(options));
const oldTransport = unix
  ? (bytes) => requestUnixControl(name, bytes)
  : (bytes) => requestNativePipe(name, bytes, 15_000);
const signal = AbortSignal.timeout(30_000);
const newTransport = (bytes) => requestPreviewFrame(newServer.port, bytes, signal);
const quantile = (sorted, q) => Number(sorted[Math.ceil(q * sorted.length) - 1].toFixed(2));

async function sample(held) {
  let cursor = 0,
    calls = 0,
    fastUntil = 0;
  const lags = [],
    readerId = randomUUID();
  while (cursor < total) {
    const started = performance.now();
    const req = { ...session, ...(cursor > 0 ? { operationId, afterSequence: cursor } : {}) };
    const page = held
      ? await authenticatedRequest(key, identity, newTransport, method, {
          ...req,
          readerId,
          waitMs: 8000,
        })
      : await authenticatedRequest(key, identity, oldTransport, method, req, undefined, {
          responseMode: 'poll-v1',
        });
    const now = performance.now();
    calls++;
    if (page?.text) fastUntil = now + 650;
    while (page && cursor < page.nextSequence) lags.push(now - times[cursor++]);
    if (!held && cursor < total) {
      const cadence = now < fastUntil ? 85 : 160;
      await delay(Math.max(16, cadence - (now - started)));
    }
  }
  lags.sort((a, b) => a - b);
  return {
    samples: lags.length,
    reads: calls,
    p50_ms: quantile(lags, 0.5),
    p95_ms: quantile(lags, 0.95),
  };
}

try {
  const old = sample(false),
    current = sample(true);
  await delay(200);
  for (let index = 0; index < total; index++) {
    await delay(index === 32 || index === 64 ? 820 : 8 + ((index * 19) % 57));
    times.push(performance.now());
    preview.observe({ type: 'text', delta: String.fromCharCode(65 + (index % 26)) }, index + 1);
    readers.changed(session.taskId, session.runId);
  }
  console.log(
    JSON.stringify(
      {
        platform: process.platform,
        from: 'public preview input',
        to: 'authenticated client read resolved',
        legacyPolling: await old,
        subscription: await current,
      },
      null,
      2,
    ),
  );
} finally {
  readers.close();
  newServer.close();
  await oldServer.close();
  key.fill(0);
}
