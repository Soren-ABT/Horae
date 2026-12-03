import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { KernelClient } from '../dist/packages/kernel/src/index.js';
import { DesktopService } from '../dist/packages/control/src/service.js';
import { runModelTask } from '../dist/packages/kernel/src/model-runner.js';
import type { ModelTaskPlan } from '../packages/contracts/src/model-task-plan.js';
import type { TaskView } from '../packages/kernel/src/index.js';
import type { SecretProtector } from '../packages/control/src/vault.js';

const roots: string[] = [];
const clients: KernelClient[] = [];
const services: DesktopService[] = [];
const KEY = 'offline-control-model-secret';
const candidate = JSON.stringify({
  fixture: 'reasoning-induction/v1',
  stage: 'complete',
  claim: 'sum_1_to_n',
  domain: 'nonnegative_integers',
  base: { n: 0, lhs: 0, rhs: 0 },
  step: { lhsCoefficients: [1, 3, 2], rhsCoefficients: [1, 3, 2] },
  assumptions: ['induction_hypothesis'],
});
function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
function protector(): SecretProtector {
  const key = randomBytes(32);
  return {
    async protectSecret(bytes) {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      const content = Buffer.concat([cipher.update(bytes), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), content]);
    },
    async unprotectSecret(value) {
      const bytes = Buffer.from(value);
      const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
      decipher.setAuthTag(bytes.subarray(12, 28));
      return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]);
    },
  };
}
function priceProfile() {
  const rate = (numerator: number) => ({ numerator, denominator: 1 });
  return {
    id: 'manual-control-price',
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
    provenance: {
      kind: 'user-configured',
      reference: 'Manual synthetic values for offline integration testing',
    },
  };
}
function complete(): Response {
  const events = [
    { type: 'response.output_text.delta', delta: candidate },
    {
      type: 'response.completed',
      response: {
        status: 'completed',
        model: 'test-model',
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
  return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''), {
    headers: { 'content-type': 'text/event-stream' },
  });
}
async function setup(options: { native?: boolean; key?: boolean; fetch?: typeof fetch } = {}) {
  const dataDir = fs.mkdtempSync(join(tmpdir(), 'horae-control-model-'));
  roots.push(dataDir);
  const client = await KernelClient.open(dataDir);
  clients.push(client);
  const protect = protector();
  const native = options.native ?? true;
  const service = new DesktopService(
    client,
    dataDir,
    () => {},
    native ? protect : undefined,
    native,
    { modelFetch: options.fetch ?? (async () => complete()), modelRequestTimeoutMs: 3000 },
  );
  services.push(service);
  const connection = (await service.handle('desktop.saveConnection', {
    id: 'manual-model',
    provider: 'openai',
    model: 'test-model',
    label: 'Offline connection',
    ...((options.key ?? native) ? { apiKey: KEY } : {}),
  })) as { id: string; revision: number };
  const input = {
    connectionId: connection.id,
    connectionRevision: connection.revision,
    budgetMicroUsd: 1000,
    maxOutputTokens: 32,
    priceProfile: priceProfile(),
  };
  return { dataDir, client, service, protect, connection, input };
}
async function create(service: DesktopService, input: unknown, id = 'create-model') {
  return service.handle('desktop.createModelTask', input, id) as Promise<TaskView>;
}
function files(root: string): string[] {
  return fs
    .readdirSync(root, { withFileTypes: true })
    .flatMap((entry) =>
      entry.isDirectory() ? files(join(root, entry.name)) : [join(root, entry.name)],
    );
}
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(services.splice(0).map((service) => service.drain()));
  await Promise.all(clients.splice(0).map((client) => client.close()));
  for (const root of roots.splice(0)) {
    if (
      dirname(resolve(root)) !== resolve(tmpdir()) ||
      !basename(root).startsWith('horae-control-model-')
    )
      throw new Error('UNSAFE_TEST_CLEANUP');
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

describe('explicit finite model tasks through control', () => {
  it('atomically deduplicates creation and preserves a frozen safe plan through restart', async () => {
    const { service, client, dataDir, protect, input } = await setup({ key: false });
    const [first, second] = await Promise.all([create(service, input), create(service, input)]);
    expect(first.task.id).toBe(second.task.id);
    expect(await client.list()).toHaveLength(1);
    const plan = (await service.handle('desktop.modelTaskPlan', first.task.id)) as ModelTaskPlan;
    expect(plan.kind).toBe('reasoning-certificate');
    expect(plan.execution).toBeNull();
    expect(plan.reservation).toMatchObject({
      unit: 'microUSD',
      guarantee: 'internal-allocation',
      externalValidationRequired: true,
    });
    expect(plan.prompt).not.toContain('[1,3,2]');
    expect(JSON.stringify(plan)).not.toContain('credentialRef');
    input.priceProfile.rates.input.numerator = 1;
    expect(
      ((await service.handle('desktop.modelTaskPlan', first.task.id)) as ModelTaskPlan).priceProfile
        .rates.input.numerator,
    ).toBe(2_000_000);
    await service.drain();
    await client.close();
    const reopened = await KernelClient.open(dataDir);
    clients.push(reopened);
    const restored = new DesktopService(reopened, dataDir, () => {}, protect, true);
    services.push(restored);
    expect(await restored.handle('desktop.modelTaskPlan', first.task.id)).toEqual(plan);
    await expect(
      create(restored, { ...input, title: 'different' }, 'create-model'),
    ).rejects.toThrow('CONTROL_ID_CONFLICT');
  });

  it('keeps stdio preview metadata-only and rejects keys, execution and self-attested provenance', async () => {
    const { service, client, input } = await setup({
      native: false,
      key: false,
      fetch: async () => {
        throw new Error('No HTTP allowed');
      },
    });
    const created = await create(service, input);
    expect(
      ((await service.handle('desktop.snapshot', undefined)) as any).capabilities.modelExecution,
    ).toBe(false);
    await expect(
      service.handle('desktop.saveConnection', {
        provider: 'openai',
        model: 'test-model',
        label: 'Key denied',
        apiKey: KEY,
      }),
    ).rejects.toThrow('NATIVE_CREDENTIAL_BOUNDARY_REQUIRED');
    await expect(service.handle('desktop.runTask', created.task.id)).rejects.toThrow(
      'NATIVE_MODEL_BOUNDARY_REQUIRED',
    );
    expect((await client.view(created.task.id)).operations).toEqual([]);
    await expect(
      create(
        service,
        {
          ...input,
          priceProfile: {
            ...input.priceProfile,
            provenance: { kind: 'test-fixture', reference: 'Not public proof' },
          },
        },
        'bad-provenance',
      ),
    ).rejects.toThrow();
    await expect(
      create(service, { ...input, prompt: 'arbitrary chat' }, 'bad-prompt'),
    ).rejects.toThrow();
  });

  it('runs the actual SDK only after explicit run, decrypts only in daemon, and stores no plaintext key', async () => {
    let requests = 0;
    const { service, client, dataDir, input } = await setup({
      fetch: async (request, init) => {
        requests++;
        const headers = new Headers(
          init?.headers ?? (request instanceof Request ? request.headers : undefined),
        );
        expect(headers.get('authorization')).toBe(`Bearer ${KEY}`);
        return complete();
      },
    });
    const task = await create(service, input);
    expect(requests).toBe(0);
    const first = await service.handle('desktop.runTask', task.task.id, 'run-one');
    expect(await service.handle('desktop.runTask', task.task.id, 'run-one')).toEqual(first);
    await service.drain();
    expect(requests).toBe(1);
    const completed = await client.view(task.task.id);
    expect(completed.task.status).toBe('ACCEPTED');
    expect(completed.budget.spent).toBe(20);
    const plan = (await service.handle('desktop.modelTaskPlan', task.task.id)) as ModelTaskPlan;
    expect(plan.execution?.streamArtifactHash).toMatch(/^[a-f0-9]{64}$/);
    expect(plan.execution?.billing?.status).toBe('KNOWN');
    expect(JSON.stringify(plan)).not.toContain(KEY);
    for (const path of files(dataDir))
      expect(fs.readFileSync(path).includes(Buffer.from(KEY)), path).toBe(false);
  });

  it('blocks edited connections before HTTP but allows sealed local reconciliation after deleting the key', async () => {
    let requests = 0;
    const { service, client, dataDir, input } = await setup({
      fetch: async () => {
        requests++;
        return complete();
      },
    });
    const stale = await create(service, input, 'stale-task');
    await service.handle('desktop.saveConnection', {
      id: input.connectionId,
      expectedRevision: 1,
      provider: 'openai',
      model: 'different-model',
      label: 'Edited',
    });
    await expect(service.handle('desktop.runTask', stale.task.id)).rejects.toThrow(
      'CONFIG_CHANGED',
    );
    expect(requests).toBe(0);
    expect((await client.view(stale.task.id)).operations).toEqual([]);
    await service.handle('desktop.saveConnection', {
      id: input.connectionId,
      expectedRevision: 2,
      provider: 'openai',
      model: 'test-model',
      label: 'Restored',
    });
    const active = await create(service, { ...input, connectionRevision: 3 }, 'recover-task');
    await expect(
      runModelTask(client, dataDir, active.task.id, {
        priceProfile: input.priceProfile,
        maxOutputTokens: 32,
        credential: () => KEY,
        fetch: async () => {
          requests++;
          return complete();
        },
        barrier: async (phase) => {
          if (phase === 'after-stream-seal') throw new Error('simulated executor crash');
        },
      }),
    ).rejects.toThrow('simulated executor crash');
    await service.handle('desktop.deleteConnection', input.connectionId);
    await service.handle('desktop.reconcileModelTask', active.task.id);
    await service.drain();
    expect(requests).toBe(1);
    expect((await client.view(active.task.id)).task.status).toBe('ACCEPTED');
  });

  it('never dispatches a fresh revision through the reconciliation-only method', async () => {
    let requests = 0;
    const { service, client, input } = await setup({
      fetch: async () => {
        requests++;
        return complete();
      },
    });
    const task = await create(service, input);
    await service.handle('desktop.runTask', task.task.id);
    await service.drain();
    const revised = (await service.handle('desktop.reviseTask', task.task.id)) as TaskView;
    await service.handle('desktop.reconcileModelTask', task.task.id);
    await service.drain();
    const after = await client.view(task.task.id);
    expect(requests).toBe(1);
    expect(after.task.inputVersion).toBe(revised.task.inputVersion);
    expect(after.task.status).toBe('READY');
    expect(after.operations).toHaveLength(1);
  });

  it.each(['cancel', 'stop'] as const)(
    'aborts in-flight requests after authoritative %s and retains unknown billing',
    async (action) => {
      const entered = deferred();
      let aborted = 0;
      const { service, client, input } = await setup({
        fetch: async (_input, init) => {
          entered.resolve();
          return new Promise<Response>((_resolve, reject) =>
            init?.signal?.addEventListener(
              'abort',
              () => {
                aborted++;
                reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
              },
              { once: true },
            ),
          );
        },
      });
      const task = await create(service, input);
      await service.handle('desktop.runTask', task.task.id);
      await entered.promise;
      if (action === 'cancel') await service.handle('desktop.cancelTask', task.task.id);
      else await expect(service.stopActive()).rejects.toThrow('STOP_UNCONFIRMED');
      await service.drain();
      expect(aborted).toBe(1);
      const stopped = await client.view(task.task.id);
      expect(stopped.task.status).toBe('CANCELLED');
      expect(stopped.budget.unknown).toBeGreaterThan(0);
      expect(stopped.evidence).toEqual([]);
      if (action === 'stop')
        await expect(service.handle('desktop.runTask', task.task.id)).rejects.toThrow(
          'SERVICE_STOPPING',
        );
    },
  );

  it('does not abort when cancel commit fails, and a lost success acknowledgement still aborts', async () => {
    const entered = deferred();
    const finish = deferred<Response>();
    let aborted = 0;
    const { service, client, input } = await setup({
      fetch: async (_input, init) => {
        entered.resolve();
        init?.signal?.addEventListener(
          'abort',
          () => {
            aborted++;
            finish.reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
          },
          { once: true },
        );
        return finish.promise;
      },
    });
    const task = await create(service, input);
    await service.handle('desktop.runTask', task.task.id);
    await entered.promise;
    const original = client.request.bind(client);
    let phase: 'reject' | 'lose-ack' = 'reject';
    vi.spyOn(client, 'request').mockImplementation(async (kind, payload: any) => {
      if (kind === 'control.command' && payload.command.type === 'task.cancel') {
        if (phase === 'reject') throw new Error('synthetic rejected commit');
        await original(kind, payload);
        throw new Error('synthetic lost acknowledgement');
      }
      return original(kind, payload);
    });
    await expect(service.handle('desktop.cancelTask', task.task.id, 'cancel-once')).rejects.toThrow(
      'synthetic rejected commit',
    );
    expect(aborted).toBe(0);
    phase = 'lose-ack';
    const cancelled = (await service.handle(
      'desktop.cancelTask',
      task.task.id,
      'cancel-once',
    )) as TaskView;
    expect(cancelled.task.status).toBe('CANCELLED');
    await service.drain();
    expect(aborted).toBe(1);
    expect(
      ((await service.handle('desktop.cancelTask', task.task.id, 'cancel-once')) as TaskView).task
        .status,
    ).toBe('CANCELLED');
  });

  it('settles late native usage after revise without cancelling or promoting the new version', async () => {
    const { service, client, input } = await setup();
    const candidateWrite = deferred();
    const releaseCandidate = deferred();
    const original = client.putArtifact.bind(client);
    vi.spyOn(client, 'putArtifact').mockImplementation(async (content) => {
      if (
        content.includes('lhsCoefficients') &&
        !content.includes('reasoning-certificate-request')
      ) {
        candidateWrite.resolve();
        await releaseCandidate.promise;
      }
      return original(content);
    });
    const task = await create(service, input);
    await service.handle('desktop.runTask', task.task.id);
    await candidateWrite.promise;
    const revised = (await service.handle(
      'desktop.reviseTask',
      task.task.id,
      'revise-current',
    )) as TaskView;
    releaseCandidate.resolve();
    await service.drain();
    const after = await client.view(task.task.id);
    expect(after.task.inputVersion).toBe(revised.task.inputVersion);
    expect(after.task.status).toBe('READY');
    expect(after.budget.spent).toBe(20);
    expect(after.evidence).toEqual([]);
    expect(after.task.status).not.toBe('CANCELLED');
  });

  it('freezes the run version across delayed preflight and does not abort a newer job from an old revise receipt', async () => {
    const entered = deferred();
    const response = deferred<Response>();
    let requests = 0;
    let aborted = 0;
    const { service, client, input } = await setup({
      fetch: async (_input, init) => {
        requests++;
        entered.resolve();
        init?.signal?.addEventListener(
          'abort',
          () => {
            aborted++;
            response.reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
          },
          { once: true },
        );
        return response.promise;
      },
    });
    const task = await create(service, input);
    const preflight = deferred<boolean>();
    const preflightEntered = deferred();
    vi.spyOn((service as any).vault, 'available').mockImplementationOnce(() => {
      preflightEntered.resolve();
      return preflight.promise;
    });
    const oldRun = service.handle('desktop.runTask', task.task.id, 'old-run');
    await preflightEntered.promise;
    const original = client.request.bind(client);
    let lost = false;
    const requestSpy = vi
      .spyOn(client, 'request')
      .mockImplementation(async (kind, payload: any) => {
        if (kind === 'control.command' && payload.command.type === 'task.revise') {
          await original(kind, payload);
          lost = true;
          throw new Error('lost revise ack');
        }
        if (kind === 'control.receipt' && lost && payload.id === 'revise-lost')
          throw new Error('receipt temporarily unavailable');
        return original(kind, payload);
      });
    await expect(service.handle('desktop.reviseTask', task.task.id, 'revise-lost')).rejects.toThrow(
      'lost revise ack',
    );
    requestSpy.mockRestore();
    preflight.resolve(true);
    await oldRun;
    await service.drain();
    expect(requests).toBe(0);
    expect((await client.view(task.task.id)).task.status).toBe('READY');
    await service.handle('desktop.runTask', task.task.id, 'new-run');
    await entered.promise;
    await service.handle('desktop.reviseTask', task.task.id, 'revise-lost');
    expect(aborted).toBe(0);
    response.resolve(complete());
    await service.drain();
    expect((await client.view(task.task.id)).task.status).toBe('ACCEPTED');
    expect(requests).toBe(1);
  });
});
