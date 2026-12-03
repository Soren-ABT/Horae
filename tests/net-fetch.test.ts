import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { promisify } from 'node:util';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getEventListeners, once } from 'node:events';
import { ArtifactStore } from '../packages/storage/src/index.js';
import { RunNetFetchInputSchema } from '../packages/contracts/src/net.js';
import { NetworkFetcher, type NetResponseLike } from '../packages/kernel/src/net-fetch.js';

const opened = new Set<string>();
afterEach(() => {
  for (const directory of opened) rmSync(directory, { recursive: true, force: true });
  opened.clear();
});

function open() {
  const directory = mkdtempSync(join(tmpdir(), 'horae-net-'));
  opened.add(directory);
  return { directory, artifacts: new ArtifactStore(directory) };
}

function response(status: number, headers: Record<string, string>, body = ''): NetResponseLike {
  return {
    status,
    url: '',
    headers: { get: (name: string) => headers[name.toLowerCase()] ?? null },
    arrayBuffer: async () => new TextEncoder().encode(body).buffer as ArrayBuffer,
  };
}

const publicHosts = async () => ['93.184.216.34'];

it.runIf(!!process.env.HORAE_B5_TEST_CERT && !!process.env.HORAE_B5_TEST_KEY)(
  'uses the authorized address with real TLS and decodes a compressed response',
  async () => {
    const body = gzipSync('response from the authorized transport');
    const cert = process.env.HORAE_B5_TEST_CERT!;
    const server = createServer(
      { cert: readFileSync(cert), key: readFileSync(process.env.HORAE_B5_TEST_KEY!) },
      (request, response) => {
        expect(request.headers.host).toBe(
          'horae-fixture.invalid:' + (server.address() as AddressInfo).port,
        );
        response
          .writeHead(200, {
            'content-type': 'text/plain',
            'content-encoding': 'gzip',
            'content-length': body.length,
          })
          .end(body);
      },
    );
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const { port } = server.address() as AddressInfo;
      const script = `import { fetchAuthorizedHttps } from "./dist/packages/control/src/network-transport.js";
        const response = await fetchAuthorizedHttps(process.argv[1], {
          addresses: ["127.0.0.1"], redirect: "manual", signal: AbortSignal.timeout(3000)
        });
        process.stdout.write(Buffer.from(await response.arrayBuffer()));`;
      const result = await promisify(execFile)(
        process.execPath,
        ['--input-type=module', '-e', script, `https://horae-fixture.invalid:${port}/compressed`],
        {
          cwd: resolve('.'),
          env: { ...process.env, NODE_EXTRA_CA_CERTS: cert },
          timeout: 6500,
        },
      );
      expect(result.stdout).toBe('response from the authorized transport');
    } finally {
      await new Promise<void>((done) => server.close(() => done()));
    }
  },
);

describe('network fetcher', () => {
  it('stores the body as an artifact and reports metadata', async () => {
    const { artifacts } = open();
    const fetcher = new NetworkFetcher({
      artifacts,
      resolve: publicHosts,
      fetch: async () => response(200, { 'content-type': 'text/html; charset=utf-8' }, 'hello'),
      now: () => '2026-11-07T00:00:00.000Z',
    });
    const result = await fetcher.fetch({ url: 'https://api.example.com/x' }, ['api.example.com']);
    expect(result.status).toBe(200);
    expect(result.contentType).toBe('text/html');
    expect(result.bytes).toBe(5);
    expect(result.fetchedAt).toBe('2026-11-07T00:00:00.000Z');
    expect(artifacts.read(result.artifactHash).toString('utf8')).toBe('hello');
  });

  it('refuses a host that resolves to a private address', async () => {
    const { artifacts } = open();
    const fetcher = new NetworkFetcher({
      artifacts,
      resolve: async () => ['10.0.0.5'],
      fetch: async () => response(200, { 'content-type': 'text/plain' }, 'x'),
    });
    await expect(
      fetcher.fetch({ url: 'https://internal.example.com/x' }, ['internal.example.com']),
    ).rejects.toThrowError(/non-public/);
  });

  it('follows a redirect inside the grant and records it', async () => {
    const { artifacts } = open();
    let calls = 0;
    const fetcher = new NetworkFetcher({
      artifacts,
      resolve: async () => (calls ? ['1.1.1.1'] : ['93.184.216.34']),
      fetch: async (url, transport) => {
        expect(transport.addresses).toEqual(calls ? ['1.1.1.1'] : ['93.184.216.34']);
        calls += 1;
        return url.endsWith('/a')
          ? response(302, { location: 'https://api.example.com/b' })
          : response(200, { 'content-type': 'application/json' }, '{}');
      },
    });
    const result = await fetcher.fetch({ url: 'https://api.example.com/a' }, ['api.example.com']);
    expect(calls).toBe(2);
    expect(result.finalUrl).toBe('https://api.example.com/b');
    expect(result.redirects).toEqual(['https://api.example.com/b']);
  });

  it('refuses a redirect that leaves the grant', async () => {
    const { artifacts } = open();
    const fetcher = new NetworkFetcher({
      artifacts,
      resolve: publicHosts,
      fetch: async () => response(302, { location: 'https://evil.test/x' }),
    });
    await expect(
      fetcher.fetch({ url: 'https://api.example.com/a' }, ['api.example.com']),
    ).rejects.toThrowError(/not covered/);
  });

  it('refuses a disallowed content type', async () => {
    const { artifacts } = open();
    const fetcher = new NetworkFetcher({
      artifacts,
      resolve: publicHosts,
      fetch: async () => response(200, { 'content-type': 'application/zip' }, 'PK'),
    });
    await expect(
      fetcher.fetch({ url: 'https://api.example.com/a.zip' }, ['api.example.com']),
    ).rejects.toThrowError(/Content type/);
  });

  it('refuses a body larger than the byte budget', async () => {
    const { artifacts } = open();
    const fetcher = new NetworkFetcher({
      artifacts,
      resolve: publicHosts,
      fetch: async () => response(200, { 'content-type': 'text/plain' }, 'x'.repeat(4_000)),
    });
    await expect(
      fetcher.fetch({ url: 'https://api.example.com/big', maxBytes: 1_024 }, ['api.example.com']),
    ).rejects.toThrowError(/byte limit/);
  });

  it('stops after the redirect limit', async () => {
    const { artifacts } = open();
    const fetcher = new NetworkFetcher({
      artifacts,
      resolve: publicHosts,
      fetch: async () => response(302, { location: 'https://api.example.com/next' }),
    });
    await expect(
      fetcher.fetch({ url: 'https://api.example.com/a' }, ['api.example.com']),
    ).rejects.toThrowError(/Redirect limit/);
  });

  it('does not start HTTP when a cancelled DNS lookup eventually returns', async () => {
    const { artifacts } = open();
    const cancellation = new AbortController();
    let resolve!: (addresses: string[]) => void;
    const dns = new Promise<string[]>((done) => {
      resolve = done;
    });
    const fetch = vi.fn(async () => response(200, { 'content-type': 'text/plain' }, 'late'));
    const fetcher = new NetworkFetcher({ artifacts, resolve: () => dns, fetch });
    const work = expect(
      fetcher.fetch({ url: 'https://api.example.com/' }, ['api.example.com'], cancellation.signal),
    ).rejects.toThrow();
    cancellation.abort();
    await work;
    resolve(['93.184.216.34']);
    await Promise.resolve();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('cancels a streaming body when it crosses its bound without buffering the remainder', async () => {
    const { artifacts } = open();
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(1024));
        controller.enqueue(new Uint8Array(1024));
      },
      cancel,
    });
    const fetcher = new NetworkFetcher({
      artifacts,
      resolve: publicHosts,
      fetch: async () => ({ ...response(200, { 'content-type': 'text/plain' }), body }),
    });
    await expect(
      fetcher.fetch({ url: 'https://api.example.com/', maxBytes: 1024 }, ['api.example.com']),
    ).rejects.toMatchObject({ code: 'NET_RESPONSE_TOO_LARGE' });
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(body.locked).toBe(false);
  });

  it('uses one deadline across DNS, redirects and body, and releases abort listeners', async () => {
    const { artifacts } = open();
    const signals: AbortSignal[] = [];
    const controller = new AbortController();
    const body = new ReadableStream<Uint8Array>({ start() {} });
    let calls = 0;
    const fetcher = new NetworkFetcher({
      artifacts,
      resolve: publicHosts,
      fetch: async (_url, init) => {
        signals.push(init.signal);
        calls++;
        return calls === 1
          ? response(302, { location: '/next' })
          : { ...response(200, { 'content-type': 'text/plain' }), body };
      },
    });
    const work = fetcher.fetch(
      { url: 'https://api.example.com/' },
      ['api.example.com'],
      controller.signal,
    );
    await vi.waitFor(() => expect(signals).toHaveLength(2));
    expect(signals[0]).toBe(signals[1]);
    const rejected = expect(work).rejects.toThrow();
    controller.abort();
    await rejected;
    expect(getEventListeners(signals[0]!, 'abort')).toEqual([]);
    expect(body.locked).toBe(false);
  });
});

describe('net fetch idempotency key', () => {
  it('accepts an operation id and rejects one that cannot be a record id', () => {
    const base = { taskId: 'task-1', url: 'https://api.example.com/x' };
    expect(RunNetFetchInputSchema.parse({ ...base, operationId: 'ui-1234' }).operationId).toBe(
      'ui-1234',
    );
    // Omitting it stays legal: a deliberate re-fetch is a new fetch.
    expect(RunNetFetchInputSchema.parse(base).operationId).toBeUndefined();
    for (const operationId of ['', '-leading', 'has space', 'a/b'])
      expect(() => RunNetFetchInputSchema.parse({ ...base, operationId })).toThrow();
  });
});
