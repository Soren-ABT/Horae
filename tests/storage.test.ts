import Database from 'better-sqlite3';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs, {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { Worker } from 'node:worker_threads';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ArtifactStore,
  openStore,
  reapExitedThreadProducerPins,
  withOfflineMaintenance,
  withTemporaryStore,
  type Store,
} from '../packages/storage/src/index.js';

const temporaryRoots: string[] = [];
const stores: Store[] = [];
function temporary(): string {
  const path = mkdtempSync(join(tmpdir(), 'horae-storage-'));
  temporaryRoots.push(path);
  return path;
}
function store(path = temporary()): Store {
  const result = openStore(path);
  stores.push(result);
  return result;
}
afterEach(() => {
  vi.restoreAllMocks();
  for (const opened of stores.splice(0)) opened.close();
  for (const path of temporaryRoots.splice(0)) {
    const target = resolve(path);
    if (dirname(target) !== resolve(tmpdir()) || !basename(target).startsWith('horae-storage-'))
      throw new Error('UNSAFE_TEST_CLEANUP');
    rmSync(target, { recursive: true, force: true });
  }
});

describe('SQLite persistence', () => {
  it('rolls back a transaction if an offline fence appears after its final write', () => {
    const writer = store();
    const marker = join(writer.dataDir, 'artifact-gc-journal.json');
    try {
      expect(() =>
        writer.transaction(() => {
          writer.putRecord('task', 'late-fence', { id: 'late-fence' });
          writeFileSync(marker, '{}');
        }),
      ).toThrow('ARTIFACT_GC_RECOVERY_REQUIRED');
      expect(writer.getRecord('task', 'late-fence')).toBeUndefined();
    } finally {
      rmSync(marker, { force: true });
    }
    writer.putRecord('task', 'recovered', {});
    expect(writer.getRecord('task', 'recovered')).toEqual({});
  });

  it('checks raw SQLite statements for a new fence after a managed write in the same transaction', () => {
    const writer = store();
    const lock = join(writer.dataDir, '.horae-maintenance');
    writer.transaction(() => {
      writer.putRecord('task', 'owned', { id: 'owned' });
      mkdirSync(lock);
      try {
        expect(() =>
          writer.db.prepare("INSERT INTO records VALUES ('task','raw','{}')").run(),
        ).toThrow('OFFLINE_MAINTENANCE_IN_PROGRESS');
        expect(() => writer.putRecord('task', 'forbidden', {})).toThrow(
          'OFFLINE_MAINTENANCE_IN_PROGRESS',
        );
      } finally {
        rmdirSync(lock);
      }
    });
    expect(writer.getRecord('task', 'owned')).toEqual({ id: 'owned' });
    expect(writer.getRecord('task', 'raw')).toBeUndefined();
    expect(writer.getRecord('task', 'forbidden')).toBeUndefined();
  });

  it('closes the opened SQLite handle and drops its pin when registering the writer function fails', async () => {
    const directory = temporary();
    let handle: Database.Database | undefined;
    const registration = vi.spyOn(Database.prototype, 'function').mockImplementation(function (
      this: Database.Database,
    ) {
      handle = this;
      throw new Error('TEST_FUNCTION_REGISTRATION');
    });
    try {
      expect(() => openStore(directory)).toThrow('TEST_FUNCTION_REGISTRATION');
      expect(handle?.open).toBe(false);
    } finally {
      registration.mockRestore();
      if (handle?.open) handle.close();
    }
    expect(await withOfflineMaintenance(directory, () => true)).toBe(true);
  });
  it('commits state, command receipt and causal event together and survives reopening', () => {
    const directory = temporary();
    const writer = store(directory);
    expect(writer.db.pragma('journal_mode', { simple: true })).toBe('wal');
    expect(writer.db.pragma('synchronous', { simple: true })).toBe(2);
    writer.transaction(() => {
      writer.putRecord('task', 't1', { state: 'READY', revision: 1 });
      writer.putReceipt('command-1', 'payload-hash', { taskId: 't1' });
      writer.appendEvent({ taskId: 't1', type: 'TASK_CREATED', payload: { revision: 1 } });
    });
    writer.close();
    const reader = store(directory);
    expect(reader.getRecord('task', 't1')).toEqual({ state: 'READY', revision: 1 });
    expect(reader.getReceipt('command-1')).toEqual({
      hash: 'payload-hash',
      result: { taskId: 't1' },
    });
    expect(reader.events('t1')).toHaveLength(1);
    expect(reader.events('t1', 1)).toEqual([]);
    expect(reader.sqliteVersion).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it('rolls back all writes if a transition fails', () => {
    const writer = store();
    expect(() =>
      writer.transaction(() => {
        writer.putRecord('task', 't1', { state: 'ACCEPTED' });
        writer.putReceipt('accept', 'hash', { ok: true });
        writer.appendEvent({ taskId: 't1', type: 'ACCEPTED', payload: {} });
        throw new Error('evidence changed before commit');
      }),
    ).toThrow('evidence changed');
    expect(writer.getRecord('task', 't1')).toBeUndefined();
    expect(writer.getReceipt('accept')).toBeUndefined();
    expect(writer.events()).toEqual([]);
  });

  it('restores a batch in order and rolls back earlier rows if a later value fails', () => {
    const writer = store();
    const first = { kind: 'task', id: 't1', value: { revision: 1 } };
    const next = { ...first, value: { revision: 2 } };
    writer.putRecords([first, next]);
    expect(writer.getRecord('task', 't1')).toEqual(next.value);
    expect(() => writer.putRecords([first, { kind: 'task', id: 't2', value: undefined }])).toThrow(
      'VALUE_NOT_SERIALIZABLE',
    );
    expect(writer.getRecord('task', 't1')).toEqual(next.value);
    expect(writer.getRecord('task', 't2')).toBeUndefined();
  });

  it('owns the lifetime of a private in-memory ledger on success and error', () => {
    const paths: string[] = [];
    const capture = (ledger: Store) => {
      paths.push(ledger.dataDir);
      expect(ledger.db.memory).toBe(true);
      expect(fs.existsSync(join(ledger.dataDir, 'horae.db'))).toBe(false);
      expect(ledger.getRecord('task', 'ephemeral')).toBeUndefined();
      ledger.putRecord('task', 'ephemeral', { status: 'ready' });
      return ledger;
    };
    const closed = withTemporaryStore(capture);
    expect(closed.db.open).toBe(false);
    expect(() =>
      withTemporaryStore((ledger) => {
        capture(ledger);
        throw Error('REPLAY_FAILED');
      }),
    ).toThrow('REPLAY_FAILED');
    expect(() => withTemporaryStore((ledger) => Promise.resolve(capture(ledger).dataDir))).toThrow(
      'ASYNC_TEMPORARY_STORE_FORBIDDEN',
    );
    expect(new Set(paths).size).toBe(3);
    expect(paths.some((path) => fs.existsSync(path))).toBe(false);
  });

  it('rejects a thenable transaction rather than committing its partial work', () => {
    const writer = store();
    expect(() =>
      writer.transaction(() => {
        writer.putRecord('task', 't1', {});
        return Promise.resolve('invalid');
      }),
    ).toThrow('ASYNC_TRANSACTION_FORBIDDEN');
    expect(writer.listRecords('task')).toEqual([]);
  });

  it('keeps command receipts immutable while identical redelivery is harmless', () => {
    const writer = store();
    writer.putReceipt('same-id', 'first', { revision: 1 });
    writer.putReceipt('same-id', 'first', { revision: 1 });
    expect(() => writer.putReceipt('same-id', 'second', { revision: 2 })).toThrow(
      'COMMAND_ID_CONFLICT',
    );
    expect(writer.getReceipt('same-id')).toEqual({ hash: 'first', result: { revision: 1 } });
  });

  it('rejects newer database schemas without trying to downgrade them', () => {
    const directory = temporary();
    const raw = new Database(join(directory, 'horae.db'));
    raw.pragma('user_version = 99');
    raw.close();
    expect(() => openStore(directory)).toThrow('UNSUPPORTED_SCHEMA: 99');
  });

  it('cannot publish state or receipt after a real SQLite capacity failure', () => {
    const writer = store();
    writer.putRecord('task', 't1', { state: 'READY' });
    const pages = writer.db.pragma('page_count', { simple: true }) as number;
    writer.db.pragma(`max_page_count = ${pages + 1}`);
    expect(() =>
      writer.transaction(() => {
        writer.putRecord('task', 't1', { state: 'ACCEPTED' });
        writer.putReceipt('accept', 'hash', { huge: 'x'.repeat(256 * 1024) });
      }),
    ).toThrow(/full/i);
    expect(writer.getRecord('task', 't1')).toEqual({ state: 'READY' });
    expect(writer.getReceipt('accept')).toBeUndefined();
  });
});

describe('record deletion and cursor pages', () => {
  it('hard-deletes one record and reports whether it existed', () => {
    const writer = store();
    writer.putRecord('navigation-conversation', 'c1', { id: 'c1', archived: true });
    expect(writer.deleteRecord('navigation-conversation', 'c1')).toBe(true);
    expect(writer.getRecord('navigation-conversation', 'c1')).toBeUndefined();
    // Deleting again is a no-op, not an error: a retried command must not fail.
    expect(writer.deleteRecord('navigation-conversation', 'c1')).toBe(false);
  });

  it('deletes a batch inside the caller transaction and rolls back with it', () => {
    const writer = store();
    for (const id of ['a', 'b', 'c']) writer.putRecord('browser-history', id, { id, visitedAt: 1 });
    expect(() =>
      writer.transaction(() => {
        expect(writer.deleteRecords('browser-history', ['a', 'b'])).toBe(2);
        throw new Error('cancel');
      }),
    ).toThrow('cancel');
    expect(writer.listRecords('browser-history')).toHaveLength(3);
    expect(writer.transaction(() => writer.deleteRecords('browser-history', ['a', 'b']))).toBe(2);
    expect(writer.listRecords('browser-history')).toHaveLength(1);
  });

  it('rejects a kind or sort path that could reach the SQL text', () => {
    const writer = store();
    for (const kind of ["task'; DROP TABLE records; --", 'Task', '']) {
      expect(() => writer.deleteRecord(kind, 'x')).toThrow('INVALID_RECORD_KIND');
      expect(() =>
        writer.listRecordsPage({ kind, sortPath: '$.at', direction: 'desc', limit: 10 }),
      ).toThrow('INVALID_RECORD_KIND');
    }
    for (const sortPath of ['at', '$.a; DROP TABLE records', '$.a.b']) {
      expect(() =>
        writer.listRecordsPage({
          kind: 'model-execution',
          sortPath,
          direction: 'desc',
          limit: 10,
        }),
      ).toThrow('INVALID_RECORD_SORT_PATH');
    }
  });

  it('walks a kind by cursor without repeating or skipping a row', () => {
    const writer = store();
    // Two rows share a sort value: the id tiebreak must still advance.
    for (let index = 0; index < 7; index += 1)
      writer.putRecord('model-execution', `m${index}`, {
        id: `m${index}`,
        createdAt: index < 2 ? 100 : 100 + index,
      });
    const seen: string[] = [];
    let cursor = null as { sort: number; id: string } | null;
    for (let page = 0; page < 10; page += 1) {
      const result = writer.listRecordsPage<{ id: string }>({
        kind: 'model-execution',
        sortPath: '$.createdAt',
        direction: 'desc',
        limit: 3,
        after: cursor,
      });
      seen.push(...result.records.map((record) => record.id));
      cursor = result.next;
      if (!cursor) break;
    }
    expect(seen).toHaveLength(7);
    expect(new Set(seen).size).toBe(7);
    // Descending by createdAt then id, so the newest and the (100, 'm0') tail sort accordingly.
    expect(seen).toEqual(['m6', 'm5', 'm4', 'm3', 'm2', 'm1', 'm0']);
  });

  it('skips rows whose sort value is not a number instead of miscounting a page', () => {
    const writer = store();
    writer.putRecord('model-execution', 'good', { id: 'good', createdAt: 50 });
    writer.putRecord('model-execution', 'textual', { id: 'textual', createdAt: 'yesterday' });
    writer.putRecord('model-execution', 'missing', { id: 'missing' });
    const page = writer.listRecordsPage<{ id: string }>({
      kind: 'model-execution',
      sortPath: '$.createdAt',
      direction: 'asc',
      limit: 10,
      literalKind: true,
    });
    expect(page.records.map((record) => record.id)).toEqual(['good']);
    expect(page.next).toBeNull();
  });

  it('returns no cursor on the final page', () => {
    const writer = store();
    writer.putRecord('policy-decision', 'p1', { id: 'p1', createdAt: 1 });
    const page = writer.listRecordsPage({
      kind: 'policy-decision',
      sortPath: '$.createdAt',
      direction: 'desc',
      limit: 5,
    });
    expect(page.records).toHaveLength(1);
    expect(page.next).toBeNull();
    expect(() =>
      writer.listRecordsPage({
        kind: 'policy-decision',
        sortPath: '$.createdAt',
        direction: 'desc',
        limit: 5,
        after: { sort: Number.NaN, id: 'p1' },
      }),
    ).toThrow('INVALID_RECORD_CURSOR');
  });
});

describe('current schema and additive indexes', () => {
  it('records version 6 and creates the cursor indexes an older store lacked', () => {
    const writer = store();
    expect(writer.db.pragma('user_version', { simple: true })).toBe(7);
    const names = (
      writer.db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'records_%'")
        .all() as { name: string }[]
    ).map((row) => row.name);
    expect(names).toContain('records_user_message_task');
    expect(names).toContain('records_archived_conversation');
    expect(names).toContain('records_model_execution_created');
    expect(names).toContain('records_policy_decision_created');
  });

  it('upgrades a schema-2 database in place without losing records', () => {
    const directory = temporary();
    const first = store(directory);
    first.putRecord('task', 'kept', { state: 'READY' });
    first.close();
    const raw = new Database(join(directory, 'horae.db'));
    raw.pragma('user_version = 2');
    raw.exec('DROP INDEX IF EXISTS records_archived_conversation');
    raw.close();
    const reopened = store(directory);
    expect(reopened.getRecord('task', 'kept')).toEqual({ state: 'READY' });
    expect(reopened.db.pragma('user_version', { simple: true })).toBe(7);
    expect(
      reopened.db
        .prepare("SELECT name FROM sqlite_master WHERE name = 'records_archived_conversation'")
        .get(),
    ).toBeDefined();
  });
});

describe('artifact retention', () => {
  it('reports orphans in a dry run and only unlinks them under offline maintenance', async () => {
    const directory = temporary();
    const artifacts = new ArtifactStore(directory);
    const live = artifacts.put('keep me');
    const orphan = artifacts.put('delete me');
    const dry = artifacts.prune(new Set([live.hash]), { dryRun: true });
    expect(dry).toEqual({ removed: 0, candidates: 1, bytes: orphan.size, retained: 1 });
    expect(artifacts.has(orphan.hash)).toBe(true);

    expect(() => artifacts.prune(new Set([live.hash]))).toThrow(
      'PRUNE_REQUIRES_OFFLINE_MAINTENANCE',
    );
    artifacts.close();
    const applied = await withOfflineMaintenance(directory, () => {
      const offline = new ArtifactStore(directory);
      try {
        return offline.prune(new Set([live.hash]));
      } finally {
        offline.close();
      }
    });
    expect(applied.removed).toBe(1);
    const reader = new ArtifactStore(directory, { readOnly: true });
    expect(reader.has(orphan.hash)).toBe(false);
    expect(reader.read(live.hash).toString()).toBe('keep me');
    reader.close();
  });

  it('refuses to prune against a malformed keep set', () => {
    const artifacts = new ArtifactStore(temporary());
    expect(() => artifacts.prune(['../../etc/passwd'])).toThrow('INVALID_ARTIFACT_HASH');
    expect(() => artifacts.prune(['0'.repeat(63)])).toThrow('INVALID_ARTIFACT_HASH');
  });
});

describe('persistent owner fencing', () => {
  it('prevents a second owner, fences expired owners, and preserves epoch after restart', () => {
    const directory = temporary();
    const a = store(directory);
    const b = store(directory);
    const first = a.claimOwner('a', 1000, 100);
    expect(first).toBe(1);
    expect(() => b.claimOwner('b', 1050, 100)).toThrow('OWNER_BUSY');
    expect(a.heartbeat('a', first, 1050, 100)).toBe(true);
    const second = b.claimOwner('b', 1150, 100);
    expect(second).toBe(2);
    expect(() =>
      a.transaction(() => {
        a.assertOwner('a', first, 1151);
        a.putRecord('task', 'stale', { overwritten: true });
      }),
    ).toThrow('STALE_OWNER');
    expect(a.getRecord('task', 'stale')).toBeUndefined();
    expect(a.heartbeat('a', first, 1151, 100)).toBe(false);
    b.releaseOwner('b', second);
    a.close();
    b.close();
    expect(store(directory).claimOwner('c', 1152, 100)).toBe(3);
  });

  it('does not revive an expired lease through heartbeat', () => {
    const writer = store();
    const epoch = writer.claimOwner('a', 1000, 10);
    expect(writer.heartbeat('a', epoch, 1010, 100)).toBe(false);
    expect(() => writer.assertOwner('a', epoch, 1010)).toThrow('STALE_OWNER');
    expect(writer.claimOwner('a', 1010, 100)).toBe(epoch + 1);
  });
});

describe('immutable artifacts and consistent backup', () => {
  it('renews the owner during backup without opening business writes or takeover', async () => {
    const directory = temporary();
    const writer = store(directory);
    const contender = store(directory);
    const now = Date.now();
    const epoch = writer.claimOwner('a', now, 10_000);
    writer.putRecord('task', 't1', { state: 'READY' });
    const actualBackup = writer.db.backup.bind(writer.db);
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.spyOn(writer.db, 'backup').mockImplementation(async (...args) => {
      await barrier;
      return actualBackup(...args);
    });
    const destination = join(temporary(), 'backup');
    const pending = writer.backup(destination);
    try {
      expect(writer.heartbeat('a', epoch, now + 1, 10_000)).toBe(true);
      expect(() => writer.putRecord('task', 't1', { state: 'ACCEPTED' })).toThrow(
        'BACKUP_IN_PROGRESS',
      );
      expect(() =>
        writer.transaction(() =>
          writer.appendEvent({ taskId: 't1', type: 'ACCEPTED', payload: {} }),
        ),
      ).toThrow('BACKUP_IN_PROGRESS');
      expect(() => contender.claimOwner('b', now + 2, 10_000)).toThrow('OWNER_BUSY');
    } finally {
      release();
    }
    await pending;
    expect(writer.getRecord('task', 't1')).toEqual({ state: 'READY' });
    writer.assertOwner('a', epoch, now + 3);
  });

  it('aborts a backup completion marker when its lease is lost', async () => {
    const directory = temporary();
    const writer = store(directory);
    const contender = store(directory);
    const now = Date.now();
    const epoch = writer.claimOwner('a', now, 10_000);
    const actualBackup = writer.db.backup.bind(writer.db);
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.spyOn(writer.db, 'backup').mockImplementation(async (...args) => {
      await barrier;
      return actualBackup(...args);
    });
    const destination = join(temporary(), 'backup');
    const pending = writer.backup(destination);
    contender.claimOwner('b', now + 10_000, 10_000);
    expect(writer.heartbeat('a', epoch, now + 10_001, 10_000)).toBe(false);
    release();
    await expect(pending).rejects.toThrow('STALE_OWNER');
    expect(() => readFileSync(join(destination, 'backup-manifest.json'))).toThrow();
  });

  it('rechecks an ancestor replaced with a junction after an artifact store was opened', () => {
    const root = temporary();
    const profile = join(root, 'profile'),
      moved = join(root, 'moved');
    mkdirSync(profile);
    const artifacts = new ArtifactStore(profile);
    const stored = artifacts.put('original');
    renameSync(profile, moved);
    try {
      symlinkSync(moved, profile, process.platform === 'win32' ? 'junction' : 'dir');
      try {
        expect(() => artifacts.read(stored.hash)).toThrow('UNSAFE_DIRECTORY');
        expect(() => artifacts.put('replacement')).toThrow('UNSAFE_DIRECTORY');
      } finally {
        if (process.platform === 'win32') rmdirSync(profile);
        else rmSync(profile);
      }
    } finally {
      renameSync(moved, profile);
      artifacts.close();
    }
  });

  it('deduplicates bytes and rejects corruption and pathname injection', () => {
    const artifacts = new ArtifactStore(temporary());
    const original = artifacts.put('frozen evidence');
    expect(artifacts.put('frozen evidence')).toEqual(original);
    expect(artifacts.read(original.hash).toString()).toBe('frozen evidence');
    expect(() => artifacts.pathFor('../../elsewhere')).toThrow('INVALID_ARTIFACT_HASH');
    expect(artifacts.has('0'.repeat(64))).toBe(false);
    writeFileSync(artifacts.pathFor(original.hash), 'tampered');
    expect(() => artifacts.read(original.hash)).toThrow('ARTIFACT_CORRUPT');
    expect(() => artifacts.has(original.hash)).toThrow('ARTIFACT_CORRUPT');
    expect(() => artifacts.put('frozen evidence')).toThrow('ARTIFACT_CORRUPT');
  });

  it('verifies bytes outside a retained range, including empty ranges and chunk boundaries', () => {
    const artifacts = new ArtifactStore(temporary());
    try {
      const data = Buffer.alloc(145123);
      for (let i = 0; i < data.length; i++) data[i] = i % 251;
      const { hash } = artifacts.put(data);
      for (const [offset, length] of [
        [0, 0],
        [65531, 18],
        [123, 70000],
        [145120, 50],
        [data.length, 20],
      ] as const) {
        const result = artifacts.readRange(hash, offset, length);
        expect(result.size).toBe(data.length);
        expect(result.bytes.equals(data.subarray(offset, offset + length))).toBe(true);
      }
      expect(() => artifacts.readRange(hash, data.length + 1, 0)).toThrow(
        'INVALID_ARTIFACT_READ_OFFSET',
      );
      data[data.length - 1] = 255;
      writeFileSync(artifacts.pathFor(hash), data);
      expect(() => artifacts.readRange(hash, 5, 16)).toThrow('ARTIFACT_CORRUPT');
      expect(() => artifacts.readRange(hash, 0, 0)).toThrow('ARTIFACT_CORRUPT');
    } finally {
      artifacts.close();
    }
  });

  it('reuses verified artifact bytes and removes temporary files when a new publication fails', () => {
    const artifacts = new ArtifactStore(temporary());
    try {
      const existing = artifacts.put('Already durable');
      const failure = vi.spyOn(fs, 'fsyncSync').mockImplementation(() => {
        throw Error('INJECTED_FILE_SYNC_FAILURE');
      });
      syncBuiltinESMExports();
      try {
        expect.soft(() => artifacts.put('Already durable')).not.toThrow();
        expect(() => artifacts.put('New publication')).toThrow('INJECTED_FILE_SYNC_FAILURE');
        expect.soft(readdirSync(artifacts.directory)).toEqual([existing.hash]);
      } finally {
        failure.mockRestore();
        syncBuiltinESMExports();
      }
      const retried = artifacts.put('New publication');
      expect(artifacts.read(retried.hash).toString()).toBe('New publication');
    } finally {
      artifacts.close();
    }
  });

  it('recovers interrupted process and maintenance owner registrations after their process has exited', async () => {
    const directory = temporary(),
      folder = join(directory, '.horae-writers'),
      lock = join(directory, '.horae-maintenance');
    const pid = Number(
      execFileSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], {
        encoding: 'utf8',
        windowsHide: true,
      }),
    );
    mkdirSync(folder);
    mkdirSync(lock);
    writeFileSync(join(folder, pid + '-0-' + randomUUID() + '.json'), '{"version":');
    writeFileSync(join(lock, 'owner.json'), '{"version":1,');
    await expect(withOfflineMaintenance(directory, () => 'recovered')).resolves.toBe('recovered');
    expect(readdirSync(folder)).toEqual([]);
    expect(fs.existsSync(lock)).toBe(false);
  });

  it('protects an incomplete pin while its worker is alive and retires it after the observed thread exit', async () => {
    const directory = temporary(),
      folder = join(directory, '.horae-writers');
    mkdirSync(folder);
    const worker = new Worker(
      `
      const { workerData, threadId, parentPort } = require('node:worker_threads');
      const key = process.pid + '-' + threadId + '-' + require('node:crypto').randomUUID() + '.json';
      require('node:fs').writeFileSync(require('node:path').join(workerData, key), '{"version":');
      const lock = require('node:path').join(require('node:path').dirname(workerData), '.horae-maintenance');
      require('node:fs').mkdirSync(lock);
      require('node:fs').writeFileSync(require('node:path').join(lock, 'owner.json'), '{');
      parentPort.postMessage(key);
      parentPort.on('message', () => {});
    `,
      { eval: true, workerData: folder },
    );
    const id = worker.threadId;
    try {
      const [key] = await once(worker, 'message');
      await expect(withOfflineMaintenance(directory, () => 'entered')).rejects.toThrow(
        'DATA_PRODUCER_BUSY',
      );
      expect(readdirSync(folder)).toEqual([key]);
    } finally {
      await worker.terminate();
    }
    reapExitedThreadProducerPins(directory, id);
    await expect(withOfflineMaintenance(directory, () => 'idle')).resolves.toBe('idle');
  });

  it('checks the worker identity embedded in the writer pin filename before releasing it', async () => {
    const directory = temporary(),
      folder = join(directory, '.horae-writers');
    mkdirSync(folder);
    const context = process.pid + '-1-' + randomUUID();
    writeFileSync(
      join(folder, context + '.json'),
      JSON.stringify({ version: 1, pid: process.pid, threadId: 2, context }),
    );
    await expect(withOfflineMaintenance(directory, () => 'entered')).rejects.toThrow(
      'UNREADABLE_PRODUCER_PIN',
    );
    expect(readdirSync(folder)).toEqual([context + '.json']);
  });

  it('releases a failed writer registration so the same process can reopen and maintain the store', async () => {
    const directory = temporary();
    const failure = vi.spyOn(fs, 'fsyncSync').mockImplementation(() => {
      throw Error('INJECTED_PIN_SYNC_FAILURE');
    });
    syncBuiltinESMExports();
    try {
      expect(() => new ArtifactStore(directory)).toThrow('INJECTED_PIN_SYNC_FAILURE');
    } finally {
      failure.mockRestore();
      syncBuiltinESMExports();
    }
    expect(readdirSync(join(directory, '.horae-writers'))).toEqual([]);
    const reopened = new ArtifactStore(directory);
    try {
      const receipt = reopened.put('after a failed registration');
      expect(reopened.read(receipt.hash).toString()).toBe('after a failed registration');
    } finally {
      reopened.close();
    }
    await expect(withOfflineMaintenance(directory, () => 'idle')).resolves.toBe('idle');
  });

  it('restores a database and its artifact bytes from a completed backup', async () => {
    const directory = temporary();
    const writer = store(directory);
    const artifact = new ArtifactStore(directory).put('verified candidate');
    writer.transaction(() => {
      writer.putRecord('task', 't1', { artifact: artifact.hash, budgetSpent: 7 });
      writer.appendEvent({ taskId: 't1', type: 'ARTIFACT_PUBLISHED', payload: artifact });
    });
    const destination = join(temporary(), 'backup');
    const result = await writer.backup(destination);
    expect(result.artifactCount).toBe(1);
    const restored = store(destination);
    expect(restored.getRecord('task', 't1')).toEqual({ artifact: artifact.hash, budgetSpent: 7 });
    expect(new ArtifactStore(destination).read(artifact.hash).toString()).toBe(
      'verified candidate',
    );
    const manifest = JSON.parse(
      readFileSync(join(destination, 'backup-manifest.json'), 'utf8'),
    ) as { artifacts: unknown[] };
    expect(manifest.artifacts).toEqual([artifact]);
    expect(restored.events('t1')).toHaveLength(1);
  });

  it.each(['operation', 'evidence'])(
    'rejects a missing artifact referenced by a task %s',
    async (kind) => {
      const writer = store();
      writer.putRecord('task', 't1', { id: 't1' });
      const hash = 'a'.repeat(64);
      writer.putRecord(kind, 'receipt', { taskId: 't1', artifactHash: hash });
      const destination = join(temporary(), 'backup');
      await expect(writer.backup(destination)).rejects.toThrow(`ARTIFACT_MISSING: ${hash}`);
      expect(() => readFileSync(join(destination, 'backup-manifest.json'))).toThrow();
    },
  );

  it('keeps a single backup in flight during offline maintenance', async () => {
    const directory = temporary();
    store(directory).close();
    await withOfflineMaintenance(directory, async () => {
      const writer = store(directory);
      const actualBackup = writer.db.backup.bind(writer.db);
      let release!: () => void;
      const barrier = new Promise<void>((resolve) => {
        release = resolve;
      });
      vi.spyOn(writer.db, 'backup').mockImplementationOnce(async (...args) => {
        await barrier;
        return actualBackup(...args);
      });
      const pending = writer.backup(join(temporary(), 'first'));
      try {
        await expect(writer.backup(join(temporary(), 'second'))).rejects.toThrow(
          'BACKUP_IN_PROGRESS',
        );
      } finally {
        release();
        await pending;
        writer.close();
      }
    });
  });

  it('reserves an empty destination before a second store can start copying into it', async () => {
    const first = store(),
      second = store();
    const destination = join(temporary(), 'shared-backup');
    const actualBackup = first.db.backup.bind(first.db);
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.spyOn(first.db, 'backup').mockImplementationOnce(async (...args) => {
      await barrier;
      return actualBackup(...args);
    });
    const pending = first.backup(destination);
    const rival = await second.backup(destination).then(
      () => null,
      (error: Error) => error.message,
    );
    release();
    const owner = await pending.then(
      () => null,
      (error: Error) => error.message,
    );
    expect({ rival, owner }).toEqual({ rival: 'BACKUP_DESTINATION_NOT_EMPTY', owner: null });
  });

  it('does not produce a completed backup when evidence is corrupt', async () => {
    const directory = temporary();
    const writer = store(directory);
    const artifacts = new ArtifactStore(directory);
    const artifact = artifacts.put('original');
    writeFileSync(artifacts.pathFor(artifact.hash), 'corrupt');
    const destination = join(temporary(), 'backup');
    await expect(writer.backup(destination)).rejects.toThrow('ARTIFACT_CORRUPT');
    expect(() => readFileSync(join(destination, 'backup-manifest.json'))).toThrow();
    writer.putRecord('task', 'still-usable', { state: 'BLOCKED' });
  });
});
