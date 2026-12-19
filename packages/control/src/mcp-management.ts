import { InsufficientScopeError, UnauthorizedError } from '@modelcontextprotocol/client';
import { canonicalJson, HoraeError } from '../../contracts/src/index.js';
import {
  McpAuthorizationAttemptSchema,
  McpServerRefSchema,
  McpServerRevisionSchema,
  SaveMcpServerSchema,
  type ManagedMcpServer,
  type McpServerView,
} from '../../contracts/src/mcp-registry.js';
import type { KernelClient } from '../../kernel/src/index.js';
import type { CredentialVault } from './vault.js';
import {
  callExternalMcp,
  discoverExternalMcp,
  readExternalMcpApp,
  requestExternalMcpTool,
} from './external-mcp.js';
import type { ExternalMcpCall } from '../../contracts/src/external-mcp.js';
import type { McpHttpOptions } from './mcp-http-session.js';
import { McpOAuthCredentials } from './mcp-oauth-credentials.js';
import { McpOAuthLogin } from './mcp-oauth-login.js';
import type { ExtensionToolHost } from './extension-tool-host.js';
import { scholarlyCatalog } from '../../knowledge/src/scholarly-catalog.js';
import { callScholarlyMcp } from './scholarly-mcp.js';
import type { PaperService, PaperScope } from './paper-service.js';
import { openAlexPapers } from './paper-sources.js';

function needsAuthorization(error: unknown): boolean {
  return (
    error instanceof UnauthorizedError ||
    error instanceof InsufficientScopeError ||
    (error instanceof HoraeError && error.code === 'MCP_AUTH_REQUIRED')
  );
}

interface Refresh {
  revision: number;
  abort: AbortController;
  work: Promise<McpServerView>;
}

const view = ({ credentialRef, ...record }: ManagedMcpServer): McpServerView => ({
  ...record,
  credentialConfigured: !!credentialRef,
});

export class McpManagement {
  private readonly refreshing = new Map<string, Refresh>();
  private readonly login = new McpOAuthLogin();
  private readonly credentials: McpOAuthCredentials;
  private stopping = false;

  constructor(
    private readonly client: Pick<KernelClient, 'request'>,
    private readonly vault: Pick<CredentialVault, 'put' | 'remove' | 'get'>,
    private readonly pluginTools: ExtensionToolHost,
    private readonly papers?: PaperService,
  ) {
    this.credentials = new McpOAuthCredentials(client, vault, (serverId) => this.get(serverId));
  }

  async list(): Promise<McpServerView[]> {
    return (await this.client.request<ManagedMcpServer[]>('mcp.servers')).map(view);
  }

  async get(serverId: string) {
    return this.client.request<ManagedMcpServer | null>('mcp.server', { serverId });
  }

  async read(serverId: string): Promise<McpServerView> {
    const record = await this.get(serverId);
    if (!record) throw new HoraeError('MCP_SERVER_NOT_FOUND', 'The MCP server is unavailable');
    return view(record);
  }

  async save(raw: unknown): Promise<McpServerView> {
    this.running();
    const { expectedRevision, config, bearerToken } = SaveMcpServerSchema.parse(raw);
    if (
      bearerToken &&
      (config.transport !== 'streamable-http' || config.authentication !== 'bearer')
    )
      throw new HoraeError(
        'MCP_AUTH_CONFIGURATION',
        'A bearer credential requires bearer authentication over HTTP',
      );
    const prior = await this.get(config.id);
    if ((prior?.revision ?? null) !== expectedRevision)
      throw new HoraeError('MCP_CONFIGURATION_CONFLICT', 'The MCP server configuration changed');
    const keep =
      bearerToken === undefined &&
      prior?.config.transport === 'streamable-http' &&
      config.transport === 'streamable-http' &&
      config.authentication === prior.config.authentication &&
      new URL(config.endpoint).href === new URL(prior.config.endpoint).href &&
      canonicalJson(config.oauthClient ?? null) ===
        canonicalJson(prior.config.oauthClient ?? null) &&
      prior.status !== 'DISABLED';
    const reference = bearerToken
      ? await this.vault.put(bearerToken)
      : keep
        ? prior.credentialRef
        : null;
    let current: ManagedMcpServer;
    try {
      current = await this.client.request('mcp.saveServer', {
        expectedRevision,
        credentialRef: reference,
        config,
      });
    } catch (error) {
      const saved = await this.get(config.id).catch(() => undefined);
      if (
        !saved ||
        saved.revision !== (expectedRevision ?? 0) + 1 ||
        saved.credentialRef !== reference ||
        canonicalJson(saved.config) !== canonicalJson(config)
      ) {
        if (bearerToken && reference && saved !== undefined && saved?.credentialRef !== reference)
          this.vault.remove(reference);
        throw error;
      }
      current = saved;
    }
    this.abortPrevious(config.id, current.revision);
    this.login.invalidate(config.id, current.revision);
    if (prior?.credentialRef && prior.credentialRef !== current.credentialRef)
      this.vault.remove(prior.credentialRef);
    return view(current);
  }

  async disable(raw: unknown): Promise<McpServerView> {
    this.running();
    const input = McpServerRevisionSchema.parse(raw);
    const prior = await this.get(input.serverId);
    const next = await this.client.request<ManagedMcpServer>('mcp.disableServer', input);
    this.abortPrevious(input.serverId, next.revision);
    this.login.invalidate(input.serverId, next.revision);
    if (prior?.credentialRef) this.vault.remove(prior.credentialRef);
    return view(next);
  }

  async refresh(raw: unknown): Promise<McpServerView> {
    this.running();
    const input = McpServerRevisionSchema.parse(raw);
    const record = await this.get(input.serverId);
    if (!record) throw new HoraeError('MCP_SERVER_NOT_FOUND', 'The MCP server is unavailable');
    if (record.revision !== input.expectedRevision || record.status === 'DISABLED')
      throw new HoraeError('MCP_CONFIGURATION_CONFLICT', 'The MCP server configuration changed');
    this.running();
    const running = this.refreshing.get(input.serverId);
    if (running?.revision === input.expectedRevision) return running.work;
    if (running && running.revision > input.expectedRevision)
      throw new HoraeError('MCP_CONFIGURATION_CONFLICT', 'The MCP server configuration changed');
    running?.abort.abort();
    const abort = new AbortController();
    const work = this.discover(record, input, abort.signal).finally(() => {
      if (this.refreshing.get(input.serverId)?.abort === abort)
        this.refreshing.delete(input.serverId);
    });
    this.refreshing.set(input.serverId, { revision: input.expectedRevision, abort, work });
    return work;
  }

  async authorize(raw: unknown) {
    this.running();
    const { serverId, expectedRevision } = McpServerRevisionSchema.parse(raw);
    const before = await this.get(serverId);
    if (!before || before.status === 'DISABLED' || before.revision !== expectedRevision)
      throw new HoraeError('MCP_CONFIGURATION_CONFLICT', 'The MCP server configuration changed');
    if (before.config.transport !== 'streamable-http' || before.config.authentication !== 'oauth')
      throw new HoraeError('MCP_AUTH_CONFIGURATION', 'Select a server configured for MCP OAuth');
    this.running();
    return this.login.begin(before.config, before.revision, async (credential, signal) => {
      const updated = await this.credentials.authorize(before, credential, signal);
      this.abortPrevious(serverId, updated.revision);
      await this.refresh({ serverId, expectedRevision: updated.revision }).catch(() => {});
      return updated.revision;
    });
  }

  async authorization(raw: unknown) {
    return this.login.read(McpServerRefSchema.parse(raw).serverId);
  }

  async cancelAuthorization(raw: unknown) {
    const { serverId, attemptId } = McpAuthorizationAttemptSchema.parse(raw);
    return this.login.cancel(serverId, attemptId);
  }

  private async discover(
    record: ManagedMcpServer,
    input: ReturnType<typeof McpServerRevisionSchema.parse>,
    signal: AbortSignal,
  ): Promise<McpServerView> {
    let observation;
    try {
      const catalog =
        record.config.transport === 'builtin'
          ? scholarlyCatalog(record.config)
          : record.config.transport === 'plugin'
            ? await this.pluginTools.catalog(record.config)
            : await this.withAuthentication(record, signal, (options) =>
                discoverExternalMcp(record.config, signal, options),
              );
      observation = { status: 'READY', catalog };
    } catch (error) {
      signal.throwIfAborted();
      const auth = needsAuthorization(error);
      observation = {
        status: auth ? 'AUTH_REQUIRED' : 'UNREACHABLE',
        code: auth ? 'MCP_AUTH_REQUIRED' : 'MCP_CONNECTION_FAILED',
      };
    }
    signal.throwIfAborted();
    return view(await this.client.request('mcp.observeServer', { ...input, observation }));
  }

  private abortPrevious(serverId: string, currentRevision: number): void {
    const pending = this.refreshing.get(serverId);
    if (pending && pending.revision < currentRevision) pending.abort.abort();
  }

  private withAuthentication<T>(
    record: ManagedMcpServer,
    signal: AbortSignal | undefined,
    work: (options: McpHttpOptions) => Promise<T>,
  ): Promise<T> {
    if (record.config.transport === 'streamable-http' && record.config.authentication === 'oauth')
      return this.credentials.use(record, signal, work);
    return work(this.bearerOptions(record));
  }

  private bearerOptions(record: ManagedMcpServer): McpHttpOptions {
    if (record.config.transport !== 'streamable-http' || record.config.authentication === 'none')
      return {};
    const reference = record.credentialRef;
    if (!reference || record.config.authentication !== 'bearer')
      throw new HoraeError('MCP_AUTH_REQUIRED', 'The selected MCP server has no active credential');
    return {
      authentication: {
        kind: 'bearer',
        identity: record.config.id + ':' + record.revision,
        token: () =>
          this.vault.get(reference).catch(() => {
            throw new HoraeError('MCP_AUTH_REQUIRED', 'The MCP credential is unavailable');
          }),
      },
    };
  }

  stopAdmitting(): void {
    this.stopping = true;
    this.login.stop();
    for (const refresh of this.refreshing.values()) refresh.abort.abort();
  }

  async call(
    server: ManagedMcpServer,
    input: ExternalMcpCall,
    signal: AbortSignal | undefined,
    beforeCall: () => Promise<void>,
    scope?: PaperScope,
  ) {
    this.running();
    try {
      if (server.config.transport === 'builtin') {
        if (!scope || !this.papers)
          throw new HoraeError('MCP_GRANT_CHANGED', 'Missing research session');
        const deadline = AbortSignal.any([
          AbortSignal.timeout(server.config.timeoutMs),
          ...(signal ? [signal] : []),
        ]);
        return await callScholarlyMcp(server.config, input, deadline, (tool, args) =>
          this.papers!.invoke(tool, args, scope, deadline, beforeCall),
        );
      }
      if (
        this.papers &&
        scope &&
        server.config.transport === 'streamable-http' &&
        server.config.endpoint === 'https://mcp.openalex.org/mcp' &&
        input.tool === 'search_works'
      ) {
        const response = await this.withAuthentication(server, signal, (options) =>
          requestExternalMcpTool(server.config, input, signal, {
            ...options,
            consumer: 'model',
            beforeCall,
          }),
        );
        const results = response.isError ? null : openAlexPapers(response);
        await beforeCall();
        let text = results
          ? canonicalJson(
              await this.papers.record(
                scope,
                'OpenAlex',
                String(input.arguments.query ?? input.arguments.oql ?? 'OpenAlex').slice(0, 512),
                String(input.arguments.query ?? input.arguments.oql ?? 'OpenAlex').slice(0, 1600),
                results,
              ),
            )
          : canonicalJson(response.content);
        const truncated = Buffer.byteLength(text) > 12 * 1024;
        if (truncated)
          text = Buffer.from(text)
            .subarray(0, 12 * 1024)
            .toString('utf8');
        return {
          version: 1 as const,
          serverId: server.config.id,
          tool: input.tool,
          catalogHash: input.catalogHash,
          status: response.isError ? ('FAILED' as const) : ('SUCCEEDED' as const),
          assurance: 'NOT_PROVEN' as const,
          text,
          truncated,
        };
      }
      if (server.config.transport === 'plugin')
        return await this.pluginTools.call(server.config, input, signal, beforeCall);
      return await this.withAuthentication(server, signal, (options) =>
        callExternalMcp(server.config, input, signal, {
          ...options,
          outputLimitBytes: 12 * 1024,
          consumer: 'model',
          beforeCall,
        }),
      );
    } catch (error) {
      if (
        !signal?.aborted &&
        (needsAuthorization(error) ||
          (error instanceof HoraeError && error.code === 'MCP_CATALOG_CHANGED'))
      )
        await this.refresh({ serverId: server.config.id, expectedRevision: server.revision }).catch(
          () => {},
        );
      throw error;
    }
  }

  appResource(
    server: ManagedMcpServer,
    input: Parameters<typeof readExternalMcpApp>[1],
    signal: AbortSignal,
    authorize: () => Promise<void>,
  ) {
    this.running();
    return this.withAuthentication(server, signal, (options) =>
      readExternalMcpApp(server.config, input, signal, options, authorize),
    );
  }

  appTool(
    server: ManagedMcpServer,
    input: ExternalMcpCall,
    signal: AbortSignal,
    beforeCall: () => Promise<void>,
  ) {
    this.running();
    return this.withAuthentication(server, signal, (options) =>
      requestExternalMcpTool(server.config, input, signal, {
        ...options,
        consumer: 'app',
        beforeCall,
      }),
    );
  }

  async drain(): Promise<void> {
    await this.login.drain();
    while (this.refreshing.size)
      await Promise.allSettled([...this.refreshing.values()].map((item) => item.work));
  }

  private running(): void {
    if (this.stopping) throw new HoraeError('SERVICE_STOPPING', 'MCP configuration is closed');
  }
}
