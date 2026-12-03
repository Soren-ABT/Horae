import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, renameSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';
import { threadId } from 'node:worker_threads';
import { z } from 'zod';
import { ensureDirectory, rejectLinkedFile, syncDirectory } from '../../storage/src/files.js';
import { durablePublicationFile } from './publication-types.js';

const context = randomUUID();
const claims = () => ensureDirectory(join(tmpdir(), 'horae-workspace-publication-claims-v1'));
const ClaimSchema = z.strictObject({
  version: z.literal(1),
  nonce: z.string().uuid(),
  context: z.string().uuid(),
  id: z.string().regex(/^[a-f0-9]{64}$/),
  dataDir: z.string().min(1).max(4096),
  journalPath: z.string().min(1).max(4096),
  roots: z.array(z.string().min(1).max(4096)).min(1).max(16),
  pid: z.number().int().positive(),
  threadId: z.number().int().nonnegative(),
  retired: z.boolean(),
});
type Claim = z.infer<typeof ClaimSchema>;
export interface PublicationClaim {
  file: string;
  nonce: string;
  id: string;
}
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}
function overlaps(a: string, b: string): boolean {
  const within = (root: string, target: string) => {
    const rel = relative(root, target);
    return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
  };
  return within(a, b) || within(b, a);
}
/** Staging JSON has never authorized a file effect; reap only a proven-dead writer. */
export function reapDeadPublicationTemps(directory: string, exitedThreadId?: number): void {
  if (!existsSync(directory)) return;
  ensureDirectory(directory);
  for (const name of readdirSync(directory)) {
    const match = /^([a-f0-9]{64}\.json)\.([0-9]+)-([0-9]+)-[a-f0-9-]+\.tmp$/.exec(name);
    if (!match) continue;
    const pid = Number(match[2]),
      tid = Number(match[3]);
    if (alive(pid) && !(pid === process.pid && tid === exitedThreadId)) continue;
    const file = join(directory, name);
    rejectLinkedFile(file);
    unlinkSync(file);
  }
  syncDirectory(directory);
}
function loadClaim(file: string): Claim {
  rejectLinkedFile(file);
  const bytes = readFileSync(file);
  if (bytes.length > 128 * 1024) throw new Error('PUBLICATION_CLAIM_TOO_LARGE');
  const claim = ClaimSchema.parse(JSON.parse(bytes.toString('utf8')));
  if (file !== join(claims(), claim.nonce + '.json')) throw new Error('PUBLICATION_CLAIM_MISMATCH');
  return claim;
}
function existingClaims(): Array<{ file: string; value: Claim }> {
  return readdirSync(claims())
    .filter((name) => name.endsWith('.json'))
    .map((name) => {
      const file = join(claims(), name);
      try {
        return { file, value: loadClaim(file) };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw error;
      }
    })
    .filter((entry): entry is { file: string; value: Claim } => entry !== null);
}
/** Publish a complete claim before scanning: overlapping simultaneous contenders may both refuse. */
export function acquirePublicationClaim(
  dataDir: string,
  journalPath: string,
  id: string,
  roots: string[],
): PublicationClaim {
  const own = existingClaims().find(
    (entry) =>
      entry.value.id === id && entry.value.dataDir === dataDir && entry.value.context === context,
  );
  const nonce = own?.value.nonce ?? randomUUID(),
    file = join(claims(), nonce + '.json');
  if (!own) {
    const value = ClaimSchema.parse({
      version: 1,
      nonce,
      context,
      id,
      dataDir,
      journalPath,
      roots,
      pid: process.pid,
      threadId,
      retired: false,
    });
    const temp = file + '.prepare';
    durablePublicationFile(temp, value);
    renameSync(temp, file);
    syncDirectory(claims());
  }
  try {
    for (const other of existingClaims()) {
      if (other.file === file) continue;
      const stale = other.value.retired || !alive(other.value.pid);
      // A process can die before writing its journal or after removing it. Neither changed bytes remain.
      if (stale && !existsSync(other.value.journalPath)) {
        unlinkSync(other.file);
        continue;
      }
      if (other.value.id === id && other.value.dataDir === dataDir && stale) continue;
      if (roots.some((root) => other.value.roots.some((otherRoot) => overlaps(root, otherRoot))))
        throw new Error(stale ? 'PUBLICATION_RECOVERY_REQUIRED' : 'PUBLICATION_ROOT_BUSY');
    }
    // Recovery replaces only dead exact-journal claims after its own claim fenced every contender.
    for (const other of existingClaims())
      if (
        other.file !== file &&
        other.value.id === id &&
        other.value.dataDir === dataDir &&
        (other.value.retired || !alive(other.value.pid))
      )
        unlinkSync(other.file);
    return { file, nonce, id };
  } catch (error) {
    if (!own) unlinkSync(file);
    throw error;
  }
}
export function assertPublicationClaim(claim: PublicationClaim): void {
  const actual = loadClaim(claim.file);
  if (actual.nonce !== claim.nonce || actual.id !== claim.id || actual.context !== context)
    throw new Error('PUBLICATION_CLAIM_LOST');
}
export function releasePublicationClaim(claim: PublicationClaim): void {
  assertPublicationClaim(claim);
  unlinkSync(claim.file);
  syncDirectory(claims());
}
/** A durable terminal journal proves no further file writes are permitted for this intent. */
export function releaseCompletedPublicationClaims(dataDir: string, id: string): void {
  for (const entry of existingClaims())
    if (entry.value.id === id && entry.value.dataDir === dataDir) {
      if (entry.value.context !== context && !entry.value.retired && alive(entry.value.pid))
        throw new Error('PUBLICATION_ROOT_BUSY');
      unlinkSync(entry.file);
    }
  syncDirectory(claims());
}
/** Only a supervisor that observed the exact Worker exit may release that thread's abandoned claim. */
export function reapExitedThreadPublicationClaims(exitedThreadId: number): void {
  if (!Number.isSafeInteger(exitedThreadId) || exitedThreadId <= 0 || exitedThreadId === threadId)
    throw new Error('INVALID_EXITED_WORKER_ID');
  for (const entry of existingClaims())
    if (entry.value.pid === process.pid && entry.value.threadId === exitedThreadId) {
      if (
        entry.value.journalPath !==
          join(entry.value.dataDir, 'workspace-publications', entry.value.id + '.json') ||
        basename(entry.value.journalPath) !== entry.value.id + '.json'
      )
        throw new Error('PUBLICATION_CLAIM_MISMATCH');
      reapDeadPublicationTemps(dirname(entry.value.journalPath), exitedThreadId);
      // Retain the shared-root fence until the exact journal is recovered. Another dataDir
      // must not publish into this directory merely because its old Worker exited.
      durablePublicationFile(entry.file, { ...entry.value, retired: true }, true);
    }
  syncDirectory(claims());
}
