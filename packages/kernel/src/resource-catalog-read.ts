import type { Store } from '../../storage/src/index.js';
import { backendUsesVault } from '../../contracts/src/model-backend.js';
import { ReasoningDefaultsSchema } from '../../contracts/src/reasoning-dialogue.js';
import { RESOURCE_ACTIVE } from '../../storage/src/resource-read-indexes.js';
import type { ConnectionRecord } from '../../contracts/src/connections.js';
import {
  ResourceRoleSchema,
  ResourcePreferenceFieldsSchema,
  type ModelEntry,
  type ApiConnectionSummary,
  type ModelEntrySummary,
  type ModelResourceCatalog,
  type ResourcePreferences,
  type ResourceRole,
  type RolePool,
} from '../../contracts/src/model-resources.js';

type Source = Pick<Store, 'db' | 'getRecord'>;
interface JsonRow {
  json: string;
}

export function resourceCatalogRevision(source: Source): number {
  return source.getRecord<{ revision: number }>('resource-catalog', 'current')?.revision ?? 0;
}
export function resourcePool(source: Source, role: ResourceRole): RolePool {
  return (
    source.getRecord<RolePool>('resource-pool', role) ?? {
      role,
      revision: 0,
      members: [],
      defaultModelEntryId: null,
      strategy: 'FIXED',
      enabled: true,
    }
  );
}
export function resourcePreferences(source: Source): ResourcePreferences {
  const { expectedRevision: _, ...defaults } = ResourcePreferenceFieldsSchema.parse({
    expectedRevision: 0,
  });
  const saved = source.getRecord<ResourcePreferences>('resource-preferences', 'current');
  return {
    ...defaults,
    revision: 0,
    ...saved,
    extraReview: false,
    ...(saved?.reasoning ? { reasoning: ReasoningDefaultsSchema.parse(saved.reasoning) } : {}),
  };
}

/** Complete active directory. No cache or row cap; SQLite excludes historical tombstones. */
export function readModelResourceCatalog(source: Source): ModelResourceCatalog {
  const connections: ApiConnectionSummary[] = [];
  const models: ModelEntrySummary[] = [];
  // Credential references are removed in SQLite, before public-directory JSON
  // enters JS. Keep all other fields, including compatible imported extensions.
  for (const row of source.db
    .prepare(
      `
    SELECT json_remove(json,'$.credentialRef','$.deleted') AS json,
      NOT (COALESCE(json_extract(json,'$.credentialRef'),0) IN (0,'')) AS hasCredential
    FROM records INDEXED BY records_resource_api_active
    WHERE kind='resource-api' AND ${RESOURCE_ACTIVE} ORDER BY id
  `,
    )
    .iterate() as Iterable<JsonRow & { hasCredential: number }>) {
    const item = JSON.parse(row.json) as Omit<ApiConnectionSummary, 'hasCredential'>;
    connections.push({
      ...item,
      hasCredential: !!row.hasCredential || !backendUsesVault(item.backend),
    });
  }
  for (const row of source.db
    .prepare(
      `
    SELECT json_remove(json,'$.deleted') AS json
    FROM records INDEXED BY records_resource_model_active
    WHERE kind='resource-model' AND ${RESOURCE_ACTIVE} ORDER BY id
  `,
    )
    .iterate() as Iterable<JsonRow>)
    models.push(JSON.parse(row.json) as ModelEntrySummary);
  return {
    version: 2,
    revision: resourceCatalogRevision(source),
    connections,
    models,
    pools: ResourceRoleSchema.options.map((role) => resourcePool(source, role)),
    preferences: resourcePreferences(source),
  };
}

/** Internal legacy route: retains its existing full-record contract and credential boundary. */
export function readActiveConnections(source: Pick<Store, 'db'>): ConnectionRecord[] {
  return Array.from(
    source.db
      .prepare(
        `
    SELECT json FROM records INDEXED BY records_connection_active
    WHERE kind='connection' AND ${RESOURCE_ACTIVE} ORDER BY id
  `,
      )
      .iterate() as Iterable<JsonRow>,
    (row) => JSON.parse(row.json) as ConnectionRecord,
  );
}

export function findActiveModel(
  source: Pick<Store, 'db'>,
  apiId: string,
  model: string,
): ModelEntry | undefined {
  const row = source.db
    .prepare(
      `
    SELECT json FROM records INDEXED BY records_resource_model_identity
    WHERE kind='resource-model' AND ${RESOURCE_ACTIVE}
      AND json_extract(json,'$.apiConnectionId')=? AND json_extract(json,'$.model')=?
    ORDER BY id LIMIT 1
  `,
    )
    .get(apiId, model) as JsonRow | undefined;
  return row ? (JSON.parse(row.json) as ModelEntry) : undefined;
}
