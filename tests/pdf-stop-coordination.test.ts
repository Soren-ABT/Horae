import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { KernelClient } from '../dist/packages/kernel/src/index.js';
import { DesktopService } from '../packages/control/src/service.js';
import type { TaskView } from '../packages/kernel/src/index.js';
import type { SecretProtector } from '../packages/control/src/vault.js';

const environments: Array<{ dataDir: string; client: KernelClient; service: DesktopService }> = [];
function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((yes) => {
    resolve = yes;
  });
  return { promise, resolve };
}
function protector(): SecretProtector {
  const key = randomBytes(32);
  return {
    async protectSecret(bytes) {
      const iv = randomBytes(12),
        cipher = createCipheriv('aes-256-gcm', key, iv);
      const content = Buffer.concat([cipher.update(bytes), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), content]);
    },
    async unprotectSecret(value) {
      const bytes = Buffer.from(value),
        decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
      decipher.setAuthTag(bytes.subarray(12, 28));
      return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]);
    },
  };
}
async function setup(modelFetch?: typeof fetch) {
  const dataDir = mkdtempSync(join(tmpdir(), 'horae-pdf-stop-'));
  const client = await KernelClient.open(dataDir);
  // Source service exercises the pending patch; the real Worker runs the already-built actor.
  const service = new DesktopService(client, dataDir, () => {}, protector(), true, {
    ...(modelFetch ? { modelFetch } : {}),
    modelRequestTimeoutMs: 5000,
  });
  const fixture = { dataDir, client, service };
  environments.push(fixture);
  return fixture;
}
function pdfBoundary(service: DesktopService) {
  // Narrow observation/fault seam. No private business authority is replaced.
  return (service as unknown as { pdfCoordinator: { stop(): Promise<void> } }).pdfCoordinator;
}
afterEach(async () => {
  vi.restoreAllMocks();
  for (const { dataDir, client, service } of environments.splice(0)) {
    await service.stopActive().catch(() => {});
    await service.drain();
    await client.close();
    if (
      dirname(resolve(dataDir)) !== resolve(tmpdir()) ||
      !basename(dataDir).startsWith('horae-pdf-stop-')
    )
      throw new Error('UNSAFE_TEST_CLEANUP');
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

describe('shutdown coordinates PDF exit proof with real task cancellation', () => {
  it('still durably cancels other tasks when PDF exit is unconfirmed, then permits a verified retry', async () => {
    const { service, client } = await setup();
    const task = (await service.handle('desktop.createTask', {
      mode: 'coding',
      budgetLimit: 20,
    })) as TaskView;
    const stop = vi
      .spyOn(pdfBoundary(service), 'stop')
      .mockRejectedValue(new Error('PDF_EXIT_UNKNOWN_TEST'));
    await expect(service.stopActive()).rejects.toThrow('PDF_EXIT_UNKNOWN_TEST');
    expect((await client.view(task.task.id)).task.status).toBe('CANCELLED');
    expect(stop).toHaveBeenCalledTimes(1);
    stop.mockResolvedValue(undefined);
    await expect(service.stopActive()).resolves.toMatchObject({
      stopped: true,
      taskIds: [task.task.id],
    });
  });
  it('aborts a real offline SDK request while PDF shutdown is still waiting, preserving unknown billing', async () => {
    const entered = deferred(),
      pdfEntered = deferred(),
      pdfRelease = deferred();
    let aborted = 0;
    const { service, client } = await setup(async (_input, init) => {
      entered.resolve();
      return new Promise<Response>((_resolve, reject) => {
        const abort = () => {
          aborted++;
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        };
        init?.signal?.addEventListener('abort', abort, { once: true });
        if (init?.signal?.aborted) abort();
      });
    });
    const connection = (await service.handle('desktop.saveConnection', {
      id: 'pdf-stop-model',
      provider: 'openai',
      model: 'test-model',
      label: 'Offline only',
      apiKey: 'test-pdf-stop-secret',
    })) as { id: string; revision: number };
    const rate = (numerator: number) => ({ numerator, denominator: 1 });
    const task = (await service.handle('desktop.createModelTask', {
      connectionId: connection.id,
      connectionRevision: connection.revision,
      budgetMicroUsd: 1000,
      maxOutputTokens: 32,
      priceProfile: {
        id: 'pdf-stop-price',
        revision: 1,
        provider: 'openai',
        model: 'test-model',
        usageProfile: 'openai-responses-text-v1',
        currency: 'USD',
        unit: 'microUSD',
        requestShape: 'text-single-standard-no-tools-v1',
        rates: {
          input: rate(2_000_000),
          cachedInput: rate(0),
          output: rate(6_000_000),
          cacheWriteShort: rate(0),
          cacheWriteLong: rate(0),
        },
        fixedRequestMicroUsd: 0,
        inputTokenCeiling: 100,
        outputTokenCeiling: 32,
        provenance: { kind: 'user-configured', reference: 'Offline shutdown integration test' },
      },
    })) as TaskView;
    await service.handle('desktop.runTask', task.task.id);
    await entered.promise;
    vi.spyOn(pdfBoundary(service), 'stop').mockImplementation(async () => {
      pdfEntered.resolve();
      await pdfRelease.promise;
      throw new Error('PDF_EXIT_UNKNOWN_TEST');
    });
    const stopping = service.stopActive();
    const result = expect(stopping).rejects.toThrow('PDF_EXIT_UNKNOWN_TEST');
    try {
      await pdfEntered.promise;
      await vi.waitFor(() => expect(aborted).toBe(1), { timeout: 2000 });
      expect((await client.view(task.task.id)).task.status).toBe('CANCELLED');
    } finally {
      pdfRelease.resolve();
    }
    await result;
    const final = await client.view(task.task.id);
    expect(final.budget.unknown).toBeGreaterThan(0);
    expect(final.evidence).toEqual([]);
    await expect(service.handle('desktop.runTask', task.task.id)).rejects.toThrow(
      'SERVICE_STOPPING',
    );
  });
});
