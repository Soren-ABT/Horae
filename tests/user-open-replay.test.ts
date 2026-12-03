import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { expect, it, vi } from 'vitest';
import { Engine } from '../packages/kernel/src/engine.js';
import { KernelClient } from '../dist/packages/kernel/src/index.js';
import { DesktopService } from '../packages/control/src/service.js';
import { ArtifactStore, openStore } from '../packages/storage/src/index.js';
import { canonicalJson } from '../packages/contracts/src/index.js';
import { DesktopCallSchema } from '../apps/desktop/src/shared/security.js';
import { restoreLegacyReasoningMode } from './helpers/legacy-user-mode.js';

it('recovers an old first-send receipt before fresh-domain validation without restarting or creating a task', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'horae-open-replay-'));
  let client: KernelClient | undefined;
  let service: DesktopService | undefined;
  const store = openStore(directory);
  let storeClosed = false;
  try {
    const ownerId = randomUUID();
    const owner = { id: ownerId, epoch: store.claimOwner(ownerId, Date.now(), 60000) };
    const engine = new Engine(store, new ArtifactStore(directory), owner);
    store.putRecord('connection', 'old-connection', {
      id: 'old-connection',
      provider: 'openai',
      model: 'offline',
      label: 'Historical fixture',
      revision: 1,
      credentialRef: randomUUID(),
      verification: 'UNTESTED',
      deleted: false,
    });
    const zero = { numerator: 0, denominator: 1 };
    engine.userCreate('old-task', {
      mode: 'general',
      goal: 'Preserve the original submitted question.',
      connectionId: 'old-connection',
      connectionRevision: 1,
      budgetMicroUsd: 1000,
      maxOutputTokens: 100,
      priceProfile: {
        id: 'old-price',
        revision: 1,
        provider: 'openai',
        model: 'offline',
        usageProfile: 'openai-responses-text-v1',
        currency: 'USD',
        unit: 'microUSD',
        requestShape: 'text-single-standard-no-tools-v1',
        rates: {
          input: zero,
          cachedInput: zero,
          output: zero,
          cacheWriteShort: zero,
          cacheWriteLong: zero,
        },
        fixedRequestMicroUsd: 1,
        inputTokenCeiling: 100000,
        outputTokenCeiling: 100,
        provenance: { kind: 'user-configured', reference: 'Offline historical replay fixture' },
      },
    });
    // Restore a persisted old discriminator; no current create endpoint accepts this mode.
    restoreLegacyReasoningMode(store, 'old-task');
    const created = engine.userStart({
      taskId: 'old-task',
      expectedRevision: engine.view('old-task').task.revision,
      maxSteps: 2,
    });
    const runId = engine.userGet({ taskId: 'old-task' })!.run!.id;
    engine.userPause({ taskId: 'old-task', expectedRevision: created.task.revision });
    const input = {
      requestId: 'old-request',
      taskId: 'old-task',
      presetId: 'old-preset',
      presetRevision: 1,
      mode: 'reasoning',
      goal: 'Preserve the original submitted question.',
    };
    const hash = createHash('sha256')
      .update(canonicalJson({ method: 'desktop.createAndStartUserTask', input }))
      .digest('hex');
    store.putReceipt('desktop:' + input.requestId, hash, { view: created, runId });
    const before = engine.userGet({ taskId: 'old-task' })!;
    store.releaseOwner(owner.id, owner.epoch);
    store.close();
    storeClosed = true;
    client = await KernelClient.open(directory);
    const fetch = vi.fn<typeof globalThis.fetch>(async () => {
      throw new Error('UNEXPECTED_API_CALL');
    });
    service = new DesktopService(client, directory, () => {}, undefined, false, {
      modelFetch: fetch,
    });
    expect(
      DesktopCallSchema.safeParse({ method: 'createAndStartUserTask', args: input }).success,
    ).toBe(true);
    expect(await service.handle('desktop.createAndStartUserTask', input)).toEqual(created);
    await service.drain();
    const after = await client.request<typeof before>('control.userTask', { taskId: 'old-task' });
    expect(after.run).toMatchObject({ id: runId, state: 'PAUSED', maxSteps: 2, stepsAllocated: 0 });
    expect(after.view.budget).toEqual(before.view.budget);
    expect(after.view.operations).toEqual([]);
    expect(after.root).toEqual(before.root);
    const tasks = await client.request<unknown[]>('list');
    await expect(
      service.handle('desktop.createAndStartUserTask', {
        ...input,
        requestId: 'never-committed',
        taskId: 'new-task',
      }),
    ).rejects.toThrow();
    expect(await client.request('list')).toEqual(tasks);
    await expect(
      service.handle('desktop.createAndStartUserTask', { ...input, goal: 'Changed payload' }),
    ).rejects.toThrow('CONTROL_ID_CONFLICT');
    const legacyModel = {
      connectionId: 'old-connection',
      connectionRevision: 1,
      maxOutputTokens: before.root.maxOutputTokens,
      priceProfile: before.root.priceProfile,
    };
    await expect(
      service.handle('desktop.createUserTask', {
        mode: 'general',
        goal: 'fresh legacy create',
        budgetMicroUsd: 1000,
        ...legacyModel,
      }),
    ).rejects.toMatchObject({ code: 'LEGACY_TASK_WRITE_RETIRED' });
    await expect(
      service.handle('desktop.saveRunPreset', {
        id: 'new-old-preset',
        name: 'New paired recipe',
        mode: 'general',
        primary: legacyModel,
        budgetMicroUsd: 1000,
        maxSteps: 2,
        collaboration: { kind: 'PAIRED', reviewer: legacyModel, rounds: 1 },
      }),
    ).rejects.toMatchObject({ code: 'LEGACY_TASK_WRITE_RETIRED' });
    const retired = {
      ...input,
      requestId: 'fresh-retired-request',
      taskId: 'fresh-retired-task',
      mode: 'general',
    };
    const refusal = await service.handle('desktop.attemptCreateAndStartUserTask', retired);
    expect(refusal).toMatchObject({
      outcome: 'RESOURCE_REJECTED',
      code: 'LEGACY_TASK_WRITE_RETIRED',
      proof: 'DURABLE_REFUSAL',
    });
    expect(await service.handle('desktop.attemptCreateAndStartUserTask', retired)).toEqual(refusal);
    expect(await client.request('list')).toEqual(tasks);
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    await service?.drain();
    await client?.close();
    if (!storeClosed) store.close();
    if (
      dirname(resolve(directory)) !== resolve(tmpdir()) ||
      !basename(directory).startsWith('horae-open-replay-')
    )
      throw new Error('UNSAFE_TEST_CLEANUP');
    rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
