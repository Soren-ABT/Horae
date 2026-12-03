import { afterEach, describe, expect, it } from 'vitest';
import {
  NetworkCoordinator,
  type NetworkDependencies,
} from '../packages/control/src/network-coordinator.js';
import { NetOperationAuthority } from '../packages/kernel/src/net-operations.js';
import { branchFixture } from './helpers/backend-branches.js';

const fixtures: ReturnType<typeof branchFixture>[] = [];
afterEach(() => {
  for (const f of fixtures.splice(0)) f.close();
});
function setup(dependencies: NetworkDependencies, fault?: (kind: string, value: unknown) => void) {
  const f = branchFixture();
  fixtures.push(f);
  f.engine.userEnableNetwork({
    taskId: f.taskId,
    expectedRevision: f.current().view.task.revision,
    domains: ['public.example.test'],
  });
  const authority = new NetOperationAuthority(f.store, f.artifacts, f.owner);
  const requests: string[] = [];
  const coordinator = new NetworkCoordinator(
    {
      request: async <T>(kind: string, input: unknown): Promise<T> => {
        requests.push(kind);
        const method = kind.slice('network.'.length) as
          'prepare' | 'release' | 'settle' | 'inspect';
        const value = authority[method](input);
        fault?.(kind, value);
        return value as T;
      },
      changed() {},
    },
    f.directory,
    { resolve: async () => ['93.184.216.34'], ...dependencies },
  );
  const input = {
    taskId: f.taskId,
    operationId: 'original-operation',
    url: 'https://public.example.test/a',
  };
  return { ...f, authority, coordinator, requests, input };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
const response = () => new Response('offline body', { headers: { 'content-type': 'text/plain' } });

describe('supervised external network work', () => {
  it('joins concurrent callers and replays the receipt without another HTTP request', async () => {
    const entered = deferred<void>(),
      body = deferred<Response>();
    let sends = 0;
    const f = setup({
      fetch: async () => {
        sends++;
        entered.resolve();
        return body.promise;
      },
    });
    const first = f.coordinator.start(f.input),
      joined = f.coordinator.start({ ...f.input, timeoutMs: 20000 });
    expect(joined).toBe(first);
    await entered.promise;
    await expect(
      f.coordinator.start({ ...f.input, url: f.input.url + '?changed' }),
    ).rejects.toMatchObject({ code: 'NET_INPUT_CONFLICT' });
    body.resolve(response());
    const receipt = await first;
    expect(await f.coordinator.start(f.input)).toEqual(receipt);
    expect(sends).toBe(1);
  });

  it('seals a lost release acknowledgement without sending or retrying HTTP', async () => {
    let sends = 0,
      fail = true;
    const f = setup(
      {
        fetch: async () => {
          sends++;
          return response();
        },
      },
      (kind) => {
        if (kind === 'network.release' && fail) {
          fail = false;
          throw new Error('lost release ACK');
        }
      },
    );
    await expect(f.coordinator.start(f.input)).rejects.toThrow('lost release ACK');
    expect(f.authority.inspect({ id: 'net-original-operation' })).toMatchObject({
      state: 'UNKNOWN',
      reason: 'RELEASE_ACK_LOST',
    });
    await expect(f.coordinator.start(f.input)).rejects.toMatchObject({
      code: 'NET_RESULT_UNKNOWN',
    });
    expect(sends).toBe(0);
  });

  it('recovers a lost settlement acknowledgement by inspecting the same identity', async () => {
    let sends = 0,
      fail = true;
    const f = setup(
      {
        fetch: async () => {
          sends++;
          return response();
        },
      },
      (kind) => {
        if (kind === 'network.settle' && fail) {
          fail = false;
          throw new Error('lost result ACK');
        }
      },
    );
    const receipt = await f.coordinator.start(f.input);
    expect(receipt.id).toBe('net-original-operation');
    expect(f.requests.filter((kind) => kind === 'network.inspect')).toHaveLength(1);
    expect(f.requests.filter((kind) => kind === 'network.settle')).toHaveLength(1);
    expect(sends).toBe(1);
  });

  it.each(['dns', 'fetch'] as const)(
    'cancels a stalled %s, drains, and ignores late success',
    async (phase) => {
      const entered = deferred<void>(),
        dns = deferred<string[]>(),
        http = deferred<Response>();
      let sends = 0;
      const f = setup({
        resolve: async () => {
          if (phase === 'dns') {
            entered.resolve();
            return dns.promise;
          }
          return ['93.184.216.34'];
        },
        fetch: async () => {
          sends++;
          entered.resolve();
          return http.promise;
        },
      });
      const work = expect(f.coordinator.start(f.input)).rejects.toMatchObject({
        code: 'NET_RESULT_UNKNOWN',
      });
      await entered.promise;
      f.coordinator.stopAdmitting();
      await f.coordinator.drain();
      await work;
      expect(f.authority.releasedIds()).toEqual([]);
      expect(f.engine.userNetworkGet({ taskId: f.taskId }).attempts).toMatchObject([
        { state: 'UNKNOWN', reason: 'EXECUTION_CANCELLED' },
      ]);
      dns.resolve(['93.184.216.34']);
      http.resolve(response());
      await Promise.resolve();
      await Promise.resolve();
      expect(sends).toBe(phase === 'dns' ? 0 : 1);
      expect(f.store.getRecord('net-fetch', 'net-original-operation')).toBeUndefined();
      await expect(f.coordinator.start(f.input)).rejects.toMatchObject({
        code: 'SERVICE_STOPPING',
      });
    },
  );
});
