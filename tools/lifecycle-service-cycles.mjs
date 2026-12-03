import assert from 'node:assert/strict';
import { randomBytes, createCipheriv, createDecipheriv } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { KernelClient } from '../dist/packages/kernel/src/index.js';
import { DesktopService } from '../dist/packages/control/src/service.js';
import { withOfflineMaintenance } from '../dist/packages/storage/src/index.js';

function protector() {
  const key = randomBytes(32);
  return {
    async protectSecret(bytes) {
      const iv = randomBytes(12),
        cipher = createCipheriv('aes-256-gcm', key, iv);
      return encrypt(cipher, iv, bytes);
    },
    async unprotectSecret(value) {
      const bytes = Buffer.from(value),
        cipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
      cipher.setAuthTag(bytes.subarray(12, 28));
      return Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]);
    },
  };
}
function encrypt(cipher, iv, bytes) {
  const content = Buffer.concat([cipher.update(bytes), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), content]);
}
function fixedPrice() {
  const rate = { numerator: 0, denominator: 1 };
  return {
    id: 'lifecycle-fixed',
    revision: 1,
    provider: 'openai',
    model: 'lifecycle-fixture',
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
      reference: 'Deterministic lifecycle fixture; no provider invoice',
    },
  };
}
function completedResponse() {
  const candidate = JSON.stringify({
    fixture: 'reasoning-induction/v1',
    stage: 'complete',
    claim: 'sum_1_to_n',
    domain: 'nonnegative_integers',
    base: { n: 0, lhs: 0, rhs: 0 },
    step: { lhsCoefficients: [1, 3, 2], rhsCoefficients: [1, 3, 2] },
    assumptions: ['induction_hypothesis'],
  });
  return new Response(
    [
      { type: 'response.output_text.delta', delta: candidate },
      {
        type: 'response.completed',
        response: {
          status: 'completed',
          model: 'lifecycle-fixture',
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
    ]
      .map((value) => `data: ${JSON.stringify(value)}\n\n`)
      .join(''),
    { headers: { 'content-type': 'text/event-stream' } },
  );
}
export async function runServiceCycles(root, count = 8) {
  const results = [];
  for (let index = 0; index < count; index++)
    results.push(await serviceCycle(join(root, `service-${index}`), index));
  return {
    count,
    results,
    privateSupervisorMapCounts:
      'not exposed; public drain/stop, fixture I/O and producer lifecycle are verified',
  };
}
async function serviceCycle(dataDir, index) {
  const client = await KernelClient.open(dataDir);
  let active = 0,
    calls = 0,
    aborted = 0,
    entered;
  const started = new Promise((resolve) => {
    entered = resolve;
  });
  const slow = index % 2 === 1;
  const service = new DesktopService(client, dataDir, () => {}, protector(), true, {
    modelRequestTimeoutMs: 5000,
    modelFetch: async (_url, init) => {
      calls++;
      active++;
      entered();
      try {
        if (!slow) return completedResponse();
        return await new Promise((_resolve, reject) => {
          const abort = () => {
            aborted++;
            reject(Object.assign(new Error('Fixture cancellation'), { name: 'AbortError' }));
          };
          if (init?.signal?.aborted) abort();
          else init?.signal?.addEventListener('abort', abort, { once: true });
        });
      } finally {
        active--;
      }
    },
  });
  let result;
  try {
    const connection = await service.handle('desktop.saveConnection', {
      id: `connection-${index}`,
      label: 'Lifecycle fixture',
      provider: 'openai',
      model: 'lifecycle-fixture',
      apiKey: 'OFFLINE-FIXTURE-NOT-A-REAL-KEY',
    });
    const task = await service.handle('desktop.createModelTask', {
      connectionId: connection.id,
      connectionRevision: connection.revision,
      budgetMicroUsd: 1000,
      maxOutputTokens: 100,
      priceProfile: fixedPrice(),
    });
    await service.handle('desktop.runTask', task.task.id);
    await started;
    let stopUnconfirmed = false;
    if (slow) {
      try {
        await service.stopActive();
      } catch (error) {
        assert.match(error.message, /STOP_UNCONFIRMED/);
        stopUnconfirmed = true;
      }
    }
    await service.drain();
    const view = await client.view(task.task.id);
    assert.equal(active, 0);
    assert.equal(calls, 1);
    if (slow) {
      assert.equal(aborted, 1);
      assert.equal(stopUnconfirmed, true);
      assert.equal(view.task.status, 'CANCELLED');
      assert.equal(view.budget.unknown, 10);
      await assert.rejects(service.handle('desktop.runTask', task.task.id), /SERVICE_STOPPING/);
    } else {
      assert.equal(view.task.status, 'ACCEPTED');
      assert.equal(view.budget.spent, 10);
      assert.equal(view.budget.unknown, 0);
      assert.equal((await service.stopActive()).stopped, true);
    }
    result = {
      index,
      slow,
      calls,
      aborted,
      activeAfterDrain: active,
      drainResolved: true,
      stopUnconfirmed,
      taskStatus: view.task.status,
      budget: view.budget,
    };
  } finally {
    await service.drain();
    await client.close();
  }
  assert.deepEqual(readdirSync(join(dataDir, '.horae-writers')), []);
  assert.equal(await withOfflineMaintenance(dataDir, () => true), true);
  return { ...result, producerPinsAfterClose: 0, maintenanceAdmitted: true };
}
