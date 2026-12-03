import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  fsyncSync,
  fstatSync,
  linkSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { ensureDirectory, syncDirectory } from './files.js';
import {
  registerDataProducer,
  assertDataPublicationAllowed,
  isOfflineMaintenanceOwner,
} from './maintenance.js';

export interface ArtifactReference {
  hash: string;
  size: number;
}
export interface ArtifactPruneResult {
  /** Artifacts actually unlinked; `0` for a dry run. */
  removed: number;
  /** Artifacts that match the delete predicate, removed or not. */
  candidates: number;
  /** Bytes held by the candidates. */
  bytes: number;
  /** Distinct live hashes the caller declared as referenced. */
  retained: number;
}
export const MAX_ARTIFACT_BYTES = 64 * 1024 * 1024;
export const ARTIFACT_HASH = /^[a-f0-9]{64}$/;

/** Immutable, bounded G0 artifacts. No caller-supplied pathname is accepted. */
export class ArtifactStore {
  readonly directory: string;
  private readonly dataDir: string;
  private releaseProducer: (() => void) | undefined;
  private closed = false;
  private readonly readOnly: boolean;

  constructor(dataDir: string, options: { readOnly?: boolean } = {}) {
    this.readOnly = options.readOnly === true;
    if (this.readOnly) {
      const stat = lstatSync(dataDir);
      if (!stat.isDirectory() || stat.isSymbolicLink())
        throw new Error('UNSAFE_ARTIFACT_DIRECTORY');
    }
    this.dataDir = ensureDirectory(dataDir);
    if (!this.readOnly) this.releaseProducer = registerDataProducer(this.dataDir);
    try {
      if (this.readOnly) {
        const stat = lstatSync(join(this.dataDir, 'artifacts'));
        if (!stat.isDirectory() || stat.isSymbolicLink())
          throw new Error('UNSAFE_ARTIFACT_DIRECTORY');
      }
      this.directory = ensureDirectory(join(this.dataDir, 'artifacts'));
    } catch (error) {
      this.releaseProducer?.();
      throw error;
    }
  }

  pathFor(hash: string): string {
    if (!ARTIFACT_HASH.test(hash)) throw new Error('INVALID_ARTIFACT_HASH');
    return join(this.directory, hash);
  }

  put(content: string | Uint8Array): ArtifactReference {
    if (this.closed) throw new Error('ARTIFACT_STORE_CLOSED');
    if (this.readOnly) throw new Error('READ_ONLY_ARTIFACT_STORE');
    assertDataPublicationAllowed(this.dataDir);
    const size =
      typeof content === 'string' ? Buffer.byteLength(content, 'utf8') : content.byteLength;
    if (size > MAX_ARTIFACT_BYTES) throw new Error('ARTIFACT_TOO_LARGE');
    const bytes = typeof content === 'string' ? Buffer.from(content, 'utf8') : Buffer.from(content);
    ensureDirectory(this.directory);
    const hash = createHash('sha256').update(bytes).digest('hex');
    const target = this.pathFor(hash);
    if (lstatSync(target, { throwIfNoEntry: false })) {
      this.read(hash);
      return { hash, size: bytes.length };
    }
    const temporary = join(this.directory, `.tmp-${randomUUID()}`);
    const fd = openSync(temporary, 'wx', 0o600);
    try {
      try {
        writeFileSync(fd, bytes);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      try {
        // Hard-link publication is atomic and fails if the immutable target exists.
        linkSync(temporary, target);
        syncDirectory(this.directory);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
      // Never accept an existing corrupt target as a successful deduplication.
      this.read(hash);
    } finally {
      unlinkSync(temporary);
    }
    return { hash, size: bytes.length };
  }

  read(hash: string, maxBytes = MAX_ARTIFACT_BYTES): Buffer {
    return this.verifiedRange(hash, 0, maxBytes, maxBytes).bytes;
  }

  /** Verify the whole original, retaining only the requested byte range. */
  readRange(hash: string, offset: number, maxBytes: number): { bytes: Buffer; size: number } {
    return this.verifiedRange(hash, offset, maxBytes, MAX_ARTIFACT_BYTES);
  }

  private verifiedRange(hash: string, offset: number, maxBytes: number, sourceLimit: number) {
    if (this.closed) throw new Error('ARTIFACT_STORE_CLOSED');
    if (
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      !Number.isSafeInteger(maxBytes) ||
      maxBytes < 0 ||
      maxBytes > MAX_ARTIFACT_BYTES
    )
      throw new Error('INVALID_ARTIFACT_READ_LIMIT');
    ensureDirectory(this.directory);
    const path = this.pathFor(hash);
    const stat = lstatSync(path);
    if (stat.isSymbolicLink() || !stat.isFile()) throw new Error('UNSAFE_ARTIFACT');
    const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const opened = fstatSync(fd);
      if (!opened.isFile() || opened.size > sourceLimit)
        throw new Error('ARTIFACT_TOO_LARGE_OR_INVALID');
      if (offset > opened.size) throw new Error('INVALID_ARTIFACT_READ_OFFSET');
      const size = opened.size;
      const length = Math.min(maxBytes, size - offset);
      const whole = length === size;
      // Keep a single allocation for ordinary full reads and one sentinel byte for growth.
      const retained = Buffer.alloc(length + Number(whole));
      const buffer = whole ? retained : Buffer.allocUnsafe(Math.min(65536, size + 1));
      const digest = createHash('sha256');
      let at = 0;
      while (at <= size) {
        const start = whole ? at : 0;
        const count = readSync(
          fd,
          buffer,
          start,
          Math.min(buffer.length - start, size + 1 - at),
          null,
        );
        if (count === 0) break;
        if (at + count > size) throw new Error('ARTIFACT_TOO_LARGE_OR_INVALID');
        digest.update(buffer.subarray(start, start + count));
        if (!whole) {
          const from = Math.max(at, offset),
            until = Math.min(at + count, offset + length);
          if (from < until) buffer.copy(retained, from - offset, from - at, until - at);
        }
        at += count;
      }
      if (at !== size) throw new Error('ARTIFACT_TOO_LARGE_OR_INVALID');
      if (digest.digest('hex') !== hash) throw new Error(`ARTIFACT_CORRUPT: ${hash}`);
      return { bytes: retained.subarray(0, length), size };
    } finally {
      closeSync(fd);
    }
  }

  has(hash: string): boolean {
    try {
      this.read(hash);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      // A corrupt or unsafe artifact is an error, not an innocent cache miss.
      throw error;
    }
  }

  /**
   * Delete every artifact whose hash is not in `keep`.
   *
   * Callers must pass the complete live reference set: this method cannot see
   * `records`, so an under-specified `keep` destroys evidence. `dryRun` reports
   * what would be deleted without touching the directory, which is what the
   * storage page shows before the user confirms.
   */
  prune(keep: Iterable<string>, options: { dryRun?: boolean } = {}): ArtifactPruneResult {
    if (this.closed) throw new Error('ARTIFACT_STORE_CLOSED');
    const retained = new Set<string>();
    for (const hash of keep) {
      if (!ARTIFACT_HASH.test(hash)) throw new Error('INVALID_ARTIFACT_HASH');
      retained.add(hash);
    }
    if (options.dryRun !== true) {
      if (this.readOnly) throw new Error('READ_ONLY_ARTIFACT_STORE');
      if (!isOfflineMaintenanceOwner(this.dataDir))
        throw new Error('PRUNE_REQUIRES_OFFLINE_MAINTENANCE');
    }
    ensureDirectory(this.directory);
    const orphans: string[] = [];
    let bytes = 0;
    for (const name of readdirSync(this.directory).sort()) {
      if (name.startsWith('.tmp-')) continue;
      if (!ARTIFACT_HASH.test(name)) throw new Error(`UNEXPECTED_ARTIFACT_ENTRY: ${name}`);
      if (retained.has(name)) continue;
      const stat = lstatSync(join(this.directory, name));
      // A symlink is never an artifact this store wrote; refuse rather than unlink blindly.
      if (!stat.isFile()) throw new Error(`UNSAFE_ARTIFACT: ${name}`);
      orphans.push(name);
      bytes += stat.size;
    }
    let removed = 0;
    if (options.dryRun !== true) {
      for (const name of orphans) {
        unlinkSync(join(this.directory, name));
        removed += 1;
      }
      if (removed > 0) syncDirectory(this.directory);
    }
    return { removed, candidates: orphans.length, bytes, retained: retained.size };
  }
  close(): void {
    if (!this.closed) {
      this.closed = true;
      this.releaseProducer?.();
    }
  }
}
