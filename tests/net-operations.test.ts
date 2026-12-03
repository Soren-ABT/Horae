import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NetOperationAuthority } from '../packages/kernel/src/net-operations.js';
import { branchFixture } from './helpers/backend-branches.js';

const fixtures: ReturnType<typeof branchFixture>[] = [];
afterEach(() => {
  for (const f of fixtures.splice(0)) f.close();
});
function setup() {
  const f = branchFixture();
  fixtures.push(f);
  f.engine.userEnableNetwork({
    taskId: f.taskId,
    expectedRevision: f.engine.view(f.taskId).task.revision,
    domains: ['public.example.test'],
  });
  const authority = new NetOperationAuthority(f.store, f.artifacts, f.owner);
  const input = {
    taskId: f.taskId,
    operationId: 'network-identity',
    url: 'https://public.example.test/a',
  };
  const result = () => {
    const artifact = f.artifacts.put('offline body');
    return {
      status: 200,
      finalUrl: input.url,
      contentType: 'text/plain',
      bytes: artifact.size,
      artifactHash: artifact.hash,
      fetchedAt: '2026-11-10T00:00:00Z',
      redirects: [],
    };
  };
  return { ...f, authority, input, result };
}

describe('actor-owned network operation identity', () => {
  it('normalizes default limits, rejects conflicting identity input and grants release once', () => {
    const f = setup(),
      token = randomUUID();
    const prepared = f.authority.prepare(f.input).attempt!;
    expect(
      f.authority.prepare({ ...f.input, maxBytes: 2097152, timeoutMs: 20000 }).attempt!.id,
    ).toBe(prepared.id);
    expect(() => f.authority.prepare({ ...f.input, url: f.input.url + '?different=1' })).toThrow(
      expect.objectContaining({ code: 'NET_INPUT_CONFLICT' }),
    );
    expect(f.authority.release({ id: prepared.id, token }).released).toBe(true);
    expect(f.authority.release({ id: prepared.id, token }).released).toBe(false);
    expect(f.authority.release({ id: prepared.id, token: randomUUID() }).released).toBe(false);
  });

  it('checks authorization before release and fences late results without publishing them as current', () => {
    const f = setup(),
      first = f.authority.prepare(f.input).attempt!;
    f.engine.userRevokeNetwork({
      taskId: f.taskId,
      expectedRevision: f.engine.view(f.taskId).task.revision,
    });
    expect(f.authority.release({ id: first.id, token: randomUUID() })).toMatchObject({
      released: false,
      attempt: { state: 'STALE' },
    });
    f.engine.userEnableNetwork({
      taskId: f.taskId,
      expectedRevision: f.engine.view(f.taskId).task.revision,
      domains: ['public.example.test'],
    });
    const second = f.authority.prepare({ ...f.input, operationId: 'second' }).attempt!,
      token = randomUUID();
    f.authority.release({ id: second.id, token });
    f.engine.userRevokeNetwork({
      taskId: f.taskId,
      expectedRevision: f.engine.view(f.taskId).task.revision,
    });
    expect(
      f.authority.settle({ id: second.id, token, outcome: { kind: 'RESULT', result: f.result() } })
        .state,
    ).toBe('STALE');
    expect(f.store.getRecord('net-fetch', second.id)).toBeUndefined();
    expect(f.engine.userNetworkGet({ taskId: f.taskId }).attempts).toHaveLength(2);
  });

  it.each(['record', 'event'] as const)(
    'atomically publishes result, receipt and event despite a failed %s, and replays the original result',
    (phase) => {
      const f = setup(),
        attempt = f.authority.prepare(f.input).attempt!,
        token = randomUUID();
      f.authority.release({ id: attempt.id, token });
      const settlement = { id: attempt.id, token, outcome: { kind: 'RESULT', result: f.result() } };
      const put = f.store.putRecord.bind(f.store);
      const eventsBefore = f.store.events(f.taskId).length;
      const failure =
        phase === 'record'
          ? vi.spyOn(f.store, 'putRecord').mockImplementation((kind, id, value) => {
              if (kind === 'net-fetch-attempt') throw new Error('injected settlement failure');
              put(kind, id, value);
            })
          : vi.spyOn(f.store, 'appendEvent').mockImplementation(() => {
              throw new Error('injected settlement failure');
            });
      expect(() => f.authority.settle(settlement)).toThrow('injected settlement failure');
      failure.mockRestore();
      expect(f.store.getRecord('net-fetch', attempt.id)).toBeUndefined();
      expect(f.authority.inspect({ id: attempt.id }).state).toBe('RELEASED');
      expect(f.store.events(f.taskId)).toHaveLength(eventsBefore);
      const done = f.authority.settle(settlement);
      expect(f.authority.settle(settlement)).toEqual(done);
      expect(f.authority.prepare(f.input).record).toEqual(done.result);
      expect(() =>
        f.authority.settle({
          id: attempt.id,
          token,
          outcome: { kind: 'UNKNOWN', reason: 'changed' },
        }),
      ).toThrow(expect.objectContaining({ code: 'NET_RESULT_CONFLICT' }));
    },
  );

  it('recovers released identities as UNKNOWN and rejects an old executor after owner replacement', () => {
    const f = setup(),
      attempt = f.authority.prepare(f.input).attempt!,
      token = randomUUID();
    f.authority.release({ id: attempt.id, token });
    f.store.releaseOwner(f.owner.id, f.owner.epoch);
    const id = randomUUID(),
      owner = { id, epoch: f.store.claimOwner(id, Date.now(), 60000) };
    const replacement = new NetOperationAuthority(f.store, f.artifacts, owner);
    replacement.recover();
    expect(replacement.inspect({ id: attempt.id })).toMatchObject({
      state: 'UNKNOWN',
      reason: 'PROCESS_RESTART',
    });
    expect(replacement.release({ id: attempt.id, token: randomUUID() }).released).toBe(false);
    expect(() =>
      replacement.settle({
        id: attempt.id,
        token,
        outcome: { kind: 'RESULT', result: f.result() },
      }),
    ).toThrow(expect.objectContaining({ code: 'NET_STALE_EXECUTOR' }));
  });

  it('retains legacy successful receipts and supports the full admitted operation-id length', () => {
    const f = setup();
    const receipt = {
      ...f.result(),
      id: 'net-legacy',
      taskId: f.taskId,
      url: f.input.url,
      createdAt: '2026-11-10T00:00:00Z',
    };
    f.store.putRecord('net-fetch', receipt.id, receipt);
    expect(f.authority.prepare({ ...f.input, operationId: 'legacy' })).toMatchObject({
      record: receipt,
      attempt: null,
    });
    expect(
      f.authority.prepare({ ...f.input, operationId: 'x'.repeat(128) }).attempt!.id.length,
    ).toBeLessThanOrEqual(128);
  });
});
