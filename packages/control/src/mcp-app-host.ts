import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { canonicalJson, HoraeError } from '../../contracts/src/index.js';
import {
  CloseMcpAppSchema,
  McpAppToolInputSchema,
  OpenMcpAppSchema,
  type McpAppSession,
  type OpenMcpApp,
} from '../../contracts/src/mcp-app.js';
import { McpToolResultSchema } from '../../contracts/src/mcp-tool.js';
import type { McpAppAuthority } from '../../kernel/src/mcp-app-authority.js';
import type { KernelClient } from '../../kernel/src/index.js';
import type { ArtifactStore } from '../../storage/src/index.js';
import type { McpManagement } from './mcp-management.js';
import { MCP_APP_CONTENT_CSP, mcpAppPage } from './mcp-app-page.js';

type AppScope = ReturnType<McpAppAuthority['inspect']>;
type AppInput = ReturnType<typeof McpAppToolInputSchema.parse>;
interface BrowserApp {
  id: string;
  launchKey: string;
  viewKey: string;
  input: OpenMcpApp;
  scope: AppScope;
  result: unknown;
  html: string;
  abort: AbortController;
  timer: NodeJS.Timeout;
}

const APP_LIFETIME_MS = 30 * 60_000;
const MAX_APPS = 16;
const LOOPBACK = '127.0.0.1';
const secret = () => randomBytes(32).toString('base64url');

function unavailable(): HoraeError {
  return new HoraeError('MCP_APP_NOT_FOUND', 'The MCP app session is no longer open');
}

function send(response: ServerResponse, status: number, content: unknown, csp?: string): void {
  response.writeHead(status, {
    'Content-Type': csp ? 'text/html; charset=utf-8' : 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    ...(csp ? { 'Content-Security-Policy': csp } : {}),
  });
  response.end(csp ? String(content) : JSON.stringify(content));
}

async function appInput(request: IncomingMessage): Promise<AppInput> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    bytes += chunk.byteLength;
    if (bytes > 16_384)
      throw new HoraeError('MCP_APP_INPUT_LIMIT', 'The app action exceeds its input limit');
    chunks.push(chunk);
  }
  return McpAppToolInputSchema.parse(JSON.parse(Buffer.concat(chunks, bytes).toString('utf8')));
}

function appResult(artifact: Buffer): unknown {
  const result = McpToolResultSchema.parse(JSON.parse(artifact.toString('utf8')));
  if (result.name !== 'mcp.call' || result.status !== 'OK') throw unavailable();
  const { text, truncated } = result.payload;
  if (truncated) return { content: [{ type: 'text', text }], isError: false };
  const { content, structuredContent } = JSON.parse(text);
  return { content, ...(structuredContent === null ? {} : { structuredContent }), isError: false };
}

export class McpAppHost {
  private readonly apps = new Map<string, BrowserApp>();
  private readonly pending = new Set<Promise<unknown>>();
  private readonly stopping = new AbortController();
  private listener?: Promise<{ server: Server; origin: string }>;

  constructor(
    private readonly client: Pick<KernelClient, 'request'>,
    private readonly mcp: McpManagement,
    private readonly artifacts: Pick<ArtifactStore, 'read'>,
  ) {}

  open(raw: unknown): Promise<McpAppSession> {
    return this.track(this.startApp(OpenMcpAppSchema.parse(raw)));
  }

  async close(raw: unknown): Promise<{ closed: boolean }> {
    return { closed: this.remove(CloseMcpAppSchema.parse(raw).appId) };
  }

  private async startApp(input: OpenMcpApp): Promise<McpAppSession> {
    const signal = this.stopping.signal;
    signal.throwIfAborted();
    const scope = await this.client.request<AppScope>('mcp.appScope', input);
    const { tool, resourceUri } = scope;
    const html = await this.mcp.appResource(
      scope.server,
      { tool, resourceUri, catalogHash: scope.binding.catalogHash },
      signal,
      async () => {
        await this.check(input, scope);
      },
    );
    const result = appResult(this.artifacts.read(scope.resultArtifactHash));
    const { origin } = await (this.listener ??= this.listen());
    signal.throwIfAborted();
    if (this.apps.size >= MAX_APPS)
      throw new HoraeError('MCP_APP_LIMIT', 'Close an MCP app before opening another one');
    const id = randomUUID();
    const app: BrowserApp = {
      id,
      launchKey: secret(),
      viewKey: secret(),
      input,
      scope,
      result,
      html,
      abort: new AbortController(),
      timer: setTimeout(() => this.remove(id), APP_LIFETIME_MS).unref(),
    };
    this.apps.set(id, app);
    return {
      appId: id,
      url: origin + '/app/' + app.launchKey,
      expiresAt: new Date(Date.now() + APP_LIFETIME_MS).toISOString(),
      serverId: scope.binding.serverId,
      tool,
    };
  }

  private listen(): Promise<{ server: Server; origin: string }> {
    return new Promise((resolve, reject) => {
      let origin: string;
      const server = createServer(
        { headersTimeout: 5_000, requestTimeout: 10_000, maxHeaderSize: 8192 },
        (request, response) => {
          void this.track(this.route(origin, request, response)).catch((error) => {
            const code = error instanceof HoraeError ? error.code : 'MCP_APP_REQUEST_FAILED';
            if (!response.headersSent)
              send(response, code === 'MCP_APP_NOT_FOUND' ? 404 : 409, { code });
            else response.end();
          });
        },
      );
      server.unref();
      server.once('error', reject);
      server.listen(0, LOOPBACK, () => {
        const address = server.address();
        if (!address || typeof address === 'string')
          return reject(new Error('MCP_APP_LISTEN_FAILED'));
        origin = 'http://' + LOOPBACK + ':' + address.port;
        resolve({ server, origin });
      });
    });
  }

  private async route(
    origin: string,
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    if (request.headers.host !== new URL(origin).host || !request.url?.startsWith('/'))
      throw unavailable();
    const url = new URL(request.url, origin);
    const match = /^\/(app|view)\/([A-Za-z0-9_-]{43})(\/tool)?$/u.exec(url.pathname);
    if (!match || url.origin !== origin || url.search) throw unavailable();
    const [, route, key, action] = match;
    const app = [...this.apps.values()].find(
      (value) => (route === 'view' ? value.viewKey : value.launchKey) === key,
    );
    if (!app) throw unavailable();
    await this.check(app.input, app.scope);
    if (request.method === 'GET' && !action) {
      if (route === 'view') return send(response, 200, app.html, MCP_APP_CONTENT_CSP);
      const page = mcpAppPage('/view/' + app.viewKey, {
        csrf: app.launchKey,
        tools: app.scope.appTools.map(({ name }) => name),
        arguments: app.scope.arguments,
        result: app.result,
      });
      return send(response, 200, page.html, page.csp);
    }
    if (
      route === 'app' &&
      action &&
      request.method === 'POST' &&
      request.headers.origin === origin &&
      request.headers['x-horae-app'] === app.launchKey &&
      request.headers['content-type'] === 'application/json'
    )
      return send(response, 200, await this.invoke(app, await appInput(request)));
    throw unavailable();
  }

  private async check(input: OpenMcpApp, previous: AppScope): Promise<AppScope> {
    const scope = await this.client.request<AppScope>('mcp.appScope', input);
    if (
      scope.binding.catalogHash !== previous.binding.catalogHash ||
      scope.binding.grantRevision !== previous.binding.grantRevision ||
      scope.binding.serverRevision !== previous.binding.serverRevision ||
      scope.resourceUri !== previous.resourceUri
    )
      throw new HoraeError('MCP_GRANT_CHANGED', 'The MCP app authorization changed');
    return scope;
  }

  private async invoke(app: BrowserApp, call: AppInput): Promise<unknown> {
    const scope = await this.check(app.input, app.scope);
    if (!scope.appTools.some((tool) => tool.name === call.name))
      throw new HoraeError('MCP_APP_TOOL_DENIED', 'This app cannot call the requested tool');
    const actionId = randomUUID();
    let released = false;
    let status = 'FAILED';
    let resultDigest: string | null = null;
    try {
      const result = await this.mcp.appTool(
        scope.server,
        {
          tool: call.name,
          arguments: call.arguments,
          catalogHash: scope.binding.catalogHash,
        },
        app.abort.signal,
        async () => {
          app.abort.signal.throwIfAborted();
          await this.client.request('mcp.releaseAppTool', {
            ...app.input,
            appId: app.id,
            actionId,
            call,
          });
          released = true;
        },
      );
      const encoded = canonicalJson(result);
      status = result.isError ? 'FAILED' : 'SUCCEEDED';
      resultDigest = createHash('sha256').update(encoded).digest('hex');
      if (Buffer.byteLength(encoded) > 64 * 1024)
        throw new HoraeError('MCP_APP_RESULT_LIMIT', 'The app tool result exceeds its byte limit');
      return result;
    } finally {
      if (released)
        await this.client.request('mcp.settleAppTool', { actionId, status, resultDigest });
    }
  }

  private remove(id: string): boolean {
    const app = this.apps.get(id);
    if (!app) return false;
    this.apps.delete(id);
    clearTimeout(app.timer);
    app.abort.abort();
    return true;
  }

  private track<T>(work: Promise<T>): Promise<T> {
    const tracked = work.finally(() => this.pending.delete(tracked));
    this.pending.add(tracked);
    return tracked;
  }

  stopAdmitting(): void {
    this.stopping.abort();
    for (const id of this.apps.keys()) this.remove(id);
  }

  async drain(): Promise<void> {
    const listener = await this.listener?.catch(() => undefined);
    if (listener) {
      listener.server.close();
      listener.server.closeAllConnections();
    }
    while (this.pending.size) await Promise.allSettled([...this.pending]);
  }
}
