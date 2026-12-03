import { it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { ArtifactStore, Store, verifyBackup } from '../packages/storage/src/index.js';

it('runs the real CLI preview, verified unlink and idempotent recovery while preview leaves authority bytes unchanged', () => {
  const directory = mkdtempSync(join(tmpdir(), 'horae-gc-cli-')),
    dataDir = join(directory, 'data');
  const execute = (args: string[]) => {
    const result = spawnSync(
      process.execPath,
      [resolve('tools/artifact-collection.mjs'), '--data-dir', dataDir, ...args],
      { encoding: 'utf8', timeout: 30000 },
    );
    expect(result.status, result.stderr).toBe(0);
    return JSON.parse(result.stdout);
  };
  try {
    const store = new Store(dataDir),
      artifacts = new ArtifactStore(dataDir);
    const orphan = artifacts.put('orphan disposed through the actual public CLI');
    artifacts.close();
    store.close();
    const database = join(dataDir, 'horae.db'),
      checksum = () => createHash('sha256').update(readFileSync(database)).digest('hex');
    const before = checksum(),
      preview = execute([]);
    expect(preview).toMatchObject({ status: 'READY', canDelete: false });
    expect(preview.orphanCandidates).toEqual([{ hash: orphan.hash, bytes: orphan.size }]);
    expect(checksum()).toBe(before);
    const backupDir = join(directory, 'backup');
    expect(execute(['--execute', preview.stamp, '--backup-dir', backupDir])).toMatchObject({
      outcome: 'COLLECTED',
      artifacts: 1,
      bytes: orphan.size,
    });
    expect(verifyBackup(backupDir).artifacts).toContainEqual(orphan);
    expect(execute(['--recover', 'resume'])).toEqual({ outcome: 'NO_PENDING_COLLECTION' });
    expect(execute([]).orphanCandidates).toEqual([]);
    const reader = new ArtifactStore(dataDir, { readOnly: true });
    expect(reader.has(orphan.hash)).toBe(false);
    reader.close();
  } finally {
    if (
      dirname(directory) !== resolve(tmpdir()) ||
      !basename(directory).startsWith('horae-gc-cli-')
    )
      throw Error('UNSAFE_CLEANUP');
    rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
