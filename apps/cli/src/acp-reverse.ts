import { randomBytes, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { realpath } from 'node:fs/promises';
import { dirname, isAbsolute, relative, sep } from 'node:path';
import { z } from 'zod';
import { acpParams, AcpError, type AcpTransport } from './acp-transport.js';

type Peer = Pick<AcpTransport, 'request'>;
export interface AcpClientCapabilities {
  read: boolean;
  write: boolean;
  terminal: boolean;
}
const string = z.string().trim().min(1).max(4096);
const terminalId = string.max(128);
const text = z.string().max(32_768);
const Payload = z.object({
  jsonrpc: z.literal('2.0'),
  id: z.union([z.number(), z.string()]).optional(),
  method: z.string(),
  params: z.unknown().optional(),
});
type AcpTool = {
  description: string;
  inputSchema: Record<string, unknown>;
  run: (input: unknown, signal: AbortSignal) => Promise<unknown>;
};
type AcpRequest = (
  method: string,
  args: Record<string, unknown>,
  signal: AbortSignal,
) => Promise<unknown>;

function fails(message: string): never {
  throw new AcpError(-32602, message);
}

async function workspacePath(root: string, path: string): Promise<string> {
  if (!isAbsolute(path) || /[\0\r\n]/u.test(path)) fails('Use an absolute IDE workspace path.');
  const local = relative(root, path);
  if (isAbsolute(local) || local === '..' || local.startsWith('..' + sep))
    fails('Path is outside the ACP workspace.');
  const physical = await realpath(path).catch(() => realpath(dirname(path)).catch(() => null));
  const resolved = physical && relative(root, physical);
  if (
    resolved === null ||
    isAbsolute(resolved) ||
    resolved === '..' ||
    resolved.startsWith('..' + sep)
  )
    fails('The IDE workspace path is unavailable.');
  return path;
}

async function allow(
  peer: Peer,
  sessionId: string,
  kind: 'edit' | 'execute',
  title: string,
  signal: AbortSignal,
) {
  const reply = acpParams(
    await peer.request(
      'session/request_permission',
      {
        sessionId,
        toolCall: { toolCallId: 'acp-' + randomUUID(), title, kind, status: 'pending' },
        options: [
          { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
        ],
      },
      signal,
    ),
  );
  const outcome = acpParams(reply.outcome);
  if (outcome.outcome !== 'selected' || outcome.optionId !== 'allow-once')
    fails('IDE tool permission declined.');
}

function schema(properties: Record<string, unknown>, required: string[]) {
  return { type: 'object', properties, required, additionalProperties: false };
}

export function reverseHandlers(
  peer: Peer,
  sessionId: string,
  cwd: string,
  caps: AcpClientCapabilities,
) {
  const terminals = new Set<string>();
  const tools = new Map<string, AcpTool>();
  const str = { type: 'string' };
  const rpc = (method: string, args: Record<string, unknown>, signal: AbortSignal) =>
    peer.request(method, { sessionId, ...args }, signal);
  if (caps.read)
    tools.set('ide_read_text_file', {
      description: 'Read text from the IDE, including unsaved editor buffers.',
      inputSchema: schema(
        {
          path: str,
          line: { type: 'integer', minimum: 1 },
          limit: { type: 'integer', minimum: 1 },
        },
        ['path'],
      ),
      async run(input, signal) {
        const { path, ...range } = z
          .strictObject({
            path: string,
            line: z.number().int().min(1).optional(),
            limit: z.number().int().min(1).max(1000).optional(),
          })
          .parse(input);
        const controlled = await workspacePath(cwd, path);
        const content = acpParams(
          await rpc('fs/read_text_file', { path: controlled, ...range }, signal),
        ).content;
        if (typeof content !== 'string') fails('IDE returned invalid file content.');
        return { content: content.slice(0, 32_768), truncated: content.length > 32_768 };
      },
    });
  if (caps.write)
    tools.set('ide_write_text_file', {
      description: 'Write text through the IDE after user approval.',
      inputSchema: schema({ path: str, content: str }, ['path', 'content']),
      async run(input, signal) {
        const { path, content } = z.strictObject({ path: string, content: text }).parse(input);
        const controlled = await workspacePath(cwd, path);
        await allow(peer, sessionId, 'edit', 'Write ' + controlled, signal);
        return rpc(
          'fs/write_text_file',
          { path: await workspacePath(cwd, controlled), content },
          signal,
        );
      },
    });
  if (caps.terminal) addTerminalHandlers(tools, terminals, peer, sessionId, cwd, rpc);
  return { tools, terminals, rpc };
}

function addTerminalHandlers(
  tools: Map<string, AcpTool>,
  terminals: Set<string>,
  peer: Peer,
  sessionId: string,
  cwd: string,
  rpc: AcpRequest,
) {
  const str = { type: 'string' };
  tools.set('ide_terminal_create', {
    description: 'Run a command in an IDE-managed terminal after user approval.',
    inputSchema: schema({ command: str, args: { type: 'array', items: str }, cwd: str }, [
      'command',
    ]),
    async run(input, signal) {
      if (terminals.size >= 8) fails('Close an existing IDE terminal first.');
      const command = z
        .strictObject({
          command: string,
          args: z.array(z.string().max(2048)).max(16).default([]),
          cwd: string.optional(),
        })
        .parse(input);
      const root = await workspacePath(cwd, command.cwd ?? cwd);
      await allow(
        peer,
        sessionId,
        'execute',
        [command.command, ...command.args].join(' ').slice(0, 512),
        signal,
      );
      const response = acpParams(
        await rpc(
          'terminal/create',
          { command: command.command, args: command.args, cwd: root, outputByteLimit: 32_768 },
          signal,
        ),
      );
      const id = terminalId.parse(response.terminalId);
      terminals.add(id);
      return { terminalId: id };
    },
  });
  const operations = {
    output: 'Read terminal output',
    wait_for_exit: 'Wait for terminal exit',
    kill: 'Stop a terminal command',
    release: 'Release a terminal',
  };
  for (const [method, description] of Object.entries(operations)) {
    tools.set('ide_terminal_' + method, {
      description,
      inputSchema: schema({ terminalId: str }, ['terminalId']),
      async run(input, signal) {
        const { terminalId: id } = z.strictObject({ terminalId }).parse(input);
        if (!terminals.has(id)) fails('Terminal is not owned by this ACP session.');
        const result = await rpc('terminal/' + method, { terminalId: id }, signal);
        if (method === 'release') terminals.delete(id);
        return result;
      },
    });
  }
}

async function read(request: IncomingMessage) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > 64 * 1024) fails('MCP bridge request is too large.');
    chunks.push(chunk);
  }
  return Payload.parse(JSON.parse(Buffer.concat(chunks).toString('utf8')));
}

function send(response: ServerResponse, status: number, content?: unknown) {
  response
    .writeHead(status, { 'content-type': 'application/json' })
    .end(content === undefined ? undefined : JSON.stringify(content));
}

export async function openAcpReverse(
  peer: Peer,
  sessionId: string,
  cwd: string,
  caps: AcpClientCapabilities,
) {
  const runtime = reverseHandlers(peer, sessionId, cwd, caps);
  const bearer = randomBytes(32).toString('base64url');
  const lifetime = new AbortController();
  const server = createServer(
    { requestTimeout: 10_000, headersTimeout: 5_000 },
    (request, response) => {
      void serve(request, response).catch(() => send(response, 400));
    },
  );
  const methods = [...runtime.tools.keys()];
  let expectedHost: string;
  async function serve(request: IncomingMessage, response: ServerResponse) {
    if (
      request.url !== '/mcp' ||
      request.headers.host !== expectedHost ||
      request.headers.authorization !== 'Bearer ' + bearer
    )
      return send(response, 401);
    if (request.method === 'DELETE') return send(response, 200);
    if (request.method !== 'POST') return send(response, 405);
    const requestBody = await read(request);
    const { id, method } = requestBody;
    if (id === undefined) return send(response, 202);
    const reply = (result: unknown) => send(response, 200, { jsonrpc: '2.0', id, result });
    if (method === 'initialize')
      return reply({
        protocolVersion: '2025-11-25',
        capabilities: { tools: {} },
        serverInfo: { name: 'Horae ACP IDE', version: '1.0.0' },
      });
    if (method === 'tools/list')
      return reply({
        tools: [...runtime.tools].map(([name, value]) => ({
          name,
          description: value.description,
          inputSchema: value.inputSchema,
        })),
      });
    if (method === 'ping') return reply({});
    if (method !== 'tools/call')
      return send(response, 200, {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: 'Unsupported method' },
      });
    const params = acpParams(requestBody.params);
    const tool = typeof params.name === 'string' ? runtime.tools.get(params.name) : null;
    const disconnected = new AbortController();
    response.once('close', () => disconnected.abort());
    const signal = AbortSignal.any([
      lifetime.signal,
      disconnected.signal,
      AbortSignal.timeout(45_000),
    ]);
    try {
      if (!tool) fails('This IDE tool is unavailable.');
      const result = JSON.stringify(await tool.run(params.arguments ?? {}, signal)) ?? '{}';
      if (Buffer.byteLength(result) > 48 * 1024) fails('IDE tool output exceeds its byte limit.');
      return reply({ content: [{ type: 'text', text: result }] });
    } catch (error) {
      return reply({
        isError: true,
        content: [
          { type: 'text', text: error instanceof AcpError ? error.message : 'IDE tool failed.' },
        ],
      });
    }
  }
  return new Promise<{
    endpoint: string;
    bearer: string;
    methods: string[];
    stop: () => Promise<void>;
  }>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string')
        return reject(new Error('ACP_REVERSE_LISTEN_FAILED'));
      expectedHost = '127.0.0.1:' + address.port;
      resolve({
        endpoint: 'http://' + expectedHost + '/mcp',
        methods,
        bearer,
        async stop() {
          lifetime.abort();
          server.close();
          server.closeAllConnections();
          await Promise.allSettled(
            [...runtime.terminals].map((terminalId) =>
              runtime.rpc('terminal/release', { terminalId }, AbortSignal.timeout(1000)),
            ),
          );
        },
      });
    });
  });
}
