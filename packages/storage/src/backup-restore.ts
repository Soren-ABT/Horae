import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { fileSha256 } from './file-digest.js';
import {
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { ArtifactStore, ARTIFACT_HASH, MAX_ARTIFACT_BYTES } from './artifacts.js';
import { ensureDirectory, rejectLinkedFile, syncDirectory } from './files.js';
import { openStore } from './store.js';
import { assertWorkspacePublicationsSettled, withOfflineMaintenance } from './maintenance.js';
import { upgradeBackupMarker, upgradeProfileIdentity } from './upgrade-backup-origin.js';
import { fenceRestoredWorkspaceRoots } from './workspace-root-authorization.js';
import { fenceRestoredIntegrations } from './restore-integrations.js';

export interface VerifiedBackup {
  directory: string;
  databasePath: string;
  /** Checksum of the verified copy; format2 persists it, neither format authenticates its source. */
  databaseHash: string;
  schemaVersion: number;
  artifacts: Array<{ hash: string; size: number }>;
}

function existingDirectory(path: string): string {
  const absolute = resolve(path);
  const stat = lstatSync(absolute);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('UNSAFE_BACKUP_DIRECTORY');
  return ensureDirectory(absolute);
}

function readManifest(path: string): {
  schemaVersion: number;
  artifacts: VerifiedBackup['artifacts'];
  databaseSha256?: string;
} {
  rejectLinkedFile(path);
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    throw new Error('BACKUP_INCOMPLETE_OR_INVALID_MANIFEST');
  }
  if (value === null || typeof value !== 'object') throw new Error('INVALID_BACKUP_MANIFEST');
  const manifest = value as Record<string, unknown>;
  if (
    (manifest.format !== 1 && manifest.format !== 2) ||
    typeof manifest.sqliteVersion !== 'string' ||
    !/^\d+\.\d+\.\d+$/.test(manifest.sqliteVersion) ||
    !Number.isSafeInteger(manifest.createdAt) ||
    (manifest.createdAt as number) < 0 ||
    !Number.isSafeInteger(manifest.schemaVersion) ||
    (manifest.schemaVersion as number) < 1 ||
    !Array.isArray(manifest.artifacts)
  )
    throw new Error('INVALID_BACKUP_MANIFEST');
  if (
    manifest.format === 2 &&
    (typeof manifest.databaseSha256 !== 'string' || !ARTIFACT_HASH.test(manifest.databaseSha256))
  )
    throw new Error('INVALID_BACKUP_DATABASE_HASH');
  const seen = new Set<string>();
  const artifacts = manifest.artifacts.map((raw: unknown) => {
    if (raw === null || typeof raw !== 'object') throw new Error('INVALID_BACKUP_ARTIFACT');
    const entry = raw as Record<string, unknown>;
    if (
      typeof entry.hash !== 'string' ||
      !ARTIFACT_HASH.test(entry.hash) ||
      seen.has(entry.hash) ||
      !Number.isSafeInteger(entry.size) ||
      (entry.size as number) < 0 ||
      (entry.size as number) > MAX_ARTIFACT_BYTES
    )
      throw new Error('INVALID_BACKUP_ARTIFACT');
    seen.add(entry.hash);
    return { hash: entry.hash, size: entry.size as number };
  });
  return {
    schemaVersion: manifest.schemaVersion as number,
    artifacts,
    ...(manifest.format === 2 ? { databaseSha256: manifest.databaseSha256 as string } : {}),
  };
}

/** Verify a completed, offline backup without opening it as a writable Store. */
export function verifyBackup(backupDir: string): VerifiedBackup {
  const directory = existingDirectory(backupDir);
  assertWorkspacePublicationsSettled(directory);
  const manifest = readManifest(join(directory, 'backup-manifest.json'));
  const databasePath = join(directory, 'horae.db');
  rejectLinkedFile(databasePath);
  for (const suffix of ['-wal', '-shm', '-journal'])
    if (existsSync(databasePath + suffix)) throw new Error('BACKUP_NOT_OFFLINE');
  const inspectedHash = inspectDatabase(databasePath, manifest.schemaVersion);
  if (manifest.databaseSha256 && manifest.databaseSha256 !== inspectedHash)
    throw new Error('BACKUP_DATABASE_HASH_MISMATCH');
  const artifactDirectory = existingDirectory(join(directory, 'artifacts'));
  const names = readdirSync(artifactDirectory).sort();
  const expected = manifest.artifacts.map((item) => item.hash).sort();
  if (names.length !== expected.length || names.some((name, index) => name !== expected[index]))
    throw new Error('BACKUP_ARTIFACT_SET_MISMATCH');
  const artifacts = new ArtifactStore(directory, { readOnly: true });
  for (const item of manifest.artifacts)
    if (artifacts.read(item.hash).length !== item.size)
      throw new Error('BACKUP_ARTIFACT_SIZE_MISMATCH');
  if (fileSha256(databasePath) !== inspectedHash)
    throw new Error('BACKUP_CHANGED_DURING_VERIFICATION');
  return {
    directory,
    databasePath,
    databaseHash: inspectedHash,
    schemaVersion: manifest.schemaVersion,
    artifacts: manifest.artifacts,
  };
}

function inspectDatabase(path: string, schemaVersion: number): string {
  // This SQLite build disables URI immutable mode. A readonly WAL-mode connection
  // can still create sidecars, so inspect a disposable disk copy rather than the backup.
  const directory = mkdtempSync(join(tmpdir(), 'horae-backup-check-'));
  try {
    const copy = join(directory, 'horae.db');
    copyFileSync(path, copy);
    const databaseHash = fileSha256(copy);
    const database = new Database(copy, { readonly: true, fileMustExist: true });
    try {
      if (database.pragma('user_version', { simple: true }) !== schemaVersion)
        throw new Error('BACKUP_SCHEMA_MISMATCH');
      if (database.pragma('quick_check', { simple: true }) !== 'ok')
        throw new Error('BACKUP_DATABASE_CORRUPT');
    } finally {
      database.close();
    }
    return databaseHash;
  } finally {
    if (
      dirname(directory) === resolve(tmpdir()) &&
      basename(directory).startsWith('horae-backup-check-')
    )
      rmSync(directory, { recursive: true, force: true });
  }
}

function inside(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return path === '' || (!isAbsolute(path) && path !== '..' && !path.startsWith(`..${sep}`));
}

function copyDurable(source: string, target: string): void {
  copyFileSync(source, target);
  const fd = openSync(target, 'r+');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * Restore into a new data directory while the application is stopped. The source
 * stays immutable; the current Store performs its normal migration before publication.
 * This does not replace a live data directory or reset its writer lease.
 */
export function restoreBackup(backupDir: string, destinationDir: string): VerifiedBackup {
  const source = verifyBackup(backupDir);
  const destination = resolve(destinationDir);
  if (inside(source.directory, destination)) throw new Error('RESTORE_DESTINATION_INSIDE_BACKUP');
  if (existsSync(destination)) throw new Error('RESTORE_DESTINATION_EXISTS');
  const parent = ensureDirectory(dirname(destination));
  const staging = ensureDirectory(join(parent, `.horae-restore-${randomUUID()}`));
  try {
    copyDurable(source.databasePath, join(staging, 'horae.db'));
    ensureDirectory(join(staging, 'artifacts'));
    for (const artifact of source.artifacts)
      copyDurable(
        join(source.directory, 'artifacts', artifact.hash),
        join(staging, 'artifacts', artifact.hash),
      );
    copyDurable(
      join(source.directory, 'backup-manifest.json'),
      join(staging, 'backup-manifest.json'),
    );
    const copied = verifyBackup(staging);
    if (copied.databaseHash !== source.databaseHash)
      throw new Error('BACKUP_CHANGED_DURING_RESTORE');
    // All normal version gates and transactional migrations apply to the new copy.
    const restored = openStore(staging);
    let schemaVersion: number;
    try {
      restored.transaction(() => {
        fenceRestoredWorkspaceRoots(restored);
        fenceRestoredIntegrations(restored);
      });
      schemaVersion = restored.db.pragma('user_version', { simple: true }) as number;
    } finally {
      restored.close();
    }
    // The restored directory is now live data, not an immutable backup. Retaining
    // its old completion marker would incorrectly certify subsequent business writes.
    rmSync(join(staging, 'backup-manifest.json'));
    syncDirectory(join(staging, 'artifacts'));
    syncDirectory(staging);
    const databaseHash = fileSha256(join(staging, 'horae.db'));
    if (existsSync(destination)) throw new Error('RESTORE_DESTINATION_EXISTS');
    renameSync(staging, destination);
    syncDirectory(parent);
    return {
      directory: destination,
      databasePath: join(destination, 'horae.db'),
      databaseHash,
      schemaVersion,
      artifacts: copied.artifacts,
    };
  } catch (error) {
    // Only this call's fresh sibling staging directory is removed; never source or destination.
    if (
      dirname(staging) === parent &&
      /^\.horae-restore-[a-f0-9-]+$/.test(relative(parent, staging))
    )
      rmSync(staging, { recursive: true, force: true });
    throw error;
  }
}

/** Same-profile rollback, after the application has exited. The vault stays at its original path. */
export async function restoreUpgradeBackup(backupDir: string, dataDir: string) {
  const destination = existingDirectory(dataDir);
  const source = verifyBackup(backupDir);
  const marker = join(source.directory, upgradeBackupMarker);
  rejectLinkedFile(marker);
  const origin = JSON.parse(readFileSync(marker, 'utf8')) as { format: number; profile: string };
  if (origin.format !== 1 || origin.profile !== upgradeProfileIdentity(destination))
    throw new Error('UPGRADE_BACKUP_PROFILE_MISMATCH');
  return withOfflineMaintenance(destination, () => {
    const databasePath = join(destination, 'horae.db');
    rejectLinkedFile(databasePath);
    const rollback = randomUUID();
    const temporary = join(destination, `.upgrade-restore-${rollback}`);
    const displaced = join(destination, `horae.db.before-restore-${rollback}`);
    try {
      // Restore missing originals before changing the authoritative database pointer.
      restoreUpgradeArtifacts(source, destination);
      copyDurable(source.databasePath, temporary);
      if (fileSha256(temporary) !== source.databaseHash)
        throw new Error('BACKUP_CHANGED_DURING_RESTORE');
      // Checkpoint the displaced DB using SQLite directly. This maintenance step must not run a schema migration.
      try {
        const current = new Database(databasePath, { fileMustExist: true, timeout: 0 });
        try {
          const mode = current.pragma('journal_mode = DELETE', { simple: true });
          if (mode !== 'delete') throw new Error('UPGRADE_DATABASE_BUSY');
        } finally {
          current.close();
        }
      } catch (error) {
        if (
          !['SQLITE_NOTADB', 'SQLITE_CORRUPT'].includes((error as NodeJS.ErrnoException).code ?? '')
        )
          throw error;
      }
      for (const suffix of ['-wal', '-shm', '-journal'])
        if (existsSync(databasePath + suffix)) throw new Error('UPGRADE_DATABASE_BUSY');
      copyDurable(databasePath, displaced);
      syncDirectory(destination);
      renameSync(temporary, databasePath);
      syncDirectory(destination);
      return {
        databasePath,
        displaced,
        schemaVersion: source.schemaVersion,
        artifactCount: source.artifacts.length,
      };
    } finally {
      if (existsSync(temporary)) rmSync(temporary);
    }
  });
}

function restoreUpgradeArtifacts(backup: VerifiedBackup, dataDir: string): void {
  const directory = ensureDirectory(join(dataDir, 'artifacts'));
  const staging = join(directory, `.tmp-upgrade-${randomUUID()}`);
  try {
    for (const { hash, size } of backup.artifacts) {
      const target = join(directory, hash);
      rejectLinkedFile(target);
      if (existsSync(target) && fileSha256(target) === hash) continue;
      const original = join(backup.directory, 'artifacts', hash);
      rejectLinkedFile(original);
      copyDurable(original, staging);
      if (lstatSync(staging).size !== size || fileSha256(staging) !== hash)
        throw new Error('BACKUP_CHANGED_DURING_RESTORE');
      renameSync(staging, target);
    }
    syncDirectory(directory);
  } finally {
    if (existsSync(staging)) rmSync(staging);
  }
}
