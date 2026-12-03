import type Database from 'better-sqlite3';

/** Additive indexes; predicates match the shutdown inventory's existing state rules. */
export function installStopReadIndexes(db: Database.Database): void {
  db.exec(`
    CREATE INDEX IF NOT EXISTS records_stop_operations ON records(id)
      WHERE kind='operation'
        AND json_extract(json,'$.status') IN ('ADMITTED','DISPATCHED','UNKNOWN');
    CREATE INDEX IF NOT EXISTS records_stop_executions ON records(id)
      WHERE kind='execution-job' AND json_extract(json,'$.state') IS NOT 'CLEANED';
  `);
}
