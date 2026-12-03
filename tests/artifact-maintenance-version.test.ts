import Database from 'better-sqlite3';
import { afterEach, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { Store, ArtifactStore, withOfflineMaintenance } from '../packages/storage/src/index.js';
import {
  collectArtifacts,
  recoverArtifactCollection,
} from '../packages/kernel/src/artifact-collection.js';
import { planArtifactRetention } from '../packages/kernel/src/artifact-retention.js';

const roots: string[] = [];
afterEach(() => {
  for (const directory of roots.splice(0)) {
    if (
      dirname(directory) !== resolve(tmpdir()) ||
      !basename(directory).startsWith('horae-gc-version-')
    )
      throw Error('UNSAFE_CLEANUP');
    rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'horae-gc-version-')),
    dataDir = join(directory, 'data');
  roots.push(directory);
  mkdirSync(dataDir);
  // Synthetic storage-only v5 boundary fixture, never evidence for a real historical application.
  const databasePath = join(dataDir, 'horae.db'),
    db = new Database(databasePath);
  db.exec(`CREATE TABLE records(kind TEXT NOT NULL,id TEXT NOT NULL,json TEXT NOT NULL CHECK(json_valid(json)),PRIMARY KEY(kind,id)) STRICT;
    CREATE TABLE receipts(id TEXT PRIMARY KEY,hash TEXT NOT NULL,json TEXT NOT NULL CHECK(json_valid(json))) STRICT;
    CREATE TABLE events(seq INTEGER PRIMARY KEY AUTOINCREMENT,task_id TEXT,type TEXT NOT NULL,json TEXT NOT NULL CHECK(json_valid(json)),created_at INTEGER NOT NULL) STRICT;
    CREATE TABLE metadata(key TEXT PRIMARY KEY,json TEXT NOT NULL CHECK(json_valid(json))) STRICT;
    INSERT INTO records VALUES ('legacy-marker','kept','{"value":"old bytes"}');
    PRAGMA user_version=5;`);
  db.close();
  const artifacts = new ArtifactStore(dataDir),
    original = artifacts.put('preserve old artifact bytes');
  artifacts.close();
  const inspect = () => {
    const reader = new Database(databasePath, { readonly: true, fileMustExist: true });
    try {
      return {
        version: reader.pragma('user_version', { simple: true }),
        schema: reader.prepare('SELECT type,name,sql FROM sqlite_master ORDER BY name').all(),
        records: reader.prepare('SELECT * FROM records ORDER BY kind,id').all(),
        hash: createHash('sha256').update(readFileSync(databasePath)).digest('hex'),
      };
    } finally {
      reader.close();
    }
  };
  return { directory, dataDir, databasePath, original, inspect };
}
it.each(['collect', 'resume', 'rollback'] as const)(
  'rejects %s on an old library before migration, backup or journal publication',
  async (action) => {
    const f = fixture(),
      before = f.inspect();
    const currentDir = join(f.directory, 'different-current-library'),
      current = new Store(currentDir),
      artifacts = new ArtifactStore(currentDir);
    const stamp = planArtifactRetention(current, artifacts).stamp;
    artifacts.close();
    current.close();
    const operation =
      action === 'collect'
        ? collectArtifacts({
            dataDir: f.dataDir,
            expectedStamp: stamp,
            backupDir: join(f.directory, 'backup'),
          })
        : recoverArtifactCollection(f.dataDir, action);
    await expect(operation).rejects.toThrow('MAINTENANCE_REQUIRES_CURRENT_SCHEMA');
    expect(f.inspect()).toEqual(before);
    expect(readFileSync(join(f.dataDir, 'artifacts', f.original.hash), 'utf8')).toBe(
      'preserve old artifact bytes',
    );
    expect(existsSync(join(f.directory, 'backup'))).toBe(false);
    expect(existsSync(join(f.dataDir, 'artifact-gc-journal.json'))).toBe(false);
    await withOfflineMaintenance(f.dataDir, () => {});
  },
);
it('leaves ordinary application upgrades available after a maintenance-specific rejection', () => {
  const f = fixture();
  expect(() => new Store(f.dataDir, { requireCurrentSchema: true })).toThrow(
    'MAINTENANCE_REQUIRES_CURRENT_SCHEMA',
  );
  const before = f.inspect(),
    upgraded = new Store(f.dataDir);
  try {
    expect(upgraded.db.pragma('user_version', { simple: true })).toBe(7);
    expect(upgraded.db.prepare('SELECT * FROM records ORDER BY kind,id').all()).toEqual(
      before.records,
    );
  } finally {
    upgraded.close();
  }
});
it.each(['collect', 'resume'] as const)(
  'releases the opened Store when %s cannot construct its readonly artifact reader',
  async (action) => {
    const directory = mkdtempSync(join(tmpdir(), 'horae-gc-version-')),
      dataDir = join(directory, 'data');
    roots.push(directory);
    const store = new Store(dataDir);
    store.close();
    const operation =
      action === 'collect'
        ? collectArtifacts({
            dataDir,
            expectedStamp: '0'.repeat(64),
            backupDir: join(directory, 'backup'),
          })
        : recoverArtifactCollection(dataDir, action);
    await expect(operation).rejects.toThrow();
    await expect(withOfflineMaintenance(dataDir, () => true)).resolves.toBe(true);
  },
);
