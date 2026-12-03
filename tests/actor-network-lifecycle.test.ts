import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { KernelClient } from '../dist/packages/kernel/src/index.js';
import { DesktopService } from '../packages/control/src/service.js';
import type { TaskView } from '../packages/contracts/src/task-view.js';
import type { UserNetworkView } from '../packages/contracts/src/net.js';
import type {
  NetFetchAdmission,
  NetFetchRelease,
} from '../packages/contracts/src/net-operation.js';

function cleanup(directory: string) {
  if (
    dirname(resolve(directory)) !== resolve(tmpdir()) ||
    !basename(directory).startsWith('horae-actor-network-')
  )
    throw new Error('UNSAFE_TEST_CLEANUP');
  rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

it.each(['revoke', 'cancel', 'stop'] as const)(
  'keeps the real actor responsive during HTTP and settles %s before late success',
  async (action) => {
    const directory = mkdtempSync(join(tmpdir(), 'horae-actor-network-'));
    const client = await KernelClient.open(directory);
    let started!: () => void, release!: (value: Response) => void;
    const entered = new Promise<void>((done) => {
      started = done;
    });
    const response = new Promise<Response>((done) => {
      release = done;
    });
    let sends = 0;
    const service = new DesktopService(client, directory, () => {}, undefined, false, {
      network: {
        resolve: async () => ['93.184.216.34'],
        fetch: async () => {
          sends++;
          started();
          return response;
        },
      },
    });
    try {
      const task = (await service.handle('desktop.createTask', {
        mode: 'general',
        budgetLimit: 20,
      })) as TaskView;
      await service.handle('desktop.enableUserNetwork', {
        taskId: task.task.id,
        expectedRevision: task.task.revision,
        domains: ['public.example.test'],
      });
      const input = {
        taskId: task.task.id,
        url: 'https://public.example.test/',
        operationId: 'known-fetch',
      };
      const fetched = expect(service.handle('desktop.startNetFetch', input)).rejects.toMatchObject({
        code: 'NET_RESULT_UNKNOWN',
      });
      await entered;
      const cursorBeforeSettlement = await client.request<number>('event.cursor');
      // Neither the read nor the control action depends on releasing the HTTP barrier.
      await expect(client.info()).resolves.toMatchObject({ protocolVersion: 1 });
      if (action === 'stop')
        await expect(service.stopActive()).resolves.toMatchObject({ stopped: true });
      else if (action === 'cancel') await service.handle('desktop.cancelTask', task.task.id);
      else {
        const current = await client.view(task.task.id);
        await service.handle('desktop.revokeUserNetwork', {
          taskId: task.task.id,
          expectedRevision: current.task.revision,
        });
      }
      await fetched;
      expect(await client.request<number>('event.cursor')).toBeGreaterThan(cursorBeforeSettlement);
      expect(await client.events(task.task.id)).toContainEqual(
        expect.objectContaining({
          type: 'NetworkFetchStateChanged',
          payload: {
            attemptId: 'net-known-fetch',
            state: 'UNKNOWN',
            reason: 'EXECUTION_CANCELLED',
          },
        }),
      );
      const view = (await service.handle('desktop.userNetwork', {
        taskId: task.task.id,
      })) as UserNetworkView;
      expect(view.attempts).toMatchObject([
        { id: 'net-known-fetch', state: 'UNKNOWN', reason: 'EXECUTION_CANCELLED' },
      ]);
      release(new Response('late', { headers: { 'content-type': 'text/plain' } }));
      await service.drain();
      expect(view.fetches).toEqual([]);
      expect(sends).toBe(1);
      if (action === 'revoke') {
        const current = await client.view(task.task.id);
        await service.handle('desktop.enableUserNetwork', {
          taskId: task.task.id,
          expectedRevision: current.task.revision,
          domains: ['public.example.test'],
        });
        await expect(service.handle('desktop.startNetFetch', input)).rejects.toMatchObject({
          code: 'NET_RESULT_UNKNOWN',
        });
        expect(sends).toBe(1);
      }
    } finally {
      release(new Response('cleanup'));
      await service.stopActive();
      await client.close();
      cleanup(directory);
    }
  },
);

it('preserves prepared identities across worker restart and recovers a released identity without resending', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'horae-actor-network-'));
  let client = await KernelClient.open(directory);
  const service = new DesktopService(client, directory, () => {});
  try {
    const task = (await service.handle('desktop.createTask', {
      mode: 'general',
      budgetLimit: 20,
    })) as TaskView;
    await service.handle('desktop.enableUserNetwork', {
      taskId: task.task.id,
      expectedRevision: task.task.revision,
      domains: ['public.example.test'],
    });
    const input = {
      taskId: task.task.id,
      operationId: 'restart-original',
      url: 'https://public.example.test/',
    };
    const prepared = await client.request<NetFetchAdmission>('network.prepare', input);
    await client.close();
    client = await KernelClient.open(directory);
    expect((await client.request<NetFetchAdmission>('network.prepare', input)).attempt!.id).toBe(
      prepared.attempt!.id,
    );
    const token = randomUUID();
    expect(
      (
        await client.request<NetFetchRelease>('network.release', {
          id: prepared.attempt!.id,
          token,
        })
      ).released,
    ).toBe(true);
    await client.close();
    client = await KernelClient.open(directory);
    const recovered = await client.request<NetFetchAdmission>('network.prepare', input);
    expect(recovered.attempt).toMatchObject({
      id: prepared.attempt!.id,
      state: 'UNKNOWN',
      reason: 'PROCESS_RESTART',
    });
    expect(
      (
        await client.request<NetFetchRelease>('network.release', {
          id: prepared.attempt!.id,
          token: randomUUID(),
        })
      ).released,
    ).toBe(false);
    await expect(
      client.request('network.settle', {
        id: prepared.attempt!.id,
        token,
        outcome: { kind: 'UNKNOWN', reason: 'old-process' },
      }),
    ).rejects.toMatchObject({ code: 'NET_STALE_EXECUTOR' });
  } finally {
    await client.close();
    cleanup(directory);
  }
});
