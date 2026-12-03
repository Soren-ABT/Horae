import {
  closeSync,
  constants,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, parse, resolve } from 'node:path';

export function durableJson(file: string, value: unknown): void {
  const fd = openSync(file, 'wx', 0o600);
  try {
    try {
      writeFileSync(fd, JSON.stringify(value));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    unlinkSync(file);
    throw error;
  }
}

/** These checks prevent accidental junction traversal, not attacks by the same OS user. */
export function ensureDirectory(path: string): string {
  const absolute = resolve(path);
  // A native canonical path check resolves all ancestors in one operation. This is the
  // common path during repeated immutable artifact reads. Any alias gets the full walk.
  try {
    if (realpathSync.native(absolute) === absolute) {
      const stat = lstatSync(absolute);
      if (stat.isDirectory() && !stat.isSymbolicLink()) return absolute;
      throw new Error(`UNSAFE_DIRECTORY: ${absolute}`);
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'ELOOP') throw error;
  }
  const ancestors: string[] = [];
  let current = absolute;
  while (current !== parse(current).root) {
    ancestors.push(current);
    current = dirname(current);
  }
  for (const ancestor of ancestors.reverse()) {
    let stat = lstatSync(ancestor, { throwIfNoEntry: false });
    if (!stat) {
      try {
        mkdirSync(ancestor);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
      stat = lstatSync(ancestor);
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error(`UNSAFE_DIRECTORY: ${ancestor}`);
    }
  }
  return realpathSync.native(absolute);
}

export function rejectLinkedFile(path: string): void {
  let stat;
  try {
    stat = lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  if (stat.isSymbolicLink() || !stat.isFile()) throw new Error(`UNSAFE_FILE: ${path}`);
}

/**
 * Bytes and file count under one directory.
 *
 * Symbolic links are neither followed nor counted: a junction inside the data
 * directory would otherwise let a measurement report bytes it does not own, and
 * the number on a storage page is used to decide what to delete.
 */
export function directoryUsage(path: string): { bytes: number; files: number } {
  let bytes = 0;
  let files = 0;
  const pending = [resolve(path)];
  while (pending.length > 0) {
    const current = pending.pop()!;
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = join(current, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        pending.push(full);
        continue;
      }
      if (!entry.isFile()) continue;
      try {
        bytes += statSync(full).size;
        files += 1;
      } catch {
        // A file that vanished mid-walk cannot be measured; skipping it keeps the
        // number a lower bound instead of an error on a page the user just opened.
      }
    }
  }
  return { bytes, files };
}

export function syncDirectory(path: string): void {
  // Windows does not expose directory fsync through Node. File data is still fsynced;
  // power-loss durability of directory entries is a filesystem/platform limitation.
  if (process.platform === 'win32') return;
  const fd = openSync(path, constants.O_RDONLY);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
