import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, basename, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { KernelClient, command } from '../dist/packages/kernel/src/index.js';
import { runFixture } from '../dist/packages/kernel/src/fixture-runner.js';
import { DesktopService } from '../dist/packages/control/src/service.js';
import { createDesktopController } from '../dist/packages/control/src/index.js';
import {
  ConnectionInputSchema,
  ConnectionRecordSchema,
} from '../dist/packages/contracts/src/connections.js';
import { ConnectionConfigSchema } from '../dist/packages/providers/src/types.js';

const roots: string[] = [];
const clients: KernelClient[] = [];
function directory() {
  const value = mkdtempSync(join(tmpdir(), 'horae-control-'));
  roots.push(value);
  return value;
}
afterEach(async () => {
  for (const client of clients.splice(0)) await client.close();
  for (const value of roots.splice(0)) {
    if (
      dirname(resolve(value)) !== resolve(tmpdir()) ||
      !basename(value).startsWith('horae-control-')
    )
      throw new Error('UNSAFE_CLEANUP');
    rmSync(value, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

describe('desktop control and secret boundaries', () => {
  it('bounds a stalled actor without overlapping shutdown or claiming cancellation', async () => {
    const empty = { tasks: [], unresolvedOperationIds: [] };
    let release!: (value: typeof empty) => void;
    const stalled = new Promise<typeof empty>((resolve) => {
      release = resolve;
    });
    const stateRequests = vi.fn(() => stalled);
    const request = vi.fn((kind: string) =>
      ['control.pdfImportList', 'control.attachmentIntakeList'].includes(kind)
        ? Promise.resolve({ items: [], total: 0, nextOffset: null })
        : stateRequests(kind),
    );
    const service = new DesktopService(
      { request, onStopped: () => () => {}, onEvents: () => () => {} } as unknown as KernelClient,
      directory(),
      () => {},
    );
    vi.useFakeTimers();
    try {
      const first = expect(service.stopActive()).rejects.toThrow('STOP_UNCONFIRMED');
      await vi.advanceTimersByTimeAsync(10000);
      await first;
      expect(stateRequests).toHaveBeenCalledTimes(1);
      expect(request).toHaveBeenCalledWith('control.stopState');
      await expect(service.handle('desktop.runTask', 'task')).rejects.toThrow('SERVICE_STOPPING');

      const second = expect(service.stopActive()).rejects.toThrow('STOP_UNCONFIRMED');
      await vi.advanceTimersByTimeAsync(10000);
      await second;
      expect(stateRequests).toHaveBeenCalledTimes(1);

      // A subsequent caller observes the original pass finish; no second cancellation pass ran.
      const resumed = service.stopActive();
      release(empty);
      expect(await resumed).toEqual({ stopped: true, taskIds: [] });
      expect(stateRequests).toHaveBeenCalledTimes(2);
      expect(await service.stopActive()).toEqual({ stopped: true, taskIds: [] });
      expect(stateRequests).toHaveBeenCalledTimes(4);
    } finally {
      release(empty);
      vi.useRealTimers();
    }
  });

  it('cancels other tasks when an accepted task has corrupt evidence', async () => {
    const dataDir = directory();
    const client = await KernelClient.open(dataDir);
    clients.push(client);
    const service = new DesktopService(client, dataDir, () => {});
    const completed = (await service.handle('desktop.createTask', {
      mode: 'general',
      budgetLimit: 20,
    })) as any;
    const accepted = (await service.handle('desktop.runTask', completed.task.id)) as any;
    expect(accepted.task.status).toBe('ACCEPTED');
    const pending = (await service.handle('desktop.createTask', {
      mode: 'coding',
      budgetLimit: 20,
    })) as any;
    writeFileSync(join(dataDir, 'artifacts', accepted.evidence[0].artifactHash), 'corrupt fixture');
    await expect(client.list()).rejects.toThrow('ARTIFACT_CORRUPT');
    expect(await service.stopActive()).toEqual({ stopped: true, taskIds: [pending.task.id] });
    expect((await client.view(pending.task.id)).task.status).toBe('CANCELLED');
    // Shutdown's narrow inventory must not weaken ordinary evidence verification.
    await expect(client.view(accepted.task.id)).rejects.toThrow('ARTIFACT_CORRUPT');
  });

  it('rejects unsafe endpoint metadata under the same remote policy as the adapter', () => {
    const endpoints = [
      '',
      'not-a-url',
      'http://example.com',
      'https://user:secret@example.com',
      'https://example.com?api_key=synthetic-secret',
      'https://example.com#fragment',
      'https://localhost',
      'https://api.localhost',
      'https://127.0.0.1',
      'https://2130706433',
      'https://0.0.0.0',
      'https://10.1.2.3',
      'https://169.254.1.1',
      'https://172.16.1.1',
      'https://192.168.1.1',
      'https://[::1]',
      'https://[::]',
      'https://[fd00::1]',
      'https://[fe80::1]',
      'https://[::ffff:127.0.0.1]',
    ];
    for (const baseUrl of endpoints) {
      const input = { label: 'Endpoint policy', provider: 'openai', model: 'model', baseUrl };
      expect(ConnectionInputSchema.safeParse(input).success, baseUrl).toBe(false);
      expect(
        ConnectionRecordSchema.safeParse({
          ...input,
          id: 'test',
          revision: 1,
          credentialRef: null,
          verification: 'UNTESTED',
          deleted: false,
        }).success,
        baseUrl,
      ).toBe(false);
      expect(
        ConnectionConfigSchema.safeParse({
          ...input,
          id: 'test',
          revision: 1,
          endpointProfile: 'custom-https',
        }).success,
        baseUrl,
      ).toBe(false);
    }
    expect(
      ConnectionInputSchema.safeParse({
        label: 'Custom remote',
        provider: 'openai',
        model: 'model',
        baseUrl: 'https://example.com/v1',
      }).success,
    ).toBe(true);
  });

  it('clears credentials on endpoint or provider rebind and accepts an explicit replacement', async () => {
    const dataDir = directory();
    const client = await KernelClient.open(dataDir);
    clients.push(client);
    const transform = async (bytes: Uint8Array) => Buffer.from(bytes).reverse();
    const service = new DesktopService(client, dataDir, () => {}, {
      protectSecret: transform,
      unprotectSecret: transform,
    });
    const input = { label: 'Binding', provider: 'openai', model: 'model' };
    let summary = (await service.handle('desktop.saveConnection', {
      ...input,
      apiKey: 'original-synthetic-secret',
    })) as any;
    const save = async (changes: object) => {
      summary = await service.handle('desktop.saveConnection', {
        ...input,
        id: summary.id,
        expectedRevision: summary.revision,
        ...changes,
      });
      return summary;
    };
    // Explicit spelling of the existing official target does not revoke its credential.
    expect(await save({ baseUrl: 'https://api.openai.com/v1/' })).toMatchObject({
      hasCredential: true,
    });
    expect(await save({ baseUrl: 'https://example.com/v1' })).toMatchObject({
      hasCredential: false,
      verification: 'UNTESTED',
    });
    expect(readdirSync(join(dataDir, '.credentials'))).toHaveLength(0);
    await save({ baseUrl: 'https://example.com/v1', apiKey: 'custom-synthetic-secret' });
    expect(await save({ provider: 'google', baseUrl: 'https://example.com/v1' })).toMatchObject({
      hasCredential: false,
    });
    expect(readdirSync(join(dataDir, '.credentials'))).toHaveLength(0);
    expect(
      await save({ provider: 'anthropic', apiKey: 'replacement-synthetic-secret' }),
    ).toMatchObject({ hasCredential: true, verification: 'UNTESTED' });
    const stored = await client.request<any>('connection.get', summary.id);
    expect(
      readFileSync(join(dataDir, '.credentials', stored.credentialRef + '.dpapi'))
        .reverse()
        .toString(),
    ).toBe('replacement-synthetic-secret');

    const request = client.request.bind(client);
    let lost = false;
    client.request = async function <T>(kind: string, payload?: unknown): Promise<T> {
      const result = await request<T>(kind, payload);
      if (kind === 'connection.save' && !lost) {
        lost = true;
        throw new Error('SIMULATED_LOST_REPLY');
      }
      return result;
    };
    const rebind = {
      ...input,
      id: summary.id,
      expectedRevision: summary.revision,
      baseUrl: 'https://second.example.com/v1',
    };
    await expect(
      service.handle('desktop.saveConnection', rebind, 'rebind-lost-reply'),
    ).rejects.toThrow('SIMULATED_LOST_REPLY');
    expect(readdirSync(join(dataDir, '.credentials'))).toHaveLength(0);
    expect(
      await service.handle('desktop.saveConnection', rebind, 'rebind-lost-reply'),
    ).toMatchObject({ hasCredential: false });
  });

  it('removes only the losing ciphertext when concurrent logical IDs conflict', async () => {
    const dataDir = directory();
    const client = await KernelClient.open(dataDir);
    clients.push(client);
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const service = new DesktopService(client, dataDir, () => {}, {
      protectSecret: async (bytes) => {
        if (++calls === 2) release();
        await gate;
        return Buffer.from(bytes).reverse();
      },
      unprotectSecret: async (bytes) => Buffer.from(bytes).reverse(),
    });
    const input = { label: 'Conflict', provider: 'openai', model: 'model' };
    const outcomes = await Promise.allSettled([
      service.handle('desktop.saveConnection', { ...input, apiKey: 'first-secret' }, 'same-rpc'),
      service.handle('desktop.saveConnection', { ...input, apiKey: 'second-secret' }, 'same-rpc'),
    ]);
    expect(outcomes.filter((outcome) => outcome.status === 'fulfilled')).toHaveLength(1);
    const failed = outcomes.find((outcome) => outcome.status === 'rejected')!;
    expect(failed.reason.message).toBe('CONTROL_ID_CONFLICT');
    const records = await client.request<any[]>('connection.list');
    expect(records).toHaveLength(1);
    expect(readdirSync(join(dataDir, '.credentials'))).toEqual([
      records[0].credentialRef + '.dpapi',
    ]);
  });

  it('persists logical RPC identity across restart without regenerating tasks or revisions', async () => {
    const dataDir = directory();
    let client = await KernelClient.open(dataDir);
    clients.push(client);
    let service = new DesktopService(client, dataDir, () => {});
    const input = { mode: 'general', title: 'Durable create', budgetLimit: 20 };
    const created = (await service.handle('desktop.createTask', input, 'create-rpc')) as any;
    const revised = (await service.handle(
      'desktop.reviseTask',
      created.task.id,
      'revise-rpc',
    )) as any;
    const cancelled = (await service.handle(
      'desktop.cancelTask',
      created.task.id,
      'cancel-rpc',
    )) as any;
    await client.close();
    client = await KernelClient.open(dataDir);
    clients.push(client);
    service = new DesktopService(client, dataDir, () => {});
    expect(await service.handle('desktop.createTask', input, 'create-rpc')).toEqual(created);
    expect(await service.handle('desktop.reviseTask', created.task.id, 'revise-rpc')).toEqual(
      revised,
    );
    expect(await service.handle('desktop.cancelTask', created.task.id, 'cancel-rpc')).toEqual(
      cancelled,
    );
    expect(await client.list()).toHaveLength(1);
    expect((await client.view(created.task.id)).task).toMatchObject({
      status: 'CANCELLED',
      revision: cancelled.task.revision,
    });
    await expect(
      service.handle('desktop.createTask', { ...input, title: 'Changed' }, 'create-rpc'),
    ).rejects.toThrow('CONTROL_ID_CONFLICT');
    await expect(
      service.handle('desktop.cancelTask', created.task.id, 'revise-rpc'),
    ).rejects.toThrow('CONTROL_ID_CONFLICT');
  });

  it('atomically deduplicates credential saves and preserves ciphertext on lost reply', async () => {
    const dataDir = directory();
    const client = await KernelClient.open(dataDir);
    clients.push(client);
    const protector = {
      protectSecret: async (bytes: Uint8Array) => Buffer.from(bytes).reverse(),
      unprotectSecret: async (bytes: Uint8Array) => Buffer.from(bytes).reverse(),
    };
    const service = new DesktopService(client, dataDir, () => {}, protector);
    const input = {
      label: 'One connection',
      provider: 'openai',
      model: 'configured-model',
      apiKey: 'synthetic-secret',
    };
    const [first, duplicate] = (await Promise.all([
      service.handle('desktop.saveConnection', input, 'save-rpc'),
      service.handle('desktop.saveConnection', input, 'save-rpc'),
    ])) as any[];
    expect(first).toEqual(duplicate);
    expect(await service.handle('desktop.connections', null)).toHaveLength(1);
    expect(readdirSync(join(dataDir, '.credentials'))).toHaveLength(1);
    const request = client.request.bind(client);
    let lost = false;
    client.request = async function <T>(kind: string, payload?: unknown): Promise<T> {
      const result = await request<T>(kind, payload);
      if (kind === 'connection.save' && !lost) {
        lost = true;
        throw new Error('SIMULATED_LOST_REPLY');
      }
      return result;
    };
    const changed = { ...input, id: first.id, expectedRevision: 1, apiKey: 'replacement-secret' };
    await expect(service.handle('desktop.saveConnection', changed, 'rotate-rpc')).rejects.toThrow(
      'SIMULATED_LOST_REPLY',
    );
    const retried = (await service.handle('desktop.saveConnection', changed, 'rotate-rpc')) as any;
    expect(retried.revision).toBe(2);
    expect(readdirSync(join(dataDir, '.credentials'))).toHaveLength(1);
    const current = await request<any>('connection.get', first.id);
    expect(
      readFileSync(join(dataDir, '.credentials', current.credentialRef + '.dpapi'))
        .reverse()
        .toString(),
    ).toBe('replacement-secret');
    await service.handle('desktop.deleteConnection', first.id, 'delete-rpc');
    await service.handle('desktop.deleteConnection', first.id, 'delete-rpc');
    expect(await service.handle('desktop.connections', null)).toEqual([]);
    await service.handle('desktop.deleteConnection', 'never-existed', 'absent-delete-rpc');
    await expect(
      service.handle('desktop.deleteConnection', first.id, 'absent-delete-rpc'),
    ).rejects.toThrow('CONTROL_ID_CONFLICT');
  });

  it('stops pending work and blocks new execution without spending the reservation', async () => {
    const dataDir = directory();
    const client = await KernelClient.open(dataDir);
    clients.push(client);
    const service = new DesktopService(client, dataDir, () => {});
    const view = (await service.handle('desktop.createTask', {
      mode: 'general',
      budgetLimit: 20,
    })) as any;
    await client.command(
      command('operation.admit', {
        taskId: view.task.id,
        ownerEpoch: view.task.ownerEpoch,
        expectedRevision: view.task.revision,
        operationId: 'pending',
        capability: 'fixture.produce',
        resourceKey: 'pending',
        reserve: 5,
        arguments: {},
        replayPolicy: 'NEVER',
      }),
    );
    expect(await service.stopActive()).toMatchObject({ stopped: true });
    const stopped = await client.view(view.task.id);
    expect(stopped.task.status).toBe('CANCELLED');
    expect(stopped.budget).toMatchObject({ spent: 0, reserved: 0, unknown: 0, available: 20 });
    await expect(service.handle('desktop.runTask', view.task.id)).rejects.toThrow(
      'SERVICE_STOPPING',
    );
    await expect(
      service.handle('desktop.createTask', { mode: 'general', budgetLimit: 20 }),
    ).rejects.toThrow('SERVICE_STOPPING');
    expect(await client.list()).toHaveLength(1);
  });

  it('does not claim shutdown for unknown non-queryable effects and permits later reconciliation', async () => {
    const dataDir = directory();
    const client = await KernelClient.open(dataDir);
    clients.push(client);
    const service = new DesktopService(client, dataDir, () => {});
    let view = (await service.handle('desktop.createTask', {
      mode: 'general',
      budgetLimit: 20,
    })) as any;
    view = await client.command(
      command('operation.admit', {
        taskId: view.task.id,
        ownerEpoch: view.task.ownerEpoch,
        expectedRevision: view.task.revision,
        operationId: 'unknown',
        capability: 'fixture.produce',
        resourceKey: 'unknown',
        reserve: 5,
        arguments: {},
        replayPolicy: 'NEVER',
      }),
    );
    await client.command(
      command('operation.dispatch', {
        taskId: view.task.id,
        ownerEpoch: view.task.ownerEpoch,
        operationId: 'unknown',
      }),
    );
    await expect(service.stopActive()).rejects.toThrow('STOP_UNCONFIRMED');
    view = await client.view(view.task.id);
    expect(view.task.status).toBe('CANCELLED');
    expect(view.budget.unknown).toBe(5);
    await client.command(
      command('operation.settle', {
        taskId: view.task.id,
        ownerEpoch: view.task.ownerEpoch,
        operationId: 'unknown',
        outcome: 'FAILED',
        actualCost: 2,
      }),
    );
    expect(await service.stopActive()).toMatchObject({ stopped: true });
    expect((await client.view(view.task.id)).budget).toMatchObject({
      spent: 2,
      reserved: 0,
      unknown: 0,
    });
  });

  it('reconciles a completed effect after cancellation without resurrecting the task', async () => {
    const dataDir = directory();
    const client = await KernelClient.open(dataDir);
    clients.push(client);
    const service = new DesktopService(client, dataDir, () => {});
    const view = (await service.handle('desktop.createTask', {
      mode: 'general',
      budgetLimit: 20,
    })) as any;
    await expect(
      runFixture(client, dataDir, view.task.id, {
        barrier: async (phase: string) => {
          if (phase === 'after-effect') throw new Error('LOST_ACK');
        },
      }),
    ).rejects.toThrow('LOST_ACK');
    expect(await service.stopActive()).toMatchObject({ stopped: true });
    const stopped = await client.view(view.task.id);
    expect(stopped.task.status).toBe('CANCELLED');
    expect(stopped.operations).toHaveLength(1);
    expect(stopped.operations[0]).toMatchObject({ status: 'SUCCEEDED', actualCost: 1 });
    expect(stopped.budget).toMatchObject({ spent: 1, unknown: 0, reserved: 0 });
  });

  it('waits for an in-flight executor before final shutdown reconciliation', async () => {
    const dataDir = directory();
    const client = await KernelClient.open(dataDir);
    clients.push(client);
    const service = new DesktopService(client, dataDir, () => {}, undefined, true);
    const view = (await service.handle('desktop.createTask', {
      mode: 'general',
      budgetLimit: 20,
    })) as any;
    let artifactReady!: () => void;
    let releaseArtifact!: () => void;
    let cancellationReady!: () => void;
    const artifactReached = new Promise<void>((resolve) => {
      artifactReady = resolve;
    });
    const released = new Promise<void>((resolve) => {
      releaseArtifact = resolve;
    });
    const cancelled = new Promise<void>((resolve) => {
      cancellationReady = resolve;
    });
    const request = client.request.bind(client);
    client.request = async function <T>(kind: string, payload?: unknown): Promise<T> {
      const result = await request<T>(kind, payload);
      if (kind === 'artifact.put') {
        artifactReady();
        await released;
      }
      if (kind === 'control.command' && (payload as any).command.type === 'task.cancel')
        cancellationReady();
      return result;
    };
    await service.handle('desktop.runTask', view.task.id);
    await artifactReached;
    const stopping = service.stopActive();
    await cancelled;
    expect((await client.view(view.task.id)).budget.unknown).toBe(2);
    releaseArtifact();
    expect(await stopping).toMatchObject({ stopped: true });
    expect((await client.view(view.task.id)).task.status).toBe('CANCELLED');
    expect((await client.view(view.task.id)).budget).toMatchObject({ spent: 1, unknown: 0 });
  });
  it('persists metadata without exposing secrets and rejects stale edits', async () => {
    const dataDir = directory();
    const client = await KernelClient.open(dataDir);
    clients.push(client);
    const pad = randomBytes(20000);
    const transform = async (bytes: Uint8Array) =>
      Uint8Array.from(bytes, (value, index) => value ^ pad[index]!);
    // A reversible test double verifies the vault boundary; native DPAPI is tested separately.
    const service = new DesktopService(client, dataDir, () => {}, {
      protectSecret: transform,
      unprotectSecret: transform,
    });
    const key = 'fake-test-key-' + randomBytes(16).toString('hex');
    const record = (await service.handle('desktop.saveConnection', {
      label: 'Test connection',
      provider: 'openai',
      model: 'configured-model',
      apiKey: key,
    })) as { id: string; revision: number; hasCredential: boolean };
    expect(record.hasCredential).toBe(true);
    expect(JSON.stringify(await service.handle('desktop.connections', null))).not.toContain(key);
    expect(readFileSync(join(dataDir, 'horae.db')).includes(Buffer.from(key))).toBe(false);
    const encrypted = readFileSync(
      join(dataDir, '.credentials', readdirSync(join(dataDir, '.credentials'))[0]!),
    );
    expect(encrypted.includes(Buffer.from(key))).toBe(false);
    await expect(
      service.handle('desktop.saveConnection', {
        id: record.id,
        label: 'Wrong revision',
        provider: 'openai',
        model: 'configured-model',
        expectedRevision: 99,
      }),
    ).rejects.toThrow('CONNECTION_VERSION_CONFLICT');
    await service.handle('desktop.deleteConnection', record.id);
    expect(await service.handle('desktop.connections', null)).toEqual([]);
    expect(JSON.stringify(await client.events())).not.toContain(key);
  });

  it('fails closed when secret protection fails but allows explicit keyless configuration', async () => {
    const client = await KernelClient.open(directory());
    clients.push(client);
    const service = new DesktopService(client, directory(), () => {}, {
      protectSecret: async () => {
        throw new Error('NO_SECURE_STORE');
      },
      unprotectSecret: async () => {
        throw new Error('NO_SECURE_STORE');
      },
    });
    await expect(
      service.handle('desktop.saveConnection', {
        label: 'No fallback',
        provider: 'anthropic',
        model: 'configured-model',
        apiKey: 'fake-secret',
      }),
    ).rejects.toThrow('NO_SECURE_STORE');
    expect(await service.handle('desktop.connections', null)).toEqual([]);
    const saved = (await service.handle('desktop.saveConnection', {
      label: 'Configure later',
      provider: 'anthropic',
      model: 'configured-model',
    })) as { hasCredential: boolean; verification: string };
    expect(saved).toMatchObject({ hasCredential: false, verification: 'UNTESTED' });
  });

  it('drives durable tasks through the inherited-stdio preview and reconnects after exit', async () => {
    const dataDir = directory();
    const options = {
      dataDir,
      nodePath: process.execPath,
      daemonPath: resolve('dist/apps/daemon/src/main.js'),
      backend: 'stdio' as const,
    };
    const first = await createDesktopController(options);
    let taskId = '';
    try {
      expect((await first.getSnapshot()).backend).toBe('stdio-preview');
      const created = await first.createTask({
        mode: 'research',
        title: '复现固定数据协议',
        budgetLimit: 20,
      });
      taskId = created.task.id;
      const scoped = await first.readDesktop({ taskId, limit: 20 });
      expect(scoped.view?.task.id).toBe(taskId);
      expect(scoped.bootstrap.backend).toBe('stdio-preview');
      expect(scoped.navigation.conversations).toEqual([]);
      const done = await first.runTask(taskId);
      expect(done.task.status).toBe('ACCEPTED');
      expect((await first.getArtifact(done.evidence[0]!.artifactHash)).content).toContain(
        'protocol',
      );
      await first.reviseTask(taskId);
      expect((await first.getSnapshot()).tasks[0]!.task.status).toBe('READY');
    } finally {
      await first.close();
    }
    const second = await createDesktopController(options);
    try {
      expect((await second.getSnapshot()).tasks[0]!.task.id).toBe(taskId);
    } finally {
      await second.close();
    }
  });
});
