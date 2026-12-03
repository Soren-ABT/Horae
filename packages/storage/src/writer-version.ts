import type Database from 'better-sqlite3';
import { CURRENT_SCHEMA_VERSION } from './schema-version.js';

/** Old already-open connections cannot write through a schema upgrade they did not observe. */
export function installWriterVersionFence(db: Database.Database): void {
  // Replacing known prior fences also fences connections opened by the old application.
  for (const table of ['records', 'receipts', 'events', 'metadata'])
    for (const operation of ['insert', 'update', 'delete'])
      db.exec(`DROP TRIGGER IF EXISTS writer_v6_${table}_${operation}`);
  for (const table of ['records', 'receipts', 'events', 'metadata'])
    for (const operation of ['INSERT', 'UPDATE', 'DELETE'])
      db.exec(`CREATE TRIGGER IF NOT EXISTS writer_v${CURRENT_SCHEMA_VERSION}_${table}_${operation.toLowerCase()}
        BEFORE ${operation} ON ${table}
        WHEN horae_writer_version() != ${CURRENT_SCHEMA_VERSION}
        BEGIN SELECT RAISE(ABORT,'UNSUPPORTED_WRITER_VERSION'); END;`);
}
