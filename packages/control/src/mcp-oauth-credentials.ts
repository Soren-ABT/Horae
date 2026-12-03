import type { ManagedMcpServer } from '../../contracts/src/mcp-registry.js';
import { HoraeError } from '../../contracts/src/index.js';
import type { KernelClient } from '../../kernel/src/index.js';
import type { CredentialVault } from './vault.js';
import type { McpHttpOptions } from './mcp-http-session.js';
import {
  McpOAuthProvider,
  mcpAuthenticationRequired,
  readMcpOAuthCredential,
  type McpOAuthCredential,
} from './mcp-oauth-provider.js';

export class McpOAuthCredentials {
  private readonly tails = new Map<string, Promise<void>>();

  constructor(
    private readonly client: Pick<KernelClient, 'request'>,
    private readonly vault: Pick<CredentialVault, 'get' | 'put' | 'remove'>,
    private readonly read: (serverId: string) => Promise<ManagedMcpServer | null>,
  ) {}

  authorize(original: ManagedMcpServer, credential: McpOAuthCredential, signal: AbortSignal) {
    return this.serialize(original.config.id, async () => {
      signal.throwIfAborted();
      const current = await this.check(original);
      return this.store(current, credential, 'authorize', signal);
    });
  }

  use<T>(
    original: ManagedMcpServer,
    signal: AbortSignal | undefined,
    work: (options: McpHttpOptions) => Promise<T>,
  ): Promise<T> {
    return this.serialize(original.config.id, async () => {
      signal?.throwIfAborted();
      let record = await this.check(original);
      if (record.config.transport !== 'streamable-http' || !record.credentialRef)
        throw mcpAuthenticationRequired();
      const credential = await this.vault
        .get(record.credentialRef)
        .then(readMcpOAuthCredential)
        .catch(() => {
          throw mcpAuthenticationRequired();
        });
      signal?.throwIfAborted();
      const provider = new McpOAuthProvider(credential.redirectUrl, record.config.oauthClient, {
        credential,
        persist: async (next) => {
          record = await this.store(record, next, 'rotate', signal);
        },
      });
      return work({
        authentication: {
          kind: 'oauth',
          identity: record.config.id + ':' + record.revision,
          provider,
        },
      });
    });
  }

  private serialize<T>(serverId: string, work: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(serverId) ?? Promise.resolve();
    const run = previous.then(work);
    const settled = run
      .then(
        () => {},
        () => {},
      )
      .finally(() => {
        if (this.tails.get(serverId) === settled) this.tails.delete(serverId);
      });
    this.tails.set(serverId, settled);
    return run;
  }

  private async check(original: ManagedMcpServer): Promise<ManagedMcpServer> {
    const current = await this.read(original.config.id);
    if (!current || current.revision !== original.revision || current.status === 'DISABLED')
      throw new HoraeError('MCP_CONFIGURATION_CONFLICT', 'The MCP server configuration changed');
    return current;
  }

  private async store(
    record: ManagedMcpServer,
    credential: McpOAuthCredential,
    action: 'authorize' | 'rotate',
    signal: AbortSignal | undefined,
  ): Promise<ManagedMcpServer> {
    const encoded = JSON.stringify(credential);
    readMcpOAuthCredential(encoded);
    signal?.throwIfAborted();
    const reference = await this.vault.put(encoded);
    if (signal?.aborted) {
      this.vault.remove(reference);
      signal.throwIfAborted();
    }
    let updated: ManagedMcpServer;
    try {
      updated = await this.client.request('mcp.setOAuthCredential', {
        serverId: record.config.id,
        expectedRevision: record.revision,
        expectedReference: record.credentialRef,
        reference,
        action,
      });
    } catch (error) {
      const current = await this.read(record.config.id).catch(() => undefined);
      if (!current || current.credentialRef !== reference) {
        if (current !== undefined) this.vault.remove(reference);
        throw error;
      }
      updated = current;
    }
    if (record.credentialRef) this.vault.remove(record.credentialRef);
    return updated;
  }
}
