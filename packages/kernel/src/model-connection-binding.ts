import { canonicalJson, HoraeError } from '../../contracts/src/index.js';
import { ConnectionRecordSchema, type ConnectionRecord } from '../../contracts/src/connections.js';
import { hasModelCredentials } from '../../contracts/src/model-backend.js';
import type { RealModelBinding } from '../../contracts/src/model-execution.js';
import { OFFICIAL_ENDPOINTS } from '../../providers/src/types.js';
import type { ModelResourceAuthority } from './model-resources.js';

const normalize = (url: string) => new URL(url).href.replace(/\/$/, '');

export function readBoundModelConnection(
  resources: Pick<ModelResourceAuthority, 'connection'>,
  binding: RealModelBinding,
): ConnectionRecord {
  const raw = resources.connection(binding.connectionId, binding.connectionRevision);
  if (!raw) throw new HoraeError('CONFIG_CHANGED', 'Model connection no longer exists');
  const connection = ConnectionRecordSchema.parse(raw);
  if (
    connection.deleted ||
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
