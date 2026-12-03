import assert from 'node:assert/strict';
import { createHash, createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { MessageChannel, Worker } from 'node:worker_threads';
import {
  hash,
  lifecycleCounts,
  assertDrained,
  treeIdentity,
} from './lifecycle-stability-metrics.mjs';

export const FIXTURE_CONNECTION = 'p08-offline-fixture';
export const TASKS = { completed: 'p08-completed-task', cancelled: 'p08-cancelled-task' };
// Public test-only key, encrypting exclusively the literal synthetic fixture
// credential. It is required to replay the same seed in separate processes.
const key = createHash('sha256').update('Horae P08 public synthetic fixture key v1').digest();
export function protector() {
  return {
    async protectSecret(bytes) {
      const iv = randomBytes(12),
        cipher = createCipheriv('aes-256-gcm', key, iv);
      const content = Buffer.concat([cipher.update(bytes), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), content]);
    },
    async unprotectSecret(value) {
      const bytes = Buffer.from(value),
        cipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
      cipher.setAuthTag(bytes.subarray(12, 28));
      return Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]);
    },
  };
}
function price() {
  const rate = { numerator: 0, denominator: 1 };
  return {
    id: 'p08-fixed',
    revision: 1,
    provider: 'openai',
    model: 'p08-offline',
    usageProfile: 'openai-responses-text-v1',
    currency: 'USD',
    unit: 'microUSD',
    requestShape: 'text-single-standard-no-tools-v1',
    rates: {
      input: rate,
      cachedInput: rate,
      output: rate,
      cacheWriteShort: rate,
      cacheWriteLong: rate,
    },
    fixedRequestMicroUsd: 10,
    inputTokenCeiling: 100000,
    outputTokenCeiling: 100,
    provenance: {
      kind: 'user-configured',
      reference: 'Public deterministic P08 fixture; no provider invoice',
    },
  };
}
export async function modules(dist) {
  const load = (path) => import(pathToFileURL(resolve(dist, path)).href);
  const [kernel, control, storage, vault, model] = await Promise.all([
    load('packages/kernel/src/index.js'),
    load('packages/control/src/service.js'),
    load('packages/storage/src/index.js'),
    load('packages/control/src/vault.js'),
    load('packages/kernel/src/model-contract.js'),
  ]);
  return { ...kernel, ...control, ...storage, ...vault, ...model };
}
export async function prepareSeed(directory, dist) {
  mkdirSync(directory, { recursive: false });
  const dataDir = join(directory, 'data');
  const m = await modules(dist),
    client = await m.KernelClient.open(dataDir);
  try {
    const vault = new m.CredentialVault(dataDir, protector());
    const credentialRef = await vault.put('P08-OFFLINE-SYNTHETIC-NOT-A-REAL-KEY');
    await client.request('connection.save', {
      expectedRevision: null,
      record: {
        id: FIXTURE_CONNECTION,
        label: 'P08 immutable synthetic fixture',
        provider: 'openai',
        model: 'p08-offline',
        revision: 1,
        credentialRef,
        verification: 'UNTESTED',
        deleted: false,
      },
    });
    for (const [family, taskId] of Object.entries(TASKS)) {
      const input = {
        id: 'p08-create-' + family,
        taskId,
        connectionId: FIXTURE_CONNECTION,
        connectionRevision: 1,
        title: 'P08 ' + family,
        prompt: m.reasoningCertificatePrompt(),
        budgetMicroUsd: 1000,
        maxOutputTokens: 100,
        priceProfile: price(),
      };
      await client.request('control.modelCreate', { ...input, hash: hash(JSON.stringify(input)) });
    }
  } finally {
    await client.close();
  }
  const identity = treeIdentity(dataDir);
  writeFileSync(
    join(directory, 'seed.json'),
    JSON.stringify(
      {
        kind: 'p08-fixed-data-seed-v1',
        createdAt: new Date().toISOString(),
        tasks: TASKS,
        realCredentials: false,
        realNetwork: false,
        identity,
      },
      null,
      2,
    ) + '\n',
    { flag: 'wx' },
  );
  return identity;
}
export function verifySeed(directory) {
  const manifest = JSON.parse(readFileSync(join(directory, 'seed.json'), 'utf8'));
  assert.deepEqual(treeIdentity(join(directory, 'data')), manifest.identity);
  assert.deepEqual(manifest.tasks, TASKS);
  return manifest;
}
export async function openInstrumented(dataDir, dist, KernelClient) {
  const { port1, port2 } = new MessageChannel();
  const worker = new Worker(new URL('./lifecycle-stability-worker.mjs', import.meta.url), {
    workerData: {
      dataDir,
      leaseMs: 10000,
      telemetryPort: port2,
      applicationWorker: pathToFileURL(resolve(dist, 'packages/kernel/src/worker.js')).href,
    },
    transferList: [port2],
    execArgv: process.execArgv.filter((arg) => arg !== '--expose-gc'),
  });
  // TypeScript's private constructor compiles to the normal JavaScript runtime
  // constructor. This tool-only seam preserves every real client handler.
  const client = new KernelClient(worker, dataDir);
  await client.request('ready');
  let sequence = 0;
  return {
    client,
    async sample() {
      const id = ++sequence;
      return new Promise((accept, reject) => {
        const timer = setTimeout(() => {
          port1.off('message', receive);
          reject(new Error('P08_TELEMETRY_TIMEOUT'));
        }, 5000);
        const receive = (message) => {
          if (message.id !== id) return;
          clearTimeout(timer);
          port1.off('message', receive);
          accept(message);
        };
        port1.on('message', receive);
        port1.postMessage({ id });
      });
    },
    closeTelemetry() {
      port1.close();
    },
  };
}
export function completedResponse() {
  const candidate = JSON.stringify({
    fixture: 'reasoning-induction/v1',
    stage: 'complete',
    claim: 'sum_1_to_n',
    domain: 'nonnegative_integers',
    base: { n: 0, lhs: 0, rhs: 0 },
    step: { lhsCoefficients: [1, 3, 2], rhsCoefficients: [1, 3, 2] },
    assumptions: ['induction_hypothesis'],
  });
  const events = [
    { type: 'response.output_text.delta', delta: candidate },
    {
      type: 'response.completed',
      response: {
        status: 'completed',
        model: 'p08-offline',
        service_tier: 'default',
        output: [],
        usage: {
          input_tokens: 4,
          output_tokens: 2,
          total_tokens: 6,
          input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
        },
      },
    },
  ];
  return new Response(events.map((v) => `data: ${JSON.stringify(v)}\n\n`).join(''), {
    headers: { 'content-type': 'text/event-stream' },
  });
}
export function assertClosed(service, client) {
  const counts = lifecycleCounts(service, client);
  assertDrained(counts);
  return counts;
}
