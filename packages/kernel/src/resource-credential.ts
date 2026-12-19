import { canonicalJson, HoraeError } from '../../contracts/src/index.js';
import { hasModelCredentials, plainOpenAI } from '../../contracts/src/model-backend.js';
import type { ConnectionRecord } from '../../contracts/src/connections.js';
import type {
  ApiConnectionRecord,
  CredentialLease,
  ModelEntry,
  ResourceBindingReference,
} from '../../contracts/src/model-resources.js';
import { OFFICIAL_ENDPOINTS } from '../../providers/src/types.js';
import type { Store } from '../../storage/src/index.js';

const normalized = (s: string) => new URL(s).href.replace(/\/$/, '');
function fail(code: string, reason?: string): never {
  throw new HoraeError(code, code, reason);
}

export function readResourceCredential(
  store: Pick<Store, 'getRecord'>,
  ref: ResourceBindingReference | null,
  connectionId: string,
  revision: number,
): CredentialLease | null {
  if (!ref) return null;
  const api = store.getRecord<ApiConnectionRecord>('resource-api', ref.apiConnectionId),
    model = store.getRecord<ModelEntry>('resource-model', ref.modelEntryId);
  if (!api || api.deleted) fail('RESOURCE_REVOKED', 'CONNECTION_REMOVED');
  if (!model || model.deleted) fail('RESOURCE_REVOKED', 'MODEL_REMOVED');
  if (!api.enabled) fail('RESOURCE_REVOKED', 'API_DISABLED');
  if (!model.enabled) fail('RESOURCE_REVOKED', 'MODEL_DISABLED');
  if (!hasModelCredentials(api)) fail('RESOURCE_REVOKED', 'CREDENTIAL_MISSING');
  const current = store.getRecord<ConnectionRecord>('connection', connectionId),
    connection =
      current?.revision === revision
        ? current
        : store.getRecord<ConnectionRecord>('connection-history', `${connectionId}:${revision}`);
  if (
    !connection ||
    current?.deleted ||
    (!(
      plainOpenAI(api.provider, api.backend) && plainOpenAI(connection.provider, connection.backend)
    ) &&
      canonicalJson(api.backend ?? null) !== canonicalJson(connection.backend ?? null)) ||
    api.provider !== connection.provider ||
    normalized(api.endpoint) !==
      normalized(connection.baseUrl ?? OFFICIAL_ENDPOINTS[connection.provider]) ||
    model.apiConnectionId !== api.id ||
    model.model !== connection.model
  )
    fail('RESOURCE_IDENTITY_MISMATCH');
  return {
    apiConnectionId: api.id,
    credentialGeneration: api.credentialGeneration,
    credentialRef: api.credentialRef,
    quotaGroupId: api.quotaGroupId,
  };
}
