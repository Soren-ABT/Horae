import type Database from 'better-sqlite3';

// The historical readers use JS !deleted. Besides booleans, retain missing,
// null, numeric zero and empty-string imports; all other JSON values are truthy.
export const RESOURCE_ACTIVE = "COALESCE(json_extract(json,'$.deleted'),0) IN (0,'')";

/** Additive indexes only; installed in Store's existing opening transaction. */
export function installResourceReadIndexes(db: Database.Database): void {
  db.exec(`
    CREATE INDEX IF NOT EXISTS records_resource_api_active ON records(id)
      WHERE kind='resource-api' AND ${RESOURCE_ACTIVE};
    CREATE INDEX IF NOT EXISTS records_resource_model_active ON records(id)
      WHERE kind='resource-model' AND ${RESOURCE_ACTIVE};
    CREATE INDEX IF NOT EXISTS records_connection_active ON records(id)
      WHERE kind='connection' AND ${RESOURCE_ACTIVE};
    CREATE INDEX IF NOT EXISTS records_resource_model_identity
      ON records(json_extract(json,'$.apiConnectionId'),json_extract(json,'$.model'),id)
      WHERE kind='resource-model' AND ${RESOURCE_ACTIVE};
  `);
}
