import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, test, vi } from 'vitest';
import { callExternalMcp, discoverExternalMcp } from '../packages/control/src/external-mcp.js';

test('discovers and calls a selected stdio MCP server and closes the child on cancellation', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'horae-external-mcp-'));
  const marker = join(directory, 'started.pid');
  const config = {
    version: 1,
    id: 'local-fixture',
    transport: 'stdio',
    protocolVersion: '2026-07-28',
    command: process.execPath,
    args: [resolve('tests/helpers/external-mcp-server.mjs'), marker],
    permittedTools: ['echo', 'slow', 'large', 'crash'],
    timeoutMs: 8_000,
  };
  const cancellation = new AbortController();
  try {
    const catalog = await discoverExternalMcp(config);
    expect(catalog).toMatchObject({
      serverId: 'local-fixture',
      serverInfo: { name: 'horae-test-tools' },
      tools: [
        { name: 'crash', permitted: true },
        { name: 'echo', permitted: true },
        { name: 'large', permitted: true },
        { name: 'slow', permitted: true },
      ],
    });
    const call = {
      tool: 'echo',
      catalogHash: catalog.catalogHash,
      arguments: { text: 'Local test' },
    };
    await expect(callExternalMcp(config, call)).resolves.toMatchObject({
      status: 'SUCCEEDED',
      text: expect.stringContaining('Local test'),
    });
    await expect(callExternalMcp({ ...config, permittedTools: [] }, call)).rejects.toMatchObject({
      code: 'MCP_TOOL_NOT_GRANTED',
    });
    await expect(
      callExternalMcp({ ...config, args: [...config.args, '2.0.0'] }, call),
    ).rejects.toMatchObject({ code: 'MCP_CATALOG_CHANGED' });
    await expect(
      callExternalMcp({ ...config, args: [...config.args, '1.0.0'] }, call),
    ).rejects.toMatchObject({ code: 'MCP_CATALOG_CHANGED' });
    await expect(callExternalMcp(config, { ...call, tool: 'crash' })).rejects.toThrow();
    const large = await callExternalMcp(config, { ...call, tool: 'large' });
    expect(large).toMatchObject({ truncated: true, assurance: 'NOT_PROVEN' });
    expect(Buffer.byteLength(large.text)).toBeLessThanOrEqual(32_768);
    expect(large.text).not.toContain('\uFFFD');
    const running = callExternalMcp(config, { ...call, tool: 'slow' }, cancellation.signal);
    const rejected = expect(running).rejects.toThrow();
    await vi.waitFor(() => expect(existsSync(marker)).toBe(true), { timeout: 6_000 });
    const pid = Number(readFileSync(marker, 'utf8'));
    cancellation.abort(new Error('fixture cancelled'));
    await rejected;
    expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
    rmSync(marker);
    const timed = callExternalMcp({ ...config, timeoutMs: 1_500 }, { ...call, tool: 'slow' });
    const timeout = expect(timed).rejects.toThrow(/timeout|timed out/i);
    await vi.waitFor(() => expect(existsSync(marker)).toBe(true), { timeout: 5_000 });
    const timedPid = Number(readFileSync(marker, 'utf8'));
    await timeout;
    expect(() => process.kill(timedPid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
  } finally {
    cancellation.abort();
    rmSync(directory, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
  }
}, 30_000);

test('uses authenticated Streamable HTTP and checks the current catalog before a tool call', async () => {
  const authorization = 'Bearer local-http-mcp-fixture';
  const methods: string[] = [];
  let catalogVersion = 1;
  let calls = 0;
  let closed = 0;
  const server = createServer(async (request, response) => {
    if (request.headers.authorization !== authorization) {
      response.writeHead(401, { 'WWW-Authenticate': 'Bearer' }).end();
      return;
    }
    if (request.method === 'DELETE') {
      closed++;
      response.writeHead(200).end();
      return;
    }
    if (request.method !== 'POST') {
      response.writeHead(405).end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const message = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    methods.push(message.method);
    if (message.id === undefined) {
      response.writeHead(202).end();
      return;
    }
    const results: Record<string, unknown> = {
      initialize: {
        protocolVersion: '2025-11-25',
        capabilities: { tools: { listChanged: true } },
        serverInfo: { name: 'horae-http-fixture', version: '1.0.0' },
      },
      'tools/list': {
        tools: [
          {
            name: 'echo',
            description: 'Remote tool revision ' + catalogVersion,
            inputSchema: {
              type: 'object',
              required: ['text'],
              properties: { text: { type: 'string' } },
            },
          },
        ],
      },
    };
    if (message.method === 'tools/call') {
      calls++;
      results[message.method] = {
        content: [{ type: 'text', text: message.params.arguments.text }],
      };
    }
    response
      .writeHead(200, {
        'Content-Type': 'application/json',
        'Mcp-Session-Id': 'fixture-session',
      })
      .end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: results[message.method] }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const config = {
    version: 1,
    id: 'remote-fixture',
    transport: 'streamable-http',
    endpoint: 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/mcp',
    authentication: 'bearer',
    protocolVersion: '2025-11-25',
    permittedTools: ['echo'],
    timeoutMs: 3000,
  };
  const http = {
    authentication: {
      kind: 'bearer' as const,
      identity: 'fixture-account-v1',
      token: async () => authorization.slice('Bearer '.length),
    },
  };
  try {
    await expect(discoverExternalMcp(config)).rejects.toMatchObject({ code: 'MCP_AUTH_REQUIRED' });
    const initial = await discoverExternalMcp(config, undefined, http);
    expect(initial.tools).toMatchObject([{ name: 'echo', permitted: true }]);
    const call = {
      tool: 'echo',
      catalogHash: initial.catalogHash,
      arguments: { text: 'remote echo' },
    };
    expect(await callExternalMcp(config, call, undefined, http)).toMatchObject({
      status: 'SUCCEEDED',
      text: expect.stringContaining('remote echo'),
    });
    catalogVersion++;
    await expect(callExternalMcp(config, call, undefined, http)).rejects.toMatchObject({
      code: 'MCP_CATALOG_CHANGED',
    });
    const current = await discoverExternalMcp(config, undefined, http);
    expect(current.catalogHash).not.toBe(initial.catalogHash);
    await expect(
      callExternalMcp(config, { ...call, catalogHash: current.catalogHash }, undefined, {
        authentication: { ...http.authentication, identity: 'fixture-account-v2' },
      }),
    ).rejects.toMatchObject({ code: 'MCP_CATALOG_CHANGED' });
    expect(calls).toBe(1);
    expect(closed).toBe(5);
    expect(methods).toContain('initialize');
    expect(methods).toContain('tools/list');
  } finally {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
  }
}, 20_000);
