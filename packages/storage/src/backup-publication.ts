import { randomUUID } from 'node:crypto';
import {
  closeSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readdirSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { setImmediate as yieldEventLoop } from 'node:timers/promises';
import type Database from 'better-sqlite3';
import { ARTIFACT_HASH } from './artifacts.js';
import { syncDirectory } from './files.js';

/** Independent profiles can target the same directory before SQLite creates its first file. */
export function reserveBackupDestination(directory: string): () => void {
  const name = '.horae-backup-in-progress';
  const lock = join(directory, name);
  try {
    mkdirSync(lock, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST')
      throw new Error('BACKUP_DESTINATION_NOT_EMPTY');
    throw error;
  }
  const release = () => rmdirSync(lock);
  try {
    if (readdirSync(directory).some((entry) => entry !== name))
      throw new Error('BACKUP_DESTINATION_NOT_EMPTY');
    return release;
  } catch (error) {
    release();
    throw error;
  }
}

/** Check the two task ledgers that own artifact receipts without hydrating complete task views. */
export async function assertBackupReferences(
  database: Database.Database,
  copied: ReadonlySet<string>,
  assertOwner: () => void,
): Promise<void> {
  const pageSize = 512;
  const page = database.prepare<[string, string, number], { id: string; hash: string | null }>(`
    SELECT r.id, json_extract(r.json, '$.artifactHash') AS hash FROM records r
    WHERE r.kind = ? AND r.id >= ? AND EXISTS (
      SELECT 1 FROM records t WHERE t.kind = 'task' AND t.id = json_extract(r.json, '$.taskId')
    ) ORDER BY r.id LIMIT ?`);
  for (const kind of ['operation', 'evidence']) {
    let start = '';
    for (;;) {
      const rows = page.all(kind, start, pageSize + 1);
      for (const { hash } of rows.slice(0, pageSize)) {
        if (kind === 'operation' && !hash) continue;
        if (typeof hash !== 'string' || !ARTIFACT_HASH.test(hash))
          throw new Error('INVALID_ARTIFACT_HASH');
        if (!copied.has(hash)) throw new Error(`ARTIFACT_MISSING: ${hash}`);
      }
      const next = rows[pageSize];
      if (!next) break;
      start = next.id;
      await yieldEventLoop();
      assertOwner();
    }
  }
}

/** A reader can only observe the completed manifest. Concurrent publication cannot replace it. */
export function publishBackupManifest(
  directory: string,
  manifest: unknown,
  assertOwner: () => void,
): void {
  const temporary = join(directory, `.tmp-manifest-${randomUUID()}`);
  const fd = openSync(temporary, 'wx', 0o600);
  try {
    try {
      writeFileSync(fd, JSON.stringify(manifest, null, 2) + '\n');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    assertOwner();
    linkSync(temporary, join(directory, 'backup-manifest.json'));
  } finally {
    unlinkSync(temporary);
  }
  syncDirectory(directory);
}
