import { createHash } from 'node:crypto';
import { canonicalJson, HoraeError } from '../../contracts/src/index.js';
import {
  ManagedMcpServerSchema,
  McpServerRefSchema,
  McpServerRevisionSchema,
  ObserveMcpServerSchema,
  SetMcpOAuthCredentialSchema,
  StoreMcpServerSchema,
  type ManagedMcpServer,
} from '../../contracts/src/mcp-registry.js';
import type { Store } from '../../storage/src/index.js';
import { pluginMcpBindingCurrent } from './extension-tools.js';
import { defaultMcpServers } from '../../knowledge/src/scholarly-catalog.js';
const defaults = defaultMcpServers();

export const MCP_SERVER_RECORD = 'managed-mcp-server';

function error(code: string, message: string): never {
  throw new HoraeError(code, message);
}

export function readMcpServer(store: Pick<Store, 'getRecord'>, id: string) {
  const raw = store.getRecord(MCP_SERVER_RECORD, id);
  return raw === undefined
    ? (defaults.find((server) => server.config.id === id) ?? null)
    : ManagedMcpServerSchema.parse(raw);
}

export class McpRegistry {
  constructor(
    private readonly store: Store,
    private readonly owner: { id: string; epoch: number },
  ) {}

  list() {
    const configured = this.store
      .listRecords<unknown>(MCP_SERVER_RECORD)
      .map((item) => ManagedMcpServerSchema.parse(item));
    return [
      ...configured,
      ...defaults.filter(
        (item) => !configured.some((server) => server.config.id === item.config.id),
      ),
    ];
  }

  read(raw: unknown) {
    return readMcpServer(this.store, McpServerRefSchema.parse(raw).serverId);
  }

  save(raw: unknown) {
    const input = StoreMcpServerSchema.parse(raw);
    const { config } = input;
    if (
      input.credentialRef &&
      (config.transport !== 'streamable-http' || config.authentication === 'none')
    )
      error('MCP_AUTH_CONFIGURATION', 'The selected transport does not use an HTTP credential');
    return this.write(() => {
      const current = readMcpServer(this.store, config.id);
      if ((current?.revision ?? null) !== input.expectedRevision)
        error('MCP_CONFIGURATION_CONFLICT', 'The MCP server configuration changed');
      return this.record({
        config,
        revision: (current?.revision ?? 0) + 1,
        status: 'UNVERIFIED',
        credentialRef: input.credentialRef,
        catalog: null,
        checkedAt: null,
        lastError: null,
      });
    });
  }

  disable(raw: unknown) {
    const input = McpServerRevisionSchema.parse(raw);
    return this.write(() => {
      const prior = this.current(input.serverId, input.expectedRevision);
      return this.record({
        ...prior,
        revision: prior.revision + 1,
        credentialRef: null,
        catalog: null,
        checkedAt: null,
        lastError: null,
        status: 'DISABLED',
      });
    });
  }

  setOAuthCredential(raw: unknown) {
    const input = SetMcpOAuthCredentialSchema.parse(raw);
    return this.write(() => {
      const prior = this.current(input.serverId, input.expectedRevision);
      if (prior.config.transport !== 'streamable-http' || prior.config.authentication !== 'oauth')
        error('MCP_AUTH_CONFIGURATION', 'The selected server does not use OAuth');
      if (
        prior.credentialRef !== input.expectedReference ||
        (input.action === 'rotate' && !prior.credentialRef)
      )
        error('MCP_CONFIGURATION_CONFLICT', 'The MCP credential has changed');
      const value = { ...prior, credentialRef: input.reference };
      if (input.action === 'rotate') {
        this.store.putRecord(MCP_SERVER_RECORD, value.config.id, value);
        return value;
      }
      return this.record({
        ...value,
        revision: prior.revision + 1,
        status: 'UNVERIFIED',
        catalog: null,
        checkedAt: null,
        lastError: null,
      });
    });
  }

  observe(raw: unknown) {
    const input = ObserveMcpServerSchema.parse(raw);
    return this.write(() => {
      const prior = this.current(input.serverId, input.expectedRevision);
      const observed = input.observation;
      if (observed.status === 'READY') {
        const { catalogHash, ...catalog } = observed.catalog;
        const text = canonicalJson(catalog);
        if (
          catalog.serverId !== input.serverId ||
          !pluginMcpBindingCurrent(this.store, { ...prior, catalog: observed.catalog }) ||
          Buffer.byteLength(text) > 128 * 1024 ||
          createHash('sha256').update(text).digest('hex') !== catalogHash ||
          new Set(catalog.tools.map((tool) => tool.name)).size !== catalog.tools.length ||
          catalog.tools.some(
            (tool) => tool.permitted !== prior.config.permittedTools.includes(tool.name),
          )
        )
          error('MCP_CATALOG_INVALID', 'The catalog does not match the selected server');
        return this.record({
          ...prior,
          status: 'READY',
          catalog: observed.catalog,
          checkedAt: new Date().toISOString(),
          lastError: null,
        });
      }
      return this.record({
        ...prior,
        status: observed.status,
        checkedAt: new Date().toISOString(),
        lastError: observed.code,
      });
    });
  }

  private current(serverId: string, expectedRevision: number) {
    const value = readMcpServer(this.store, serverId);
    if (!value) error('MCP_SERVER_NOT_FOUND', 'The MCP server is unavailable');
    if (value.revision !== expectedRevision || value.status === 'DISABLED')
      error('MCP_CONFIGURATION_CONFLICT', 'The MCP server configuration changed');
    return value;
  }

  private record(value: ManagedMcpServer) {
    this.store.putRecord(MCP_SERVER_RECORD, value.config.id, value);
    this.store.appendEvent({
      taskId: null,
      type: 'McpServerStateChanged',
      payload: {
        serverId: value.config.id,
        revision: value.revision,
        status: value.status,
        catalogHash: value.catalog?.catalogHash ?? null,
      },
    });
    return value;
  }

  private write<T>(action: () => T): T {
    return this.store.transaction(() => {
      this.store.assertOwner(this.owner.id, this.owner.epoch, Date.now());
      return action();
    });
  }
}
