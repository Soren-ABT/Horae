import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DesktopService } from '../packages/control/src/service.js';
import { KernelClient } from '../dist/packages/kernel/src/index.js';
import type { TaskView } from '../packages/contracts/src/task-view.js';
import { canonicalJson } from '../packages/contracts/src/index.js';
import { controlReceipt } from '../packages/kernel/src/worker-control-receipts.js';
import { ControlMutationsRequests } from '../packages/kernel/src/worker-endpoints/control-mutations.js';
import { UserRunMutations } from '../packages/kernel/src/worker-mutations/user-run.js';
import type { ControlMutationInput } from '../packages/kernel/src/worker-mutation-types.js';
import { branchFixture } from './helpers/backend-branches.js';

function temporaryDirectory() {
  const directory = mkdtempSync(join(tmpdir(), 'horae-typed-endpoint-'));
  return {
    directory,
    remove() {
      if (
        dirname(resolve(directory)) !== resolve(tmpdir()) ||
        !basename(directory).startsWith('horae-typed-endpoint-')
      )
        throw new Error('UNSAFE_TEST_CLEANUP');
      rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    },
  };
}

describe('typed endpoint composition keeps the authority boundary', () => {
  it('releases undeliverable requests and closes a fully occupied actor exactly once', async () => {
    const temp = temporaryDirectory();
    const client = await KernelClient.open(temp.directory);
    try {
      await expect(client.request('info', Promise.resolve())).rejects.toMatchObject({
        name: 'DataCloneError',
      });
      const reads = Promise.all(Array.from({ length: 256 }, () => client.info()));
      const closed = Promise.all([client.close(), client.close()]);
      await Promise.all([
        expect(reads).resolves.toHaveLength(256),
        expect(closed).resolves.toEqual([undefined, undefined]),
        expect(client.info()).rejects.toMatchObject({ code: 'ACTOR_STOPPED' }),
      ]);
      const nextOwner = await KernelClient.open(temp.directory);
      await nextOwner.close();
    } finally {
      await client.close();
      temp.remove();
    }
  });

  it('rejects inherited object properties at both service and real Worker boundaries', async () => {
    const temp = temporaryDirectory();
    const client = await KernelClient.open(temp.directory);
    const service = new DesktopService(client, temp.directory, () => {});
    try {
      const before = await client.request('event.cursor');
      for (const name of ['toString', 'constructor', '__proto__', 'not-registered']) {
        await expect(service.handle(name, {})).rejects.toThrow('UNKNOWN_DESKTOP_METHOD');
        await expect(client.request(name, {})).rejects.toThrow('UNKNOWN_REQUEST');
      }
      expect(await client.request('event.cursor')).toBe(before);
      expect(await client.info()).toMatchObject({ protocolVersion: 1 });
    } finally {
      await service.drain();
      await client.close();
      temp.remove();
    }
  });

  it('recovers a lost write ACK using the original service command and only one actor write', async () => {
    const temp = temporaryDirectory();
    const client = await KernelClient.open(temp.directory);
    let writes = 0;
    const transport = new Proxy(client, {
      get(target, key) {
        if (key === 'request')
          return async (kind: string, payload?: unknown) => {
            const result = await target.request(kind, payload);
            if (kind === 'control.command' && ++writes === 1) throw new Error('LOST_WRITE_ACK');
            return result;
          };
        const value = Reflect.get(target, key);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const service = new DesktopService(transport, temp.directory, () => {});
    try {
      const id = randomUUID(),
        input = { mode: 'general', title: 'Replay original command', budgetLimit: 20 };
      await expect(service.handle('desktop.createTask', input, id)).rejects.toThrow(
        'LOST_WRITE_ACK',
      );
      const replay = (await service.handle('desktop.createTask', input, id)) as TaskView;
      expect(writes).toBe(1);
      const tasks = await client.list();
      expect(tasks.map((view) => view.task.id)).toEqual([replay.task.id]);
      expect(await service.handle('desktop.createTask', input, id)).toEqual(replay);
      expect(writes).toBe(1);
      await expect(
        service.handle('desktop.createTask', { ...input, title: 'Different request' }, id),
      ).rejects.toThrow('CONTROL_ID_CONFLICT');
    } finally {
      await service.drain();
      await client.close();
      temp.remove();
    }
  });

  it('rolls back a domain transition when the outer control receipt fails, then replays once', async () => {
    const fixture = branchFixture();
    try {
      fixture.start();
      const before = fixture.current(),
        eventCount = fixture.store.events(fixture.taskId).length,
        id = randomUUID(),
        input = { taskId: fixture.taskId, expectedRevision: before.view.task.revision },
        envelope = {
          id,
          hash: createHash('sha256').update(canonicalJson(input)).digest('hex'),
          input,
        };
      const ports = {
        store: fixture.store,
        owner: fixture.owner,
        controlReceipt: (raw: unknown) => controlReceipt(fixture.store, raw),
        engine: fixture.engine,
        applyControlMutation: (_kind: string, value: ControlMutationInput) =>
          UserRunMutations['control.userPause']({ engine: fixture.engine }, value),
      };
      fixture.store.db.exec(
        "CREATE TRIGGER p05_receipt_failure BEFORE INSERT ON receipts BEGIN SELECT RAISE(ABORT, 'P05_RECEIPT_FAULT'); END",
      );
      await expect(ControlMutationsRequests['control.userPause'](ports, envelope)).rejects.toThrow(
        'P05_RECEIPT_FAULT',
      );
      expect(fixture.current().run).toEqual(before.run);
      expect(fixture.current().view).toEqual(before.view);
      expect(fixture.store.events(fixture.taskId)).toHaveLength(eventCount);
      expect(fixture.store.getReceipt(`desktop:${id}`)).toBeUndefined();

      fixture.store.db.exec('DROP TRIGGER p05_receipt_failure');
      const committed = await ControlMutationsRequests['control.userPause'](ports, envelope);
      expect(committed).toMatchObject({ applied: true });
      expect(fixture.current().run?.state).toBe('PAUSED');
      const afterCount = fixture.store.events(fixture.taskId).length;
      const replay = await ControlMutationsRequests['control.userPause'](ports, envelope);
      expect(replay).toEqual({ ...(committed as object), applied: false });
      expect(fixture.store.events(fixture.taskId)).toHaveLength(afterCount);
      expect(fixture.current().view.budget).toEqual(before.view.budget);
    } finally {
      fixture.artifacts.close();
      fixture.close();
    }
  });
});
