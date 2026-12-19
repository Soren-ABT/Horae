import { randomBytes, randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { authenticatedRequest, PipeAuthenticator } from '../packages/control/src/pipe-auth.js';
import { NativePipeServer, requestNativePipe } from '../packages/host/src/index.js';

const identity = {
  protocolVersion: 1 as const,
  instanceId: 'pending-instance',
  dataDirHash: 'pending-directory',
  ownerEpoch: 1,
};
const options = { responseMode: 'poll-v1' as const };
function barrier() {
  let release!: () => void;
  const work = new Promise<void>((done) => {
    release = done;
  });
  return { work, release };
}
function serial(server: PipeAuthenticator) {
  let tail = Promise.resolve(new Uint8Array());
  return (bytes: Uint8Array) => {
    const next = tail.then(() => server.handle(bytes));
    tail = next;
    return next;
  };
}
afterEach(() => vi.restoreAllMocks());

describe('short authenticated exchanges for pending local work', () => {
  it('keeps the same paper import receipt across a slow download and PDF indexing', async () => {
    const key = randomBytes(32);
    const gate = barrier();
    let calls = 0,
      polls = 0;
    const server = new PipeAuthenticator(key, identity, async () => {
      calls++;
      await gate.work;
      return { pdfState: 'saved' };
    });
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    const transport = async (bytes: Uint8Array) => {
      if (JSON.parse(Buffer.from(bytes).toString()).kind === 'poll') {
        polls++;
        if (polls === 1) clock.mockReturnValue(now + 45000);
        if (polls === 2) {
          gate.release();
          await new Promise<void>((done) => setImmediate(done));
        }
      }
      return server.handle(bytes);
    };
    try {
      await expect(
        authenticatedRequest(
          key,
          identity,
          transport,
          'desktop.savePaper',
          {},
          'paper-import',
          options,
        ),
      ).resolves.toEqual({ pdfState: 'saved' });
      expect(calls).toBe(1);
    } finally {
      gate.release();
    }
  });
  it('serves queries and cancellation on a single serial bridge while long work is pending', async () => {
    const key = randomBytes(32),
      blocked = barrier(),
      entered = barrier();
    const calls: string[] = [];
    const delivered: string[] = [];
    const server = new PipeAuthenticator(
      key,
      identity,
      async (method) => {
        calls.push(method);
        if (method === 'slow') {
          entered.release();
          await blocked.work;
          return 'original-result';
        }
        if (method === 'cancel') blocked.release();
        return { responsive: true };
      },
      {
        onDelivered: (method) => {
          delivered.push(method);
        },
      },
    );
    const transport = serial(server);
    const work = authenticatedRequest(
      key,
      identity,
      transport,
      'slow',
      null,
      'original-mutation',
      options,
    );
    await entered.work;
    expect(
      await authenticatedRequest(key, identity, transport, 'query', null, undefined, options),
    ).toEqual({ responsive: true });
    expect(delivered).not.toContain('slow');
    await authenticatedRequest(key, identity, transport, 'cancel', null, undefined, options);
    expect(await work).toBe('original-result');
    expect(calls).toEqual(['slow', 'query', 'cancel']);
    expect(delivered.filter((method) => method === 'slow')).toHaveLength(1);
  });

  it('authenticates pending replies and polls, and never replays a consumed request frame', async () => {
    const key = randomBytes(32),
      blocked = barrier();
    let command!: Uint8Array,
      poll!: Uint8Array,
      calls = 0;
    const server = new PipeAuthenticator(key, identity, async () => {
      calls++;
      await blocked.work;
      return true;
    });
    const work = authenticatedRequest(
      key,
      identity,
      async (bytes) => {
        const input = JSON.parse(Buffer.from(bytes).toString());
        if (input.kind === 'request') command = bytes;
        if (input.kind === 'poll') {
          poll = bytes;
          throw new Error('lost poll connection');
        }
        return server.handle(bytes);
      },
      'effect',
      null,
      'original-effect',
      options,
    );
    await expect(work).rejects.toThrow('lost poll connection');
    const forged = JSON.parse(Buffer.from(poll).toString());
    forged.requestId = 'another-identity';
    expect(
      JSON.parse(Buffer.from(await server.handle(Buffer.from(JSON.stringify(forged)))).toString())
        .error,
    ).toBe('AUTH_FAILED');
    expect(JSON.parse(Buffer.from(await server.handle(command)).toString()).error).toBe(
      'AUTH_FAILED',
    );
    blocked.release();
    await vi.waitFor(async () => {
      const reply = JSON.parse(Buffer.from(await server.handle(poll)).toString());
      expect(reply).toMatchObject({ kind: 'response', requestId: 'original-effect', result: true });
      expect(reply.mac).toMatch(/^[a-f0-9]{64}$/);
    });
    expect(JSON.parse(Buffer.from(await server.handle(poll)).toString()).error.code).toBe(
      'RESULT_UNKNOWN',
    );
    expect(calls).toBe(1);

    await expect(
      authenticatedRequest(
        key,
        identity,
        async (bytes) => {
          const reply = JSON.parse(Buffer.from(await server.handle(bytes)).toString());
          if (reply.pending) reply.pending = false;
          return Buffer.from(JSON.stringify(reply));
        },
        'effect',
        null,
        'second-effect',
        options,
      ),
    ).rejects.toThrow('RESPONSE_AUTHENTICATION_FAILED');
  });

  it('bounds retained requests before dispatch and expires disconnected confirmations without another effect', async () => {
    const key = randomBytes(32),
      blocked = barrier(),
      entered = barrier();
    let calls = 0,
      poll!: Uint8Array;
    const server = new PipeAuthenticator(key, identity, async () => {
      if (++calls === 128) entered.release();
      await blocked.work;
      return true;
    });
    const transport = async (bytes: Uint8Array) => {
      if (JSON.parse(Buffer.from(bytes).toString()).kind === 'poll') {
        poll = bytes;
        throw new Error('disconnected');
      }
      return server.handle(bytes);
    };
    const waiting = Array.from({ length: 128 }, (_, index) =>
      expect(
        authenticatedRequest(key, identity, transport, 'effect', null, `effect-${index}`, options),
      ).rejects.toThrow('disconnected'),
    );
    await entered.work;
    await expect(
      authenticatedRequest(key, identity, transport, 'overflow', null, undefined, options),
    ).rejects.toMatchObject({ code: 'CONTROL_BUSY' });
    await Promise.all(waiting);
    blocked.release();
    await new Promise<void>((done) => setImmediate(done));
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 30001);
    expect(JSON.parse(Buffer.from(await server.handle(poll)).toString()).error.code).toBe(
      'RESULT_UNKNOWN',
    );
    expect(calls).toBe(128);
  });

  it.skipIf(process.platform !== 'win32')(
    'keeps actual Windows pipe queries responsive during a long claim',
    async () => {
      const key = randomBytes(32),
        blocked = barrier(),
        entered = barrier();
      let effects = 0;
      const auth = new PipeAuthenticator(key, identity, async (method) => {
        if (method === 'claim') {
          effects++;
          entered.release();
          await blocked.work;
          return null;
        }
        if (method === 'cancel') blocked.release();
        return 'ready';
      });
      const name = `horae-test-${randomUUID()}`;
      const server = await NativePipeServer.open({
        name,
        onRequest: (bytes) => auth.handle(bytes),
      });
      const transport = (bytes: Uint8Array) => requestNativePipe(name, bytes);
      const claimed = authenticatedRequest(
        key,
        identity,
        transport,
        'claim',
        null,
        'original-claim',
        options,
      );
      try {
        await entered.work;
        for (let index = 0; index < 10; index++)
          expect(
            await authenticatedRequest(key, identity, transport, 'query', null, undefined, options),
          ).toBe('ready');
        await authenticatedRequest(key, identity, transport, 'cancel', null, undefined, options);
        expect(await claimed).toBeNull();
        expect(effects).toBe(1);
      } finally {
        blocked.release();
        await claimed.catch(() => {});
        await server.close();
      }
    },
  );
});
