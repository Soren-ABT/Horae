import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { KernelClient } from '../dist/packages/kernel/src/index.js';
import { DesktopService } from '../packages/control/src/service.js';
import type { SecretProtector } from '../packages/control/src/vault.js';
import type {
  ModelResourceCatalog,
  ModelEntryProbeResult,
} from '../packages/contracts/src/model-resources.js';
import type { UserTaskView } from '../packages/contracts/src/user-task.js';

const envs: Array<{ directory: string; client: KernelClient; service: DesktopService }> = [];
const releases: Array<() => void> = [];
afterEach(async () => {
  for (const release of releases.splice(0)) release();
  for (const e of envs.splice(0)) {
    await e.service.stopActive().catch(() => {});
    await e.service.drain();
    await e.client.close();
    if (
      dirname(resolve(e.directory)) !== resolve(tmpdir()) ||
      !basename(e.directory).startsWith('horae-resource-probe-race-')
    )
      throw new Error('UNSAFE_TEST_CLEANUP');
    rmSync(e.directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
function gate() {
  let release!: () => void;
  const promise = new Promise<void>((r) => (release = r));
  releases.push(release);
  return { promise, release };
}
function protector(beforeDecrypt?: (value: string) => Promise<void>): SecretProtector {
  const key = randomBytes(32);
  return {
    async protectSecret(bytes) {
      const iv = randomBytes(12),
        cipher = createCipheriv('aes-256-gcm', key, iv);
      const data = Buffer.concat([cipher.update(bytes), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), data]);
    },
    async unprotectSecret(bytes) {
      const value = Buffer.from(bytes),
        cipher = createDecipheriv('aes-256-gcm', key, value.subarray(0, 12));
      cipher.setAuthTag(value.subarray(12, 28));
      const plain = Buffer.concat([cipher.update(value.subarray(28)), cipher.final()]);
      await beforeDecrypt?.(plain.toString('utf8'));
      return plain;
    },
  };
}
function response(model = 'offline-model', text = 'OK') {
  return new Response(
    [
      { type: 'response.output_text.delta', delta: text },
      {
        type: 'response.completed',
        response: {
          id: randomUUID(),
          status: 'completed',
          model,
          output: [],
          service_tier: 'default',
          usage: {
            input_tokens: 4,
            output_tokens: 2,
            total_tokens: 6,
            input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
            output_tokens_details: { reasoning_tokens: 0 },
          },
        },
      },
    ]
      .map((f) => `data: ${JSON.stringify(f)}\n\n`)
      .join(''),
    { headers: { 'content-type': 'text/event-stream' } },
  );
}
async function until(check: () => Promise<boolean>, timeout = 5000) {
  const deadline = Date.now() + timeout;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('EXPECTED_RESOURCE_STATE_NOT_REACHED');
    await new Promise((r) => setTimeout(r, 10));
  }
}
async function setup(
  fetcher: typeof fetch = async () => response(),
  beforeDecrypt?: (value: string) => Promise<void>,
) {
  const directory = mkdtempSync(join(tmpdir(), 'horae-resource-probe-race-')),
    client = await KernelClient.open(directory);
  const requests: Array<{ key: string | null; model: string }> = [];
  const service = new DesktopService(client, directory, () => {}, protector(beforeDecrypt), true, {
    connectionProbeTimeoutMs: 5000,
    modelRequestTimeoutMs: 5000,
    modelFetch: async (url, init) => {
      expect(String(url)).toBe('https://offline.example/v1/responses');
      requests.push({
        key: new Headers(init?.headers).get('authorization'),
        model: JSON.parse(String(init?.body)).model,
      });
      return fetcher(url, init);
    },
  });
  envs.push({ directory, client, service });
  const saveApi = (revision?: number, key = 'OFFLINE-KEY-A') =>
    service.handle('desktop.saveApiConnection', {
      id: 'api',
      ...(revision ? { expectedRevision: revision } : {}),
      label: 'Offline',
      provider: 'openai',
      endpoint: 'https://offline.example/v1',
      apiKey: key,
      quota: { concurrency: 4 },
    });
  const saveModel = (revision?: number, model = 'offline-model') =>
    service.handle('desktop.saveModelEntry', {
      id: 'model',
      ...(revision ? { expectedRevision: revision } : {}),
      apiConnectionId: 'api',
      model,
      maxOutputTokens: 1000,
    });
  const catalog = () =>
    service.handle('desktop.listModelResources', {}) as Promise<ModelResourceCatalog>;
  const probe = (revision = 1) =>
    service.handle('desktop.testModelEntry', {
      modelEntryId: 'model',
      expectedRevision: revision,
    }) as Promise<ModelEntryProbeResult>;
  const cancel = (revision = 1) =>
    service.handle('desktop.cancelModelEntryTest', {
      modelEntryId: 'model',
      expectedRevision: revision,
    });
  await saveApi();
  await saveModel();
  return { directory, client, service, requests, saveApi, saveModel, catalog, probe, cancel };
}

it('saving API keys, model parameters, role pools and preferences issues no test or model requests', async () => {
  const e = await setup();
  await e.saveApi(1, 'OFFLINE-KEY-B');
  await e.service.handle('desktop.saveModelEntry', {
    id: 'model',
    expectedRevision: 1,
    apiConnectionId: 'api',
    model: 'offline-model',
    parameters: { temperature: 0.2, topP: 0.9 },
    maxOutputTokens: 1000,
  });
  await e.service.handle('desktop.saveRolePool', {
    role: 'LARGE_EXECUTOR',
    expectedRevision: 0,
    members: [{ modelEntryId: 'model' }],
    defaultModelEntryId: 'model',
  });
  await e.service.handle('desktop.saveResourcePreferences', {
    expectedRevision: 0,
    strategy: 'SINGLE',
  });
  expect(e.requests).toEqual([]);
  expect((await e.catalog()).models[0]?.verification).toBe('UNTESTED');
});

it('rotation revokes an in-flight probe and its late successful transport cannot mark the new credential VERIFIED', async () => {
  const started = gate(),
    finishOld = gate();
  let calls = 0;
  const e = await setup(async () => {
    if (++calls === 1) {
      started.release();
      await finishOld.promise;
    }
    return response();
  });
  const old = e.probe();
  await started.promise;
  await e.saveApi(1, 'OFFLINE-KEY-B');
  expect(await old).toMatchObject({ status: 'FAILED', code: 'CONNECTION_CHANGED' });
  expect((await e.catalog()).models[0]?.verification).toBe('UNTESTED');
  expect(await e.probe()).toMatchObject({ status: 'SUCCESS' });
  expect((await e.catalog()).models[0]?.verification).toBe('VERIFIED');
  finishOld.release();
  await (e.service as any).connectionProbes.drain();
  expect((await e.catalog()).models[0]?.verification).toBe('VERIFIED');
  expect(e.requests.map((r) => r.key)).toEqual(['Bearer OFFLINE-KEY-A', 'Bearer OFFLINE-KEY-B']);
});

it('cancel after API rotation commits but before its ACK still aborts the original virtual connection', async () => {
  const started = gate(),
    finish = gate(),
    committed = gate(),
    acknowledge = gate();
  let aborted = false;
  const e = await setup(async (_url, init) => {
    init?.signal?.addEventListener('abort', () => (aborted = true), { once: true });
    started.release();
    await finish.promise;
    return response();
  });
  const old = e.probe();
  await started.promise;
  const request = e.client.request.bind(e.client);
  e.client.request = (async (kind: string, input?: any) => {
    const result = await request(kind, input);
    if (kind === 'resources.command' && input.operation === 'api.save') {
      committed.release();
      await acknowledge.promise;
    }
    return result;
  }) as typeof e.client.request;
  const rotation = e.saveApi(1, 'OFFLINE-KEY-B');
  await committed.promise;
  await e.cancel();
  await until(async () => aborted);
  expect(await old).toMatchObject({ status: 'FAILED', code: 'CONNECTION_CHANGED' });
  expect(e.requests).toHaveLength(1);
  acknowledge.release();
  await rotation;
  finish.release();
  expect((await e.catalog()).models[0]?.verification).toBe('UNTESTED');
});

it('changing model revision aborts its old probe and cancelling that revision cannot abort the replacement test', async () => {
  const started = gate(),
    finish = gate(),
    nextStarted = gate(),
    nextFinish = gate();
  let oldAborted = false,
    nextAborted = false,
    calls = 0;
  const e = await setup(async (_url, init) => {
    if (++calls === 1) {
      init?.signal?.addEventListener('abort', () => (oldAborted = true), { once: true });
      started.release();
      await finish.promise;
      return response();
    }
    init?.signal?.addEventListener('abort', () => (nextAborted = true), { once: true });
    nextStarted.release();
    await nextFinish.promise;
    return response();
  });
  const old = e.probe();
  await started.promise;
  await e.saveModel(1);
  await until(async () => oldAborted);
  const next = e.probe(2);
  await nextStarted.promise;
  await e.cancel(1);
  expect(nextAborted).toBe(false);
  nextFinish.release();
  expect(await next).toMatchObject({ status: 'SUCCESS' });
  await old;
  finish.release();
  await (e.service as any).connectionProbes.drain();
  expect((await e.catalog()).models[0]).toMatchObject({ revision: 2, verification: 'VERIFIED' });
});

it('the actor rejects a health update when rotation races between the control freshness read and test.result', async () => {
  const readyToMark = gate(),
    allowMark = gate();
  const e = await setup();
  const request = e.client.request.bind(e.client);
  e.client.request = (async (kind: string, input?: any) => {
    if (kind === 'resources.command' && input.operation === 'test.result') {
      readyToMark.release();
      await allowMark.promise;
    }
    return request(kind, input);
  }) as typeof e.client.request;
  const old = e.probe();
  await readyToMark.promise;
  await e.saveApi(1, 'OFFLINE-KEY-B');
  allowMark.release();
  await old;
  expect((await e.catalog()).models[0]?.verification).toBe('UNTESTED');
  expect(e.requests).toHaveLength(1);
});

it.each(['ApiConnection', 'ModelEntry'] as const)(
  'deleting %s revokes its in-flight probe without waiting for HTTP completion',
  async (resource) => {
    const started = gate(),
      finish = gate();
    let aborted = false;
    const e = await setup(async (_url, init) => {
      init?.signal?.addEventListener('abort', () => (aborted = true), { once: true });
      started.release();
      await finish.promise;
      return response();
    });
    const old = e.probe();
    await started.promise;
    await e.service.handle('desktop.delete' + resource, {
      id: resource === 'ApiConnection' ? 'api' : 'model',
      expectedRevision: 1,
    });
    await until(async () => aborted);
    expect(await old).toMatchObject({ status: 'FAILED', code: 'CONNECTION_CHANGED' });
    finish.release();
    expect(e.requests).toHaveLength(1);
  },
);

it('a key generation change during decryption is detected before model release and only the new key is sent', async () => {
  const decrypted = gate(),
    releaseOldKey = gate();
  let held = false;
  const e = await setup(
    async () =>
      response(
        'offline-model',
        JSON.stringify({
          version: 1,
          kind: 'candidate',
          message: 'Review the offline result.',
          frontier: { summary: 'Ready for human review.', nextSteps: [], unresolved: [] },
        }),
      ),
    async (value) => {
      if (value === 'OFFLINE-KEY-A' && !held) {
        held = true;
        decrypted.release();
        await releaseOldKey.promise;
      }
    },
  );
  await e.service.handle('desktop.saveRolePool', {
    role: 'LARGE_EXECUTOR',
    expectedRevision: 0,
    members: [{ modelEntryId: 'model' }],
    defaultModelEntryId: 'model',
  });
  const taskId = randomUUID();
  await e.service.handle('desktop.createAndStartResourceTask', {
    requestId: randomUUID(),
    taskId,
    goal: 'Return one offline candidate.',
    strategy: 'SINGLE',
  });
  await decrypted.promise;
  await e.saveApi(1, 'OFFLINE-KEY-B');
  expect(e.requests).toHaveLength(0);
  releaseOldKey.release();
  await until(async () => {
    const view = (await e.service.handle('desktop.userTask', { taskId })) as UserTaskView;
    return view.view.task.status === 'READY' && view.run?.reason === 'DELIVERED';
  });
  expect(e.requests).toEqual([{ model: 'offline-model', key: 'Bearer OFFLINE-KEY-B' }]);
  const current = (await e.service.handle('desktop.userTask', { taskId })) as UserTaskView;
  expect(current.view.budget.spent).toBe(1);
  expect(current.view.operations).toHaveLength(1);
});
