import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { Store, ArtifactStore, CURRENT_SCHEMA_VERSION } from '../packages/storage/src/index.js';
import { planArtifactRetention } from '../packages/kernel/src/artifact-retention.js';
import { recoverArtifactCollection } from '../packages/kernel/src/artifact-collection.js';
import Database from 'better-sqlite3';

describe('real GC process termination', () => {
  it.each(['quarantine', 'purge'] as const)(
    'retains an offline fence after %s and supports byte-exact rollback then idempotent normal access',
    async (point) => {
      const directory = mkdtempSync(join(tmpdir(), 'horae-gc-crash-')),
        dataDir = join(directory, 'data');
      try {
        const store = new Store(dataDir),
          artifacts = new ArtifactStore(dataDir);
        const first = artifacts.put('first orphan'),
          second = artifacts.put('second orphan');
        const before = store.db.prepare('SELECT * FROM metadata ORDER BY key').all();
        const plan = planArtifactRetention(store, artifacts);
        store.close();
        artifacts.close();
        const child = spawnSync(
          process.execPath,
          [
            resolve('tests/fixtures/gc-crash-worker.mjs'),
            dataDir,
            plan.stamp,
            join(directory, 'backup'),
            point,
          ],
          { encoding: 'utf8', timeout: 30000 },
        );
        expect(child.status, child.stderr).toBe(79);
        expect(existsSync(join(dataDir, 'artifact-gc-journal.json'))).toBe(true);
        expect(() => new Store(dataDir)).toThrow(/MAINTENANCE|GC_RECOVERY/);
        expect(() => new ArtifactStore(dataDir)).toThrow(/MAINTENANCE|GC_RECOVERY/);
        const outcome = await recoverArtifactCollection(dataDir, 'rollback');
        expect(outcome).toMatchObject({ outcome: 'ROLLED_BACK', artifacts: 2 });
        const reopened = new Store(dataDir),
          reader = new ArtifactStore(dataDir);
        try {
          expect(reader.read(first.hash).toString()).toBe('first orphan');
          expect(reader.read(second.hash).toString()).toBe('second orphan');
          expect(reopened.db.prepare('SELECT * FROM metadata ORDER BY key').all()).toEqual(before);
          expect(existsSync(join(dataDir, 'artifact-gc-journal.json'))).toBe(false);
          expect(reader.put('normal publication works again').hash).toHaveLength(64);
        } finally {
          reader.close();
          reopened.close();
        }
      } finally {
        if (
          dirname(directory) !== resolve(tmpdir()) ||
          !basename(directory).startsWith('horae-gc-crash-')
        )
          throw Error('UNSAFE_CLEANUP');
        rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }
    },
  );
  it.each(['quarantine', 'purge', 'complete'] as const)(
    'resumes after %s and purges only the original, revalidated candidates',
    async (point) => {
      const directory = mkdtempSync(join(tmpdir(), 'horae-gc-crash-')),
        dataDir = join(directory, 'data');
      try {
        const store = new Store(dataDir),
          artifacts = new ArtifactStore(dataDir);
        const candidate = artifacts.put('verified orphan');
        const plan = planArtifactRetention(store, artifacts);
        artifacts.close();
        store.close();
        const child = spawnSync(
          process.execPath,
          [
            resolve('tests/fixtures/gc-crash-worker.mjs'),
            dataDir,
            plan.stamp,
            join(directory, 'backup'),
            point,
          ],
          { encoding: 'utf8', timeout: 30000 },
        );
        expect(child.status, child.stderr).toBe(79);
        const result = await recoverArtifactCollection(dataDir, 'resume');
        expect(result).toMatchObject(
          point === 'complete'
            ? { outcome: 'NO_PENDING_COLLECTION' }
            : { outcome: 'COLLECTED', artifacts: 1 },
        );
        expect(existsSync(join(dataDir, 'artifacts', candidate.hash))).toBe(false);
        expect(existsSync(join(dataDir, 'artifact-gc-journal.json'))).toBe(false);
        expect(readFileSync(join(directory, 'backup', 'artifacts', candidate.hash), 'utf8')).toBe(
          'verified orphan',
        );
        expect(await recoverArtifactCollection(dataDir, 'resume')).toEqual({
          outcome: 'NO_PENDING_COLLECTION',
        });
      } finally {
        if (
          dirname(directory) !== resolve(tmpdir()) ||
          !basename(directory).startsWith('horae-gc-crash-')
        )
          throw Error('UNSAFE_CLEANUP');
        rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }
    },
  );
  it('refuses changed authority roots on resume and rolls bytes back without overwriting the new authority', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'horae-gc-crash-')),
      dataDir = join(directory, 'data');
    try {
      const store = new Store(dataDir),
        artifacts = new ArtifactStore(dataDir);
      const candidate = artifacts.put('must return after authority changes'),
        plan = planArtifactRetention(store, artifacts);
      artifacts.close();
      store.close();
      const child = spawnSync(
        process.execPath,
        [
          resolve('tests/fixtures/gc-crash-worker.mjs'),
          dataDir,
          plan.stamp,
          join(directory, 'backup'),
          'quarantine',
        ],
        { encoding: 'utf8', timeout: 30000 },
      );
      expect(child.status, child.stderr).toBe(79);
      // Deliberate privileged fault: a connection that impersonates the new writer version.
      // Ordinary Store/old application connections cannot cross the journal fence.
      const raw = new Database(join(dataDir, 'horae.db'));
      try {
        raw.function('horae_writer_version', () => CURRENT_SCHEMA_VERSION);
        raw
          .prepare(
            "INSERT INTO metadata VALUES ('memory-catalog-revision','17') ON CONFLICT(key) DO UPDATE SET json='17'",
          )
          .run();
      } finally {
        raw.close();
      }
      await expect(recoverArtifactCollection(dataDir, 'resume')).rejects.toThrow(
        'GC_ROOTS_CHANGED',
      );
      expect(existsSync(join(dataDir, 'artifact-gc-journal.json'))).toBe(true);
      expect(await recoverArtifactCollection(dataDir, 'rollback')).toMatchObject({
        outcome: 'ROLLED_BACK',
      });
      const reopened = new Store(dataDir),
        reader = new ArtifactStore(dataDir, { readOnly: true });
      try {
        expect(reopened.memoryCatalogRevision()).toBe(17);
        expect(reader.read(candidate.hash).toString()).toBe('must return after authority changes');
      } finally {
        reader.close();
        reopened.close();
      }
    } finally {
      if (
        dirname(directory) !== resolve(tmpdir()) ||
        !basename(directory).startsWith('horae-gc-crash-')
      )
        throw Error('UNSAFE_CLEANUP');
      rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
  it.each(['backup', 'journal'] as const)(
    'keeps the fence when the %s changes, then recovers after the original control evidence is restored',
    async (fault) => {
      const directory = mkdtempSync(join(tmpdir(), 'horae-gc-crash-')),
        dataDir = join(directory, 'data');
      try {
        const store = new Store(dataDir),
          artifacts = new ArtifactStore(dataDir);
        const candidate = artifacts.put('recovery requires intact control evidence'),
          plan = planArtifactRetention(store, artifacts);
        artifacts.close();
        store.close();
        const backupDir = join(directory, 'backup');
        const child = spawnSync(
          process.execPath,
          [
            resolve('tests/fixtures/gc-crash-worker.mjs'),
            dataDir,
            plan.stamp,
            backupDir,
            'quarantine',
          ],
          { encoding: 'utf8', timeout: 30000 },
        );
        expect(child.status, child.stderr).toBe(79);
        const control =
          fault === 'backup'
            ? join(backupDir, 'backup-manifest.json')
            : join(dataDir, 'artifact-gc-journal.json');
        const original = readFileSync(control),
          changed = JSON.parse(original.toString());
        if (fault === 'backup') changed.databaseSha256 = '0'.repeat(64);
        else changed.version = 99;
        writeFileSync(control, JSON.stringify(changed));
        await expect(recoverArtifactCollection(dataDir, 'resume')).rejects.toThrow();
        expect(existsSync(join(dataDir, 'artifact-gc-journal.json'))).toBe(true);
        expect(() => new Store(dataDir)).toThrow('GC_RECOVERY');
        expect(readFileSync(join(backupDir, 'artifacts', candidate.hash), 'utf8')).toBe(
          'recovery requires intact control evidence',
        );
        writeFileSync(control, original);
        expect(await recoverArtifactCollection(dataDir, 'rollback')).toMatchObject({
          outcome: 'ROLLED_BACK',
        });
        expect(readFileSync(join(dataDir, 'artifacts', candidate.hash), 'utf8')).toBe(
          'recovery requires intact control evidence',
        );
      } finally {
        if (
          dirname(directory) !== resolve(tmpdir()) ||
          !basename(directory).startsWith('horae-gc-crash-')
        )
          throw Error('UNSAFE_CLEANUP');
        rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }
    },
  );
});
