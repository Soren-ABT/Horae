import { writeFileSync, lstatSync } from 'node:fs';
import { resolve } from 'node:path';
import Database from 'better-sqlite3';
import { ArtifactStore, CURRENT_SCHEMA_VERSION } from '../dist/packages/storage/src/index.js';
import { ensureDirectory, rejectLinkedFile } from '../dist/packages/storage/src/files.js';
import { assertDataPublicationAllowed } from '../dist/packages/storage/src/maintenance.js';
import { planArtifactRetention } from '../dist/packages/kernel/src/artifact-retention.js';
import {
  collectArtifacts,
  recoverArtifactCollection,
} from '../dist/packages/kernel/src/artifact-collection.js';

const options = new Map();
for (let n = 2; n < process.argv.length; n += 2) {
  const key = process.argv[n],
    value = process.argv[n + 1];
  if (
    !['--data-dir', '--execute', '--backup-dir', '--recover', '--output'].includes(key) ||
    !value ||
    options.has(key)
  )
    throw Error(
      'Usage: --data-dir <stopped-data> [--execute <preview-stamp> --backup-dir <new-backup> | --recover resume|rollback] [--output <new-report>]',
    );
  options.set(key, value);
}
if (!options.has('--data-dir')) throw Error('DATA_DIRECTORY_REQUIRED');
if (options.has('--execute') && options.has('--recover'))
  throw Error('CONFLICTING_COLLECTION_ACTIONS');
const dataDir = resolve(options.get('--data-dir'));
let result;
if (options.has('--execute')) {
  if (!options.has('--backup-dir')) throw Error('NEW_BACKUP_DIRECTORY_REQUIRED');
  result = await collectArtifacts({
    dataDir,
    expectedStamp: options.get('--execute'),
    backupDir: resolve(options.get('--backup-dir')),
  });
} else if (options.has('--recover')) {
  const decision = options.get('--recover');
  if (!['resume', 'rollback'].includes(decision)) throw Error('INVALID_RECOVERY_DECISION');
  result = await recoverArtifactCollection(dataDir, decision);
} else {
  const stat = lstatSync(dataDir);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw Error('UNSAFE_DATA_DIRECTORY');
  const canonicalDir = ensureDirectory(dataDir),
    databasePath = resolve(canonicalDir, 'horae.db');
  assertDataPublicationAllowed(canonicalDir);
  for (const suffix of ['', '-wal', '-shm', '-journal']) rejectLinkedFile(databasePath + suffix);
  const db = new Database(databasePath, { readonly: true, fileMustExist: true });
  try {
    if (db.pragma('user_version', { simple: true }) !== CURRENT_SCHEMA_VERSION)
      throw Error('UPGRADE_APPLICATION_BEFORE_COLLECTION_PREVIEW');
    const artifacts = new ArtifactStore(canonicalDir, { readOnly: true });
    try {
      result = planArtifactRetention({ dataDir: canonicalDir, db }, artifacts);
    } finally {
      artifacts.close();
    }
  } finally {
    db.close();
  }
}
const json = JSON.stringify(result, null, 2) + '\n';
if (options.has('--output')) writeFileSync(resolve(options.get('--output')), json, { flag: 'wx' });
else process.stdout.write(json);
