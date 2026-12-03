import { randomUUID } from 'node:crypto';
import {
  existsSync,
  openSync,
  writeFileSync,
  fsyncSync,
  closeSync,
  renameSync,
  readdirSync,
  unlinkSync,
  rmdirSync,
  copyFileSync,
  constants,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import {
  Store,
  ArtifactStore,
  verifyBackup,
  withOfflineMaintenance,
} from '../../storage/src/index.js';
import { ensureDirectory, rejectLinkedFile, syncDirectory } from '../../storage/src/files.js';
import { GC_JOURNAL } from '../../storage/src/maintenance.js';
import { fileSha256 } from '../../storage/src/file-digest.js';
import { artifactRetentionRootStamp, planArtifactRetention } from './artifact-retention.js';

const Hash = z.string().regex(/^[a-f0-9]{64}$/);
const Journal = z.strictObject({
  version: z.literal(1),
  id: z.string().uuid(),
  dataDir: z.string(),
  rootStamp: Hash,
  planStamp: Hash,
  backupDir: z.string(),
  databaseSha256: Hash,
  phase: z.enum(['QUARANTINE', 'PURGE']),
  candidates: z.array(z.strictObject({ hash: Hash, bytes: z.number().int().nonnegative() })),
});
type CollectionJournal = z.infer<typeof Journal>;
export interface CollectionResult {
  id: string;
  outcome: 'COLLECTED' | 'ROLLED_BACK';
  artifacts: number;
  bytes: number;
  backupDir: string;
}
export type CollectionRecoveryResult = CollectionResult | { outcome: 'NO_PENDING_COLLECTION' };
function journalPath(dataDir: string) {
  return join(dataDir, GC_JOURNAL);
}
function saveJournal(dataDir: string, journal: CollectionJournal): void {
  const path = journalPath(dataDir),
    temporary = path + '.next';
  if (existsSync(temporary)) {
    rejectLinkedFile(temporary);
    unlinkSync(temporary);
  }
  const fd = openSync(temporary, 'wx', 0o600);
  try {
    writeFileSync(fd, JSON.stringify(journal));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temporary, path);
  syncDirectory(dataDir);
}
function loadJournal(dataDir: string): CollectionJournal {
  const path = journalPath(dataDir);
  rejectLinkedFile(path);
  const value = Journal.parse(JSON.parse(requireText(path)));
  if (
    resolve(value.dataDir) !== resolve(dataDir) ||
    new Set(value.candidates.map((x) => x.hash)).size !== value.candidates.length
  )
    throw new Error('GC_JOURNAL_MISMATCH');
  return value;
}
// Read the small, versioned control record independently of any artifact address.
import { readFileSync } from 'node:fs';
function requireText(path: string): string {
  return readFileSync(path, 'utf8');
}
function quarantine(dataDir: string, journal: CollectionJournal): string {
  return ensureDirectory(join(dataDir, 'artifact-gc-quarantine', journal.id));
}
function verifyCandidate(path: string, hash: string): void {
  rejectLinkedFile(path);
  if (fileSha256(path) !== hash) throw new Error('GC_CANDIDATE_CHANGED');
}
function backupFor(journal: CollectionJournal) {
  const backup = verifyBackup(journal.backupDir);
  if (backup.databaseHash !== journal.databaseSha256) throw new Error('GC_BACKUP_CHANGED');
  const manifest = new Map(backup.artifacts.map((item) => [item.hash, item.size]));
  for (const candidate of journal.candidates)
    if (manifest.get(candidate.hash) !== candidate.bytes) throw new Error('GC_BACKUP_INCOMPLETE');
  return backup;
}
function noLiveOwner(store: Store): void {
  const row = store.db.prepare("SELECT json FROM metadata WHERE key='writer-owner'").get() as
    { json: string } | undefined;
  if (!row) return;
  const owner = z
    .strictObject({
      ownerId: z.string().nullable(),
      epoch: z.number().int(),
      expiresAt: z.number().int(),
    })
    .parse(JSON.parse(row.json));
  if (owner.ownerId !== null && owner.expiresAt > Date.now())
    throw new Error('GC_REQUIRES_STOPPED_OWNER');
}
function noUnjournaledQuarantine(dataDir: string): void {
  const folder = join(dataDir, 'artifact-gc-quarantine');
  if (existsSync(folder) && readdirSync(ensureDirectory(folder)).length)
    throw new Error('GC_UNJOURNALED_QUARANTINE');
}
function finish(
  dataDir: string,
  journal: CollectionJournal,
  folder: string,
  outcome: CollectionResult['outcome'],
): CollectionResult {
  if (readdirSync(folder).length) throw new Error('GC_QUARANTINE_NOT_EMPTY');
  rmdirSync(folder);
  unlinkSync(journalPath(dataDir));
  syncDirectory(dataDir);
  return {
    id: journal.id,
    outcome,
    artifacts: journal.candidates.length,
    bytes: journal.candidates.reduce((sum, item) => sum + item.bytes, 0),
    backupDir: journal.backupDir,
  };
}
function resume(
  store: Store,
  artifacts: ArtifactStore,
  journal: CollectionJournal,
): CollectionResult {
  backupFor(journal);
  if (artifactRetentionRootStamp(store) !== journal.rootStamp) throw new Error('GC_ROOTS_CHANGED');
  const plan = planArtifactRetention(store, artifacts);
  if (plan.status !== 'READY') throw new Error('GC_REFERENCE_GRAPH_BLOCKED');
  const keep = new Set(plan.retained.map((item) => item.hash));
  if (journal.candidates.some((item) => keep.has(item.hash)))
    throw new Error('GC_CANDIDATE_NOW_REFERENCED');
  const folder = quarantine(store.dataDir, journal);
  for (const item of journal.candidates) {
    const source = artifacts.pathFor(item.hash),
      target = join(folder, item.hash);
    if (existsSync(target)) {
      verifyCandidate(target, item.hash);
      if (existsSync(source)) throw new Error('GC_STATE_CONFLICT');
    } else if (existsSync(source)) {
      verifyCandidate(source, item.hash);
      renameSync(source, target);
    } else if (journal.phase !== 'PURGE') throw new Error('GC_CANDIDATE_MISSING');
  }
  syncDirectory(artifacts.directory);
  syncDirectory(folder);
  journal.phase = 'PURGE';
  saveJournal(store.dataDir, journal);
  for (const item of journal.candidates) {
    const path = join(folder, item.hash);
    if (existsSync(path)) {
      verifyCandidate(path, item.hash);
      unlinkSync(path);
    }
  }
  syncDirectory(folder);
  return finish(store.dataDir, journal, folder, 'COLLECTED');
}
/** Offline only: backup and exact re-plan are mandatory; the preview alone never grants deletion. */
export async function collectArtifacts(input: {
  dataDir: string;
  expectedStamp: string;
  backupDir: string;
}): Promise<CollectionResult> {
  return withOfflineMaintenance(input.dataDir, async () => {
    const store = new Store(input.dataDir, { requireCurrentSchema: true });
    let artifacts: ArtifactStore | undefined;
    try {
      artifacts = new ArtifactStore(input.dataDir, { readOnly: true });
      noLiveOwner(store);
      if (existsSync(journalPath(store.dataDir))) throw new Error('ARTIFACT_GC_RECOVERY_REQUIRED');
      noUnjournaledQuarantine(store.dataDir);
      const plan = planArtifactRetention(store, artifacts);
      if (plan.status !== 'READY' || plan.stamp !== input.expectedStamp)
        throw new Error('GC_PLAN_STALE_OR_BLOCKED');
      await store.backup(input.backupDir);
      const backup = verifyBackup(input.backupDir);
      const current = planArtifactRetention(store, artifacts);
      if (current.status !== 'READY' || current.stamp !== plan.stamp)
        throw new Error('GC_PLAN_CHANGED_DURING_BACKUP');
      const journal: CollectionJournal = {
        version: 1,
        id: randomUUID(),
        dataDir: store.dataDir,
        rootStamp: artifactRetentionRootStamp(store),
        planStamp: plan.stamp,
        backupDir: backup.directory,
        databaseSha256: backup.databaseHash,
        phase: 'QUARANTINE',
        candidates: plan.orphanCandidates,
      };
      saveJournal(store.dataDir, journal);
      return resume(store, artifacts, journal);
    } finally {
      artifacts?.close();
      store.close();
    }
  });
}
/** Normal writers stay blocked until the durable journal is resolved explicitly. */
export async function recoverArtifactCollection(
  dataDir: string,
  decision: 'resume' | 'rollback',
): Promise<CollectionRecoveryResult> {
  if (decision !== 'resume' && decision !== 'rollback')
    throw new Error('INVALID_GC_RECOVERY_DECISION');
  return withOfflineMaintenance(dataDir, () => {
    const store = new Store(dataDir, { requireCurrentSchema: true });
    let artifacts: ArtifactStore | undefined;
    try {
      artifacts = new ArtifactStore(dataDir, { readOnly: true });
      noLiveOwner(store);
      if (!existsSync(journalPath(store.dataDir))) {
        noUnjournaledQuarantine(store.dataDir);
        return { outcome: 'NO_PENDING_COLLECTION' };
      }
      const journal = loadJournal(store.dataDir);
      if (decision === 'resume') return resume(store, artifacts, journal);
      const backup = backupFor(journal),
        folder = quarantine(store.dataDir, journal);
      for (const item of journal.candidates) {
        const source = join(folder, item.hash),
          target = artifacts.pathFor(item.hash);
        if (existsSync(target)) verifyCandidate(target, item.hash);
        else {
          const original = existsSync(source)
            ? source
            : join(backup.directory, 'artifacts', item.hash);
          verifyCandidate(original, item.hash);
          copyFileSync(original, target, constants.COPYFILE_EXCL);
          const fd = openSync(target, 'r+');
          try {
            fsyncSync(fd);
          } finally {
            closeSync(fd);
          }
        }
        if (existsSync(source)) {
          verifyCandidate(source, item.hash);
          unlinkSync(source);
        }
      }
      syncDirectory(artifacts.directory);
      return finish(store.dataDir, journal, folder, 'ROLLED_BACK');
    } finally {
      artifacts?.close();
      store.close();
    }
  });
}
