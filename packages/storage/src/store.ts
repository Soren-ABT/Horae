import Database from 'better-sqlite3';
import { TransactionEffects } from './transaction-effects.js';
import { CURRENT_SCHEMA_VERSION } from './schema-version.js';
import { accessSync, existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileSha256Async } from './file-digest.js';
import {
  assertBackupReferences,
  publishBackupManifest,
  reserveBackupDestination,
} from './backup-publication.js';
import { installWriterVersionFence } from './writer-version.js';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { setImmediate as yieldEventLoop } from 'node:timers/promises';
import { ArtifactStore, ARTIFACT_HASH } from './artifacts.js';
import { ensureDirectory, rejectLinkedFile } from './files.js';
import { installDesktopReadModel } from './desktop-read-model.js';
import { installResourceReadIndexes } from './resource-read-indexes.js';
import { installStopReadIndexes } from './stop-read-indexes.js';
import { installTaskReadIndexes } from './task-read-indexes.js';
import { installNavigationQueryRevision } from './navigation-query-revision.js';
import { installRuntimeReadIndexes } from './runtime-read-indexes.js';
import {
  registerDataProducer,
  assertDataPublicationAllowed,
  isOfflineMaintenanceOwner,
  assertWorkspacePublicationsSettled,
} from './maintenance.js';

const SCHEMA_VERSION = CURRENT_SCHEMA_VERSION;
const privateMemoryDatabase = Symbol('privateMemoryDatabase');

/** A record kind is a lowercase namespace identifier; nothing else may reach a SQL string. */
const RECORD_KIND = /^[a-z][a-z0-9-]{0,63}$/;
/** Only a top-level JSON field may be used as a page sort key. */
const SORT_PATH = /^\$\.[A-Za-z][A-Za-z0-9_]{0,63}$/;
interface JsonRow {
  json: string;
}
interface Owner {
  ownerId: string | null;
  epoch: number;
  expiresAt: number;
}
export interface CommandReceipt {
  hash: string;
  result: unknown;
}
export interface StoredEvent {
  seq: number;
  taskId: string | null;
  type: string;
  payload: unknown;
  createdAt: number;
}
export interface BackupResult {
  databasePath: string;
  artifactCount: number;
}
/** Stable cursor for `listRecordsPage`: the sort value plus the row id that broke the tie. */
export interface RecordCursor {
  sort: number;
  id: string;
}
export interface RecordPageQuery {
  kind: string;
  /** Top-level JSON number to sort by, e.g. `$.updatedAt`. Validated by `SORT_PATH`. */
  sortPath: string;
  direction: 'asc' | 'desc';
  limit: number;
  after?: RecordCursor | null;
}
export interface RecordPage<T> {
  records: T[];
  /** Cursor to pass as `after` for the next page; `null` once the kind is exhausted. */
  next: RecordCursor | null;
}

function encode(value: unknown): string {
  const json = JSON.stringify(value);
  if (json === undefined) throw new Error('VALUE_NOT_SERIALIZABLE');
  return json;
}

function validateClock(now: number, ttlMs = 1): void {
  if (
    !Number.isSafeInteger(now) ||
    now < 0 ||
    !Number.isSafeInteger(ttlMs) ||
    ttlMs <= 0 ||
    !Number.isSafeInteger(now + ttlMs)
  ) {
    throw new Error('INVALID_LEASE_CLOCK');
  }
}

/** Trusted persistence primitives. The kernel must perform authorization and writes in one transaction. */
export class Store {
  readonly db: Database.Database;
  readonly sqliteVersion: string;
  readonly dataDir: string;
  readonly databasePath: string;
  #backingUp = false;
  #initializing = true;
  #checkedRecordStatement = false;
  private recordRead: Database.Statement<[string, string], JsonRow> | undefined;
  private taskRecordsRead: Database.Statement<[string, string], JsonRow> | undefined;
  private recordWrite: Database.Statement | undefined;
  private readonly releaseProducer: () => void;
  private readonly effects = new TransactionEffects();

  constructor(
    dataDir: string,
    options: {
      requireCurrentSchema?: boolean;
      fileMustExist?: boolean;
      [privateMemoryDatabase]?: true;
    } = {},
  ) {
    if (options.fileMustExist) accessSync(join(dataDir, 'horae.db'));
    this.dataDir = ensureDirectory(dataDir);
    this.releaseProducer = registerDataProducer(this.dataDir);
    const transient = options[privateMemoryDatabase] === true;
    this.databasePath = transient ? ':memory:' : join(this.dataDir, 'horae.db');
    try {
      if (!transient)
        for (const suffix of ['', '-wal', '-shm', '-journal'])
          rejectLinkedFile(this.databasePath + suffix);
      this.db = new Database(this.databasePath, {
        timeout: 5000,
        fileMustExist: options.requireCurrentSchema === true || options.fileMustExist === true,
      });
    } catch (error) {
      this.releaseProducer();
      throw error;
    }
    try {
      this.db.function('horae_writer_version', () => {
        // Authorities also issue SQL directly. The persistent write triggers must
        // enforce the offline fence independently of the public Store methods.
        if (!this.#initializing && !transient && !this.#checkedRecordStatement)
          assertDataPublicationAllowed(this.dataDir);
        return SCHEMA_VERSION;
      });
      const version = this.db.pragma('user_version', { simple: true }) as number;
      if (options.requireCurrentSchema && version !== SCHEMA_VERSION)
        throw new Error('MAINTENANCE_REQUIRES_CURRENT_SCHEMA');
      if (version > SCHEMA_VERSION) throw new Error(`UNSUPPORTED_SCHEMA: ${version}`);
      this.db.pragma('journal_mode = WAL');
      this.db.pragma('synchronous = FULL');
      this.db.pragma('foreign_keys = ON');
      this.db.pragma('busy_timeout = 5000');
      this.db
        .transaction(() => {
          // Old engines materialize files before some SQL writes. Do not upgrade underneath
          // a live old authority: it must release/expire before version fences can take over.
          if (version > 0 && version < 7) {
            const previousOwner = this.#owner();
            if (
              previousOwner.ownerId !== null &&
              (!Number.isSafeInteger(previousOwner.expiresAt) ||
                previousOwner.expiresAt > Date.now())
            )
              throw new Error('UPGRADE_REQUIRES_OWNER_SHUTDOWN');
          }
          if (version === 0) {
            this.db.exec(`
            CREATE TABLE records (
              kind TEXT NOT NULL,
              id TEXT NOT NULL,
              json TEXT NOT NULL CHECK (json_valid(json)),
              PRIMARY KEY (kind, id)
            ) STRICT;
            CREATE TABLE receipts (
              id TEXT PRIMARY KEY,
              hash TEXT NOT NULL,
              json TEXT NOT NULL CHECK (json_valid(json))
            ) STRICT;
            CREATE TABLE events (
              seq INTEGER PRIMARY KEY AUTOINCREMENT,
              task_id TEXT,
              type TEXT NOT NULL,
              json TEXT NOT NULL CHECK (json_valid(json)),
              created_at INTEGER NOT NULL
            ) STRICT;
            CREATE INDEX events_task_seq ON events(task_id, seq);
            CREATE TABLE metadata (key TEXT PRIMARY KEY, json TEXT NOT NULL CHECK (json_valid(json))) STRICT;
            PRAGMA user_version = 1;
          `);
          }
          if (version < 2) this.db.pragma('user_version = 2');
          // Schema 3 is index-only: no table, column or trigger changes, so a
          // schema-2 store reopens without rewriting a single record.
          if (version < 3) this.db.pragma('user_version = 3');
          // Schema 4 is index-only: scheduled-task rows need a due-time index and
          // scheduled-run rows need a per-schedule lookup. No record is rewritten.
          if (version < 4) this.db.pragma('user_version = 4');
          // Schema 5 fences readers that do not understand released network
          // identities. Records are unchanged; downgrade requires a pre-upgrade backup.
          if (version < 5) this.db.pragma('user_version = 5');
          // Schema 6 requires cooperative artifact-publication pins and GC recovery fencing.
          if (version < 6) this.db.pragma('user_version = 6');
          // Schema 7 requires recovery-aware real project publication.
          if (version < 7) this.db.pragma('user_version = 7');
          installWriterVersionFence(this.db);
          // Additive read index for both existing schema-1 stores and fresh
          // databases. Never create an index on the user query path.
          this.db.exec(
            "CREATE INDEX IF NOT EXISTS records_user_message_task ON records(json_extract(json, '$.taskId'), id) WHERE kind = 'user-message'",
          );
          // Schema-3 cursors. Each partial index carries exactly the predicate
          // its query uses, so SQLite proves the index applies instead of
          // falling back to a whole-kind scan. They are additive and idempotent,
          // so an older database gains them on first open.
          this.db.exec(`
            CREATE INDEX IF NOT EXISTS records_kind_task
              ON records(kind, json_extract(json, '$.taskId'), id);
            CREATE INDEX IF NOT EXISTS records_archived_conversation
              ON records(json_extract(json, '$.updatedAt'), id)
              WHERE kind = 'navigation-conversation' AND json_extract(json, '$.archived') = 1;
            CREATE INDEX IF NOT EXISTS records_model_execution_created
              ON records(json_extract(json, '$.createdAt'), id)
              WHERE kind = 'model-execution';
            CREATE INDEX IF NOT EXISTS records_policy_decision_created
              ON records(json_extract(json, '$.createdAt'), id)
              WHERE kind = 'policy-decision';
            CREATE INDEX IF NOT EXISTS records_scheduled_due
              ON records(json_extract(json, '$.nextAtMs'))
              WHERE kind = 'scheduled-task';
            CREATE INDEX IF NOT EXISTS records_scheduled_run
              ON records(json_extract(json, '$.scheduleId'), id)
              WHERE kind = 'scheduled-run';
          `);
          installDesktopReadModel(this.db);
          installResourceReadIndexes(this.db);
          installStopReadIndexes(this.db);
          installTaskReadIndexes(this.db);
          installNavigationQueryRevision(this.db);
          installRuntimeReadIndexes(this.db);
          // All mutation paths (including imports and archive-only updates) share
          // a transactional catalog revision. Ordinary task progress does not invalidate it.
          const catalogKinds = `'task-memory','project-memory','personal-memory',
            'memory-retrieval-state','navigation-project','user-project-grant',
            'resource-preferences','task-resources','memory-transfer-snapshot'`;
          const advanceCatalog = `
            INSERT INTO metadata(key,json) VALUES ('memory-catalog-revision','1')
            ON CONFLICT(key) DO UPDATE SET json = CAST(CAST(json AS INTEGER) + 1 AS TEXT);
          `;
          this.db.exec(`
            CREATE TRIGGER IF NOT EXISTS memory_catalog_insert AFTER INSERT ON records
            WHEN NEW.kind IN (${catalogKinds},'task','navigation-conversation')
            BEGIN ${advanceCatalog} END;
            CREATE TRIGGER IF NOT EXISTS memory_catalog_update AFTER UPDATE ON records
            WHEN NEW.json != OLD.json AND (
              NEW.kind IN (${catalogKinds})
              OR (NEW.kind = 'task' AND
                json_extract(NEW.json,'$.authorizationVersion') IS NOT
                json_extract(OLD.json,'$.authorizationVersion'))
              OR (NEW.kind = 'navigation-conversation' AND
                json_extract(NEW.json,'$.projectId') IS NOT
                json_extract(OLD.json,'$.projectId'))
            )
            BEGIN ${advanceCatalog} END;
            CREATE TRIGGER IF NOT EXISTS memory_catalog_delete AFTER DELETE ON records
            WHEN OLD.kind IN (${catalogKinds},'task','navigation-conversation')
            BEGIN ${advanceCatalog} END;
          `);
        })
        .immediate();
      const check = this.db.pragma('quick_check', { simple: true });
      if (check !== 'ok') throw new Error(`DATABASE_INTEGRITY_ERROR: ${String(check)}`);
      this.sqliteVersion = (
        this.db.prepare('SELECT sqlite_version() AS version').get() as { version: string }
      ).version;
      this.#initializing = false;
    } catch (error) {
      try {
        this.db.close();
      } finally {
        this.releaseProducer();
      }
      throw error;
    }
  }

  #writable(): void {
    assertDataPublicationAllowed(this.dataDir);
    if (this.#backingUp) throw new Error('BACKUP_IN_PROGRESS');
    if (!this.db.open) throw new Error('STORE_CLOSED');
  }

  transaction<T>(fn: () => T): T {
    this.#writable();
    const ownsCommit = !this.db.inTransaction || this.effects.active;
    return this.effects.run(
      (action) => this.db.transaction(action).immediate(),
      () => {
        const result = fn();
        if (result && typeof (result as { then?: unknown }).then === 'function')
          throw new Error('ASYNC_TRANSACTION_FORBIDDEN');
        this.#writable();
        return result;
      },
      ownsCommit,
    );
  }

  /** Register only within Store-owned synchronous transactions; nested success joins its parent. */
  afterTransaction(committed: () => void, rolledBack: () => void): void {
    this.assertEffectTransaction();
    this.effects.defer(committed, rolledBack);
  }

  assertEffectTransaction(): void {
    if (!this.db.inTransaction || !this.effects.acceptsEffects)
      throw new Error('TRANSACTION_EFFECT_OUTSIDE_TRANSACTION');
  }

  getRecord<T>(kind: string, id: string): T | undefined {
    this.recordRead ??= this.db.prepare<[string, string], JsonRow>(
      'SELECT json FROM records WHERE kind = ? AND id = ?',
    );
    const row = this.recordRead.get(kind, id);
    return row === undefined ? undefined : (JSON.parse(row.json) as T);
  }

  memoryCatalogRevision(): number {
    const row = this.db
      .prepare("SELECT json FROM metadata WHERE key = 'memory-catalog-revision'")
      .get() as JsonRow | undefined;
    return row ? Number(row.json) : 0;
  }

  putRecord(kind: string, id: string, value: unknown): void {
    const json = encode(value);
    this.#writable();
    // A managed transaction checks this statement before execution and the transaction
    // again before commit. Its SQLite projection triggers share the statement check.
    // Direct SQL outside this call keeps its own version and filesystem checks.
    const previous = this.#checkedRecordStatement;
    this.#checkedRecordStatement = this.effects.active;
    try {
      this.writeStatement().run(kind, id, json);
    } finally {
      this.#checkedRecordStatement = previous;
    }
  }

  /** Apply an ordered record batch atomically, including when called inside another transaction. */
  putRecords(rows: ReadonlyArray<{ kind: string; id: string; value: unknown }>): void {
    this.transaction(() => {
      const write = this.writeStatement();
      for (const row of rows) write.run(row.kind, row.id, encode(row.value));
    });
  }

  private writeStatement() {
    return (this.recordWrite ??= this.db.prepare(
      'INSERT INTO records(kind, id, json) VALUES (?, ?, ?) ON CONFLICT(kind, id) DO UPDATE SET json = excluded.json',
    ));
  }

  listRecords<T>(kind: string): T[] {
    const rows = this.db
      .prepare('SELECT json FROM records WHERE kind = ? ORDER BY id')
      .all(kind) as JsonRow[];
    return rows.map((row) => JSON.parse(row.json) as T);
  }

  hasRecords(kind: string): boolean {
    return this.db.prepare('SELECT 1 FROM records WHERE kind=? LIMIT 1').get(kind) !== undefined;
  }

  recordsInState<T>(kind: string, state: string): T[] {
    const rows = this.db
      .prepare<[string, string], JsonRow>(
        `
      SELECT json FROM records WHERE kind=? AND json_type(json,'$.state')='text'
        AND json_extract(json,'$.state')=? ORDER BY id`,
      )
      .all(kind, state);
    return rows.map((row) => JSON.parse(row.json) as T);
  }

  /** Complete task-scoped ledger, e.g. exact budget computation. Never scans other tasks in JS. */
  recordsForTask<T>(kind: string, taskId: string): T[] {
    this.taskRecordsRead ??= this.db.prepare<[string, string], JsonRow>(
      "SELECT json FROM records WHERE kind = ? AND json_extract(json, '$.taskId') = ? ORDER BY id",
    );
    const rows = this.taskRecordsRead.all(kind, taskId);
    return rows.map((row) => JSON.parse(row.json) as T);
  }

  /** Complete inbox ledger for one task, including terminal receipts and recovery debts. */
  inboxRecords<T>(taskId: string): T[] {
    const rows = this.db
      .prepare(
        `SELECT json FROM records INDEXED BY records_inbox_task
      WHERE kind='user-inbox' AND json_extract(json,'$.receipt.taskId')=? ORDER BY id`,
      )
      .all(taskId) as JsonRow[];
    return rows.map((row) => JSON.parse(row.json) as T);
  }

  /** SQL-scoped metadata read. The records primary key bounds kind scanning;
   * taskId filtering stays in SQLite rather than materializing unrelated JSON in JS. */
  listTaskRecords<T>(kind: string, taskId: string, limit: number, maxBytes = 8 * 1024 * 1024): T[] {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10001)
      throw new Error('INVALID_RECORD_LIMIT');
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1)
      throw new Error('INVALID_RECORD_BYTE_LIMIT');
    // SQLite only proves a partial-index predicate when kind is a SQL literal;
    // leave other trusted record kinds on the original generic path.
    const predicate =
      kind === 'user-message'
        ? "kind = 'user-message' AND json_extract(json, '$.taskId') = ?"
        : "kind = ? AND json_extract(json, '$.taskId') = ?";
    const parameters = kind === 'user-message' ? [taskId, limit] : [kind, taskId, limit];
    const measured = this.db
      .prepare(
        `SELECT COALESCE(SUM(byte_size),0) AS size FROM (SELECT length(CAST(json AS BLOB)) AS byte_size FROM records WHERE ${predicate} ORDER BY id LIMIT ?)`,
      )
      .get(...parameters) as { size: number };
    if (measured.size > maxBytes) throw new Error('TASK_RECORD_METADATA_LIMIT');
    const rows = this.db
      .prepare(`SELECT json FROM records WHERE ${predicate} ORDER BY id LIMIT ?`)
      .all(...parameters) as JsonRow[];
    // Repeat the bound on the returned rows, so no oversized set is cached if
    // external database repair changed metadata after the SQL measurement.
    if (rows.reduce((total, row) => total + Buffer.byteLength(row.json, 'utf8'), 0) > maxBytes)
      throw new Error('TASK_RECORD_METADATA_LIMIT');
    return rows.map((row) => JSON.parse(row.json) as T);
  }

  /**
   * Cursor page over one record kind.
   *
   * `sortPath` is bound as a statement parameter rather than interpolated, and
   * rows whose sort value is not a finite number are skipped: a cursor can only
   * order values it can compare. The cursor is `(sort, id)` so a tie on the sort
   * value still advances monotonically instead of repeating a row forever.
   *
   * `literalKind` splices the validated kind into the SQL text instead of
   * binding it. SQLite only proves a partial-index predicate against a literal,
   * so the kinds with a dedicated schema-3 index pass `true`; the identifier
   * shape is enforced by `RECORD_KIND`, which admits no quoting character.
   */
  listRecordsPage<T>(query: RecordPageQuery & { literalKind?: boolean }): RecordPage<T> {
    const { kind, sortPath, direction, limit } = query;
    if (!RECORD_KIND.test(kind)) throw new Error('INVALID_RECORD_KIND');
    if (!SORT_PATH.test(sortPath)) throw new Error('INVALID_RECORD_SORT_PATH');
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500)
      throw new Error('INVALID_RECORD_LIMIT');
    const after = query.after ?? null;
    if (after !== null) {
      if (!Number.isFinite(after.sort) || typeof after.id !== 'string' || after.id === '')
        throw new Error('INVALID_RECORD_CURSOR');
    }
    const order = direction === 'asc' ? 'ASC' : 'DESC';
    const kindPredicate = query.literalKind === true ? `kind = '${kind}'` : 'kind = ?';
    const afterPredicate =
      after === null
        ? ''
        : direction === 'asc'
          ? 'AND (json_extract(json, ?) > ? OR (json_extract(json, ?) = ? AND id > ?))'
          : 'AND (json_extract(json, ?) < ? OR (json_extract(json, ?) = ? AND id < ?))';
    const parameters: unknown[] = [sortPath];
    if (query.literalKind !== true) parameters.push(kind);
    parameters.push(sortPath);
    if (after !== null) parameters.push(sortPath, after.sort, sortPath, after.sort, after.id);
    parameters.push(sortPath, limit + 1);
    const rows = this.db
      .prepare(
        `SELECT id, json, json_extract(json, ?) AS sort FROM records
         WHERE ${kindPredicate}
           AND json_type(json, ?) IN ('integer', 'real')
           ${afterPredicate}
         ORDER BY json_extract(json, ?) ${order}, id ${order}
         LIMIT ?`,
      )
      .all(...parameters) as (JsonRow & { id: string; sort: number })[];
    // One row beyond the page is the existence proof for `next`; it is never returned.
    const hasMore = rows.length > limit;
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return {
      records: page.map((row) => JSON.parse(row.json) as T),
      next: hasMore && last ? { sort: last.sort, id: last.id } : null,
    };
  }

  /** Hard delete of one record. Returns false when it was already gone. */
  deleteRecord(kind: string, id: string): boolean {
    this.#writable();
    if (!RECORD_KIND.test(kind)) throw new Error('INVALID_RECORD_KIND');
    return (
      this.db.prepare('DELETE FROM records WHERE kind = ? AND id = ?').run(kind, id).changes > 0
    );
  }

  /** Delete several records of one kind. Must run inside `transaction` with its caller's checks. */
  deleteRecords(kind: string, ids: readonly string[]): number {
    this.#writable();
    if (!RECORD_KIND.test(kind)) throw new Error('INVALID_RECORD_KIND');
    if (ids.length > 10_000) throw new Error('INVALID_RECORD_LIMIT');
    const statement = this.db.prepare('DELETE FROM records WHERE kind = ? AND id = ?');
    let removed = 0;
    for (const id of ids) if (statement.run(kind, id).changes > 0) removed += 1;
    return removed;
  }

  getReceipt(id: string): CommandReceipt | undefined {
    const row = this.db.prepare('SELECT hash, json FROM receipts WHERE id = ?').get(id) as
      (JsonRow & { hash: string }) | undefined;
    return row === undefined
      ? undefined
      : { hash: row.hash, result: JSON.parse(row.json) as unknown };
  }

  putReceipt(id: string, hash: string, result: unknown): void {
    this.#writable();
    const json = encode(result);
    const existing = this.db.prepare('SELECT hash, json FROM receipts WHERE id = ?').get(id) as
      (JsonRow & { hash: string }) | undefined;
    if (existing !== undefined) {
      if (existing.hash !== hash || existing.json !== json) throw new Error('COMMAND_ID_CONFLICT');
      return;
    }
    this.db.prepare('INSERT INTO receipts(id, hash, json) VALUES (?, ?, ?)').run(id, hash, json);
  }

  appendEvent(event: { taskId: string | null; type: string; payload: unknown }): number {
    this.#writable();
    const result = this.db
      .prepare('INSERT INTO events(task_id, type, json, created_at) VALUES (?, ?, ?, ?)')
      .run(event.taskId, event.type, encode(event.payload), Date.now());
    return Number(result.lastInsertRowid);
  }

  lastTaskEventSequence(taskId: string): number {
    const row = this.db
      .prepare('SELECT seq FROM events WHERE task_id=? ORDER BY seq DESC LIMIT 1')
      .get(taskId) as { seq: number } | undefined;
    return row?.seq ?? 0;
  }

  events(taskId?: string, after = 0): StoredEvent[] {
    if (!Number.isSafeInteger(after) || after < 0) throw new Error('INVALID_EVENT_CURSOR');
    const rows = (
      taskId === undefined
        ? this.db.prepare('SELECT * FROM events WHERE seq > ? ORDER BY seq').all(after)
        : this.db
            .prepare('SELECT * FROM events WHERE task_id = ? AND seq > ? ORDER BY seq')
            .all(taskId, after)
    ) as { seq: number; task_id: string | null; type: string; json: string; created_at: number }[];
    return rows.map((row) => ({
      seq: row.seq,
      taskId: row.task_id,
      type: row.type,
      payload: JSON.parse(row.json) as unknown,
      createdAt: row.created_at,
    }));
  }

  #owner(): Owner {
    const row = this.db.prepare("SELECT json FROM metadata WHERE key = 'writer-owner'").get() as
      JsonRow | undefined;
    return row === undefined
      ? { ownerId: null, epoch: 0, expiresAt: 0 }
      : (JSON.parse(row.json) as Owner);
  }

  #setOwner(owner: Owner): void {
    this.db
      .prepare(
        "INSERT INTO metadata(key, json) VALUES ('writer-owner', ?) ON CONFLICT(key) DO UPDATE SET json = excluded.json",
      )
      .run(encode(owner));
  }

  claimOwner(ownerId: string, now: number, ttlMs: number): number {
    validateClock(now, ttlMs);
    if (ownerId.length === 0 || ownerId.length > 256) throw new Error('INVALID_OWNER_ID');
    return this.transaction(() => {
      const current = this.#owner();
      if (current.ownerId !== null && current.ownerId !== ownerId && current.expiresAt > now)
        throw new Error('OWNER_BUSY');
      const epoch =
        current.ownerId === ownerId && current.expiresAt > now ? current.epoch : current.epoch + 1;
      if (!Number.isSafeInteger(epoch)) throw new Error('EPOCH_OVERFLOW');
      this.#setOwner({ ownerId, epoch, expiresAt: now + ttlMs });
      return epoch;
    });
  }

  heartbeat(ownerId: string, epoch: number, now: number, ttlMs: number): boolean {
    assertDataPublicationAllowed(this.dataDir);
    validateClock(now, ttlMs);
    if (!this.db.open) throw new Error('STORE_CLOSED');
    // Backup pauses business transitions, not the lease that protects them. Keep
    // this narrow bypass private to heartbeat; arbitrary callbacks cannot enter it.
    return this.db
      .transaction(() => {
        const current = this.#owner();
        if (current.ownerId !== ownerId || current.epoch !== epoch || current.expiresAt <= now)
          return false;
        this.#setOwner({ ownerId, epoch, expiresAt: now + ttlMs });
        return true;
      })
      .immediate();
  }

  assertOwner(ownerId: string, epoch: number, now: number): void {
    validateClock(now);
    const current = this.#owner();
    if (current.ownerId !== ownerId || current.epoch !== epoch || current.expiresAt <= now)
      throw new Error('STALE_OWNER');
  }

  releaseOwner(ownerId: string, epoch: number): void {
    this.transaction(() => {
      const current = this.#owner();
      if (current.ownerId !== ownerId || current.epoch !== epoch) throw new Error('STALE_OWNER');
      this.#setOwner({ ownerId: null, epoch, expiresAt: 0 });
    });
  }

  /** Requires business-writer quiescence; lease heartbeats continue while commands are paused. */
  async backup(destinationDir: string): Promise<BackupResult> {
    assertWorkspacePublicationsSettled(this.dataDir);
    if (this.#backingUp) throw new Error('BACKUP_IN_PROGRESS');
    if (!isOfflineMaintenanceOwner(this.dataDir)) this.#writable();
    if (this.db.inTransaction) throw new Error('BACKUP_INSIDE_TRANSACTION');
    const destination = resolve(destinationDir);
    const fromSource = relative(this.dataDir, destination);
    if (
      fromSource === '' ||
      (!fromSource.startsWith(`..${sep}`) && fromSource !== '..' && !isAbsolute(fromSource))
    ) {
      throw new Error('BACKUP_DESTINATION_INSIDE_SOURCE');
    }
    if (existsSync(destination) && readdirSync(destination).length !== 0)
      throw new Error('BACKUP_DESTINATION_NOT_EMPTY');
    const directory = ensureDirectory(destination);
    const databasePath = join(directory, 'horae.db');
    const backupOwner = this.#owner();
    const assertBackupOwner = (): void => {
      if (isOfflineMaintenanceOwner(this.dataDir)) {
        const current = this.#owner();
        if (
          current.ownerId !== backupOwner.ownerId ||
          current.epoch !== backupOwner.epoch ||
          current.expiresAt !== backupOwner.expiresAt
        )
          throw new Error('STALE_OWNER');
        return;
      }
      if (backupOwner.ownerId !== null) {
        this.assertOwner(backupOwner.ownerId, backupOwner.epoch, Date.now());
      } else {
        const current = this.#owner();
        if (current.ownerId !== null || current.epoch !== backupOwner.epoch)
          throw new Error('STALE_OWNER');
      }
    };
    assertBackupOwner();
    const releaseDestination = reserveBackupDestination(directory);
    this.#backingUp = true;
    let source: ArtifactStore | undefined, target: ArtifactStore | undefined;
    try {
      await this.db.backup(databasePath);
      assertBackupOwner();
      ensureDirectory(join(this.dataDir, 'artifacts'));
      source = new ArtifactStore(this.dataDir, { readOnly: true });
      target = new ArtifactStore(directory);
      const artifacts: { hash: string; size: number }[] = [];
      for (const name of readdirSync(source.directory).sort()) {
        if (name.startsWith('.tmp-')) continue;
        if (!ARTIFACT_HASH.test(name)) throw new Error(`UNEXPECTED_ARTIFACT_ENTRY: ${name}`);
        artifacts.push(target.put(source.read(name)));
        // Artifact operations are bounded to 64 MiB; yield between files so the
        // worker's heartbeat timer can renew its lease during a long backup.
        await yieldEventLoop();
        assertBackupOwner();
      }
      await assertBackupReferences(
        this.db,
        new Set(artifacts.map((item) => item.hash)),
        assertBackupOwner,
      );
      const databaseSha256 = await fileSha256Async(databasePath);
      publishBackupManifest(
        directory,
        {
          format: 2,
          databaseSha256,
          schemaVersion: SCHEMA_VERSION,
          sqliteVersion: this.sqliteVersion,
          createdAt: Date.now(),
          artifacts,
        },
        assertBackupOwner,
      );
      return { databasePath, artifactCount: artifacts.length };
    } finally {
      this.#backingUp = false;
      try {
        source?.close();
      } finally {
        try {
          target?.close();
        } finally {
          releaseDestination();
        }
      }
    }
  }

  close(): void {
    if (this.#backingUp) throw new Error('BACKUP_IN_PROGRESS');
    if (this.db.open) this.db.close();
    this.releaseProducer();
  }
}

export function openStore(dataDir: string): Store {
  return new Store(dataDir);
}

/** Scope a private SQLite ledger and its working directory to one synchronous replay. */
export function withTemporaryStore<T>(action: (store: Store) => T): T {
  const parent = resolve(tmpdir());
  const directory = mkdtempSync(join(parent, 'horae-transient-store-'));
  let store: Store | undefined;
  try {
    store = new Store(directory, { [privateMemoryDatabase]: true });
    const result = action(store);
    if (result && typeof (result as { then?: unknown }).then === 'function')
      throw new Error('ASYNC_TEMPORARY_STORE_FORBIDDEN');
    return result;
  } finally {
    try {
      store?.close();
    } finally {
      if (
        dirname(resolve(directory)) !== parent ||
        !basename(directory).startsWith('horae-transient-store-')
      )
        throw new Error('UNSAFE_TEMPORARY_STORE_PATH');
      rmSync(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }
  }
}
