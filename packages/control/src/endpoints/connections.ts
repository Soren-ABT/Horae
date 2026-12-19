import { randomUUID } from 'node:crypto';
import { IdentifierSchema } from '../../../contracts/src/index.js';
import {
  ConnectionInputSchema,
  TestConnectionInputSchema,
  connectionSummary,
  type ConnectionRecord,
} from '../../../contracts/src/connections.js';
import { KernelClient } from '../../../kernel/src/index.js';
import { CredentialVault } from '../vault.js';
import { ConnectionProbeCoordinator } from '../connection-probe.js';
import type { Identity, Applied, Receipt } from '../endpoint-types.js';
import { credentialTarget } from '../endpoint-support.js';
export interface ConnectionsPorts {
  client: Pick<KernelClient, 'request'>;
  connectionProbes: ConnectionProbeCoordinator;
  background: boolean;
  injectedProtector: boolean;
  vault: CredentialVault;
  running: () => void;
  removeUnusedCredential: (reference: string) => Promise<void>;
  changed: () => void;
  receipt: (identity: Identity) => Promise<Receipt>;
}
async function handleConnections(ports: ConnectionsPorts): Promise<unknown> {
  return (await ports.client.request<ConnectionRecord[]>('connection.list')).map(connectionSummary);
}
async function handleTestConnection(ports: ConnectionsPorts, raw: unknown): Promise<unknown> {
  return ports.connectionProbes.test(TestConnectionInputSchema.parse(raw));
}
async function handleCancelConnectionTest(ports: ConnectionsPorts, raw: unknown): Promise<unknown> {
  ports.connectionProbes.cancel(TestConnectionInputSchema.parse(raw));
  return null;
}
async function handleSaveConnection(
  ports: ConnectionsPorts,
  raw: unknown,
  identity: Identity | undefined,
): Promise<unknown> {
  const input = ConnectionInputSchema.parse(raw);
  if (input.apiKey && !ports.background && !ports.injectedProtector)
    throw new Error('NATIVE_CREDENTIAL_BOUNDARY_REQUIRED');
  const id = input.id ?? randomUUID();
  const previous = await ports.client.request<ConnectionRecord | undefined>('connection.get', id);
  if (previous && input.expectedRevision !== previous.revision)
    throw new Error('CONNECTION_VERSION_CONFLICT');
  if (previous?.deleted) throw new Error('CONNECTION_DELETED');
  const sameCredentialTarget =
    previous?.provider === input.provider && credentialTarget(previous) === credentialTarget(input);
  let credentialRef = sameCredentialTarget ? (previous?.credentialRef ?? null) : null;
  let newReference: string | undefined;
  try {
    if (input.apiKey) {
      newReference = await ports.vault.put(input.apiKey);
      credentialRef = newReference;
    }
    const contextTokens =
      input.contextTokens ??
      (sameCredentialTarget && previous?.model === input.model
        ? previous.contextTokens
        : undefined);
    const record: ConnectionRecord = {
      id,
      label: input.label,
      provider: input.provider,
      model: input.model,
      ...(contextTokens !== undefined && { contextTokens }),
      ...(input.baseUrl ? { baseUrl: input.baseUrl } : {}),
      ...(input.parameters ? { parameters: input.parameters } : {}),
      revision: (previous?.revision ?? 0) + 1,
      credentialRef,
      verification: 'UNTESTED',
      deleted: false,
    };
    ports.running();
    const applied = await ports.client.request<Applied<unknown>>('connection.save', {
      record,
      expectedRevision: previous?.revision ?? null,
      control: identity,
    });
    if (!applied.applied && newReference) await ports.removeUnusedCredential(newReference);
    if (applied.applied && previous)
      ports.connectionProbes.cancel(
        { connectionId: id, expectedRevision: previous.revision },
        'CONNECTION_CHANGED',
      );
    if (applied.applied && previous?.credentialRef && previous.credentialRef !== credentialRef)
      await ports.removeUnusedCredential(previous.credentialRef);
    ports.changed();
    return applied.result;
  } catch (error) {
    if (newReference && error instanceof Error && error.message === 'CONTROL_ID_CONFLICT') {
      // A different logical request owns this receipt: this unique ciphertext never committed.
      await ports.removeUnusedCredential(newReference);
    } else if (
      newReference ||
      (previous?.credentialRef && previous.credentialRef !== credentialRef)
    ) {
      // A lost commit acknowledgement must not delete a credential the DB may reference.
      try {
        const committed = await ports.receipt(identity!);
        const current = await ports.client.request<ConnectionRecord | undefined>(
          'connection.get',
          id,
        );
        if (newReference && (!committed.found || current?.credentialRef !== newReference))
          await ports.removeUnusedCredential(newReference);
        if (
          committed.found &&
          previous?.credentialRef &&
          current?.credentialRef !== previous.credentialRef
        )
          await ports.removeUnusedCredential(previous.credentialRef);
      } catch {
        /* Retain ciphertext for reconciliation when commit state is unknown. */
      }
    }
    throw error;
  }
}
async function handleDeleteConnection(
  ports: ConnectionsPorts,
  raw: unknown,
  identity: Identity | undefined,
): Promise<unknown> {
  const id = IdentifierSchema.parse(raw);
  const record = await ports.client.request<ConnectionRecord | undefined>('connection.get', id);
  ports.running();
  if (!record || record.deleted) {
    await ports.client.request('control.noop', identity);
    return null;
  }
  try {
    const applied = await ports.client.request<Applied<null>>('connection.save', {
      record: {
        ...record,
        revision: record.revision + 1,
        deleted: true,
        credentialRef: null,
      },
      expectedRevision: record.revision,
      control: identity,
    });
    if (applied.applied && record.credentialRef)
      await ports.removeUnusedCredential(record.credentialRef);
    if (applied.applied)
      ports.connectionProbes.cancel(
        { connectionId: id, expectedRevision: record.revision },
        'CONNECTION_CHANGED',
      );
    ports.changed();
    return applied.result;
  } catch (error) {
    try {
      if (record.credentialRef && (await ports.receipt(identity!)).found)
        await ports.removeUnusedCredential(record.credentialRef);
    } catch {
      /* Commit state may remain unknown. */
    }
    throw error;
  }
}
export const ConnectionsEndpoints = {
  'desktop.connections': handleConnections,
  'desktop.testConnection': handleTestConnection,
  'desktop.cancelConnectionTest': handleCancelConnectionTest,
  'desktop.saveConnection': handleSaveConnection,
  'desktop.deleteConnection': handleDeleteConnection,
};
