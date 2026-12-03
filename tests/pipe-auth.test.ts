import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import Database from 'better-sqlite3';
import { KernelClient } from '../dist/packages/kernel/src/index.js';
import { CURRENT_SCHEMA_VERSION } from '../packages/storage/src/index.js';
import { describe, expect, it } from 'vitest';
import {
  MAX_AUTHENTICATED_RESPONSE_BYTES,
  PipeAuthenticator,
  authenticatedRequest,
} from '../packages/control/src/pipe-auth.js';

const identity = {
  protocolVersion: 1 as const,
  instanceId: 'test-instance',
  dataDirHash: 'directory-hash',
  ownerEpoch: 7,
};
describe('authenticated local control messages', () => {
  it('authenticates both parties and invokes only proven requests', async () => {
    const key = randomBytes(32);
    let calls = 0;
    const server = new PipeAuthenticator(key, identity, async (method, params) => {
      calls++;
      return { method, params };
    });
    expect(
      await authenticatedRequest(key, identity, (bytes) => server.handle(bytes), 'probe', {
        value: 3,
      }),
    ).toEqual({ method: 'probe', params: { value: 3 } });
    await expect(
      authenticatedRequest(randomBytes(32), identity, (bytes) => server.handle(bytes), 'probe'),
    ).rejects.toThrow('AUTHENTICATION_FAILED');
    expect(calls).toBe(1);
  });
  it('rejects modified responses, stale instances and replayed command frames', async () => {
    const key = randomBytes(32);
    let calls = 0;
    let captured: Uint8Array | undefined;
    const server = new PipeAuthenticator(key, identity, async () => {
      calls++;
      return 42;
    });
    expect(
      await authenticatedRequest(
        key,
        identity,
        async (bytes) => {
          if (JSON.parse(Buffer.from(bytes).toString()).kind === 'request') captured = bytes;
          return server.handle(bytes);
        },
        'probe',
      ),
    ).toBe(42);
    expect(JSON.parse(Buffer.from(await server.handle(captured!)).toString()).error).toBe(
      'AUTH_FAILED',
    );
    expect(calls).toBe(1);
    await expect(
      authenticatedRequest(
        key,
        { ...identity, ownerEpoch: 6 },
        (bytes) => server.handle(bytes),
        'probe',
      ),
    ).rejects.toThrow('AUTHENTICATION_FAILED');
    await expect(
      authenticatedRequest(
        key,
        identity,
        async (bytes) => {
          const result = JSON.parse(Buffer.from(await server.handle(bytes)).toString());
          if (result.kind === 'response') result.result = 'forged';
          return Buffer.from(JSON.stringify(result));
        },
        'probe',
      ),
    ).rejects.toThrow('RESPONSE_AUTHENTICATION_FAILED');
  });
  it('bounds unauthenticated challenge state and malformed input', async () => {
    const server = new PipeAuthenticator(randomBytes(32), identity, async () => {
      throw new Error('must not run');
    });
    expect(
      JSON.parse(Buffer.from(await server.handle(Buffer.from('{broken'))).toString()).error,
    ).toBe('AUTH_FAILED');
    for (let i = 0; i < 128; i++)
      await server.handle(
        Buffer.from(
          JSON.stringify({
            kind: 'hello',
            protocolVersion: 1,
            clientNonce: randomBytes(32).toString('hex'),
          }),
        ),
      );
    const overflow = await server.handle(
      Buffer.from(
        JSON.stringify({
          kind: 'hello',
          protocolVersion: 1,
          clientNonce: randomBytes(32).toString('hex'),
        }),
      ),
    );
    expect(JSON.parse(Buffer.from(overflow).toString()).error).toBe('AUTH_BUSY');
  });
  it('retains the caller mutation identity across fresh authenticated challenges', async () => {
    const key = randomBytes(32);
    const received: string[] = [];
    const server = new PipeAuthenticator(key, identity, async (_method, _params, mutationId) => {
      received.push(mutationId);
      return true;
    });
    const mutationId = 'stable-mutation-001';
    for (let i = 0; i < 2; i++)
      expect(
        await authenticatedRequest(
          key,
          identity,
          (bytes) => server.handle(bytes),
          'mutate',
          { value: 1 },
          mutationId,
        ),
      ).toBe(true);
    expect(received).toEqual([mutationId, mutationId]);
    // Durable business deduplication belongs to the kernel; each request gets a fresh auth nonce.
  });
  it('returns a bounded signed error for an oversized result and serves the next request', async () => {
    const key = randomBytes(32);
    let lastResponse: Uint8Array | undefined;
    const server = new PipeAuthenticator(key, identity, async (method) =>
      method === 'large' ? '界'.repeat(MAX_AUTHENTICATED_RESPONSE_BYTES / 2) : { alive: true },
    );
    const transport = async (bytes: Uint8Array) => {
      const result = await server.handle(bytes);
      expect(result.byteLength).toBeLessThanOrEqual(MAX_AUTHENTICATED_RESPONSE_BYTES);
      lastResponse = result;
      return result;
    };
    await expect(authenticatedRequest(key, identity, transport, 'large')).rejects.toMatchObject({
      code: 'RESPONSE_TOO_LARGE',
    });
    const parsed = JSON.parse(Buffer.from(lastResponse!).toString());
    expect(parsed.kind).toBe('response');
    expect(parsed.mac).toMatch(/^[a-f0-9]{64}$/);
    expect(await authenticatedRequest(key, identity, transport, 'ping')).toEqual({ alive: true });
  });
  it.each(['resolve', 'reject'] as const)(
    'frees the bridge after a stalled dispatch and safely handles late %s',
    async (outcome) => {
      const key = randomBytes(32);
      let finish!: () => void;
      let calls = 0;
      let captured: Uint8Array | undefined;
      let responses = 0;
      const stalled = new Promise<unknown>((resolveWork, rejectWork) => {
        finish = () =>
          outcome === 'resolve'
            ? resolveWork('committed-later')
            : rejectWork(new Error('late dispatch failure'));
      });
      const server = new PipeAuthenticator(
        key,
        identity,
        async (method) => {
          calls++;
          return method === 'stalled' ? stalled : { alive: true };
        },
        { dispatchTimeoutMs: 30 },
      );
      const transport = async (bytes: Uint8Array) => {
        const request = JSON.parse(Buffer.from(bytes).toString());
        if (request.kind === 'request' && request.method === 'stalled') captured = bytes;
        const reply = await server.handle(bytes);
        responses++;
        return reply;
      };
      await expect(
        authenticatedRequest(key, identity, transport, 'stalled', null, 'same-mutation'),
      ).rejects.toMatchObject({ code: 'RESULT_UNKNOWN' });
      expect(await authenticatedRequest(key, identity, transport, 'ping')).toEqual({ alive: true });
      const repliesBeforeLateCompletion = responses;
      finish();
      await new Promise<void>((resolveTick) => setTimeout(resolveTick, 0));
      expect(calls).toBe(2);
      expect(responses).toBe(repliesBeforeLateCompletion);
      expect(JSON.parse(Buffer.from(await server.handle(captured!)).toString()).error).toBe(
        'AUTH_FAILED',
      );
      expect(calls).toBe(2);
    },
  );
});

describe('definite actor termination notification', () => {
  function cleanup(path: string) {
    if (dirname(resolve(path)) !== resolve(tmpdir()) || !basename(path).startsWith('horae-stop-'))
      throw new Error('Unsafe test cleanup');
    rmSync(path, { recursive: true, force: true });
  }
  it('notifies once when a real worker exits after losing its durable lease', async () => {
    const path = mkdtempSync(join(tmpdir(), 'horae-stop-'));
    const client = await KernelClient.open(path, { leaseMs: 1000 });
    let count = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stopped = new Promise<Error>((resolveStop, reject) => {
      timer = setTimeout(() => reject(new Error('Actor did not stop')), 4000);
      client.onStopped((reason) => {
        count++;
        clearTimeout(timer);
        resolveStop(reason);
      });
    });
    try {
      // A competing durable owner/expired lease is a real worker fault, not an observation timeout.
      const database = new Database(join(path, 'horae.db'));
      try {
        const row = database
          .prepare("SELECT json FROM metadata WHERE key='writer-owner'")
          .get() as { json: string };
        const owner = JSON.parse(row.json);
        owner.expiresAt = 0;
        // Privileged fault injection deliberately impersonates the current SQL writer.
        // Ordinary old connections remain fenced by the missing version function.
        database.function('horae_writer_version', () => CURRENT_SCHEMA_VERSION);
        database
          .prepare("UPDATE metadata SET json=? WHERE key='writer-owner'")
          .run(JSON.stringify(owner));
      } finally {
        database.close();
      }
      const reason = await stopped;
      expect(reason.message).toContain('OWNER_LEASE_LOST');
      await expect(client.info()).rejects.toThrow('State actor is closed');
      await expect(client.info()).rejects.toMatchObject({ code: 'ACTOR_STOPPED', cause: reason });
      await client.close();
      expect(count).toBe(1);
      await new Promise<void>((resolveLate) => client.onStopped(() => resolveLate()));
    } finally {
      clearTimeout(timer);
      await client.close();
      cleanup(path);
    }
  });
  it('preserves normal close and supports unsubscribing before teardown', async () => {
    const path = mkdtempSync(join(tmpdir(), 'horae-stop-'));
    const client = await KernelClient.open(path);
    let notified = 0;
    let removed = 0;
    client.onStopped(() => {
      notified++;
    });
    const unsubscribe = client.onStopped(() => {
      removed++;
    });
    unsubscribe();
    try {
      await client.close();
      await client.close();
      expect(notified).toBe(1);
      expect(removed).toBe(0);
      client.onStopped(() => {
        throw new Error('Late observer failed');
      });
      const cancelLate = client.onStopped(() => {
        removed++;
      });
      cancelLate();
      await new Promise<void>((next) => client.onStopped(() => next()));
      expect(removed).toBe(0);
    } finally {
      await client.close();
      cleanup(path);
    }
  });
});
