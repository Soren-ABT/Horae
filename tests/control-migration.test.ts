import { seedHistoricalTask } from './helpers/desktop-resources.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { KernelClient, type TaskView } from '../dist/packages/kernel/src/index.js';
import { DesktopService } from '../dist/packages/control/src/service.js';
import type { ConnectionSummary } from '../packages/contracts/src/connections.js';
import type { UserTaskView } from '../packages/contracts/src/user-task.js';

const roots: string[] = [],
  clients: KernelClient[] = [],
  services: DesktopService[] = [];
afterEach(async () => {
  await Promise.all(services.splice(0).map((service) => service.drain()));
  await Promise.all(clients.splice(0).map((client) => client.close()));
  for (const directory of roots.splice(0)) {
    if (
      dirname(resolve(directory)) !== resolve(tmpdir()) ||
      !basename(directory).startsWith('horae-control-migration-')
    )
      throw new Error('UNSAFE_TEST_CLEANUP');
    rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

function pricing(model: string) {
  const rate = { numerator: 1, denominator: 1 };
  return {
    id: 'offline-price-' + model,
    revision: 1,
    provider: 'openai',
    model,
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
    fixedRequestMicroUsd: 0,
    inputTokenCeiling: 200,
    outputTokenCeiling: 100,
    provenance: {
      kind: 'user-configured',
      reference: 'Offline fixture values, not live provider rates',
    },
  };
}
async function setup() {
  const directory = mkdtempSync(join(tmpdir(), 'horae-control-migration-'));
  roots.push(directory);
  const client = await KernelClient.open(directory);
  clients.push(client);
  const fetch = vi.fn<typeof globalThis.fetch>(async () => {
    throw new Error('UNEXPECTED_MODEL_REQUEST');
  });
  const service = new DesktopService(client, directory, () => {}, undefined, false, {
    modelFetch: fetch,
  });
  services.push(service);
  const first = (await service.handle('desktop.saveConnection', {
    id: 'first',
    label: 'First',
    provider: 'openai',
    model: 'model-a',
  })) as ConnectionSummary;
  const second = (await service.handle('desktop.saveConnection', {
    id: 'second',
    label: 'Second',
    provider: 'openai',
    model: 'model-b',
  })) as ConnectionSummary;
  const created = (await seedHistoricalTask(client, {
    connectionId: first.id,
    connectionRevision: first.revision,
    budgetMicroUsd: 10000,
    priceProfile: pricing(first.model),
    maxOutputTokens: 100,
    mode: 'research',
    goal: 'Preserve this root across a deliberate strategy change.',
    hardConstraints: [
      { id: 'evidence', text: 'Keep source evidence separate from proposed conclusions.' },
    ],
  })) as TaskView;
  const input = {
    taskId: created.task.id,
    expectedRevision: created.task.revision,
    mode: 'general',
    connectionId: second.id,
    connectionRevision: second.revision,
    priceProfile: pricing(second.model),
    maxOutputTokens: 100,
    reason: 'Review the same task using a new configured model.',
  };
  return { directory, client, service, created, input, fetch };
}

describe('user migration through the desktop control protocol', () => {
  it('deduplicates a lost migration response across actor restart, preserves budget and exposes only registered handoffs', async () => {
    const s = await setup();
    const request = s.client.request.bind(s.client);
    let lose = true;
    s.client.request = async function <T>(kind: string, payload?: unknown): Promise<T> {
      const value = await request<T>(kind, payload);
      if (kind === 'control.userMigrate' && lose) {
        lose = false;
        throw new Error('SIMULATED_LOST_REPLY');
      }
      return value;
    };
    const migrated = (await s.service.handle(
      'desktop.migrateUserTask',
      s.input,
      'same-migration',
    )) as TaskView;
    expect(lose).toBe(false);
    expect(migrated.task).toMatchObject({
      id: s.created.task.id,
      mode: 'general',
      status: 'READY',
    });
    expect(migrated.budget).toEqual(s.created.budget);
    expect(migrated.operations).toEqual(s.created.operations);
    expect(migrated.task.contractVersion).toBe(s.created.task.contractVersion + 1);
    expect(migrated.task.ownerEpoch).toBe(s.created.task.ownerEpoch + 1);
    const detail = (await s.service.handle('desktop.userTask', {
      taskId: s.created.task.id,
    })) as UserTaskView;
    expect(detail.root.goal).toBe('Preserve this root across a deliberate strategy change.');
    expect(detail.root.modelBinding.model).toBe('model-b');
    expect(detail.run).toBeNull();
    expect(detail.handoff?.artifactHash).toMatch(/^[a-f0-9]{64}$/);
    const artifact = (await s.service.handle('desktop.artifact', detail.handoff!.artifactHash)) as {
      content: string;
    };
    const handoff = JSON.parse(artifact.content);
    expect(handoff.transition.taskId).toBe(s.created.task.id);
    expect(handoff.assurance).toBe('authority-snapshot-not-verification');
    const orphan = await s.client.putArtifact('not linked to a committed handoff');
    await expect(s.service.handle('desktop.artifact', orphan.hash)).rejects.toThrow(
      'ARTIFACT_NOT_REFERENCED',
    );
    await s.service.drain();
    expect(s.fetch).not.toHaveBeenCalled();
    await s.client.close();
    clients.splice(clients.indexOf(s.client), 1);
    services.splice(services.indexOf(s.service), 1);
    const reopened = await KernelClient.open(s.directory);
    clients.push(reopened);
    const service = new DesktopService(reopened, s.directory, () => {}, undefined, false, {
      modelFetch: s.fetch,
    });
    services.push(service);
    expect(await service.handle('desktop.migrateUserTask', s.input, 'same-migration')).toEqual(
      migrated,
    );
    await expect(
      service.handle(
        'desktop.migrateUserTask',
        { ...s.input, reason: 'Different intent' },
        'same-migration',
      ),
    ).rejects.toThrow('CONTROL_ID_CONFLICT');
    const events = (await service.handle('desktop.events', s.created.task.id)) as Array<{
      type: string;
    }>;
    expect(events.filter((event) => event.type === 'UserStrategyMigrated')).toHaveLength(1);
    expect(s.fetch).not.toHaveBeenCalled();
  });

  it('rejects hidden budget or permission edits before committing any strategy change', async () => {
    const s = await setup();
    for (const extra of [
      { budgetMicroUsd: 1 },
      { title: 'Replace' },
      { allowedCapabilities: ['shell'] },
    ])
      await expect(
        s.service.handle('desktop.migrateUserTask', { ...s.input, ...extra }),
      ).rejects.toThrow();
    expect((await s.client.view(s.created.task.id)).task).toEqual(s.created.task);
    expect(
      ((await s.service.handle('desktop.userTask', { taskId: s.created.task.id })) as UserTaskView)
        .handoff,
    ).toBeNull();
    expect(s.fetch).not.toHaveBeenCalled();
  });
});
