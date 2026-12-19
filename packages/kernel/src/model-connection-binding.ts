import { canonicalJson, HoraeError } from '../../contracts/src/index.js';
import { ZodError } from 'zod';
import { ConnectionRecordSchema, type ConnectionRecord } from '../../contracts/src/connections.js';
import { hasModelCredentials } from '../../contracts/src/model-backend.js';
import type { RealModelBinding } from '../../contracts/src/model-execution.js';
import type { ChatModelAvailability } from '../../contracts/src/user-task-records.js';
import { OFFICIAL_ENDPOINTS } from '../../providers/src/types.js';
import type { ModelResourceAuthority } from './model-resources.js';
import type { Store } from '../../storage/src/index.js';

const normalize = (url: string) => new URL(url).href.replace(/\/$/, '');

export function readBoundModelConnection(
  resources: Pick<ModelResourceAuthority, 'connection'>,
  binding: RealModelBinding,
): ConnectionRecord {
  const raw = resources.connection(binding.connectionId, binding.connectionRevision);
  if (!raw || raw.deleted)
    throw new HoraeError(
      'CONFIG_CHANGED',
      'Model connection no longer exists',
      'CONNECTION_REMOVED',
    );
  const connection = ConnectionRecordSchema.parse(raw);
  if (
    connection.revision !== binding.connectionRevision ||
    connection.provider !== binding.provider ||
    connection.model !== binding.model ||
    normalize(connection.baseUrl ?? OFFICIAL_ENDPOINTS[connection.provider]) !==
      normalize(binding.endpoint) ||
    canonicalJson(connection.parameters ?? {}) !== canonicalJson(binding.parameters ?? {})
  )
    throw new HoraeError(
      'CONFIG_CHANGED',
      'Frozen model connection does not match current configuration',
    );
  if (!hasModelCredentials(connection))
    throw new HoraeError('CREDENTIAL_UNAVAILABLE', 'Model connection has no credential');
  return connection;
}

/** Present the same binding checks used to start a turn without exposing connection secrets. */
export function chatModelAvailability(
  resources: Pick<ModelResourceAuthority, 'connection'>,
  binding: RealModelBinding,
): ChatModelAvailability {
  try {
    readBoundModelConnection(resources, binding);
    return 'AVAILABLE';
  } catch (error) {
    // An obsolete connection record must not prevent someone from reading their conversation.
    if (
      error instanceof ZodError ||
      (error instanceof TypeError && 'code' in error && error.code === 'ERR_INVALID_URL')
    )
      return 'CONNECTION_CHANGED';
    if (error instanceof HoraeError) {
      if (error.code === 'CREDENTIAL_UNAVAILABLE') return 'CREDENTIAL_MISSING';
      if (error.code === 'RESOURCE_REVOKED' || error.code === 'CONFIG_CHANGED') {
        switch (error.details) {
          case 'CONNECTION_REMOVED':
          case 'MODEL_REMOVED':
          case 'API_DISABLED':
          case 'MODEL_DISABLED':
          case 'CREDENTIAL_MISSING':
            return error.details;
        }
      }
      if (error.code === 'CONFIG_CHANGED' || error.code === 'RESOURCE_IDENTITY_MISMATCH')
        return 'CONNECTION_CHANGED';
    }
    throw error;
  }
}

/** A conversation fork inherits a single model and keeps its own task permissions. */
export function forkChatModel(
  store: Pick<Store, 'getRecord'>,
  resources: ModelResourceAuthority,
  taskId: string,
  binding: RealModelBinding,
) {
  if (!store.getRecord('task-fork', taskId)) return undefined;
  const ref = resources.binding(binding.connectionId, binding.connectionRevision);
  if (!ref) return undefined;
  const { modelEntryId, modelRevision, apiConnectionId, apiRevision } = ref;
  return { modelEntryId, modelRevision, apiConnectionId, apiRevision };
}
