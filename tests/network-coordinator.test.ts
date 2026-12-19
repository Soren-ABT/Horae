import { afterEach, describe, expect, it } from 'vitest';
import {
  NetworkCoordinator,
  type NetworkDependencies,
} from '../packages/control/src/network-coordinator.js';
import { NetOperationAuthority } from '../packages/kernel/src/net-operations.js';
import { searchExaWeb } from '../packages/control/src/exa-web-search.js';
import { searchPublicWeb } from '../packages/kernel/src/net-search.js';
import { allowedWebSearch, WebSearchAuthority } from '../packages/kernel/src/web-search-state.js';
import { executeReleasedWebSearch } from '../packages/kernel/src/web-search-runner.js';
import type { KernelClient } from '../packages/kernel/src/index.js';
import { branchFixture, proposal } from './helpers/backend-branches.js';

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

describe('search connections', () => {
  it('releases and records credential-free Exa search for non-DeepSeek models', async () => {
    const f = branchFixture();
    fixtures.push(f);
    const opened = f.engine.userCreate('offline-exa', f.input, false, true);
    expect(opened.task.allowedCapabilities).toContain('net.search');
    expect(opened.task.allowedCapabilities).not.toContain('net.fetch');
    expect(allowedWebSearch(f.store, opened.task)).toMatchObject({
      provider: 'exa',
      credentialRef: null,
    });
    const authorized = f.engine.userEnableNetwork({
      taskId: opened.task.id,
      expectedRevision: opened.task.revision,
      domains: ['public.example.test'],
    });
    expect(authorized.grant).toMatchObject({
      domains: ['public.example.test'],
      searchHost: 'mcp.exa.ai',
    });
    expect(allowedWebSearch(f.store, f.engine.view(opened.task.id).task)?.provider).toBe('exa');
    const taskId = opened.task.id;
    const query = 'public release notes';
    f.start(taskId);
    f.settle(f.issue(taskId), {
      ...proposal('tool', 'Find the upstream release notes.'),
      tool: { name: 'net.search', arguments: { query, limit: 1 } },
    });
    const issued = f.release(taskId);
    const descriptor = issued.descriptor;
    if (!descriptor || !('webSearch' in descriptor)) throw new Error('Expected a search release');
    const authority = new WebSearchAuthority(f.store, f.owner, (id) => f.engine.view(id).task);
    const client = {
      request(method: string, raw: unknown) {
        if (method === 'network.searchLease') return Promise.resolve(authority.lease(raw));
        if (method === 'user.toolResult') return Promise.resolve(f.engine.userToolResult(raw));
        throw new Error('Unexpected worker method ' + method);
      },
      putArtifact: async (value: string) => f.artifacts.put(value),
    } as unknown as KernelClient;
    await executeReleasedWebSearch(client, issued, descriptor, {
      webSearch: {
        credential: async () => {
          throw new Error('Public search used a credential');
        },
        searchExa: async (input) => ({
          provider: 'exa',
          query: input.query,
          fetchedAt: new Date().toISOString(),
          results: [
            { title: 'Official release', url: 'https://example.org/releases', snippet: '' },
          ],
          truncated: false,
        }),
      },
    });
    expect(f.current(taskId).toolRequests).toMatchObject([
      { state: 'SUCCEEDED', call: { name: 'net.search', arguments: { query } } },
    ]);
  });

  it('uses the stored official DeepSeek connection and sends only the bounded query', async () => {
    const f = branchFixture();
    fixtures.push(f);
    const saved = f.store.getRecord('connection', 'model');
    f.store.putRecord('connection', 'model', { ...saved, baseUrl: 'https://api.deepseek.com/v1' });
    const { task } = f.engine.userCreate('offline-deepseek', f.input, false, 'deepseek');
    expect(allowedWebSearch(f.store, task)).toMatchObject({
      provider: 'deepseek',
      profileRevision: 1,
    });
    const fetcher: typeof fetch = async (url, init) => {
      expect(String(url)).toBe('https://api.deepseek.com/v1/tools/search');
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer local-test-credential');
      expect(init?.redirect).toBe('error');
      expect(JSON.parse(String(init?.body))).toEqual({
        query: '研究动态',
        count: 2,
        need_content: false,
      });
      return Response.json({
        results: [{ title: '研究动态', url: 'https://example.org/', snippet: '摘要' }],
      });
    };
    await expect(
      searchPublicWeb({ query: '研究动态', limit: 2 }, 'local-test-credential', {
        provider: 'deepseek',
        fetch: fetcher,
      }),
    ).resolves.toMatchObject({
      provider: 'deepseek',
      results: [{ url: 'https://example.org/', snippet: '摘要' }],
    });
  });

  it('calls the public MCP without a credential and projects returned sources', async () => {
    const methods: string[] = [];
    const fetcher: typeof fetch = async (url, init) => {
      expect(String(url)).toBe('https://mcp.exa.ai/mcp?tools=web_search_exa');
      expect(new Headers(init?.headers).has('authorization')).toBe(false);
      const request = JSON.parse(String(init?.body));
      methods.push(request.method);
      if (request.method === 'notifications/initialized')
        return new Response(null, { status: 202 });
      const result =
        request.method === 'initialize'
          ? {
              protocolVersion: '2025-11-25',
              capabilities: { tools: {} },
              serverInfo: { name: 'offline', version: '1' },
            }
          : {
              content: [{ type: 'text', text: 'Fixture' }],
              structuredContent: {
                results: [
                  {
                    title: 'Search result',
                    url: 'https://example.org/paper',
                    highlights: ['Public excerpt'],
                  },
                  { title: 'Invalid result', url: 'file:///local.txt' },
                ],
              },
            };
      if (request.method === 'tools/call') {
        expect(request.params).toEqual({
          name: 'web_search_exa',
          arguments: { query: 'the latest research', numResults: 2 },
        });
      }
      return Response.json({ jsonrpc: '2.0', id: request.id, result });
    };
    await expect(
      searchExaWeb({ query: 'the latest research', limit: 2 }, undefined, fetcher),
    ).resolves.toMatchObject({
      provider: 'exa',
      results: [{ url: 'https://example.org/paper', snippet: 'Public excerpt' }],
    });
    expect(methods).toEqual(['initialize', 'notifications/initialized', 'tools/call']);
    await expect(
      searchExaWeb(
        { query: 'rate limit fixture' },
        undefined,
        async () => new Response(null, { status: 429 }),
      ),
    ).rejects.toMatchObject({ code: 'NET_SEARCH_RATE_LIMIT' });
  });
});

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
